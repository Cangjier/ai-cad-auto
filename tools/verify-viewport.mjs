#!/usr/bin/env node
// 视口验收：① web/** 不得出现任何 WebGL 操作/令牌；② 旋转 0°→360° 连续、无极点翻面、满圈闭合。
// 运行前先构建内核（xl build -t ts .）。本脚本只读产物与源码，不改文件。
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const failures = [];
const pass = (name, detail) => console.log(`  ok   ${name}${detail === undefined ? "" : " — " + detail}`);
const fail = (name, detail) => { failures.push(name); console.log(`  FAIL ${name}${detail === undefined ? "" : " — " + detail}`); };
const check = (name, condition, detail) => (condition ? pass(name, detail) : fail(name, detail));
const repoArgIndex = process.argv.indexOf("--repo");
const root = repoArgIndex >= 0 && repoArgIndex + 1 < process.argv.length
  ? path.resolve(process.argv[repoArgIndex + 1])
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------- ① web/** 静态扫描：任何 WebGL 操作都不允许 ----------
const FORBIDDEN = [
  /webgl/i,
  /\breadPixels\b/,
  /\b(?:drawArrays|drawElements|drawElementsInstanced|drawArraysInstanced)\b/,
  /\b(?:createShader|shaderSource|compileShader|createProgram|linkProgram|useProgram|deleteProgram|deleteShader)\b/,
  /\b(?:getShaderParameter|getProgramParameter|getAttribLocation|getUniformLocation|getUniformIndices)\b/,
  /\b(?:createVertexArray|bindVertexArray|deleteVertexArray|createBuffer|bindBuffer|bufferData|bufferSubData|deleteBuffer)\b/,
  /\b(?:createTexture|bindTexture|texImage2D|texSubImage2D|texParameteri|deleteTexture|activeTexture)\b/,
  /\b(?:uniformMatrix\d+fv|uniform[1-4][fi]v?|uniform[1-4]ui|enableVertexAttribArray|vertexAttribPointer|vertexAttrib[1-4]fv)\b/,
  /\b(?:clearColor|clearDepth|depthFunc|depthMask|depthRange|blendFunc|blendFuncSeparate|blendEquation|polygonOffset|colorMask|stencilFunc|stencilOp)\b/,
  /\bGL_[A-Z0-9_]+\b/,
  /getContext\s*\(\s*["'](?:webgl2?|experimental-webgl)["']/i,
];
const SCAN_EXT = new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".d.ts", ".css", ".html", ".htm", ".json"]);
function walk(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      walk(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      const dotted = entry.name.toLowerCase().endsWith(".d.ts") ? ".d.ts" : ext;
      if (SCAN_EXT.has(dotted)) out.push(full);
    }
  }
  return out;
}
console.log("[1/3] web/** 无 WebGL 操作扫描");
const webFiles = walk(path.join(root, "web"), []);
let webFindings = 0;
for (const file of webFiles) {
  const text = readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    for (const pattern of FORBIDDEN) {
      if (pattern.test(lines[i])) {
        webFindings += 1;
        console.log(`    ${path.relative(root, file)}:${i + 1}: ${lines[i].trim().slice(0, 180)}`);
        break;
      }
    }
  }
}
check("web/** 禁用 WebGL 令牌", webFindings === 0, `${webFiles.length} 个文本文件，命中 ${webFindings} 处`);
// 白名单说明：font-atlas 的 getContext("2d") 不是 WebGL，故不在禁用之列。
const allowed2d = webFiles.some((f) => /font-atlas\.js$/.test(f) && /getContext\("2d"/.test(readFileSync(f, "utf8")));
pass("唯一允许的 getContext 用法", allowed2d ? "web/render/font-atlas.js getContext('2d')（字体光栅化，非 WebGL）" : "未发现 2D canvas 用法");

// ---------- ② 旋转 0°→360° 连续性与闭合 ----------
console.log("[2/3] OrbitController 旋转 0°→360°");
const importBuilt = (relative) => import(pathToFileURL(path.join(root, "dist/ts", relative)).href);
const scene = await importBuilt("kernel/render/scene.ts");
const { OrbitController, cameraBasis, cameraEye, viewMatrix } = scene;
const { Vec3 } = await importBuilt("kernel/math/vec3.ts");

const makeBase = (over = {}) => ({
  target: new Vec3(0, 0, 0), distance: 10, yaw: 0.3, pitch: 0.4, roll: 0,
  fovY: Math.PI / 3, near: 0.01, far: 1000, projection: "perspective", ...over,
});
const norm = (v) => Math.hypot(v.x, v.y, v.z);
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const dot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
const angleBetween = (a, b) => Math.acos(Math.min(1, Math.max(-1, dot(a, b) / (norm(a) * norm(b)))));

function verifyFullTurn(name, base, ax, ay) {
  const STEPS = 360; // 每步 1°，覆盖 0°→360°
  const TURN = 2 * Math.PI;
  const ctrl = new OrbitController(base);
  const startCam = ctrl.camera();
  const startBasis = cameraBasis(startCam);
  const startEye = cameraEye(startCam);
  const step = TURN / STEPS;
  let maxStepAngle = 0;
  let maxOrtho = 0;
  let maxDet = 0;
  let minProjected = Infinity;
  let maxProjected = -Infinity;
  let prev = startBasis;
  let prevEye = startEye;
  let badEyeStep = 0;
  for (let i = 1; i <= STEPS; i += 1) {
    ctrl.orbit(ax * step, ay * step);
    const cam = ctrl.camera();
    const basis = cameraBasis(cam);
    const eye = cameraEye(cam);
    maxStepAngle = Math.max(maxStepAngle, angleBetween(prev.forward, basis.forward));
    maxOrtho = Math.max(
      maxOrtho,
      Math.abs(basis.right.dot(basis.up)), Math.abs(basis.right.dot(basis.forward)), Math.abs(basis.up.dot(basis.forward)),
      Math.abs(basis.right.length() - 1), Math.abs(basis.up.length() - 1), Math.abs(basis.forward.length() - 1),
    );
    const m = viewMatrix(cam).m;
    const det = m[0] * (m[5] * m[10] - m[6] * m[9]) - m[4] * (m[1] * m[10] - m[2] * m[9]) + m[8] * (m[1] * m[6] - m[2] * m[5]);
    maxDet = Math.max(maxDet, Math.abs(det - 1));
    // 世界点 (1,2,3) 在相机空间/视平面的投影 z 分量应保持有界且连续：用 cameraBasis 计算视平面坐标
    const p = { x: 1, y: 2, z: 3 };
    const rel = { x: p.x - eye.x, y: p.y - eye.y, z: p.z - eye.z };
    const z = rel.x * basis.forward.x + rel.y * basis.forward.y + rel.z * basis.forward.z;
    minProjected = Math.min(minProjected, z);
    maxProjected = Math.max(maxProjected, z);
    const eyeStep = angleBetween(sub(prevEye, cam.target), sub(eye, cam.target));
    if (Math.abs(eyeStep - step) > 1e-6) badEyeStep += 1;
    prev = basis;
    prevEye = eye;
  }
  const endCam = ctrl.camera();
  const endBasis = cameraBasis(endCam);
  const closure = Math.max(
    Math.abs(endBasis.forward.x - startBasis.forward.x), Math.abs(endBasis.forward.y - startBasis.forward.y), Math.abs(endBasis.forward.z - startBasis.forward.z),
    Math.abs(endBasis.right.x - startBasis.right.x), Math.abs(endBasis.right.y - startBasis.right.y), Math.abs(endBasis.right.z - startBasis.right.z),
    Math.abs(endBasis.up.x - startBasis.up.x), Math.abs(endBasis.up.y - startBasis.up.y), Math.abs(endBasis.up.z - startBasis.up.z),
  );
  check(`${name}: 每步转角=1°（0°→360° 连续，无极点跳变）`, maxStepAngle <= step + 1e-6 && maxStepAngle > step - 1e-6, `maxStep=${(maxStepAngle * 180 / Math.PI).toFixed(9)}°`);
  check(`${name}: 基正交归一`, maxOrtho < 1e-9, `maxErr=${maxOrtho.toExponential(2)}`);
  check(`${name}: 视图矩阵 det=+1（无镜像）`, maxDet < 1e-9, `maxErr=${maxDet.toExponential(2)}`);
  check(`${name}: 相机位置每步同角（无原地抖/翻转）`, badEyeStep === 0, `偏差步数=${badEyeStep}`);
  check(`${name}: 360° 后回到起始朝向`, closure < 1e-9, `closure=${closure.toExponential(2)}`);
  check(`${name}: 跟踪点深度有界连续`, Number.isFinite(minProjected) && Number.isFinite(maxProjected) && maxProjected - minProjected <= 2 * norm({ x: 1, y: 2, z: 3 }) + 1e-6, `z∈[${minProjected.toFixed(3)}, ${maxProjected.toFixed(3)}]`);
  // 记录经过极点的读数：pitch 到 ±90° 附近同步 roll 变化，而不是 yaw 跳 π
  ctrl.setCamera({ yaw: 0, pitch: 0, roll: 0 });
  const before = ctrl.camera();
  ctrl.orbit(0, Math.PI / 2 - 1e-4);
  const nearPole = ctrl.camera();
  ctrl.orbit(0, 2e-4);
  const pastPole = ctrl.camera();
  pass(`${name}: 过极点`, `pitch ${before.pitch.toFixed(4)} → ${nearPole.pitch.toFixed(4)} → ${pastPole.pitch.toFixed(4)}, roll ${(nearPole.roll ?? 0).toFixed(4)} → ${(pastPole.roll ?? 0).toFixed(4)}`);
}

verifyFullTurn("竖直拖动", makeBase(), 0, 1);
verifyFullTurn("竖直反向", makeBase(), 0, -1);
verifyFullTurn("水平拖动", makeBase(), 1, 0);
verifyFullTurn("水平反向", makeBase(), -1, 0);
verifyFullTurn("对角拖动", makeBase(), 0.6, 0.8);
verifyFullTurn("不同起始姿态", makeBase({ yaw: 2.7, pitch: -1.1, roll: 0.9 }), 0.6, -0.8);

// setCamera 绝对姿态 + roll：基应绕视线旋转且右手系保持
{
  const ctrl = new OrbitController(makeBase({ yaw: 0, pitch: 0 }));
  ctrl.setCamera({ yaw: 0, pitch: 0, roll: Math.PI / 2 });
  const cam = ctrl.camera();
  const basis = cameraBasis(cam);
  const expectedUp = { x: 0, y: 1, z: 0 };
  check("setCamera roll=90°：up 绕视线转到 +Y", Math.abs(basis.up.x - expectedUp.x) < 1e-9 && Math.abs(basis.up.y - expectedUp.y) < 1e-9 && Math.abs(basis.up.z - expectedUp.z) < 1e-9, `up=(${basis.up.x.toFixed(3)}, ${basis.up.y.toFixed(3)}, ${basis.up.z.toFixed(3)})`);
  const fresh = new OrbitController(makeBase({ yaw: 0, pitch: 0 }));
  fresh.setCamera({ yaw: 0, pitch: 0 });
  check("setCamera 未给 roll 时回落到 0", Math.abs(fresh.camera().roll ?? 0) < 1e-12, `roll=${fresh.camera().roll}`);
}

// ---------- ③ 渲染器：内核创建上下文 + 内核回读像素 ----------
console.log("[3/3] 内核渲染器 createCanvasRenderer / capturePixels");
const rendererMod = await importBuilt("kernel/render/renderer.ts");
const { createCanvasRenderer, NullRenderer } = rendererMod;
{
  const calls = [];
  const fakeGl = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      if (prop === "getShaderParameter" || prop === "getProgramParameter") return () => true;
      if (prop === "getAttribLocation" || prop === "getUniformLocation") return () => 0;
      if (prop === "getShaderInfoLog" || prop === "getProgramInfoLog") return () => "";
      if (prop.startsWith("create")) return () => ({ __gpu: prop });
      if (prop === "readPixels") return (x, y, w, h, format, type, pixels) => {
        calls.push({ x, y, w, h, format, type, length: pixels.length });
        for (let i = 0; i < pixels.length; i += 4) { pixels[i] = 10; pixels[i + 1] = 20; pixels[i + 2] = 30; pixels[i + 3] = 255; }
      };
      if (/^[A-Z0-9_]+$/.test(prop)) return 1;
      return (...args) => { calls.push({ method: prop, args: args.length }); };
    },
  });
  const attrsSeen = [];
  const applyCalls = [];
  const canvas = {
    width: 4,
    height: 2,
    getContext(id, attributes) {
      attrsSeen.push({ id, attributes });
      return fakeGl;
    },
  };
  const renderer = createCanvasRenderer(canvas);
  check("createCanvasRenderer 返回内核渲染器", renderer !== null && renderer.backend === "webgl2", `backend=${renderer?.backend}`);
  const wa = attrsSeen.find((a) => a.id === "webgl2");
  check("内核 getContext('webgl2') 自带 alpha:false / premultipliedAlpha:false / preserveDrawingBuffer:true", wa !== undefined && wa.attributes?.alpha === false && wa.attributes?.premultipliedAlpha === false && wa.attributes?.preserveDrawingBuffer === true, JSON.stringify(wa?.attributes));
  renderer?.resize(4, 2);
  const pixels = renderer?.capturePixels() ?? null;
  check("capturePixels 返回 4×2 RGBA", pixels !== null && pixels.length === 32, `len=${pixels?.length}`);
  check("capturePixels 走内核 gl.readPixels(0,0,4,2)", calls.some((c) => c.method === undefined && c.w === 4 && c.h === 2 && c.length === 32), JSON.stringify(calls.filter((c) => c.method === undefined)));
  check("capturePixels 像素内容正确", pixels !== null && pixels[0] === 10 && pixels[1] === 20 && pixels[2] === 30 && pixels[3] === 255, pixels === null ? "null" : Array.from(pixels.slice(0, 4)).join(","));
  renderer?.dispose();
  const noGl = createCanvasRenderer({ width: 1, height: 1, getContext: () => null });
  check("无上下文时 createCanvasRenderer 回退 null 后端", noGl !== null && noGl.backend === "null", `backend=${noGl?.backend}`);
  check("NullRenderer.capturePixels 返回 null", noGl?.capturePixels() === null, String(noGl?.capturePixels()));
  const nullOnly = new NullRenderer();
  check("NullRenderer 实现 capturePixels", typeof nullOnly.capturePixels === "function" && nullOnly.capturePixels() === null, "null");
}

// ---------- 汇总 ----------
console.log("");
if (failures.length === 0) {
  console.log("PASS: 所有视口验收项通过");
  process.exit(0);
} else {
  console.log(`FAIL: ${failures.length} 项未通过`);
  for (const name of failures) console.log("  - " + name);
  process.exit(1);
}
