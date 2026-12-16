# ai-cad-auto

为 [ai-cad](https://github.com/Cangjier/ai-cad) 视口验收临时开发的自动化工具（零第三方依赖）。
用于回答两个问题：

1. **旋转 0°→360° 是否与 NX 预期一致**：连续、每步等角、过极点不翻面、满圈闭合；
2. **`web/**` 是否还有 WebGL 操作**：静态源码/产物扫描 + 真实浏览器运行期调用栈证明。

## 工具

### `tools/verify-viewport.mjs`（Node，无需浏览器）

- 扫描 `<ai-cad>/web/**` 中所有文本文件，命中 `webgl` / `readPixels` / GL 常量与 GL 绘制/着色器/缓冲/纹理/uniform API 即失败；
  唯一放行的是 `web/render/font-atlas.js` 的 `getContext("2d")`（字体光栅化，非 WebGL）。
- 直接加载 `<ai-cad>/dist/ts` 里的内核，用 `OrbitController` 做 0°→360° 旋转：
  竖直/水平/对角、正反方向、不同起始姿态；逐 1° 检查每步转角、基正交归一、视图矩阵 `det=+1`、
  相机位置每步同角、360° 后闭合、跟踪点深度有界；并记录过极点时 `pitch` 夹在 ±90°、`roll` 转到 π（不翻 yaw）。
- 用假 GL 验证内核渲染器：`createCanvasRenderer(canvas)` 自己调用 `getContext("webgl2", {alpha:false,
  premultipliedAlpha:false, preserveDrawingBuffer:true})`；`capturePixels()` 经内核 `gl.readPixels` 返回整帧 RGBA；
  无上下文时回退 `null` 后端且 `capturePixels()` 返回 `null`。

```powershell
# 先构建 ai-cad 内核
cd <ai-cad>
node scripts/xl.mjs build -t ts .

# 从本仓库运行（--repo 指向 ai-cad 根目录）
node tools/verify-viewport.mjs --repo <ai-cad>
```

### `tools/verify-browser.mjs`（Edge headless + CDP，零依赖）

启动一个独立的 headless Edge（`--remote-debugging-port` + 临时 profile），用 Node 内置 `WebSocket` 直连 CDP。需要 ai-cad
已启动（例如 `node dist/ts/cli/main.ts serve --port 8001 --host 0.0.0.0 --doc data/docs/demo.json --save`）。页面运行前挂钩
`HTMLCanvasElement.prototype.getContext`，记录调用栈以证明 WebGL 上下文只在 `/kernel/render/webgl.ts` 中创建；
随后验证：

- 模型已渲染（`__w53renderer.stats().triangles > 0`），画布无错误，后端为内核的 `webgl2`；
- 上下文属性 `alpha:false / premultipliedAlpha:false / preserveDrawingBuffer:true`；
- `capturePixels()` 长度 = 画布宽×高×4，且画面非空（模型可见）；
- 通过 `window.__cadOrbit(dx, dy)` 逐 5° 旋转竖直/水平各 360°：每步相机位置转角 = 5°（无极点跳变）、
  360° 后回到起始 `yaw/pitch/roll`、每个 90° 采样点画面仍有模型；
- 真实左键拖动（CDP `Input.dispatchMouseEvent`）经 DOM 事件驱动内核 `OrbitController.orbit`；
- 无未捕获页面异常；输出逐角度截图与 `verify-report.json`。

```powershell
node tools/verify-browser.mjs --url http://127.0.0.1:8001/ --out <输出目录> --port 9345
# 可选 --edge <msedge.exe>；默认找 Program Files (x86)/Microsoft/Edge/Application/msedge.exe
```

页面端依赖 ai-cad 视口的验收钩子：`window.__w53renderer`（内核渲染器）、`window.__appProbe.cadView.camera`
（相机快照）、`window.__w53frame`（帧计数）、`window.__cadOrbit`（直接调用内核 `OrbitController.orbit`）。
`docs/sample-verify-report.json` 是本次在 ai-cad 上的实测输出。

## 本次实测结论（2026-12-16）

- `web/**` 禁用令牌扫描：25 个文本文件，0 命中；唯一 `getContext` 是 `font-atlas.js` 的 2D。
- 真实页面：WebGL 上下文只创建 1 次，调用栈首帧为 `/kernel/render/webgl.ts` 的 `WebGL2Renderer.initialize`。
- 竖直/水平各 360°（步长 5°）：maxStep = 5.000000°，360° 后姿态闭合，非白像素比在竖向 [0.1606, 0.17807]、
  横向 [0.11214, 0.16061] 之间（各角度均有模型）。
- NX（Designcenter 2606）实测对照：新建 100×100×100 块，中键向上拖动两次（每次 400 px），
  左下角坐标三轴由 Z 向上连续转到 Z 向下（模型倒置），NX 不在过极点时把画面绕视线翻回正立；
  ai-cad 采用同样的自由旋转（相机带 `roll`），见 ai-cad 分支 `feat/viewport-nx-kernel-render`。

证据截图在 `docs/evidence/`：

- `nx-before.png` / `nx-after-first-drag.png` / `nx-after-second-drag.png`：NX 中键竖直拖动前、第一次后、
  第二次后的画面（三角色坐标轴显示 Z 从上翻到下，无翻面回弹）；
- `ai-cad-vertical-090deg.png` / `-180deg.png` / `-270deg.png` / `-360deg.png`：ai-cad 竖直旋转
  90°/180°/270°/360° 的视口截图（180° 时模型自然倒置，360° 回到初始朝向）。

## 许可

工具代码仅用于本次任务验收，可自由修改复用。
