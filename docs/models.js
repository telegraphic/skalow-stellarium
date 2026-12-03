// The things built on the site, drawn as triangle meshes in WebGL on their
// own canvas between the sky and the overlay: the SKA-Low stations, their
// antennas and ground planes (layout.js).  The shader is
// small, so it compiles at once anywhere (the sky's is the slow one); the
// meshes are cheap to draw.  Nothing here is hidden by the terrain (the
// site is level and kept clear of trees), so the paving lies on this
// canvas over the ground, and each model's shadow is the model flattened
// onto the ground along the Sun, drawn as a veil over what is below.
//
// Light comes from the same model as the sky (atmos.js): the Sun, the Moon
// and the skylight, through the same display curve.

import { cross, norm } from "./astro.js";
import { EYE_M, STATION_R } from "./layout.js";

const FAR_M = 4000;                       // depth: distances up to this
const STRIDE = 9;                         // floats per vertex: position, normal, material, loc (unused)

// Materials: 7 an antenna's dipole arms (seen through: drawn last, part
// transparent), 8 aluminium, 10 a station's steel-mesh ground plane over
// the red soil, 11 a low plant's grey-green stems.
const VERT = `
attribute vec3 aPos;      // m east, north, up of the model's foot
attribute vec3 aNorm;
attribute float aMat;
attribute vec2 aLoc;
uniform vec3 uAt;         // the foot, from the eye (m)
uniform vec2 uRot;        // the model turned clockwise (seen from above) about its foot: (cos, sin)
uniform mat3 uCam;        // ENU -> camera (right, up, forward)
uniform float uScale;     // CSS px per projection unit
uniform vec2 uCentre, uPan, uSize;
uniform vec3 uSun;
uniform float uFlat;      // 1: flattened onto the ground along the Sun (a shadow)
varying vec3 vPos, vNorm;
varying float vMat;
varying vec2 vLoc;
mat3 turn() { return mat3(uRot.x, -uRot.y, 0.0, uRot.y, uRot.x, 0.0, 0.0, 0.0, 1.0); }   // columns: east -> (c, -s), north -> (s, c)
void main() {
  vec3 a = turn() * aPos, p = a + uAt;
  if (uFlat > 0.5) p -= uSun * (a.z - 0.03) / uSun.z;
  vPos = p; vNorm = turn() * aNorm; vMat = aMat; vLoc = aLoc;
  vec3 c = uCam * normalize(p);
  if (c.z < -0.95) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }  // straight behind the eye (as proj.js)
  vec2 q = 2.0 / (1.0 + c.z) * c.xy;                     // stereographic, as proj.js
  vec2 s = uCentre + uScale * (q - uPan) * vec2(1.0, -1.0);
  gl_Position = vec4(2.0 * s.x / uSize.x - 1.0, 1.0 - 2.0 * s.y / uSize.y, 2.0 * length(p) / ${FAR_M.toFixed(1)} - 1.0, 1.0);
}`;

