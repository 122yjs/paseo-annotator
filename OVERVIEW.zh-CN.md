**UI 精准标注**让你在 Paseo 中操作界面，用图钉或选框标出要修改的位置，再把结构化反馈发回当前会话。

这是基于 [badyoung/html-prototype-annotator](https://github.com/badyoung/html-prototype-annotator) v1.0.2 的 MIT 许可分支。此分支采用 Paseo 原生 `HtmlFrame` 预览交互式 HTML，为本地和公开 HTTP(S) 网址提供交互快照，并新增韩语，现支持英语、韩语和简体中文。

当 Agent 在回复中附上 `.html` 或 `.htm` 的 `file://` 链接或路径时，聊天流会自动渲染原型入口卡片；你也可以在工作区文件树中通过 **打开方式 → UI 精准标注**、命令面板或斜杠命令 `/proto <路径>` 随时打开。

## 工作原理

守护进程在宿主机本地读取目标 `.html` 文件，自动将该 HTML 文件所在目录（及其子目录）内相对引用的 `<link rel="stylesheet">` 与 `<img>` 静态资源内联打包，通过 Paseo 原生加密通道传输。无论本机桌面端、Web 端，还是跨 Relay / Tunnel / Tailscale 的远程与手机端均可即点即看。

审稿台支持三种模式随时切换：

- **交互点击**：默认放行全部点击、内嵌列表滚动、上下滑动与输入手势，先直接操作原型内的弹窗、Tab 切换与动态状态。
- **点按标注**：点击任意元素即插入编号图钉，自动提取外层 `data-screen` 画板名、`data-part` 语义名、DOM 层级路径、可见文案摘要及精确百分比坐标，图钉随画板滚动保持锚定；按住 Option/Alt 点击可临时穿透触发底层按钮。
- **框选区域**：在画布上拖拽虚线框，自动汇总框内命中的 `data-part` 部件名称。

点击 **发回主控**（无修改时可点 **确认定稿**），插件会保存草稿，向当前选定的 Paseo 会话发送 `<prototype-feedback>` 结构化批注（多轮追加时自动仅发送新增或改动的图钉），并在聊天时间线渲染可展开的格式化批注卡片。

## 环境要求与设置

支持运行在 macOS、Linux 或 Windows 上的 Paseo 0.20.0 及以上版本，无需注册账号或配置密钥。

- **HTML 文件**在桌面端、Web、iOS 和 Android 上均由 Paseo 的沙箱组件 `HtmlFrame` 直接运行。
- **HTTP(S) 网址**通过本地无头浏览器生成高清快照与控件热区。只需宿主机装有 Chrome、Chromium、Edge、Brave 或 Playwright 无头内核即可（也可在 **设置 → 插件 → UI 精准标注** 中指定浏览器路径）；插件绝不会在后台自动下载或安装浏览器。

## 网址快照与网络访问

打开网址时，插件在守护进程主机上启动本地无头浏览器子进程，通过**该主机的网络**访问页面和相关资源。`localhost` 指该主机。浏览器使用临时配置目录，通过 `--remote-debugging-pipe` 通信，不开启监听端口，并始终在启用沙箱的情况下运行；如果沙箱启动失败（例如在 Linux 上以 root 运行或未启用非特权 user namespace），插件会立即停止并显示环境配置错误，绝不会关闭沙箱重试。

插件会检查初始网址的协议和主机名。主页面仅允许 HTTP(S)，包括点击跳转和重定向。插件通过 Chrome DevTools 协议（CDP）检查 HTTP(S) 请求及重定向响应中的 `Location` 头，范围包括页面、子资源、跨源 iframe，以及专用 Worker、SharedWorker 和 Service Worker 发出的请求。子资源还可使用 `data:`、`blob:` 和 `about:`。仍可访问回环地址和私有局域网的 HTTP(S) 开发服务器。

插件会拦截 `metadata` 和 `metadata.google.internal`（不区分大小写，也包括末尾带点的形式）、`0.0.0.0/8`、`169.254.0.0/16`、`::`、`fe80::/10`、`fd00:ec2::254`，以及受限 IPv4 地址对应的 IPv4 映射 IPv6 和 NAT64（`64:ff9b::/96`）地址。系统 DNS 结果会短暂缓存。任一地址受限或查询无结果、失败、超时，插件都会拒绝该请求。

受限的 iframe 和子资源请求会被单独拦截。插件阻止 `window.open` 创建新窗口，保留已有框架内的跳转，并关闭新弹窗。插件不会改写响应头或文档的 `head`，也不会绕过 Service Worker。

主页面跳转受阻、截图前的最终网址不安全，或任一响应（包括重定向各跳）的 `remoteIPAddress` 受限时，插件会结束会话，不返回快照。

CDP 的 HTTP 拦截不覆盖 WebSocket（`ws:` 和 `wss:`）、WebRTC 或 UDP 流量。Chromium 报告远端 IP 时，DNS 重绑定可能已导致连接建立。请只打开可信网址。

## 能力、数据访问与局限

- **内置主流前端与原型设计 Skill 包**：随包附带 5 套纯 Markdown 技能（`html-prototype-craft`、Anthropic 官方 Apache-2.0 `frontend-design`、`baseline-ui`、`fixing-accessibility`、`fixing-motion-performance`），可在 **设置 → 插件 → UI 精准标注** 中一键安装或移除，并自动跳过本机已存在的非插件同名技能。
- **偏好设置**：可配置打开原型时的默认模式（交互点击 / 点按标注 / 框选区域）、开关顶层会话的 HTML 原型规范自动引导、一键复制 `AGENTS.md` 规范片段，以及自定义无头浏览器路径。
- **文件读写范围**：仅按你打开的路径读取 `.html`/`.htm` 及其所在目录（含子目录）内的相对样式表与图片（拒绝绝对路径并经 `realpath` 拦截软链越界，单 HTML 上限 64 MB、单个本地资源上限 16 MB、打包总上限 64 MB，并按 1.5 MB 分片经 Paseo RPC 稳定传输）；保存或提交时在 `<原型目录>/.annotations/`（HTML 文件）或 `$PASEO_HOME/paseo-annotator/url-annotations/`（网址，默认根目录为 `~/.paseo`）下写入 `.annotations.json` 与 `.annotations.md` 以便下次打开恢复草稿；仅当你在设置页点击安装技能时，才会将所选纯 Markdown 技能复制到 `~/.agents/skills` 与 `~/.claude/skills`（带插件归属标记，点击移除仅清理本插件创建的目录）。
- **会话数据传输**：仅在你点击提交时，才会将生成的 `<prototype-feedback>` 结构化批注（含文件路径、画板/控件语义、DOM 路径、可见文案摘要、坐标与批注正文）作为消息发往所选会话对应的模型服务商；开启自动规范引导时，会在顶层会话启动时附带一段简短的原型编写约定。
- **局限说明**：HTML 文件默认禁止外部网络请求，请将脚本、字体和样式内嵌到文件中。网址预览通过快照交互，不适合连续拖拽。
