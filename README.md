# UI Pinpoint

[简体中文](./README.zh-CN.md)

**UI Pinpoint** (`paseo-annotator`) is an open-source [Paseo](https://paseo.sh) plugin for reviewing interactive HTML files in Paseo’s native `HtmlFrame` and capturing interactive snapshots of local or public HTTP(S) pages. Pin feedback to the interface and send it to your active agent session. The interface and feedback support English (`en`), Korean (`ko`), and Simplified Chinese (`zh-CN`).

This MIT-licensed fork is based on [badyoung/html-prototype-annotator v1.0.2](https://github.com/badyoung/html-prototype-annotator/tree/v1.0.2) and adds native Paseo `HtmlFrame` previews, live HTTP(S) URL snapshots, and Korean localization.

![UI Pinpoint for Paseo](./assets/hero.png)

## Why UI Pinpoint?

When collaborating with coding agents on new screens, layout revamps, or multi-state dialogs, static screenshots hide interaction bugs while full framework builds slow down iteration. Self-contained `.html` prototypes hit the sweet spot—until you try to preview them across a remote daemon or mobile phone, or explain *"move the second pill button inside the billing drawer 8px up"* in plain text.

UI Pinpoint closes that loop inside Paseo:

1. **Zero-port encrypted transport**: reads `.html`/`.htm` on the daemon host, inlines relative `<link rel="stylesheet">` and `<img>` assets automatically (up to 64 MB bundled total), and streams large prototypes in 1.5 MB chunks—works seamlessly over Desktop, Web, Paseo Relay, Cloudflare Tunnel, Tailscale, iOS, and Android.
2. **Test interactions first, pin second**: opens in **Interact** mode (`pointer-events: none` overlay) so tabs, modals, drawers, inner scroll lists, and vertical swipe feeds work naturally; switch to **Drop pins** or **Box region** anytime (or `Option`/`Alt` + click to trigger buttons while pinning).
3. **Semantic element capture**: extracts `data-screen`, `data-part`, DOM ancestor path, visible text snippet, short CSS selectors, and exact percentage coordinates—keeping pins anchored inside scrollable or dynamically switched screens across both desktop and full-stage (`100vh`) mobile viewports.
4. **One-click `<prototype-feedback>` handoff**: saves JSON and Markdown drafts under `.annotations/` beside HTML files or `$PASEO_HOME/paseo-annotator/url-annotations/` for URLs, deduplicates previously sent pins on follow-up rounds, renders a collapsible feedback card right in the chat timeline, and dispatches structured `<prototype-feedback>` straight into your active Paseo agent session.

## Installation

Install from the public Git repository.

```bash
paseo plugin add git:122yjs/paseo-annotator
```

For local development, run these commands from your checkout.

```bash
paseo plugin install "$PWD"
paseo plugin reload paseo-annotator
```

Requires **Paseo `>= 0.20.0`** on macOS, Linux, or Windows. Zero runtime npm dependencies.

## Usage

- **From chat**: ask your agent to save an interactive HTML prototype (for example `.artifacts/prototypes/checkout.html`) and output a `file://` link `[checkout.html](file:///abs/path/checkout.html)`—click the rendered prototype card in chat.
- **From a URL**: enter a local or public HTTP(S) URL in the prototype studio. The URL must be reachable from the Paseo daemon host.
- **From Workspace Explorer**: right-click or open any `.html` / `.htm` file and choose **Open with → UI Pinpoint**.
- **Slash command / Command Center**: run `/proto path/to/prototype.html` in any agent composer, or open **UI Pinpoint…** from `⌘K` / `Ctrl+K`.

### Recommended `data-screen` & `data-part` Convention for Agents

When **Auto-guide top-level agents** is enabled in **Settings → Plugins → UI Pinpoint** (on by default), top-level sessions automatically learn this lightweight convention—or you can copy the snippet from Settings into your repo's `AGENTS.md`:

```html
<section data-screen="Checkout Drawer">
  <button data-part="Primary Pay CTA">Pay $29.00</button>
</section>
```

Plain HTML files without `data-screen` or `data-part` also work out of the box using `<title>`, ARIA labels, button text, and short CSS selectors.

## Bundled Frontend & Prototype Design Skills

UI Pinpoint bundles five pure-Markdown skills under [`skills/`](./skills) (zero scripts or binaries) so your coding agents craft distinctive, accessible UI prototypes instead of generic AI templates:

| Skill | Focus | License |
| --- | --- | --- |
| `html-prototype-craft` | Zero-port `.html` prototype workflow, live stateful interactions, and `data-screen` / `data-part` semantic instrumentation | MIT |
| `frontend-design` | Anthropic's flagship frontend design lead skill for intentional typography, subject-grounded palettes, and anti-AI-slop craft | Apache-2.0 |
| `baseline-ui` | Opinionated UI polish baseline for spacing, hierarchy, accessible primitives, and layout cleanup | MIT |
| `fixing-accessibility` | WCAG & ARIA audit rules for accessible names, keyboard navigation, focus traps, and form errors | MIT |
| `fixing-motion-performance` | Compositor-first (`transform` / `opacity`) motion rules to prevent layout thrashing and jank | MIT |

Install or remove them in one click from **Settings → Plugins → UI Pinpoint** (existing externally installed skills are automatically preserved), or install via the standard `skills` CLI:

```bash
npx skills add 122yjs/paseo-annotator
```

See [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md) for upstream attributions.

## Security & Privacy Model

- **Sandboxed HTML files**: Paseo’s `HtmlFrame` runs the bundled document on web, desktop, iOS and Android with in-memory storage and no external network access by default.
- **Directory-scoped, symlink-safe asset bundling**: relative CSS and image inlining is restricted to the canonical directory of the HTML file (and its subdirectories), rejecting absolute paths, `..` traversal, and symlink escapes via `realpath`.
- **Sandboxed URL snapshots**: URL snapshots use the daemon host’s network. A local headless browser always runs with its sandbox enabled, uses a temporary profile, and communicates over `--remote-debugging-pipe` without opening a debugging listener; if a sandboxed launch fails, it stops and surfaces a setup error instead of retrying unsandboxed.
- **[URL checks](./server/url-guard.ts)** — The plugin checks the initial scheme and hostname. Main-page navigation must use HTTP(S), including after clicks and redirects. The Chrome DevTools Protocol (CDP) intercepts HTTP(S) requests and redirect `Location` headers for the page, subresources, cross-origin iframes and outbound requests from dedicated, shared and service workers. Subresources can also use `data:`, `blob:` and `about:`. Loopback and private LAN HTTP(S) servers remain accessible.
- **Blocked destinations** — The plugin rejects `metadata` and `metadata.google.internal` regardless of case or a trailing dot. It blocks `0.0.0.0/8`, `169.254.0.0/16`, `::`, `fe80::/10`, `fd00:ec2::254` and blocked IPv4 addresses encoded as IPv4-mapped IPv6 or NAT64 (`64:ff9b::/96`). System DNS results are cached briefly. Any blocked address, empty answer, lookup failure or timeout stops the request.
- **Page behavior** — Blocked iframe and subresource requests fail individually. The plugin prevents `window.open` from creating popups, allows navigation in existing frames and closes new popup targets. It leaves response headers, the document head and service worker handling intact.
- **Snapshot checks** — A blocked main navigation, an unsafe final URL just before capture or a blocked `remoteIPAddress` on any response (including a redirect hop) ends the session without returning an image.
- **Network limits** — WebSocket (`ws:` and `wss:`), WebRTC and UDP traffic fall outside CDP HTTP interception. DNS rebinding can establish a connection before Chromium reports the remote IP. Open only URLs you trust.

## Development

```bash
npm install --ignore-scripts
npm run typecheck
npm test
npm pack --dry-run --ignore-scripts
```

## Contributing & License

Contributions, bug reports, and focused improvements are welcome—please read [CONTRIBUTING.md](./CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md) first.

Released under the [MIT License](./LICENSE).
