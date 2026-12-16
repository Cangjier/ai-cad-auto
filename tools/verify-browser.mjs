#!/usr/bin/env node
// 真浏览器验收（Edge headless + CDP，零第三方依赖）：
//   ① WebGL 上下文的创建点在页面运行期确实位于 /kernel/render/webgl.ts（不是 web 包）；
//   ② 内核渲染器 capturePixels 可回读当前帧，且画面里有模型；
//   ③ 通过 __cadOrbit 与真实鼠标拖动旋转 0°→360°：逐 5° 检查相机位置等角连续、满圈闭合、各角度画面非空。
// 用法：先启动服务（node dist/ts/cli/main.ts serve --port 8001 --host 0.0.0.0 --doc data/docs/demo.json --save），
//       再运行 node scripts/verify-browser.mjs [--url http://127.0.0.1:8001/] [--out tmp/viewport-shots] [--port 9333]
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf("--" + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const url = argOf("url", "http://127.0.0.1:8001/");
const outDir = path.resolve(argOf("out", path.join(root, "tmp", "viewport-shots")));
const port = Number(argOf("port", "9333"));
const edgeCandidates = [
  argOf("edge", ""),
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);
const edge = edgeCandidates.find((p) => existsSync(p));
if (edge === undefined) {
  console.error("找不到 Edge 可执行文件，用 --edge 指定");
  process.exit(2);
}
mkdirSync(outDir, { recursive: true });
const profileDir = path.join(root, "tmp", `edge-profile-${port}-${Date.now()}`);
const failures = [];
const report = { url, outDir, checks: [], rotation: {}, mouseDrag: null };
const pass = (name, detail) => { report.checks.push({ name, ok: true, detail }); console.log(`  ok   ${name}${detail === undefined ? "" : " — " + detail}`); };
const fail = (name, detail) => { report.checks.push({ name, ok: false, detail }); failures.push(name); console.log(`  FAIL ${name}${detail === undefined ? "" : " — " + detail}`); };
const check = (name, condition, detail) => (condition ? pass(name, detail) : fail(name, detail));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = spawn(edge, [
  "--headless=new",
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${profileDir}`,
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-background-networking",
  "--enable-unsafe-swiftshader",
  "--use-angle=d3d11-warp-webgl",
  "--window-size=1280,900",
  "about:blank",
], { stdio: "ignore", windowsHide: true });

async function waitJson(pathname, timeoutMs) {
  const start = Date.now();
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}${pathname}`);
      if (r.ok) return await r.json();
    } catch { /* not up yet */ }
    if (Date.now() - start > timeoutMs) throw new Error(`CDP ${pathname} timeout`);
    await sleep(150);
  }
}

class Cdp {
  constructor(wsUrl) { this.wsUrl = wsUrl; this.id = 0; this.pending = new Map(); this.events = []; }
  async open() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.rej(new Error(JSON.stringify(msg.error)));
        else p.res(msg.result);
      } else if (msg.method && (msg.method === "Runtime.exceptionThrown" || msg.method === "Log.entryAdded")) {
        this.events.push(msg);
      }
    };
  }
  send(method, params = {}) {
    return new Promise((res, rej) => {
      const id = ++this.id;
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression, awaitPromise = false) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) throw new Error("Evaluation failed: " + JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }
  close() { try { this.ws.close(); } catch { /* noop */ } }
}