const FRAG = `
precision highp float;
uniform vec3 uSun, uMoon, uSunLin, uAmbLin, uMoonLin;
uniform float uStrength, uCloud, uScale;
uniform float uShadowA;   // a shadow: how much it darkens what is below
uniform float uPass;      // 0: all but the wire mesh; 1: the wire mesh only
const float MESH_A = 0.55; // how much of the light the dipole arms stop
varying vec3 vPos, vNorm;
varying float vMat;
varying vec2 vLoc;
vec3 curve(vec3 x) { return uStrength * pow(1.0 - exp(-max(x, 0.0)), vec3(1.0 / 2.2)); }
// The Sun (sun: the share that reaches here;
// gloss: its glint), the Moon, the sky above, the light the ground sends
// back, and at night the sky's own soft light.
vec3 shade(vec3 alb, vec3 n, float sun, float gloss) {
  float s = max(dot(n, uSun), 0.0) * sun, m = max(dot(n, uMoon), 0.0), down = 0.5 - 0.5 * n.z;
  float sh = max(length(uSun.xy), 1e-6), toSun = dot(n.xy, uSun.xy) / sh;
  float up = 0.3 + 0.7 * (0.5 + 0.5 * n.z) + 0.25 * max(toSun, 0.0) * (1.0 - abs(n.z));
  float g = max(uSun.z, 0.0), tn = clamp((uSun.z + 0.22) / 0.2, 0.0, 1.0), night = 1.0 - tn * tn * (3.0 - 2.0 * tn);
  vec3 lin = uSunLin * s + uAmbLin * up + 0.3 * (uSunLin * g + uAmbLin) * down * vec3(1.0, 0.86, 0.6)
    + uMoonLin * m * 0.6 + vec3(0.075, 0.07, 0.21) * night * (0.75 + 0.25 * n.z) + vec3(0.0015, 0.002, 0.0032);
  return curve(alb * lin + gloss * uSunLin * sun);
}
float grain(vec2 P, float k) { return fract(sin(dot(floor(P * k), vec2(12.9898, 78.233))) * 43758.5453); }
void main() {
  if (uShadowA > 0.0) { gl_FragColor = vec4(0.0, 0.0, 0.0, uShadowA); return; }
  vec3 view = normalize(-vPos), n = normalize(vNorm);
  int mat = int(vMat + 0.5);
  if ((mat == 7) != (uPass > 0.5)) discard;
  if (dot(n, view) < 0.0) n = -n;
  vec3 alb = mat == 10 ? vec3(0.44, 0.33, 0.31) * (0.9 + 0.2 * grain(vPos.xy, 4.0))   // steel mesh over red soil
    : mat == 11 ? vec3(0.30, 0.34, 0.26) * (0.8 + 0.4 * grain(vPos.xy, 9.0))         // grey-green stems
    : mat == 7 ? vec3(0.62, 0.63, 0.65) : vec3(0.78);
  vec3 col = shade(alb, n, uCloud, 0.0);
  if (mat == 7) { gl_FragColor = vec4(col * MESH_A, MESH_A); return; }
  gl_FragColor = vec4(col, 1.0);
}`;

function program(gl) {
  const prog = gl.createProgram();
  for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]]) {
    const sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    gl.attachShader(prog, sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh));
  }
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  const u = {}, n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const { name } = gl.getActiveUniform(prog, i); u[name] = gl.getUniformLocation(prog, name); }
  return { prog, u };
}

/** A mesh under construction: triangles of (position, normal, material, loc). */
class Mesh {
  constructor() { this.v = []; }
  vert(p, n, mat, loc = [0, 0]) { this.v.push(p[0], p[1], p[2], n[0], n[1], n[2], mat, loc[0], loc[1]); }
  /** A triangle, split into pieces no longer than 3 m a side: the
   *  projection bends straight lines, and a piece reaching behind the eye
   *  would not be drawn. */
  tri(a, b, c, n, mat) {
    const len = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
    const e = [len(a, b), len(b, c), len(c, a)], k = e.indexOf(Math.max(...e));
    if (e[k] <= 3) { for (const p of [a, b, c]) this.vert(p, n, mat); return; }
    const [p, q, r] = [[a, b, c], [b, c, a], [c, a, b]][k], m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2];
    this.tri(p, m, r, n, mat); this.tri(m, q, r, n, mat);
  }
  quad(a, b, c, d, mat) {
    const n = norm(cross(sub(b, a), sub(d, a)));
    this.tri(a, b, c, n, mat); this.tri(a, c, d, n, mat);
  }
  /** A square beam of side t from p to q. */
  beam(p, q, t, mat) {
    const ax = norm(sub(q, p)), s = norm(cross(ax, Math.abs(ax[2]) > 0.9 ? [1, 0, 0] : [0, 0, 1])), r = cross(ax, s);
    const c = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([x, y]) => add(s.map((v) => (v * x * t) / 2), r, (y * t) / 2));
    for (let k = 0; k < 4; k++) {
      const a = c[k], b = c[(k + 1) % 4];
      this.quad(add(p, a, 1), add(p, b, 1), add(q, b, 1), add(q, a, 1), mat);
    }
  }
}
const add = (p, v, k = 1) => [p[0] + v[0] * k, p[1] + v[1] * k, p[2] + v[2] * k];
const sub = (p, q) => [p[0] - q[0], p[1] - q[1], p[2] - q[2]];

