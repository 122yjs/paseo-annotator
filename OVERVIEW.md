**UI Pinpoint** lets you try a UI in Paseo, mark elements with numbered pins or boxes, and send structured feedback to your agent.

This MIT-licensed fork of [badyoung/html-prototype-annotator](https://github.com/badyoung/html-prototype-annotator) v1.0.2 adds interactive HTML previews in Paseo’s native `HtmlFrame`, snapshots of live local and public HTTP(S) URLs, and Korean localization alongside English and Simplified Chinese.

When an agent replies with a `file://` link or workspace path to an `.html` or `.htm` file, the plugin renders an inline card in the chat timeline. You can also open any HTML file from the workspace file tree via **Open with → UI Pinpoint**, from the Command Center, or with `/proto <path>`.

## How it works

On the daemon host, the plugin reads the target `.html` file and inlines relative local `<link rel="stylesheet">` and `<img>` assets from the HTML file's directory (and its subdirectories) so multi-file prototypes render over Paseo's encrypted connection across desktop, web, Relay, Tailscale, and mobile clients.

In the studio you can switch between three modes at any time:

- **Interact**: clicks, tabs, dialogs, inner scroll containers, and vertical swipe gestures pass straight through to the prototype so you can test stateful flows first.
- **Drop pins**: clicking an element drops a numbered pin anchored to its `data-screen` container and records its `data-part` label, short CSS selector, DOM ancestor path, and visible text snippet alongside percentage coordinates. Hold Option/Alt while clicking to trigger underlying buttons without leaving pin mode.
- **Box region**: drag across the canvas to highlight a region and collect the enclosed `data-part` labels.

Press **Send to agent** (or **Approve** when no changes are needed) to save your draft, deliver structured `<prototype-feedback>` (sending only newly added or edited pins on follow-up rounds) into the selected Paseo session, and render a compact collapsible feedback card directly in the chat timeline.

## Setup

Requires Paseo 0.20.0 or later on macOS, Linux, or Windows. No accounts, API keys, or external services are needed.

- **HTML files** run directly in Paseo’s sandboxed `HtmlFrame` on web, desktop, iOS and Android.
- **HTTP(S) URLs** use high-DPI interactive snapshots and DOM hitboxes through a local headless browser. Install Google Chrome, Chromium, Microsoft Edge, Brave, or Playwright's headless shell on the daemon host, or set a custom executable path in **Settings → Plugins → UI Pinpoint**. The plugin never downloads or installs a browser automatically.

## URL snapshots and network access

When you open a URL, the plugin starts a local headless browser subprocess. It loads the page and its resources over **the daemon host’s network**, so `localhost` refers to that host. The browser uses a temporary profile, communicates over `--remote-debugging-pipe` with zero listening ports, and always runs with Chromium's sandbox enabled; if a sandboxed launch fails (for example, as `root` or without unprivileged user namespaces on Linux), it stops and reports a setup error instead of retrying unsandboxed.

The plugin checks the initial scheme and hostname. Main-page navigation must use HTTP(S), including after clicks and redirects. The Chrome DevTools Protocol (CDP) intercepts HTTP(S) requests and redirect `Location` headers for the page, subresources, cross-origin iframes and outbound requests from dedicated, shared and service workers. Subresources can also use `data:`, `blob:` and `about:`. Loopback and private LAN HTTP(S) servers remain accessible.

The plugin rejects `metadata` and `metadata.google.internal` regardless of case or a trailing dot. It blocks `0.0.0.0/8`, `169.254.0.0/16`, `::`, `fe80::/10`, `fd00:ec2::254` and blocked IPv4 addresses encoded as IPv4-mapped IPv6 or NAT64 (`64:ff9b::/96`). System DNS results are cached briefly. Any blocked address, empty answer, lookup failure or timeout stops the request.

Blocked iframe and subresource requests fail individually. The plugin prevents `window.open` from creating popups, allows navigation in existing frames and closes new popup targets. It leaves response headers, the document head and service worker handling intact.

A blocked main navigation, an unsafe final URL just before capture or a blocked `remoteIPAddress` on any response (including a redirect hop) ends the session without returning an image.

WebSocket (`ws:` and `wss:`), WebRTC and UDP traffic fall outside CDP HTTP interception. DNS rebinding can establish a connection before Chromium reports the remote IP. Open only URLs you trust.

## Capabilities, data access, and limits

- **Bundled frontend design skills**: ships five pure-Markdown agent skills (`html-prototype-craft`, Anthropic's Apache-2.0 `frontend-design`, `baseline-ui`, `fixing-accessibility`, and `fixing-motion-performance`) that can be installed or removed with one click in **Settings → Plugins → UI Pinpoint** (without overwriting skills you already installed elsewhere).
- **Settings**: choose the default canvas mode (**Interact**, **Drop pins**, or **Box region**), toggle automatic prototype-authoring guidance for top-level agents, copy an `AGENTS.md` snippet, or configure a custom browser binary path.
- **Filesystem access**: reads only the `.html`/`.htm` file you open plus relative CSS and image files within that HTML file's directory and subdirectories (rejecting absolute paths and resolving symlinks to block escapes outside that directory, up to 64 MB HTML, 16 MB per local asset, and 64 MB bundled total, streamed in 1.5 MB chunks over Paseo RPC). Saving or submitting writes JSON and Markdown drafts under `<prototype-dir>/.annotations/` for HTML files or `$PASEO_HOME/paseo-annotator/url-annotations/` for URLs (`PASEO_HOME` defaults to `~/.paseo`). Clicking **Install** under Bundled frontend design skills copies selected `SKILL.md` folders into `~/.agents/skills` and `~/.claude/skills` with a plugin ownership marker so **Remove** deletes only plugin-installed folders.
- **Agent providers**: when you submit feedback to an agent, the generated `<prototype-feedback>` summary (file path, screen and part labels, DOM path, visible text snippet, pin coordinates, and your notes) is sent as a prompt to that session's configured provider. When automatic agent guidance is enabled in settings, a short formatting note is appended to top-level agent prompts.
- **Limits**: bundle scripts, fonts and styles locally in the HTML file. The default frame policy blocks external network requests. URL interactions use snapshots, so continuous dragging is limited.