let cdp = null;
let exitCode = 0;
try {
  const version = await waitJson("/json/version", 20000);
  console.log(`[Edge] ${version.Browser}`);
  const targets = await waitJson("/json/list", 10000);
  const page = targets.find((t) => t.type === "page");
  if (!page) throw new Error("没有 page target");
  cdp = new Cdp(page.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Log.enable");
  // 页面脚本运行前挂钩：记录 WebGL 上下文由谁创建（调用栈）。
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const orig = HTMLCanvasElement.prototype.getContext;
      window.__glctxCalls = [];
      HTMLCanvasElement.prototype.getContext = function(id, attrs) {
        if (String(id).toLowerCase().includes("webgl")) {
          window.__glctxCalls.push({ id: String(id), attrs: attrs ? JSON.parse(JSON.stringify(attrs)) : null, stack: new Error().stack });
        }
        return orig.call(this, id, attrs);
      };
    })();`,
  });
  await cdp.send("Page.navigate", { url });
  let ready = null;
  for (let i = 0; i < 80; i += 1) {
    await sleep(500);
    ready = JSON.parse(await cdp.eval(`JSON.stringify({
      ready: document.readyState,
      frame: window.__w53frame ?? null,
      error: document.querySelector("#stage canvas")?.dataset.error ?? null,
      pxerror: document.querySelector("#stage canvas")?.dataset.pxerror ?? null,
      backend: document.querySelector("#stage canvas")?.__backend ?? null,
      stats: window.__w53renderer?.stats?.() ?? null,
      canvas: (() => { const c = document.querySelector("#stage canvas"); return c ? { w: c.width, h: c.height } : null; })()
    })`));
    if (ready.ready === "complete" && ready.stats && ready.stats.triangles > 0 && ready.frame > 0) break;
  }
  console.log("[ready]", JSON.stringify(ready));
  check("页面加载且模型已渲染", ready !== null && ready.ready === "complete" && ready.stats !== null && ready.stats.triangles > 0 && ready.frame > 0, JSON.stringify(ready?.stats));
  check("画布无错误", ready.error === null && ready.pxerror === null, `error=${ready.error} pxerror=${ready.pxerror}`);
  check("内核渲染后端为 webgl2", ready.backend === "webgl2", String(ready.backend));

  // ① 运行期上下文创建点
  const ctxCalls = JSON.parse(await cdp.eval("JSON.stringify(window.__glctxCalls ?? [])"));
  report.getContextCalls = ctxCalls;
  const first = ctxCalls[0];
  const framesOf = (stack) => String(stack).split("\n").slice(1).map((l) => l.trim());
  const callerFrames = first ? framesOf(first.stack) : [];
  const firstCaller = callerFrames[1] ?? "";
  check("WebGL 上下文只创建一次", ctxCalls.length === 1, `count=${ctxCalls.length}`);
  check("上下文创建点在内核 /kernel/render/webgl.ts", firstCaller.includes("/kernel/render/webgl.ts"), firstCaller);
  {
    const kernelIdx = callerFrames.findIndex((f) => f.includes("/kernel/"));
    const webIdx = callerFrames.findIndex((f) => f.includes("/assets/app.js"));
    check("web 包 app.js 不在内核帧之前直接取上下文", kernelIdx >= 0 && (webIdx === -1 || kernelIdx < webIdx), callerFrames.slice(0, 5).join(" | "));
  }
  check("上下文属性 alpha:false / premultipliedAlpha:false / preserveDrawingBuffer:true", first?.attrs?.alpha === false && first?.attrs?.premultipliedAlpha === false && first?.attrs?.preserveDrawingBuffer === true, JSON.stringify(first?.attrs));

  // ② 内核像素回读
  const px = JSON.parse(await cdp.eval(`(() => {
    const rend = window.__w53renderer; const c = document.querySelector("#stage canvas");
    const p = rend.capturePixels();
    if (p === null) return JSON.stringify({ null: true });
    let n = 0;
    for (let i = 0; i < p.length; i += 4) if (p[i] < 250 || p[i+1] < 250 || p[i+2] < 250) n++;
    return JSON.stringify({ len: p.length, expected: c.width * c.height * 4, nonWhite: n / (c.width * c.height) });
  })()`));
  report.capture = px;
  check("内核 capturePixels 返回整帧 RGBA", px.len === px.expected && px.len > 0, `len=${px.len} expected=${px.expected}`);
  check("内核回读画面非空（模型可见）", px.nonWhite > 0.001, `nonWhite=${Number(px.nonWhite).toFixed(5)}`);

  // ③ 旋转 0°→360°：通过视口入口 __cadOrbit（直接走内核 OrbitController.orbit）
  const camExpr = "window.__appProbe.cadView.camera";
  const camOf = async () => JSON.parse(await cdp.eval(`JSON.stringify(${camExpr})`));
  const eyeOf = (cam) => {
    const cp = Math.cos(cam.pitch);
    return [cam.target.x + cp * Math.cos(cam.yaw) * cam.distance, cam.target.y + cp * Math.sin(cam.yaw) * cam.distance, cam.target.z + Math.sin(cam.pitch) * cam.distance];
  };
  const angleOf = (a, b, center) => {
    const va = [a[0] - center[0], a[1] - center[1], a[2] - center[2]];
    const vb = [b[0] - center[0], b[1] - center[1], b[2] - center[2]];
    const la = Math.hypot(...va), lb = Math.hypot(...vb);
    const d = (va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]) / (la * lb);
    return Math.acos(Math.min(1, Math.max(-1, d)));
  };
  const canvasRect = async () => JSON.parse(await cdp.eval(`(() => { const c = document.querySelector("#stage canvas"); const r = c.getBoundingClientRect(); return JSON.stringify({ x: r.x, y: r.y, width: r.width, height: r.height }); })()`));
  const shot = async (name) => {
    const rect = await canvasRect();
    const r = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 }, captureBeyondViewport: false });
    const file = path.join(outDir, name);
    writeFileSync(file, Buffer.from(r.data, "base64"));
    return file;
  };
  async function rotationRun(name, dx, dy) {
    const STEPS = 72; // 每步 5°，共 360°
    const step = (2 * Math.PI) / STEPS;
    const start = await camOf();
    let prev = eyeOf(start);
    const center = [start.target.x, start.target.y, start.target.z];
    const maxStep = { v: 0 };
    const shots = [];
    const ratios = [];
    for (let i = 1; i <= STEPS; i += 1) {
      await cdp.eval(`window.__cadOrbit(${dx * step}, ${dy * step})`);
      await cdp.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))", true);
      const cam = await camOf();
      const cur = eyeOf(cam);
      maxStep.v = Math.max(maxStep.v, angleOf(prev, cur, center));
      prev = cur;
      if (i % 18 === 0) {
        const deg = i * 5;
        shots.push(await shot(`${name}-${String(deg).padStart(3, "0")}deg.png`));
        const pxNow = JSON.parse(await cdp.eval(`(() => { const p = window.__w53renderer.capturePixels(); let n = 0; for (let i = 0; i < p.length; i += 4) if (p[i] < 250 || p[i+1] < 250 || p[i+2] < 250) n++; return JSON.stringify({ nonWhite: n / (p.length / 4) }); })()`));
        ratios.push({ deg, nonWhite: Number(pxNow.nonWhite.toFixed(5)) });
      }
    }
    const end = await camOf();
    const deg = (x) => (x * 180) / Math.PI;
    const okStep = Math.abs(deg(maxStep.v) - 5) < 1e-4;
    const okClose = ["yaw", "pitch"].every((k) => Math.abs(end[k] - start[k]) < 1e-6) && Math.abs((end.roll ?? 0) - (start.roll ?? 0)) < 1e-6;
    const minRatio = Math.min(...ratios.map((r) => r.nonWhite));
    const maxRatio = Math.max(...ratios.map((r) => r.nonWhite));
    report.rotation[name] = { start: { yaw: start.yaw, pitch: start.pitch, roll: start.roll }, end: { yaw: end.yaw, pitch: end.pitch, roll: end.roll }, maxStepDeg: deg(maxStep.v), ratios, shots };
    check(`${name}: 逐 5° 旋转 360° 每步等角`, okStep, `maxStep=${deg(maxStep.v).toFixed(6)}°`);
    check(`${name}: 360° 后回到起始姿态`, okClose, `end=${JSON.stringify({ yaw: end.yaw, pitch: end.pitch, roll: end.roll })}`);
    check(`${name}: 各角度画面均有模型`, minRatio > 0.001, `nonWhite∈[${minRatio}, ${maxRatio}]`);
    return { start, end, shots };
  }
  await rotationRun("vertical", 0, 1);
  await rotationRun("horizontal", 1, 0);

  // ④ 真实鼠标拖动（左键）：验证 DOM 事件 → OrbitController.orbit 的通路
  try {
    await cdp.eval(`(() => { const tabs = document.querySelectorAll(".nx-doc-tab"); if (tabs.length > 1) tabs[1].click(); })()`);
    await sleep(500);
    const rect = await canvasRect();
    const cx = rect.x + rect.width / 2, cy = rect.y + rect.height / 2;
    const topTag = await cdp.eval(`(() => { const e = document.elementFromPoint(${cx}, ${cy}); return e ? (e.tagName.toLowerCase() + "#" + e.id + "." + (e.className || "")) : "none"; })()`);
    const before = await camOf();
    await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: cx, y: cy, button: "left", buttons: 1, clickCount: 1 });
    for (let i = 1; i <= 10; i += 1) {
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx + i * 8, y: cy + i * 2, button: "left", buttons: 1 });
      await sleep(16);
    }
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: cx + 80, y: cy + 20, button: "left", buttons: 0, clickCount: 1 });
    await sleep(200);
    const after = await camOf();
    const moved = Math.abs(after.yaw - before.yaw) + Math.abs(after.pitch - before.pitch) + Math.abs((after.roll ?? 0) - (before.roll ?? 0));
    report.mouseDrag = { topElement: topTag, before: { yaw: before.yaw, pitch: before.pitch, roll: before.roll }, after: { yaw: after.yaw, pitch: after.pitch, roll: after.roll }, moved };
    check("左键拖动经 DOM 事件驱动内核旋转", topTag.includes("canvas#view") && moved > 1e-3, `top=${topTag} Δ=${moved.toFixed(4)} rad`);
  } catch (e) {
    report.mouseDrag = { error: String(e) };
    fail("左键拖动经 DOM 事件驱动内核旋转", String(e));
  }

  // ⑤ 页面级异常
  const jsErrors = cdp.events.filter((m) => m.method === "Runtime.exceptionThrown").map((m) => m.params.exceptionDetails?.text ?? "exception");
  report.jsErrors = jsErrors;
  check("无未捕获页面异常", jsErrors.length === 0, jsErrors.length === 0 ? "0" : jsErrors.join("; "));
  report.shots = [report.rotation.vertical?.shots?.[0], report.rotation.vertical?.shots?.[2], report.rotation.vertical?.shots?.[4]].filter(Boolean);
  writeFileSync(path.join(outDir, "verify-report.json"), JSON.stringify(report, null, 2));
  console.log("[report]", path.join(outDir, "verify-report.json"));
} catch (e) {
  console.error("验证脚本出错：" + (e instanceof Error ? e.stack : String(e)));
  failures.push("脚本异常");
} finally {
  cdp?.close();
  try { spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* noop */ }
  await sleep(300);
  try { rmSync(profileDir, { recursive: true, force: true }); } catch { /* noop */ }
}

if (failures.length === 0) {
  console.log("PASS: 浏览器视口验收全部通过");
  exitCode = 0;
} else {
  console.log(`FAIL: ${failures.length} 项未通过：${failures.join("；")}`);
  exitCode = 1;
}
process.exit(exitCode);