/** Triangles over a simple polygon (counter-clockwise): ear clipping. */
function triangulate(P) {
  const idx = P.map((_, i) => i), out = [];
  const cr = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  for (let guard = 0; idx.length > 3 && guard < 1000; guard++) {
    for (let k = 0; k < idx.length; k++) {
      const a = P[idx[(k + idx.length - 1) % idx.length]], b = P[idx[k]], c = P[idx[(k + 1) % idx.length]];
      if (cr(a, b, c) <= 0) continue;
      if (idx.some((j) => { const q = P[j]; return q !== a && q !== b && q !== c && cr(a, b, q) > 0 && cr(b, c, q) > 0 && cr(c, a, q) > 0; })) continue;
      out.push([a, b, c]);
      idx.splice(k, 1);
      break;
    }
  }
  out.push(idx.map((j) => P[j]));
  return out;
}

/** A polygon lying on the ground, of material mat. */
function pavedMesh(pts, mat) {
  const M = new Mesh();
  for (const t of triangulate(pts)) M.tri(...t.map((q) => [q[0], q[1], 0.04]), [0, 0, 1], mat);
  return new Float32Array(M.v);
}

/** A station's antennas, its middle at the origin: 256 log-periodic
 *  antennas, each a pair of crossed fins of dipole arms (1.9 m tall, 1.2 m
 *  across near the foot, tapering to the top) on an aluminium boom, set at
 *  random no nearer than 1.4 m.  ponytail: one made-up layout shared by
 *  every station, each turned by its own rotation (layout.js); the real
 *  layouts are in ska-low-tmdata. */
function stationMesh() {
  const M = new Mesh(), r = STATION_R - 1.5, at = [];
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  while (at.length < 256) {
    const x = (2 * rnd() - 1) * r, y = (2 * rnd() - 1) * r;
    if (Math.hypot(x, y) <= r && at.every(([a, b]) => Math.hypot(x - a, y - b) >= 1.4)) at.push([x, y]);
  }
  for (const [x, y] of at) {
    M.tri([x - 0.6, y, 0.3], [x + 0.6, y, 0.3], [x, y, 1.9], [0, 1, 0], 7);
    M.tri([x, y - 0.6, 0.3], [x, y + 0.6, 0.3], [x, y, 1.9], [1, 0, 0], 7);
    M.beam([x, y, 0], [x, y, 1.9], 0.05, 8);
  }
  return new Float32Array(M.v);
}

/** The low plants about the eye, in 40 m tiles (each its own cloud shade):
 *  one to about 25 m² within PLANT_R, none on a station's ground plane.
 *  Each is gangly: five to eight thin stems splaying up and out from its
 *  foot, bent once, some with a side shoot, at most 0.2 m tall.  ponytail:
 *  only out to PLANT_R; past that the grass texture stands in for them. */
