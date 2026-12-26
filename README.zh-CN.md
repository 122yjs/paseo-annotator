# UI 精准标注

[English](./README.md)

**UI 精准标注**（`paseo-annotator`）是 [Paseo](https://paseo.sh) 的开源界面审阅插件。它通过 Paseo 原生 `HtmlFrame` 预览交互式 HTML 文件，也能对本地或公开的 HTTP(S) 页面生成交互快照。你可以添加图钉或框选区域，再把结构化反馈发送到当前 Agent 会话。

本项目基于 [badyoung/html-prototype-annotator v1.0.2](https://github.com/badyoung/html-prototype-annotator/tree/v1.0.2)，沿用 MIT 许可证。此分支加入了 Paseo 原生 `HtmlFrame` 预览、实时 HTTP(S) 页面快照和韩语本地化。

![UI 精准标注 海报首图](./assets/hero.png)

## 核心特性

1. **零额外端口跨端分片直连**：服务端读取 `.html`/`.htm` 并自动内联相对引用的 `<link rel="stylesheet">` 与 `<img>` 静态资源（经 `realpath` 防护软链越界，支持最高 64 MB 大体积内嵌媒体原型按 1.5 MB 分片流式传输），跨桌面端、Web 端、Paseo Relay、Tunnel、Tailscale 及 iOS/Android 手机端即点即用。
2. **先交互体验，再精准插针**：默认以「交互点击」态打开（标注层全程 `pointer-events: none` 透传手势），先直接点击测试 Tab、抽屉、弹窗、内嵌滚动列表与上下切页手势；随时切换「点按标注」或「框选区域」（支持按住 `Option`/`Alt` 临时穿透点击底层按钮）。
3. **语义锚定与手机全画幅适配**：自动提取外层 `data-screen` 画板名、`data-part` 控件语义、DOM 层级路径与可见文案摘要，支持局部滚动容器锚定及手机端 `100vh` 全画幅显示与当前激活画板图钉过滤。
4. **草稿落盘 + `<prototype-feedback>` 聊天卡片**：自动在 `<原型目录>/.annotations/`（HTML 文件）或 `$PASEO_HOME/paseo-annotator/url-annotations/`（网址）下保存 `.annotations.json` 与 `.annotations.md`，多轮提交自动去重仅发新增/修改批注，并在桌面与手机聊天时间线直接渲染可折叠的格式化批注卡片。
5. **三语支持**：界面和反馈支持英语（`en`）、韩语（`ko`）和简体中文（`zh-CN`）。
6. **内置 5 套主流前端与交互原型设计 Skill**：随包附带 `html-prototype-craft`、`frontend-design`（Anthropic Apache-2.0）、`baseline-ui`、`fixing-accessibility` 与 `fixing-motion-performance`（MIT），支持在插件设置页一键安装/卸载（自动保护已有同名技能），或直接运行 `npx skills add 122yjs/paseo-annotator`。

## 安装方式

从公开 Git 仓库安装：

```bash
paseo plugin add git:122yjs/paseo-annotator
```

本地开发时，在检出的源码目录中运行：

```bash
paseo plugin install "$PWD"
paseo plugin reload paseo-annotator
```

环境要求：**Paseo `>= 0.20.0`**（支持 macOS / Linux / Windows 守护进程，零运行时第三方 npm 依赖）。

## 安全与隐私

- **HTML 文件**：通过 Paseo 原生 `HtmlFrame` 预览，默认禁止外部网络请求；相对引用的 CSS 和图片仅限该 HTML 文件所在目录（及其子目录），拒绝绝对路径并通过 `realpath` 拦截软链越界。
- **URL 快照**：在原型工作台输入本地或公开的 HTTP(S) URL。守护进程主机上的无头浏览器使用该主机的网络访问页面，始终在启用沙箱的情况下运行并使用临时浏览器配置；沙箱启动失败时会直接停止并提示配置错误，不会禁用沙箱重试。调试通信通过 `--remote-debugging-pipe`，不会打开调试监听端口。
- **[网址检查](./server/url-guard.ts)**：插件会检查初始网址的协议和主机名。主页面仅允许 HTTP(S)，包括点击跳转和重定向。插件通过 Chrome DevTools 协议（CDP）检查 HTTP(S) 请求及重定向响应中的 `Location` 头，范围包括页面、子资源、跨源 iframe，以及专用 Worker、SharedWorker 和 Service Worker 发出的请求。子资源还可使用 `data:`、`blob:` 和 `about:`。仍可访问回环地址和私有局域网的 HTTP(S) 开发服务器。
- **受限地址**：插件会拦截 `metadata` 和 `metadata.google.internal`（不区分大小写，也包括末尾带点的形式）、`0.0.0.0/8`、`169.254.0.0/16`、`::`、`fe80::/10`、`fd00:ec2::254`，以及受限 IPv4 地址对应的 IPv4 映射 IPv6 和 NAT64（`64:ff9b::/96`）地址。系统 DNS 结果会短暂缓存。任一地址受限或查询无结果、失败、超时，插件都会拒绝该请求。
- **页面行为**：受限的 iframe 和子资源请求会被单独拦截。插件阻止 `window.open` 创建新窗口，保留已有框架内的跳转，并关闭新弹窗。插件不会改写响应头或文档的 `head`，也不会绕过 Service Worker。
- **快照检查**：主页面跳转受阻、截图前的最终网址不安全，或任一响应（包括重定向各跳）的 `remoteIPAddress` 受限时，插件会结束会话，不返回快照。
- **网络限制**：CDP 的 HTTP 拦截不覆盖 WebSocket（`ws:` 和 `wss:`）、WebRTC 或 UDP 流量。Chromium 报告远端 IP 时，DNS 重绑定可能已导致连接建立。请只打开可信网址。

## 本地开发与校验

```bash
npm install --ignore-scripts
npm run typecheck
npm test
npm pack --dry-run --ignore-scripts
```

欢迎提交 Issue 与 PR，参与前请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。采用 [MIT License](./LICENSE) 开源。