const PLANT_R = 120, TILE = 40;
function plantTiles(stations) {
  let seed = 11;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const tiles = new Map();
  for (let i = Math.round((Math.PI * PLANT_R * PLANT_R) / 25); i > 0; i--) {
    const r = PLANT_R * Math.sqrt(rnd()), a = 2 * Math.PI * rnd(), x = r * Math.cos(a), y = r * Math.sin(a), h = 0.08 + 0.12 * rnd(), n = 5 + Math.floor(4 * rnd());
    const stems = Array.from({ length: n }, () => [2 * Math.PI * rnd(), 0.25 + 0.75 * rnd(), 0.6 + 0.4 * rnd(), rnd()]);
    if (r < 3 || stations.some(({ at: [sx, sy] }) => Math.hypot(x - sx, y - sy) < STATION_R + 0.3)) continue;
    const key = `${Math.floor(x / TILE)},${Math.floor(y / TILE)}`;
    if (!tiles.has(key)) tiles.set(key, []);
    tiles.get(key).push({ x, y, h, stems });
  }
  return [...tiles.entries()].map(([key, plants]) => {
    const [i, j] = key.split(",").map(Number), at = [(i + 0.5) * TILE, (j + 0.5) * TILE], M = new Mesh();
    for (const { x, y, h, stems } of plants) {
      const foot = [x - at[0], y - at[1], 0];
      for (const [az, lean, len, side] of stems) {
        const dir = [Math.cos(az), Math.sin(az)], L = h * len;
        const mid = add(foot, [dir[0] * lean * 0.3 * L, dir[1] * lean * 0.3 * L, 0.55 * L]);
        const tip = add(mid, [dir[0] * lean * 0.6 * L, dir[1] * lean * 0.6 * L, 0.45 * L * (1 - 0.4 * lean)]);
        M.beam(foot, mid, 0.008, 11);
        M.beam(mid, tip, 0.006, 11);
        if (side > 0.5) M.beam(mid, add(mid, [-dir[1] * 0.3 * L, dir[0] * 0.3 * L, 0.25 * L]), 0.005, 11);
      }
    }
    return { m: new Float32Array(M.v), at };
  });
}

/** A station's ground plane: a 24-sided disc. */
const groundPlane = () => pavedMesh(Array.from({ length: 24 }, (_, k) => [STATION_R * Math.cos((k * Math.PI) / 12), STATION_R * Math.sin((k * Math.PI) / 12)]), 10);

export class Models {
  constructor(canvas) {
    const gl = canvas.getContext("webgl", { antialias: true, premultipliedAlpha: true, alpha: true, depth: true, stencil: true });
    if (!gl) throw new Error("WebGL is not available");
    this.gl = gl;
    this.canvas = canvas;
    this.p = program(gl);
  }

  clear() {
    const { gl } = this;
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
  }

  /** The stations (layout.js siteModels): their antennas and ground
   *  planes, one mesh each shared by all, and the low plants between them;
   *  again when the full array's stations come or go.  Each with where to take its cloud shade. */
  siteMeshes(site, full) {
    if (this.site?.full === full) return this.site;
    this.station ||= { solid: this.upload(stationMesh()), disc: this.upload(groundPlane()) };
    const { solid, disc } = this.station;
    for (const it of this.site?.plants || []) this.gl.deleteBuffer(it.m.buf);
    const plants = plantTiles(site.stations).map(({ m, at }) => ({ m: this.upload(m), at, c: at }));
    return (this.site = {
      full,
      plants,
      solids: [...site.stations.map(({ at, rot }) => ({ m: solid, at, c: at, rot, veil: 0.4 })), ...plants],
      paved: site.stations.map(({ at, rot }) => ({ m: disc, at, c: at, rot })),
    });
  }

  /**
   * S: { cam, ob, site: layout.js siteModels(full), full, light: { sun,
   * moon (ENU), sunLin, ambLin, moonLin, strength, cloud(P): the share of
   * sunlight the clouds let through to P (m east, north of the eye) } }
   */
  draw(S) {
    const { gl, p: { prog, u } } = this, { cam, light: L } = S;
    this.clear();
    gl.useProgram(prog);
    // ENU -> camera: (M^T fromEnu), column-major for uniformMatrix3fv.
    const C = [0, 1, 2].map((r) => [0, 1, 2].map((c) => [0, 1, 2].reduce((s, k) => s + cam.Mt[r * 3 + k] * S.ob.fromEnu[k * 3 + c], 0)));
    gl.uniformMatrix3fv(u.uCam, false, new Float32Array([C[0][0], C[1][0], C[2][0], C[0][1], C[1][1], C[2][1], C[0][2], C[1][2], C[2][2]]));
    gl.uniform1f(u.uScale, cam.s);
    gl.uniform2f(u.uCentre, cam.cx, cam.cy);
    gl.uniform2f(u.uPan, cam.pan[0], cam.pan[1]);
    gl.uniform2f(u.uSize, cam.w, cam.h);
    gl.uniform3fv(u.uSun, L.sun);
    gl.uniform3fv(u.uMoon, L.moon);
    gl.uniform3fv(u.uSunLin, L.sunLin);
    gl.uniform3fv(u.uAmbLin, L.ambLin);
    gl.uniform3fv(u.uMoonLin, L.moonLin);
    gl.uniform1f(u.uStrength, L.strength);
    const site = this.siteMeshes(S.site, S.full);
    const attrs = [["aPos", 3, 0], ["aNorm", 3, 3], ["aMat", 1, 6], ["aLoc", 2, 7]].map(([n, size, off]) => [gl.getAttribLocation(prog, n), size, off]);
    let bound = null;
    const put = (m, at, cloud, rot = 0) => {
      if (m !== bound) {
        gl.bindBuffer(gl.ARRAY_BUFFER, m.buf);
        for (const [loc, size, off] of attrs) {
          gl.enableVertexAttribArray(loc);
          gl.vertexAttribPointer(loc, size, gl.FLOAT, false, STRIDE * 4, off * 4);
        }
        bound = m;
      }
      gl.uniform3f(u.uAt, at[0], at[1], -EYE_M);
      gl.uniform2f(u.uRot, Math.cos(rot * Math.PI / 180), Math.sin(rot * Math.PI / 180));
      gl.uniform1f(u.uCloud, cloud);
      gl.drawArrays(gl.TRIANGLES, 0, m.n);
    };
    for (const it of [...site.solids, ...site.paved]) it.cloud = L.cloud(it.c);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    // The ground planes, on the ground under all else.
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.uniform1f(u.uFlat, 0);
    gl.uniform1f(u.uShadowA, 0);
    gl.uniform1f(u.uPass, 0);
    for (const it of site.paved) put(it.m, it.at, it.cloud, it.rot);

    // The shadows: each pixel darkened once (the stencil), by what the
    // direct sunlight adds to the skylight on the ground.
    const fade = Math.min(1, Math.max(0, (L.sun[2] - 0.03) / 0.09));
    if (fade > 0) {
      const mean = (v) => (v[0] + v[1] + v[2]) / 3, look = (x) => Math.pow(1 - Math.exp(-0.35 * x), 1 / 2.2);
      const amb = mean(L.ambLin), sun = mean(L.sunLin) * L.sun[2];
      gl.enable(gl.STENCIL_TEST);
      gl.stencilFunc(gl.EQUAL, 0, 0xff);
      gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
      gl.uniform1f(u.uFlat, 1);
      for (const it of site.solids) {
        gl.uniform1f(u.uShadowA, Math.min(0.8, fade * (it.veil ?? 1) * (1 - look(amb) / look(amb + sun * it.cloud))) + 1e-4);
        put(it.m, it.at, it.cloud, it.rot);
      }
      gl.disable(gl.STENCIL_TEST);
      gl.uniform1f(u.uFlat, 0);
      gl.uniform1f(u.uShadowA, 0);
    }

    // The antennas; then again the dipole arms (material 7),
    // seen through, over what is behind it.
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.uniform1f(u.uPass, 0);
    for (const it of site.solids) put(it.m, it.at, it.cloud, it.rot);
    gl.depthMask(false);
    gl.uniform1f(u.uPass, 1);
    for (const it of site.solids) if (it.veil) put(it.m, it.at, it.cloud, it.rot);
    gl.depthMask(true);
  }

  upload(data) {
    const { gl } = this, buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return { buf, n: data.length / STRIDE };
  }
}
