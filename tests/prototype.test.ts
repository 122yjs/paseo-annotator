import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
import {
  extractHtmlPrototypeTargets,
  extractSemanticTargetsFromHtml,
  formatAnnotationsMarkdown,
  normalizePrototypeUrl,
  parsePrototypeFeedbackMessage,
  prototypeRenderer,
} from "../shared/annotations";
import {
  getHtmlPrototypeBridge,
  registerHtmlPrototypeBridge,
} from "../shared/bridge";
import { instrumentHtmlForWebAnnotator } from "../shared/html-instrumenter";
import {
  applyPrototypeCreatePrompt,
  applyPrototypeOpenPrompt,
} from "../server/prompt-injection";
import {
  isLocalRelativeAssetRef,
  loadHtmlPrototype,
  readPrototypeHtmlChunk,
  submitPrototypeAnnotations,
} from "../server/prototype-service";
import {
  assembleFullPrototypeHtml,
  getBundledSkillsStatusRpc,
  loadHtmlPrototypeRpc,
  manageBundledSkillsRpc,
  readPrototypeHtmlChunkRpc,
  renderMobilePrototypeRpc,
  submitPrototypeAnnotationsRpc,
  PROTOTYPE_HTML_CHUNK_CHARS,
  type RenderMobilePrototypeOutput,
} from "../shared/rpc";
import {
  buildHeadlessBrowserArgs,
  discoverHeadlessBrowserBinary,
  disposeMobileRenderer,
  formatSandboxedBrowserLaunchError,
  renderMobilePrototypeSnapshot,
  setCustomBrowserExecutablePath,
} from "../server/mobile-renderer";
import * as urlGuard from "../server/url-guard";
import {
  getBundledSkillsStatus,
  manageBundledSkills,
} from "../server/skill-manager";

test("extracts .html and .htm links from markdown while ignoring code blocks and non-html files", () => {
  const md = [
    "Prototype ready: [checkout-v2.html](file:///workspace/app/.artifacts/prototypes/checkout-v2.html)",
    "Reference image: [preview.png](file:///workspace/app/.artifacts/prototypes/preview.png)",
    "Fallback page: `/tmp/mobile-flow.htm`",
    "```html",
    "<a href=\"file:///tmp/ignored.html\">ignored</a>",
    "```",
    "External URL [live page](https://example.com/index.html) is ignored.",
  ].join("\n");

  const targets = extractHtmlPrototypeTargets(md);
  assert.equal(targets.length, 2);
  assert.equal(
    targets[0].cleanPath,
    "/workspace/app/.artifacts/prototypes/checkout-v2.html",
  );
  assert.equal(targets[0].fileName, "checkout-v2.html");
  assert.equal(targets[1].cleanPath, "/tmp/mobile-flow.htm");
});

test("bundles local relative CSS & images, extracts data-screen/data-part, instruments HTML, and submits structured Markdown to agent", async () => {
  const root = mkdtempSync(join(tmpdir(), "html-proto-test-"));
  try {
    const assetsDir = join(root, "assets");
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(assetsDir, "theme.css"), ".hero { color: #0e8a5f; }", "utf8");
    // 1x1 transparent PNG
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    writeFileSync(join(assetsDir, "dot.png"), tinyPng);

    const htmlPath = join(root, "lobby-proto.html");
    writeFileSync(
      htmlPath,
      [
        "<!doctype html><html><head><title>大厅改版原型</title>",
        "<link rel=\"stylesheet\" href=\"./assets/theme.css\" />",
        "</head><body>",
        "<div data-screen=\"首页语音台\">",
        "  <button data-part=\"主录音按钮\">开始说话</button>",
        "  <img src=\"./assets/dot.png\" alt=\"dot\" />",
        "</div>",
        "</body></html>",
      ].join("\n"),
      "utf8",
    );

    const loaded = await loadHtmlPrototype({ rawPath: `file://${htmlPath}` });
    assert.equal(prototypeRenderer(htmlPath, loaded.sourceKind), "html-frame");
    assert.equal(loaded.title, "大厅改版原型");
    assert.deepEqual(loaded.semanticScreens, ["首页语音台"]);
    assert.equal(loaded.semanticParts.includes("主录音按钮"), true);
    assert.match(loaded.bundledHtml, /<style data-inlined-href="\.\/assets\/theme\.css">/);
    assert.match(loaded.bundledHtml, /src="data:image\/png;base64,/);

    const instrumented = instrumentHtmlForWebAnnotator(loaded.bundledHtml, "tok-xyz");
    assert.match(instrumented, /__paseo_proto_annotator_boot__/);
    assert.match(instrumented, /"tok-xyz"/);
    assert.match(instrumented, /mode:\s*"interact"/);
    assert.match(
      instrumented,
      /html\.__paseo-mode-interact \.__paseo-pin-badge[\s\S]*pointer-events:\s*none\s*!important/,
    );

    const sentMessages: Array<{ agentId: string; text: string }> = [];
    const fakePaseo = {
      agents: {
        ref(agentId: string) {
          return {
            async send(text: string) {
              sentMessages.push({ agentId, text });
              return {};
            },
          };
        },
      },
    } as unknown as PaseoApi;

    const submitted = await submitPrototypeAnnotations({
      resolvedPath: loaded.resolvedPath,
      fileName: loaded.fileName,
      agentId: "agent-demo-1",
      pins: [
        {
          id: "p1",
          kind: "pin",
          screen: "首页语音台",
          part: "主录音按钮",
          selector: "button",
          xPct: 48.5,
          yPct: 82.2,
          note: "改成翡翠绿胶囊并拉宽到 100%",
        },
        {
          id: "p2",
          kind: "box",
          screen: "首页语音台",
          part: "底部导航区",
          xPct: 10,
          yPct: 88,
          wPct: 80,
          hPct: 10,
          note: "去掉多余副标题",
        },
      ],
      overallNote: "暗色模式后续单独对。",
      sendToAgent: true,
      locale: "zh-CN",
      paseo: fakePaseo,
    });

    assert.equal(submitted.sentToAgent, true);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].agentId, "agent-demo-1");
    assert.match(submitted.markdown, /#1 \[首页语音台\] 主录音按钮/);
    assert.match(submitted.markdown, /框选 `10.0%, 88.0%` · 尺寸 `80.0% × 10.0%`/);
    assert.equal(existsSync(submitted.savedJsonPath), true);
    assert.equal(existsSync(submitted.savedMarkdownPath), true);

    // Reloading prototype restores saved pins & overallNote
    const reloaded = await loadHtmlPrototype({ rawPath: htmlPath });
    assert.equal(reloaded.savedPins.length, 2);
    assert.equal(reloaded.savedOverallNote, "暗色模式后续单独对。");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("bundles relative CSS/images inside the HTML directory while rejecting parent traversal, absolute paths, and symlink escapes", async () => {
  assert.equal(isLocalRelativeAssetRef("./local.css"), true);
  assert.equal(isLocalRelativeAssetRef("assets/sub.png"), true);
  for (const rejected of [
    "",
    "#anchor",
    "/etc/passwd",
    "\\\\server\\share\\a.css",
    "\\rooted.css",
    "C:\\secret\\a.css",
    "C:/secret/a.css",
    "file:///tmp/a.css",
    "https://example.com/a.css",
    "//cdn.example.com/a.css",
    "./assets/nul-test.css?\0x",
    "./assets/nul-test.png#\0x",
  ]) {
    assert.equal(
      isLocalRelativeAssetRef(rejected),
      false,
      `expected asset ref to be rejected: ${rejected}`,
    );
  }

  const outerSecretDir = mkdtempSync(join(tmpdir(), "html-proto-secret-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "html-proto-ws-"));
  try {
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );

    const parentCss = join(workspaceRoot, "outside.css");
    const parentPng = join(workspaceRoot, "outside.png");
    writeFileSync(parentCss, "body { content: 'PARENT_SECRET_CSS'; }", "utf8");
    writeFileSync(parentPng, tinyPng);

    const secretCss = join(outerSecretDir, "secret.css");
    const secretPng = join(outerSecretDir, "secret.png");
    writeFileSync(secretCss, "body { content: 'SYMLINK_SECRET_CSS'; }", "utf8");
    writeFileSync(secretPng, tinyPng);

    const protoDir = join(workspaceRoot, "proto");
    const subDir = join(protoDir, "assets");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(protoDir, "local.css"), ".same { color: #111; }", "utf8");
    writeFileSync(join(subDir, "sub.css"), ".sub { color: #222; }", "utf8");
    writeFileSync(join(protoDir, "local.png"), tinyPng);
    writeFileSync(join(subDir, "sub.png"), tinyPng);
    writeFileSync(join(subDir, "nul-test.css"), ".nul-should-not-inline { color: red; }", "utf8");
    writeFileSync(join(subDir, "nul-test.png"), tinyPng);

    symlinkSync(secretCss, join(protoDir, "leak-outer.css"));
    symlinkSync(parentCss, join(protoDir, "leak-parent.css"));
    symlinkSync(secretPng, join(protoDir, "leak-outer.png"));

    const htmlPath = join(protoDir, "index.html");
    writeFileSync(
      htmlPath,
      [
        "<!doctype html><html><head>",
        '<link rel="stylesheet" href="./local.css">',
        '<link rel="stylesheet" href="assets/sub.css">',
        '<link rel="stylesheet" href="./assets/nul-test.css?\0x">',
        '<link rel="stylesheet" href="./assets/nul-test.css#\0x">',
        '<link rel="stylesheet" href="../outside.css">',
        `<link rel="stylesheet" href="${parentCss}">`,
        `<link rel="stylesheet" href="file://${parentCss}">`,
        '<link rel="stylesheet" href="./leak-outer.css">',
        '<link rel="stylesheet" href="./leak-parent.css">',
        "</head><body>",
        '<img id="same-img" src="./local.png" />',
        '<img id="sub-img" src="assets/sub.png" />',
        '<img id="nul-query-img" src="./assets/nul-test.png?\0x" />',
        '<img id="nul-hash-img" src="./assets/nul-test.png#\0x" />',
        '<img id="parent-img" src="../outside.png" />',
        `<img id="abs-img" src="${parentPng}" />`,
        `<img id="file-img" src="file://${parentPng}" />`,
        '<img id="sym-img" src="./leak-outer.png" />',
        "</body></html>",
      ].join("\n"),
      "utf8",
    );

    const loaded = await loadHtmlPrototype({ rawPath: htmlPath });

    // Same-dir and subdirectory relative assets are inlined
    assert.match(loaded.bundledHtml, /<style data-inlined-href="\.\/local\.css">/);
    assert.match(loaded.bundledHtml, /<style data-inlined-href="assets\/sub\.css">/);
    assert.match(loaded.bundledHtml, /<img id="same-img" src="data:image\/png;base64,/);
    assert.match(loaded.bundledHtml, /<img id="sub-img" src="data:image\/png;base64,/);

    // Parent traversal, absolute paths, file:// URIs, symlink escapes, and NUL bytes in query/hash are rejected
    assert.equal(loaded.bundledHtml.includes("nul-should-not-inline"), false);
    assert.equal(loaded.bundledHtml.includes("PARENT_SECRET_CSS"), false);
    assert.equal(loaded.bundledHtml.includes("SYMLINK_SECRET_CSS"), false);
    assert.equal(loaded.bundledHtml.includes('<link rel="stylesheet" href="./assets/nul-test.css?\0x">'), true);
    assert.equal(loaded.bundledHtml.includes('<link rel="stylesheet" href="./assets/nul-test.css#\0x">'), true);
    assert.equal(loaded.bundledHtml.includes('<link rel="stylesheet" href="../outside.css">'), true);
    assert.equal(loaded.bundledHtml.includes(`<link rel="stylesheet" href="${parentCss}">`), true);
    assert.equal(loaded.bundledHtml.includes(`<link rel="stylesheet" href="file://${parentCss}">`), true);
    assert.equal(loaded.bundledHtml.includes('<link rel="stylesheet" href="./leak-outer.css">'), true);
    assert.equal(loaded.bundledHtml.includes('<link rel="stylesheet" href="./leak-parent.css">'), true);
    assert.equal(loaded.bundledHtml.includes('<img id="nul-query-img" src="./assets/nul-test.png?\0x" />'), true);
    assert.equal(loaded.bundledHtml.includes('<img id="nul-hash-img" src="./assets/nul-test.png#\0x" />'), true);
    assert.equal(loaded.bundledHtml.includes('<img id="parent-img" src="../outside.png" />'), true);
    assert.equal(loaded.bundledHtml.includes(`<img id="abs-img" src="${parentPng}" />`), true);
    assert.equal(loaded.bundledHtml.includes(`<img id="file-img" src="file://${parentPng}" />`), true);
    assert.equal(loaded.bundledHtml.includes('<img id="sym-img" src="./leak-outer.png" />'), true);
  } finally {
    rmSync(outerSecretDir, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  }
});

test("keeps Chromium sandboxed in launch args and fails with a setup error without retrying unsandboxed", async () => {
  const args = buildHeadlessBrowserArgs("/tmp/paseo-profile");
  assert.equal(args.includes("--no-sandbox"), false);
  assert.equal(args.includes("--disable-setuid-sandbox"), false);
  assert.equal(
    args.some((arg) => /no-sandbox|disable-setuid-sandbox/i.test(arg)),
    false,
  );
  assert.equal(args.includes("--headless"), true);
  assert.equal(args.includes("--remote-debugging-pipe"), true);
  assert.equal(args.includes("--user-data-dir=/tmp/paseo-profile"), true);
  assert.equal(args.includes("about:blank"), true);

  const formatted = formatSandboxedBrowserLaunchError(
    "/usr/bin/chromium",
    new Error("Headless browser exited (code 1)"),
  );
  assert.match(formatted.message, /sandboxed mode/i);
  assert.match(formatted.message, /will not retry/i);
  assert.match(formatted.message, /Settings/);

  const root = mkdtempSync(join(tmpdir(), "html-proto-sandbox-"));
  try {
    disposeMobileRenderer();
    if (process.platform !== "win32") {
      const logPath = join(root, "launch.log");
      const fakeBin = join(root, "fake-chromium.sh");
      writeFileSync(
        fakeBin,
        `#!/bin/sh\nprintf 'RUN:%s\\n' "$*" >> "${logPath}"\nexit 1\n`,
        "utf8",
      );
      chmodSync(fakeBin, 0o755);
      setCustomBrowserExecutablePath(fakeBin);

      await assert.rejects(
        () =>
          renderMobilePrototypeSnapshot({
            resolvedPath: "http://127.0.0.1:1/",
            sourceKind: "url",
            viewportWidth: 390,
            cleanChrome: false,
            resetSession: true,
          }),
        /sandboxed mode/i,
      );

      const lines = readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      assert.equal(lines.length, 1, "failed launch must not retry");
      assert.equal(lines[0].includes("--no-sandbox"), false);
      assert.equal(lines[0].includes("--disable-setuid-sandbox"), false);
    } else {
      setCustomBrowserExecutablePath(process.execPath);
      await assert.rejects(
        () =>
          renderMobilePrototypeSnapshot({
            resolvedPath: "http://127.0.0.1:1/",
            sourceKind: "url",
            viewportWidth: 390,
            cleanChrome: false,
            resetSession: true,
          }),
        /sandboxed mode/i,
      );
    }
  } finally {
    setCustomBrowserExecutablePath("");
    disposeMobileRenderer();
    rmSync(root, { recursive: true, force: true });
  }
});

test("extracts multi-screen and fallback button/heading semantics cleanly", () => {
  const html = [
    "<!doctype html><html><head><title>Billing Flow</title></head><body>",
    "<section data-screen=\"Plan Picker\"><button data-part=\"Upgrade CTA\">Start Pro</button></section>",
    "<section data-screen=\"Checkout Modal\"><h2>Payment Details</h2><button>Confirm Order</button></section>",
    "</body></html>",
  ].join("\n");
  const sem = extractSemanticTargetsFromHtml(html);
  assert.deepEqual(sem.screens, ["Plan Picker", "Checkout Modal"]);
  assert.equal(sem.parts.includes("Upgrade CTA"), true);
  assert.equal(sem.parts.includes("Confirm Order"), true);
});

test("publishes all RPCs under the paseo-annotator manifest ID", () => {
  const manifest = JSON.parse(readFileSync("paseo-plugin.json", "utf8"));
  assert.equal(manifest.id, "paseo-annotator");
  for (const rpc of [
    loadHtmlPrototypeRpc,
    readPrototypeHtmlChunkRpc,
    renderMobilePrototypeRpc,
    submitPrototypeAnnotationsRpc,
    getBundledSkillsStatusRpc,
    manageBundledSkillsRpc,
  ]) {
    assert.equal(rpc.name.split(".")[0], manifest.id);
  }
});

test("registers cross-plugin bridge and injects prompt only into top-level controllers", () => {
  assert.equal(getHtmlPrototypeBridge(), null);
  let lastReq: unknown = null;
  const unregister = registerHtmlPrototypeBridge({
    open(req) {
      lastReq = req;
    },
  });
  getHtmlPrototypeBridge()?.open({ path: "/tmp/a.html", agentId: "ag-1" });
  assert.deepEqual(lastReq, { path: "/tmp/a.html", agentId: "ag-1" });
  unregister();
  assert.equal(getHtmlPrototypeBridge(), null);

  const subOpen = applyPrototypeOpenPrompt(
    { labels: { "paseo.parent-agent-id": "parent-1" }, env: {} as Record<string, string> },
    "/tmp/proto-prompt.txt",
  );
  assert.equal(subOpen.env.PASEO_APPEND_PROMPT_FILES, undefined);

  const topOpen = applyPrototypeOpenPrompt(
    { labels: {}, env: { PASEO_APPEND_PROMPT_FILES: "/tmp/a.txt" } },
    "/tmp/proto-prompt.txt",
  );
  assert.equal(topOpen.env.PASEO_APPEND_PROMPT_FILES, "/tmp/a.txt:/tmp/proto-prompt.txt");

  const subCreate = applyPrototypeCreatePrompt({
    config: { title: "[feat] worker", systemPrompt: "base" },
    env: { HPA_IS_TOP_LEVEL: "0" },
  });
  assert.equal(subCreate.config.systemPrompt, "base");

  const topCreate = applyPrototypeCreatePrompt({
    config: { systemPrompt: "base" },
    env: { HPA_IS_TOP_LEVEL: "1" },
  });
  assert.ok(topCreate.config.systemPrompt.startsWith(
    "base\n\n# HTML Prototype Preview and Pin Annotation Guidelines\n",
  ));
  assert.doesNotMatch(topCreate.config.systemPrompt, /\p{Script=Han}/u);

  const injectedPrompt = topCreate.config.systemPrompt;
  assert.equal(applyPrototypeCreatePrompt(topCreate).config.systemPrompt, injectedPrompt);

  const legacyPrompt = "base\n\n# HTML 交互原型预览与图钉标注规范\nExisting instructions";
  const legacyCreate = applyPrototypeCreatePrompt({
    config: { systemPrompt: legacyPrompt },
    env: { HPA_IS_TOP_LEVEL: "1" },
  });
  assert.equal(legacyCreate.config.systemPrompt, legacyPrompt);

  const approvedEn = formatAnnotationsMarkdown({
    fileName: "demo.html",
    resolvedPath: "/tmp/demo.html",
    pins: [],
    approvedAsIs: true,
  });
  assert.match(approvedEn, /HTML Prototype Approved/);

  const approvedZh = formatAnnotationsMarkdown({
    fileName: "demo.html",
    resolvedPath: "/tmp/demo.html",
    pins: [],
    approvedAsIs: true,
    locale: "zh-CN",
  });
  assert.match(approvedZh, /HTML 原型确认通过/);
});

test("renders mobile Retina snapshot + exact DOM hitBoxes over zero-port CDP pipe and dispatches interactive clicks", async (t) => {
  if (!discoverHeadlessBrowserBinary()) {
    t.skip("No local headless browser installed");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "html-proto-mobile-"));
  try {
    const htmlPath = join(root, "mobile-tap.html");
    writeFileSync(
      htmlPath,
      [
        "<!doctype html><html><head><meta charset=\"utf-8\">",
        "<style>body{margin:0;padding:20px;font-family:sans-serif;} #btn{width:200px;height:60px;background:#0e8a5f;color:#fff;} #sheet{display:none;height:120px;background:#ffe;} #sheet.open{display:block;}</style>",
        "</head><body>",
        "<div data-screen=\"移动端测试页\">",
        "  <button id=\"btn\" data-part=\"主操作按钮\" onclick=\"document.getElementById('sheet').classList.add('open')\"><svg width=\"24\" height=\"24\"><path d=\"M0 0h24v24H0z\"/></svg><span>打开底部面板</span></button>",
        "  <div id=\"sheet\" data-part=\"弹出的底部面板\">面板已展开</div>",
        "</div>",
        "</body></html>",
      ].join("\n"),
      "utf8",
    );

    const snap1 = await renderMobilePrototypeSnapshot({
      resolvedPath: htmlPath,
      viewportWidth: 414,
      cleanChrome: true,
      resetSession: true,
    });
    assert.match(snap1.imageDataUri, /^data:image\/jpeg;base64,/);
    assert.ok(snap1.imageDataUri.length > 1000);
    const btnHit = snap1.hitBoxes.find((b) => b.part === "主操作按钮");
    assert.ok(btnHit, "should extract data-part hitBox for button");
    assert.equal(
      snap1.hitBoxes.some((b) => b.part === "弹出的底部面板"),
      false,
    );

    // Simulate user tapping the button in 'interact' mode on iOS!
    const clickX = btnHit.xPct + btnHit.wPct / 2;
    const clickY = btnHit.yPct + btnHit.hPct / 2;
    const snap2 = await renderMobilePrototypeSnapshot({
      resolvedPath: htmlPath,
      viewportWidth: 414,
      cleanChrome: true,
      clickXPct: clickX,
      clickYPct: clickY,
    });
    assert.equal(
      snap2.hitBoxes.some((b) => b.part === "弹出的底部面板"),
      true,
      "clicking button in interact mode must open hidden sheet and update hitBoxes",
    );
  } finally {
    disposeMobileRenderer();
    rmSync(root, { recursive: true, force: true });
  }
});

test("re-renders without relayouting a 100vh app when the viewport is unchanged and keeps snapshots compact", async (t) => {
  if (!discoverHeadlessBrowserBinary()) {
    t.skip("No local headless browser installed");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "html-proto-latency-"));
  try {
    const htmlPath = join(root, "resize-counter.html");
    writeFileSync(
      htmlPath,
      [
        "<!doctype html><html><head><meta charset=\"utf-8\">",
        "<style>html,body{margin:0;height:100%;} .app{height:100vh;display:flex;flex-direction:column;justify-content:center;align-items:center;gap:12px;font-family:sans-serif;} button{width:180px;height:48px;}</style>",
        "</head><body><div class=\"app\" data-screen=\"Counter\">",
        "<button id=\"tap\" data-part=\"Tap target\" onclick=\"window.__taps=(window.__taps||0)+1;document.getElementById('taps').textContent='taps:'+window.__taps\">Tap</button>",
        "<p id=\"taps\" data-part=\"Tap counter\">taps:0</p>",
        "<p id=\"resizes\" data-part=\"Resize counter\">resizes:0</p>",
        "</div><script>window.__resizes=0;window.addEventListener('resize',function(){window.__resizes++;document.getElementById('resizes').textContent='resizes:'+window.__resizes;});</script>",
        "</body></html>",
      ].join(""),
      "utf8",
    );

    const findText = (
      shot: { hitBoxes: Array<{ part: string; textSnippet?: string }> },
      prefix: string,
    ) =>
      shot.hitBoxes
        .map((b) => b.textSnippet || b.part)
        .find((text) => text.startsWith(prefix)) ?? "";

    const first = await renderMobilePrototypeSnapshot({
      resolvedPath: htmlPath,
      viewportWidth: 390,
      viewportHeight: 700,
      cleanChrome: false,
      resetSession: true,
    });
    const resizesAfterLoad = findText(first, "resizes:");
    assert.match(resizesAfterLoad, /^resizes:\d+$/);

    const tapBox = first.hitBoxes.find((b) => b.part === "Tap target");
    assert.ok(tapBox, "expected tap target hitbox");
    if (!tapBox) throw new Error("expected tap target hitbox");

    let latest = first;
    for (let i = 0; i < 3; i++) {
      latest = await renderMobilePrototypeSnapshot({
        resolvedPath: htmlPath,
        viewportWidth: 390,
        viewportHeight: 700,
        cleanChrome: false,
        clickXPct: tapBox.xPct + tapBox.wPct / 2,
        clickYPct: tapBox.yPct + tapBox.hPct / 2,
      });
    }
    assert.equal(findText(latest, "taps:"), "taps:3");
    assert.equal(
      findText(latest, "resizes:"),
      resizesAfterLoad,
      "taps on an unchanged viewport must not trigger extra resize/relayout",
    );

    // 390 CSS px wide at <=1.5x DPR, JPEG q72: a simple screen must stay small.
    const jpegBytes = Buffer.from(latest.imageDataUri.split(",")[1] ?? "", "base64");
    assert.ok(jpegBytes.length > 1000);
    assert.ok(
      jpegBytes.length < 60_000,
      `snapshot should be compact, got ${jpegBytes.length} bytes`,
    );
  } finally {
    disposeMobileRenderer();
    rmSync(root, { recursive: true, force: true });
  }
});

test("re-runs top-level const scripts when a viewport resize reloads the prototype", async (t) => {
  if (!discoverHeadlessBrowserBinary()) {
    t.skip("No local headless browser installed");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "html-proto-resize-"));
  try {
    const htmlPath = join(root, "script-built.html");
    writeFileSync(
      htmlPath,
      "<!doctype html><html><head><meta charset=\"utf-8\"></head><body><div id=\"app\" data-screen=\"App\"></div>" +
        "<script>const app=document.getElementById('app');app.innerHTML='<button data-part=\"Built by script\">Go</button>';</script>" +
        "</body></html>",
      "utf8",
    );
    const hasBuiltButton = (shot: { hitBoxes: Array<{ part: string }> }) =>
      shot.hitBoxes.some((b) => b.part === "Built by script");

    const first = await renderMobilePrototypeSnapshot({
      resolvedPath: htmlPath,
      viewportWidth: 390,
      viewportHeight: 700,
      cleanChrome: false,
      resetSession: true,
    });
    assert.ok(hasBuiltButton(first));

    const resized = await renderMobilePrototypeSnapshot({
      resolvedPath: htmlPath,
      viewportWidth: 700,
      viewportHeight: 700,
      cleanChrome: false,
    });
    assert.ok(
      hasBuiltButton(resized),
      "a resize reload must run the prototype's scripts in a fresh JS realm",
    );
  } finally {
    disposeMobileRenderer();
    rmSync(root, { recursive: true, force: true });
  }
});

test("captures the settled frame when a tap starts a delayed entrance animation", async (t) => {
  if (!discoverHeadlessBrowserBinary()) {
    t.skip("No local headless browser installed");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "html-proto-anim-"));
  try {
    const htmlPath = join(root, "entrance.html");
    writeFileSync(
      htmlPath,
      "<!doctype html><html><head><meta charset=\"utf-8\"><style>" +
        "@keyframes spin{to{transform:rotate(360deg)}}@keyframes enter{from{opacity:0}}" +
        ".spinner{width:20px;height:20px;animation:spin 1s linear infinite}" +
        ".toast{animation:enter .4s 2s backwards}" +
        "</style></head><body><div class=\"spinner\" data-part=\"Spinner\"></div>" +
        "<button data-part=\"Show toast\" onclick=\"document.body.insertAdjacentHTML('beforeend','<p class=toast data-part=Toast>Saved</p>')\">Show</button>" +
        "</body></html>",
      "utf8",
    );
    const base = {
      resolvedPath: htmlPath,
      viewportWidth: 390,
      viewportHeight: 700,
      cleanChrome: false,
    };
    const first = await renderMobilePrototypeSnapshot({ ...base, resetSession: true });
    const btn = first.hitBoxes.find((b) => b.part === "Show toast");
    assert.ok(btn, "expected button hitbox");
    if (!btn) throw new Error("expected button hitbox");

    // The infinite spinner comes first in document order, so finishing must
    // not abort on it before reaching the toast.
    const tapped = await renderMobilePrototypeSnapshot({
      ...base,
      clickXPct: btn.xPct + btn.wPct / 2,
      clickYPct: btn.yPct + btn.hPct / 2,
    });
    assert.ok(
      tapped.hitBoxes.some((b) => b.part === "Toast"),
      "a tap-triggered entrance animation must be captured finished, not still at opacity 0",
    );
  } finally {
    disposeMobileRenderer();
    rmSync(root, { recursive: true, force: true });
  }
});

test("pins elements despite pointerup re-renders under HtmlFrame sandbox, CSP and in-memory storage", async (t) => {
  if (!discoverHeadlessBrowserBinary()) {
    t.skip("No local headless browser installed");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "html-proto-iframe-"));
  try {
    const innerProto = instrumentHtmlForWebAnnotator(
      [
        "<!doctype html><html><head><meta charset=\"utf-8\">",
        "<style>body{margin:0;padding:10px;} .phone{width:360px;height:420px;overflow:hidden;position:relative;background:#111;color:#fff;}</style>",
        "</head><body>",
        "<div id=\"phone\" class=\"phone\" data-screen=\"语音台·深色·idle\">",
        "  <button id=\"pad\" data-part=\"pending\" style=\"width:240px;height:90px;margin:20px;\">按住说话</button>",
        "</div>",
        "<script>",
        "const phone = document.getElementById('phone');",
        "document.getElementById('pad').dataset.part = localStorage.getItem('part') + sessionStorage.getItem('suffix');",
        "phone.addEventListener('pointerup', () => {",
        "  phone.dataset.screen = '语音台·浅色·free';",
        "  phone.innerHTML = '<button id=\"pad\" data-part=\"主语音按住区\" style=\"width:240px;height:90px;margin:20px;\">重绘后按住区</button>';",
        "});",
        "</script>",
        "</body></html>",
      ].join("\n"),
      "tok-iframe-e2e",
    );

    // HtmlFrame installs its CSP and storage before running the supplied HTML.
    const escapedSrcDoc = innerProto
      .replace("<head>", `<head>
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
        <script>
          Object.defineProperty(window, "localStorage", { value: { getItem: () => "主语音" }, configurable: true });
          Object.defineProperty(window, "sessionStorage", { value: { getItem: () => "按住区" }, configurable: true });
        </script>`)
      .replace(/&/g, "&amp;")
      .replace(/"/g, "&quot;");

    const hostPath = join(root, "host-shell.html");
    writeFileSync(
      hostPath,
      [
        "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">",
        "<style>body{margin:0;font-family:sans-serif;} #bar{height:50px;display:flex;gap:10px;align-items:center;padding:0 10px;} iframe{width:400px;height:460px;border:0;display:block;}</style>",
        "</head><body>",
        "<div data-screen=\"宿主外壳\">",
        "  <div id=\"bar\">",
        "    <button id=\"switchPin\" data-part=\"切换点按标注\">点按标注</button>",
        "    <div id=\"pinReceipt\" data-part=\"未收到图钉\">pins:0</div>",
        "  </div>",
        `  <iframe id="frame" sandbox="allow-scripts" srcdoc="${escapedSrcDoc}"></iframe>`,
        "</div>",
        "<script>",
        "const pins = [];",
        "const frame = document.getElementById('frame');",
        "const receipt = document.getElementById('pinReceipt');",
        "let mode = 'interact';",
        "function sync() {",
        "  const contentWin = frame.contentWindow;",
        "  if (contentWin && typeof contentWin.postMessage === 'function') {",
        "    contentWin.postMessage({ source: 'paseo-proto-host', token: 'tok-iframe-e2e', type: 'sync-state', mode, cleanChrome: true, pins, activePinId: pins[pins.length - 1]?.id || null }, '*');",
        "  }",
        "}",
        "document.getElementById('switchPin').addEventListener('click', () => { mode = 'pin'; sync(); });",
        "frame.addEventListener('load', sync);",
        "window.addEventListener('message', (ev) => {",
        "  const d = ev.data;",
        "  if (!d || d.source !== 'paseo-proto-frame' || d.token !== 'tok-iframe-e2e') return;",
        "  if (d.type === 'ready') sync();",
        "  if (d.type === 'add-pin') {",
        "    pins.push(Object.assign({ id: 'pin-1', note: '' }, d.draft));",
        "    receipt.setAttribute('data-part', '收到图钉:' + d.draft.part);",
        "    receipt.textContent = 'pins:' + pins.length;",
        "    sync();",
        "  }",
        "});",
        "</script>",
        "</body></html>",
      ].join("\n"),
      "utf8",
    );

    const s1 = await renderMobilePrototypeSnapshot({
      resolvedPath: hostPath,
      viewportWidth: 414,
      cleanChrome: false,
      resetSession: true,
    });
    const switchBtn = s1.hitBoxes.find((b) => b.part === "切换点按标注");
    assert.ok(switchBtn, "host switch button should exist");
    await new Promise((r) => setTimeout(r, 120));

    // 1. Click '切换点按标注' in host bar -> calls contentWin.postMessage({ mode: 'pin' })
    await renderMobilePrototypeSnapshot({
      resolvedPath: hostPath,
      viewportWidth: 414,
      cleanChrome: false,
      clickXPct: switchBtn.xPct + switchBtn.wPct / 2,
      clickYPct: switchBtn.yPct + switchBtn.hPct / 2,
    });
    await new Promise((r) => setTimeout(r, 120));

    // 2. Click inside the sandboxed iframe over #pad (around x=120px/414=29%, y=115px/510=22.5%)
    const s3 = await renderMobilePrototypeSnapshot({
      resolvedPath: hostPath,
      viewportWidth: 414,
      cleanChrome: false,
      clickXPct: 29,
      clickYPct: 22.5,
    });

    assert.equal(
      s3.hitBoxes.some((b) => b.part === "收到图钉:主语音按住区"),
      true,
      "switching to pin mode and clicking inside sandboxed iframe must emit add-pin with exact data-part without getting swallowed by pointerup innerHTML re-render",
    );
  } finally {
    disposeMobileRenderer();
    rmSync(root, { recursive: true, force: true });
  }
});

test("installs and removes bundled frontend design skills while preserving pre-existing external skills", async () => {
  const root = mkdtempSync(join(tmpdir(), "html-proto-skills-"));
  try {
    const agentsSkills = join(root, ".agents", "skills");
    const claudeSkills = join(root, ".claude", "skills");
    const targetRoots = [agentsSkills, claudeSkills];

    // Pre-create an externally installed frontend-design skill in ~/.claude/skills
    mkdirSync(join(claudeSkills, "frontend-design"), { recursive: true });
    writeFileSync(
      join(claudeSkills, "frontend-design", "SKILL.md"),
      "external custom skill",
      "utf8",
    );

    const initial = await getBundledSkillsStatus({ targetRoots });
    assert.equal(initial.skills.length, 5);
    assert.equal(
      initial.skills.find((s) => s.id === "frontend-design")?.state,
      "external",
    );
    assert.equal(
      initial.skills.find((s) => s.id === "html-prototype-craft")?.state,
      "missing",
    );

    const afterInstall = await manageBundledSkills({
      action: "install",
      targetRoots,
    });
    assert.equal(
      afterInstall.skills.every((s) => s.state === "plugin-managed"),
      true,
    );
    // External folder in claudeSkills must NOT have been overwritten!
    assert.equal(
      existsSync(
        join(
          claudeSkills,
          "frontend-design",
          ".paseo-annotator-skill.json",
        ),
      ),
      false,
    );
    // Missing folder in agentsSkills WAS installed by plugin
    assert.equal(
      existsSync(join(agentsSkills, "html-prototype-craft", "SKILL.md")),
      true,
    );

    const afterRemove = await manageBundledSkills({
      action: "remove",
      targetRoots,
    });
    // External skill remains intact; plugin-managed ones are cleanly removed!
    assert.equal(
      afterRemove.skills.find((s) => s.id === "frontend-design")?.state,
      "external",
    );
    assert.equal(
      afterRemove.skills.find((s) => s.id === "html-prototype-craft")?.state,
      "missing",
    );
    assert.equal(
      existsSync(join(claudeSkills, "frontend-design", "SKILL.md")),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("renders 100vh mobile app shell at full stage height, filters hidden data-screens, and scrolls inner overflow containers", async (t) => {
  if (!discoverHeadlessBrowserBinary()) {
    t.skip("No local headless browser installed");
    return;
  }
  const root = mkdtempSync(join(tmpdir(), "html-proto-100vh-"));
  try {
    const htmlPath = join(root, "app-shell.html");
    writeFileSync(
      htmlPath,
      [
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>短剧原型 v15</title>",
        "<style>",
        "body{margin:0;overflow:hidden;font-family:sans-serif;}",
        ".shell{width:100vw;height:100vh;display:flex;flex-direction:column;}",
        ".hidden{display:none!important;}",
        "#feed{flex:1;overflow-y:auto;}",
        ".hero{height:460px;background:#223;}",
        ".grid-card{height:380px;background:#345;color:#fff;}",
        ".tabbar{height:58px;background:#111;color:#fff;}",
        "</style></head><body>",
        "<div class=\"shell\">",
        "  <div class=\"hidden\" data-screen=\"竖屏播放页\"><button data-part=\"播放页按钮\">播放</button></div>",
        "  <div id=\"feed\" data-screen=\"App首页 · 双列推荐\">",
        "    <div class=\"hero\" data-part=\"首焦大图\">Banner</div>",
        "    <div class=\"grid-card\" data-part=\"首屏剧集卡\">Card 1</div>",
        "    <div class=\"grid-card\" data-part=\"折叠区剧集卡\">Card 2</div>",
        "  </div>",
        "  <div class=\"tabbar\" data-part=\"底部导航栏\">Tabs</div>",
        "</div>",
        "</body></html>",
      ].join("\n"),
      "utf8",
    );

    const initial = await renderMobilePrototypeSnapshot({
      resolvedPath: htmlPath,
      viewportWidth: 393,
      viewportHeight: 760,
      cleanChrome: true,
      resetSession: true,
    });

    assert.equal(initial.docWidth, 393);
    assert.equal(initial.docHeight, 760);
    assert.deepEqual(initial.activeScreens, ["App首页 · 双列推荐"]);
    assert.equal(initial.pageTitle, "短剧原型 v15");
    assert.equal(
      initial.hitBoxes.some((b) => b.part === "首屏剧集卡"),
      true,
      "760px mobile stage must expose first-row grid card below 460px hero without crushing",
    );

    const beforeCard2 = initial.hitBoxes.find((b) => b.part === "折叠区剧集卡");
    const scrolled = await renderMobilePrototypeSnapshot({
      resolvedPath: htmlPath,
      viewportWidth: 393,
      viewportHeight: 760,
      cleanChrome: true,
      scrollDeltaY: 320,
      scrollXPct: 50,
      scrollYPct: 50,
    });
    const afterCard2 = scrolled.hitBoxes.find((b) => b.part === "折叠区剧集卡");
    assert.ok(afterCard2, "second-row card should be visible in hitBoxes after inner scroll");
    if (beforeCard2) {
      assert.ok(
        afterCard2.yPct < beforeCard2.yPct - 15,
        "inner #feed scrollTop must shift card upward",
      );
    }
  } finally {
    disposeMobileRenderer();
    rmSync(root, { recursive: true, force: true });
  }
});

test("formats structured <prototype-feedback> with DOM path, parses both new and legacy user_messages, and sends only unsent pins on follow-up rounds", async () => {
  assert.equal(parsePrototypeFeedbackMessage("普通聊天消息，不要误伤"), null);

  const structuredMd = formatAnnotationsMarkdown({
    fileName: "player-v15.html",
    resolvedPath: "/workspace/.artifacts/prototypes/player-v15.html",
    pins: [
      {
        id: "p1",
        kind: "box",
        screen: "App首页 · 3:4标准海报框",
        part: "海报卡：闪婚后傅总",
        selector: "article.drama-card",
        domPath: "main#appRoot > div#homeVideoGrid > article.drama-card:nth-of-type(2)",
        textSnippet: "3:4 无裁切 312.8w 全 92 集",
        xPct: 49.5,
        yPct: 56.2,
        wPct: 48.2,
        hPct: 28.2,
        note: "列表封面也要支持 WebP 动图",
      },
    ],
    overallNote: "底部跑马灯单条不滚动。",
    locale: "zh-CN",
  });

  assert.match(structuredMd, /<prototype-feedback version="1" status="changes_requested"/);
  assert.match(structuredMd, /DOM 路径：`main#appRoot > div#homeVideoGrid > article\.drama-card:nth-of-type\(2\)`/);
  assert.match(structuredMd, /元素文本：「3:4 无裁切 312\.8w 全 92 集」/);

  const parsedNew = parsePrototypeFeedbackMessage(structuredMd);
  assert.ok(parsedNew);
  assert.equal(parsedNew.status, "changes_requested");
  assert.equal(parsedNew.fileName, "player-v15.html");
  assert.equal(parsedNew.prototypePath, "/workspace/.artifacts/prototypes/player-v15.html");
  assert.equal(parsedNew.items.length, 1);
  assert.equal(parsedNew.items[0].screen, "App首页 · 3:4标准海报框");
  assert.equal(parsedNew.items[0].part, "海报卡：闪婚后傅总");
  assert.equal(parsedNew.items[0].selector, "article.drama-card");
  assert.equal(
    parsedNew.items[0].domPath,
    "main#appRoot > div#homeVideoGrid > article.drama-card:nth-of-type(2)",
  );
  assert.equal(parsedNew.items[0].note, "列表封面也要支持 WebP 动图");
  assert.equal(parsedNew.overallNote, "底部跑马灯单条不滚动。");

  // Legacy plain-markdown feedback already in chat timelines must also parse cleanly
  const legacyRaw = [
    "### 📌 HTML 原型视觉批注反馈：`qingning-direct-player-v15.html`",
    "- 原型文件：`/Users/danz/work/huangguo/.artifacts/prototypes/qingning-direct-player-v15.html`",
    "- 标注数量：共 **2** 处",
    "",
    "1. **#1 [竖屏播放页] 全屏视频手势画布**（点按 `60.8%, 37.9%` · `div#videoStage`）",
    "   > 如果上滑到下一集，那短剧频道上下切剧怎么办",
    "2. **#2 底部导航区**（框选 `10.0%, 88.0%` · 尺寸 `80.0% × 10.0%`）",
    "   > 去掉多余副标题",
  ].join("\n");

  const parsedLegacy = parsePrototypeFeedbackMessage(legacyRaw);
  assert.ok(parsedLegacy);
  assert.equal(parsedLegacy.fileName, "qingning-direct-player-v15.html");
  assert.equal(parsedLegacy.items.length, 2);
  assert.equal(parsedLegacy.items[0].screen, "竖屏播放页");
  assert.equal(parsedLegacy.items[0].selector, "div#videoStage");
  assert.equal(parsedLegacy.items[1].selector, undefined);
  assert.equal(parsedLegacy.items[1].kind, "box");

  // Paseo's client transformTimelineItem rejects any object property whose value is `undefined`
  const isStrictPaseoJsonCompatible = (val: unknown): boolean => {
    if (val === null || typeof val === "string" || typeof val === "boolean") return true;
    if (typeof val === "number") return Number.isFinite(val);
    if (typeof val !== "object") return false;
    return (Array.isArray(val) ? val : Object.values(val)).every(isStrictPaseoJsonCompatible);
  };
  assert.equal(isStrictPaseoJsonCompatible({ feedback: parsedNew }), true);
  assert.equal(isStrictPaseoJsonCompatible({ feedback: parsedLegacy }), true);

  // Incremental delivery test: round 2 only sends newly added/edited unsent pins
  const root = mkdtempSync(join(tmpdir(), "html-proto-inc-"));
  try {
    const htmlPath = join(root, "iter.html");
    writeFileSync(htmlPath, "<!doctype html><html><body><button>OK</button></body></html>", "utf8");
    const sentPayloads: string[] = [];
    const fakePaseo = {
      agents: {
        ref() {
          return {
            async send(text: string) {
              sentPayloads.push(text);
              return {};
            },
          };
        },
      },
    } as unknown as PaseoApi;

    const round1 = await submitPrototypeAnnotations({
      resolvedPath: htmlPath,
      fileName: "iter.html",
      agentId: "agent-1",
      pins: [
        { id: "a", kind: "pin", screen: "首页", part: "按钮A", xPct: 20, yPct: 30, note: "第一轮意见" },
      ],
      sendToAgent: true,
      locale: "zh-CN",
      paseo: fakePaseo,
    });
    assert.equal(round1.sentCount, 1);
    assert.ok(round1.updatedPins?.[0]?.sentAt);

    const round2 = await submitPrototypeAnnotations({
      resolvedPath: htmlPath,
      fileName: "iter.html",
      agentId: "agent-1",
      pins: [
        ...(round1.updatedPins ?? []),
        { id: "b", kind: "pin", screen: "首页", part: "按钮B", xPct: 60, yPct: 50, note: "第二轮新增意见" },
      ],
      sendToAgent: true,
      locale: "zh-CN",
      paseo: fakePaseo,
    });
    assert.equal(round2.sentCount, 1);
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[1].includes("第一轮意见"), false);
    assert.equal(sentPayloads[1].includes("第二轮新增意见"), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("streams 9.5 MB Base64-heavy HTML prototypes in Relay-safe chunks and skips HTML transfer with omitHtml", async () => {
  const root = mkdtempSync(join(tmpdir(), "html-proto-9mb-"));
  try {
    const htmlPath = join(root, "animated-webp-9mb.html");
    const fakeBase64Payload = "A".repeat(9_600_000);
    const bigHtml = [
      "<!doctype html><html><head><title>9.5MB 动态WebP海报原型</title></head><body>",
      "<div data-screen=\"App首页\">",
      `  <img data-part="动态海报卡" src="data:image/webp;base64,${fakeBase64Payload}" />`,
      "</div>",
      "</body></html>",
    ].join("\n");
    writeFileSync(htmlPath, bigHtml, "utf8");

    // 1. Mobile metadata-only load transfers 0 chars of bundledHtml
    const mobileMeta = await loadHtmlPrototype({
      rawPath: htmlPath,
      omitHtml: true,
    });
    assert.equal(mobileMeta.bundledHtml, "");
    assert.equal(mobileMeta.htmlComplete, false);
    assert.equal(mobileMeta.totalHtmlChars, bigHtml.length);
    assert.deepEqual(mobileMeta.semanticScreens, ["App首页"]);

    // 2. Web chunked load keeps every RPC slice <= 1.5M chars and reassembles 100% identically
    const webInitial = await loadHtmlPrototype({
      rawPath: htmlPath,
      maxInlineChars: PROTOTYPE_HTML_CHUNK_CHARS,
    });
    assert.equal(webInitial.bundledHtml.length, PROTOTYPE_HTML_CHUNK_CHARS);
    assert.equal(webInitial.htmlComplete, false);

    let chunkCalls = 0;
    const reassembled = await assembleFullPrototypeHtml(
      webInitial,
      async (req) => {
        chunkCalls += 1;
        const slice = await readPrototypeHtmlChunk(req);
        assert.ok(slice.chunk.length <= PROTOTYPE_HTML_CHUNK_CHARS);
        return slice;
      },
    );
    assert.ok(chunkCalls >= 5);
    assert.equal(reassembled.length, bigHtml.length);
    assert.equal(reassembled, bigHtml);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("supports Korean (ko) locale keys, web instrumentation copy, and feedback markdown round-trip", () => {
  const flattenKeys = (
    obj: Record<string, unknown>,
    prefix = "",
  ): Map<string, string> => {
    const out = new Map<string, string>();
    for (const [k, v] of Object.entries(obj)) {
      const nextKey = prefix ? `${prefix}.${k}` : k;
      if (typeof v === "string") {
        out.set(nextKey, v);
      } else if (v && typeof v === "object") {
        for (const [subK, subV] of flattenKeys(
          v as Record<string, unknown>,
          nextKey,
        )) {
          out.set(subK, subV);
        }
      }
    }
    return out;
  };

  const extractPlaceholders = (s: string): string[] =>
    Array.from(s.matchAll(/\{\{\s*(\w+)\s*\}\}/g), (m) => m[1] ?? "").sort();

  const enJson = JSON.parse(
    readFileSync(resolve("client", "locales", "en.json"), "utf8"),
  ) as Record<string, unknown>;
  const koJson = JSON.parse(
    readFileSync(resolve("client", "locales", "ko.json"), "utf8"),
  ) as Record<string, unknown>;

  const enMap = flattenKeys(enJson);
  const koMap = flattenKeys(koJson);
  assert.deepEqual(Array.from(koMap.keys()).sort(), Array.from(enMap.keys()).sort());
  for (const [key, enVal] of enMap) {
    const koVal = koMap.get(key) ?? "";
    assert.ok(koVal.trim().length > 0, `Empty Korean translation for ${key}`);
    assert.deepEqual(
      extractPlaceholders(koVal),
      extractPlaceholders(enVal),
      `Placeholder mismatch for ${key}`,
    );
  }

  const instrumented = instrumentHtmlForWebAnnotator(
    "<html><body><button>확인</button></body></html>",
    "tok-ko",
    "ko-KR",
  );
  assert.equal(instrumented.includes("핀 찍기 모드"), true);
  assert.equal(instrumented.includes("상호작용으로 돌아가기"), true);

  const changesMd = formatAnnotationsMarkdown({
    fileName: "checkout.html",
    resolvedPath: "/tmp/checkout.html",
    savedMarkdownPath: "/tmp/.annotations.md",
    locale: "ko",
    overallNote: "전체 간격을 조금 넓혀 주세요",
    pins: [
      {
        id: "p1",
        kind: "pin",
        screen: "결제 화면",
        part: "결제 버튼",
        selector: "button.pay",
        domPath: "main > button.pay",
        textSnippet: "결제하기",
        xPct: 48.2,
        yPct: 76.4,
        note: "높이를 48px로 키워 주세요",
      },
      {
        id: "p2",
        kind: "box",
        screen: "결제 화면",
        part: "요약 카드",
        selector: "section.summary",
        xPct: 12.0,
        yPct: 24.0,
        wPct: 76.0,
        hPct: 20.0,
        note: "모바일에서 여백 축소",
      },
    ],
  });

  const parsedChanges = parsePrototypeFeedbackMessage(changesMd);
  assert.ok(parsedChanges);
  if (!parsedChanges) throw new Error("Expected parsed Korean changes feedback");
  assert.equal(parsedChanges.status, "changes_requested");
  assert.equal(parsedChanges.fileName, "checkout.html");
  assert.equal(parsedChanges.prototypePath, "/tmp/checkout.html");
  assert.equal(parsedChanges.savedMarkdownPath, "/tmp/.annotations.md");
  assert.equal(parsedChanges.overallNote, "전체 간격을 조금 넓혀 주세요");
  assert.equal(parsedChanges.items.length, 2);
  assert.equal(parsedChanges.items[0]?.kind, "pin");
  assert.equal(parsedChanges.items[0]?.domPath, "main > button.pay");
  assert.equal(parsedChanges.items[0]?.textSnippet, "결제하기");
  assert.equal(parsedChanges.items[1]?.kind, "box");

  const approvedMd = formatAnnotationsMarkdown({
    fileName: "checkout.html",
    resolvedPath: "/tmp/checkout.html",
    approvedAsIs: true,
    locale: "ko-KR",
    pins: [],
  });
  const parsedApproved = parsePrototypeFeedbackMessage(approvedMd);
  assert.ok(parsedApproved);
  if (!parsedApproved) throw new Error("Expected parsed Korean approved feedback");
  assert.equal(parsedApproved.status, "approved");
  assert.equal(parsedApproved.items.length, 0);
  assert.equal(parsedApproved.overallNote, undefined);
});

test("rejects blocked DNS answers before launching the URL snapshot browser", async (t) => {
  const launch = t.mock.method(childProcess, "spawn");
  t.after(() => urlGuard.setUrlLookupForTests());
  for (const address of ["169.254.169.254", "::ffff:169.254.169.254", "fe80::1"]) {
    urlGuard.setUrlLookupForTests(async () => [
      { address: "127.0.0.1", family: 4 },
      { address, family: address.includes(":") ? 6 : 4 },
    ]);
    await assert.rejects(renderMobilePrototypeSnapshot({
      resolvedPath: "https://preview.test/",
      sourceKind: "url",
      viewportWidth: 390,
      cleanChrome: false,
    }), /unsafe DNS result/);
  }
  assert.equal(launch.mock.callCount(), 0);
});

async function expectBlockedSnapshot(t: TestContext, reason: RegExp, redirect?: string) {
  if (!discoverHeadlessBrowserBinary()) {
    t.skip("No local headless browser installed");
    return;
  }
  const launch = t.mock.method(childProcess, "spawn");
  const server = createServer((_req, res) => {
    if (redirect) res.writeHead(302, { Location: redirect });
    else res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<h1>Preview</h1>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    await assert.rejects(renderMobilePrototypeSnapshot({
      resolvedPath: `http://127.0.0.1:${addr.port}/`,
      sourceKind: "url",
      viewportWidth: 390,
      cleanChrome: false,
    }), reason);
    assert.equal(launch.mock.calls[0]?.result?.killed, true, "blocked session must be closed");
  } finally {
    disposeMobileRenderer();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test("blocks a 302 to cloud metadata and closes the URL session", async (t) => {
  await expectBlockedSnapshot(t, /Blocked URL host: 169\.254\.169\.254/,
    "http://169.254.169.254/latest/meta-data/");
});

test("blocks a 302 to a local file", async (t) => {
  await expectBlockedSnapshot(t, /Blocked URL scheme: file:/, "file:///etc/hosts");
});

test("discards the snapshot and closes the session on a blocked response IP", async (t) => {
  const check = urlGuard.assertAllowedRemoteAddress;
  t.mock.method(urlGuard, "assertAllowedRemoteAddress", (ip?: string) =>
    check(ip === "127.0.0.1" ? "169.254.169.254" : ip));
  await expectBlockedSnapshot(t, /remote IP: 169\.254\.169\.254/);
});

test("discards the snapshot and closes the session on a disallowed final URL", async (t) => {
  const check = urlGuard.assertAllowedFinalUrl;
  t.mock.method(urlGuard, "assertAllowedFinalUrl", (href: string) =>
    check(href.startsWith("http://127.0.0.1:") ? "file:///etc/hosts" : href));
  await expectBlockedSnapshot(t, /Blocked URL scheme: file:/);
});

test("supports http(s) URL normalization, sidecar persistence, and live headless snapshot interaction while keeping file mode intact", async () => {
  assert.equal(
    normalizePrototypeUrl("127.0.0.1:52761"),
    "http://127.0.0.1:52761/",
  );
  assert.equal(
    normalizePrototypeUrl("localhost:3000/world?round=2"),
    "http://localhost:3000/world?round=2",
  );
  assert.equal(
    normalizePrototypeUrl("https://example.com/preview"),
    "https://example.com/preview",
  );
  assert.equal(normalizePrototypeUrl("http://169.254.169.254/latest/meta-data"), null);
  assert.equal(normalizePrototypeUrl("http://0.0.0.0:3000"), null);
  assert.equal(normalizePrototypeUrl("http://[::ffff:169.254.169.254]/"), null);
  assert.equal(normalizePrototypeUrl("http://[::ffff:0.0.0.0]/"), null);
  assert.equal(normalizePrototypeUrl("http://metadata.google.internal./"), null);
  assert.equal(normalizePrototypeUrl("http://metadata./"), null);
  assert.equal(normalizePrototypeUrl("/tmp/local.html"), null);

  const prevPaseoHome = process.env.PASEO_HOME;
  const fakePaseoHome = mkdtempSync(join(tmpdir(), "html-proto-paseo-home-"));
  process.env.PASEO_HOME = fakePaseoHome;

  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end([
      "<!doctype html><html><head><title>Live Trade App</title></head>",
      "<body style='margin:0;padding:16px;font-family:sans-serif'>",
      "<div data-screen='시장'>",
      "<h1 id='heading'>초기 화면</h1>",
      "<button id='goBtn' data-part='다음 단계 버튼' style='width:200px;height:48px' onclick=\"document.title=document.getElementById('heading').textContent='전환 완료'\">다음 단계</button>",
      "</div></body></html>",
    ].join(""));
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });

  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }
    const bareTarget = `127.0.0.1:${addr.port}`;
    const loaded = await loadHtmlPrototype({ rawPath: bareTarget });
    assert.equal(prototypeRenderer(bareTarget, loaded.sourceKind), "snapshot");
    assert.equal(loaded.sourceKind, "url");
    assert.equal(loaded.resolvedPath, `http://127.0.0.1:${addr.port}/`);
    assert.equal(loaded.fileName, `127.0.0.1:${addr.port}`);
    assert.equal(loaded.bundledHtml, "");

    const fakeSent: Array<{ agentId: string; text: string }> = [];
    const fakePaseo = {
      agents: {
        ref(agentId: string) {
          return {
            async send(text: string) {
              fakeSent.push({ agentId, text });
              return {};
            },
          };
        },
      },
    } as unknown as PaseoApi;

    const submitted = await submitPrototypeAnnotations({
      resolvedPath: loaded.resolvedPath,
      fileName: loaded.fileName,
      agentId: "agent-url-1",
      pins: [
        {
          id: "u1",
          kind: "pin",
          screen: "시장",
          part: "다음 단계 버튼",
          selector: "button#goBtn",
          xPct: 30,
          yPct: 40,
          note: "버튼 색상 강조",
        },
      ],
      overallNote: "실서버 기준 확인 완료",
      sendToAgent: true,
      locale: "ko",
      paseo: fakePaseo,
    });

    assert.equal(submitted.sentToAgent, true);
    assert.equal(fakeSent.length, 1);
    assert.match(submitted.markdown, /- 대상 URL: `http:\/\/127\.0\.0\.1:/);
    assert.equal(submitted.savedJsonPath.startsWith(fakePaseoHome), true);

    const parsed = parsePrototypeFeedbackMessage(submitted.markdown);
    assert.ok(parsed);
    assert.equal(parsed?.prototypePath, `http://127.0.0.1:${addr.port}/`);

    const reloaded = await loadHtmlPrototype({ rawPath: bareTarget });
    assert.equal(reloaded.savedPins.length, 1);
    assert.equal(reloaded.savedOverallNote, "실서버 기준 확인 완료");

    if (discoverHeadlessBrowserBinary()) {
      const snap1 = await renderMobilePrototypeSnapshot({
        resolvedPath: loaded.resolvedPath,
        sourceKind: "url",
        viewportWidth: 414,
        viewportHeight: 600,
        cleanChrome: false,
        resetSession: true,
      });
      assert.equal(snap1.imageDataUri.startsWith("data:image/jpeg;base64,"), true);
      assert.equal(snap1.pageTitle, "Live Trade App");
      const btnBox = snap1.hitBoxes.find((b) => b.selector === "button#goBtn");
      assert.ok(btnBox, "Expected hitBox for button#goBtn");
      if (!btnBox) throw new Error("Expected hitBox for button#goBtn");

      const snap2 = await renderMobilePrototypeSnapshot({
        resolvedPath: loaded.resolvedPath,
        sourceKind: "url",
        viewportWidth: 414,
        viewportHeight: 600,
        cleanChrome: false,
        clickXPct: btnBox.xPct + btnBox.wPct / 2,
        clickYPct: btnBox.yPct + btnBox.hPct / 2,
      });
      assert.equal(snap2.imageDataUri.startsWith("data:image/jpeg;base64,"), true);
      assert.equal(snap2.pageTitle, "전환 완료");
      assert.notEqual(snap2.imageDataUri, snap1.imageDataUri);
    }
  } finally {
    disposeMobileRenderer();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(fakePaseoHome, { recursive: true, force: true });
    if (prevPaseoHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevPaseoHome;
  }
});

test("waits for late SPA paint before capturing a URL snapshot", async (t) => {
  if (!discoverHeadlessBrowserBinary()) {
    t.skip("No local headless browser installed");
    return;
  }
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(
      [
        "<!doctype html><html><head><title>Late SPA</title></head><body>",
        "<div id='root'></div>",
        "<script>setTimeout(function(){document.getElementById('root').innerHTML=",
        "\"<h1>Ready</h1><button id='late' data-part='Late button' style='width:160px;height:44px'>Go</button>\";},700);</script>",
        "</body></html>",
      ].join(""),
    );
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const snap = await renderMobilePrototypeSnapshot({
      resolvedPath: `http://127.0.0.1:${addr.port}/`,
      sourceKind: "url",
      viewportWidth: 390,
      viewportHeight: 700,
      cleanChrome: false,
      resetSession: true,
    });
    assert.ok(
      snap.hitBoxes.some((b) => b.part === "Late button"),
      "first URL snapshot must include content painted after readyState=complete",
    );
  } finally {
    disposeMobileRenderer();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

const browserRequired = {
  skip: !discoverHeadlessBrowserBinary() && "No local headless browser installed",
};

async function screenAnnotations(t: TestContext, bodyHtml: string, mode: "pin" | "both" = "both") {
  const root = mkdtempSync(join(tmpdir(), "html-proto-screens-"));
  t.after(() => {
    disposeMobileRenderer();
    rmSync(root, { recursive: true, force: true });
  });
  const resolvedPath = join(root, "screens.html");
  const html = `<!doctype html><html><head><title>본문</title><style>
    * { box-sizing: border-box }
    body { margin:0 }
    #app { position:absolute; left:20px; top:40px; width:400px; height:400px; overflow:hidden }
    .split { position:absolute; left:80px; top:60px; width:240px; height:200px }
    #detail { position:absolute; left:240px; top:280px; width:100px; height:100px }
  </style></head><body>
    ${bodyHtml}
    <script>
      const detail = document.getElementById("detail");
      const tab = document.getElementById("tab");
      const namedPart = document.querySelector("[data-part]");
      const withBox = ${mode === "both"};
      const pins = [];
      function sync(mode, pins = [], activePinId = null) {
        dispatchEvent(new MessageEvent("message", { data: {
          source: "paseo-proto-host", token: "screens", type: "sync-state", mode, pins, activePinId
        }}));
      }
      function report(value) {
        const row = document.createElement("div");
        row.className = "result";
        row.dataset.part = row.textContent = value;
        document.body.appendChild(row);
      }
      function point(type, clientX, clientY) {
        document.elementFromPoint(clientX, clientY).dispatchEvent(
          new PointerEvent(type, { bubbles: true, clientX, clientY })
        );
      }
      addEventListener("message", ({ data }) => {
        if (data.type === "ready") {
          sync("pin");
          point("click", 140, 140);
          if (withBox) {
            sync("box");
            point("pointerdown", 180, 160);
            point("pointermove", 260, 220);
            point("pointerup", 260, 220);
          }
          if (detail) {
            sync("pin");
            point("click", 280, 360);
          }
        }
        if (data.type !== "add-pin") return;
        pins.push({ id: String(pins.length + 1), ...data.draft });
        if (pins.length !== (detail ? 3 : withBox ? 2 : 1)) return;
        sync(withBox ? "box" : "pin", pins, tab ? pins[0].id : null);
        // Expose the stored percentages and the rendered anchors through the snapshot.
        document.querySelectorAll(".__paseo-pin-badge, .__paseo-box-overlay").forEach((el, i) => {
          const p = pins[i];
          const stored = [p.kind, p.screen, p.xPct, p.yPct];
          const rendered = [el.offsetLeft, el.offsetTop];
          if (p.kind === "box") {
            stored.push(p.wPct, p.hPct);
            rendered.push(el.offsetWidth, el.offsetHeight);
          }
          const result = [...stored, ...rendered];
          if (namedPart) result.push(p.part);
          report(result.join("|"));
        });
        if (tab) {
          tab.remove();
          sync("box", pins, pins[0].id);
          report("badge|" + getComputedStyle(document.querySelector(".__paseo-pin-badge")).display);
        }
      });
    </script>
  </body></html>`;
  writeFileSync(resolvedPath, instrumentHtmlForWebAnnotator(html, "screens"));
  const snap = await renderMobilePrototypeSnapshot({
    resolvedPath, viewportWidth: 500, viewportHeight: 500, cleanChrome: false, resetSession: true,
  });
  return snap.hitBoxes.filter((b) => b.selector === "div.result").map((b) => b.part);
}

const expectedScreenAnnotations = [
  "pin|작업 지도|30|25|140|140",
  "box|작업 지도|40|30|20|15|180|160|80|60",
];

test("uses the visible parent coordinates for same-name display: contents pins and boxes", browserRequired, async (t) => {
  const actual = await screenAnnotations(
    t,
    `<main id="app" data-screen="작업 지도">
      <div data-screen="작업 지도" style="display:contents"><section class="split"></section></div>
    </main>`,
  );
  assert.deepEqual(actual, expectedScreenAnnotations);
});

test("uses one coordinate system for duplicate screen names and preserves a distinct nested screen", browserRequired, async (t) => {
  const actual = await screenAnnotations(
    t,
    `<main id="app" data-screen="작업 지도">
      <section class="split" data-screen="작업 지도"></section>
      <aside id="detail" data-screen="작업 상세"></aside>
    </main>`,
  );
  assert.deepEqual(actual, [
    ...expectedScreenAnnotations,
    "pin|작업 상세|20|40|280|360",
  ]);
});

test("keeps pins, boxes and part labels in the section beside a same-name button", browserRequired, async (t) => {
  const actual = await screenAnnotations(
    t,
    `<main id="app">
      <button data-screen="설정" style="width:80px;height:32px">설정</button>
      <section data-screen="설정" class="split" style="width:200px">
        <div data-part="계정" style="height:100%"></div>
      </section>
    </main>`,
  );
  assert.deepEqual(actual, [
    "pin|설정|20|20|140|140|계정",
    "box|설정|40|30|40|30|180|160|80|60|계정",
  ]);
});

test("uses the child bounds of a distinct display: contents tab and hides its pin on removal", browserRequired, async (t) => {
  const actual = await screenAnnotations(
    t,
    `<main id="app" data-screen="확인 필요">
      <div id="tab" data-screen="정리 제안" style="display:contents">
        <section class="split" style="width:100px"></section>
        <section class="split" style="left:180px;width:100px"></section>
      </div>
    </main>`,
  );
  assert.deepEqual(actual, [
    "pin|정리 제안|20|20|140|140",
    "box|정리 제안|40|30|40|30|180|160|80|60",
    "badge|none",
  ]);
});

test("keeps body clicks outside the only labeled header", browserRequired, async (t) => {
  const actual = await screenAnnotations(
    t,
    '<header data-screen="헤더" style="height:60px"></header><main style="height:300px"></main>',
    "pin",
  );
  assert.deepEqual(actual, ["pin|본문|28|28|140|140"]);
});

test("renders a pin on a visible screen with an empty name", browserRequired, async (t) => {
  const actual = await screenAnnotations(t, '<main id="app" data-screen=""></main>', "pin");
  assert.deepEqual(actual, ["pin|Screen|30|25|140|140"]);
});

async function snapshotSite(
  t: TestContext,
  respond: (path: string, port: number, res: ServerResponse) => void,
) {
  const received: string[] = [];
  const server = createServer((req, res) => {
    const path = req.url!;
    received.push(path);
    if (path === "/favicon.ico" || path.startsWith("/blocked/")) {
      res.writeHead(204).end();
      return;
    }
    res.setHeader("Content-Type", path.endsWith(".js") ? "application/javascript" : "text/html");
    respond(path, port, res);
  });
  server.on("upgrade", (req, socket) => {
    received.push(req.url!);
    const accept = createHash("sha1")
      .update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
      .digest("base64");
    socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n" +
      `Connection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const port = addr.port;
  t.after(async () => {
    disposeMobileRenderer();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const params = {
    resolvedPath: `http://127.0.0.1:${port}/`,
    sourceKind: "url" as const,
    viewportWidth: 390,
    cleanChrome: false,
  };
  return { params, received };
}

function assertNoBlockedHits(t: TestContext, received: string[]) {
  const hits = received.filter((path) => path.startsWith("/blocked/"));
  t.diagnostic(`Blocked destination hits: ${hits.length}. Received: ${received.join(", ")}`);
  assert.deepEqual(hits, []);
}

function clickBox(snap: RenderMobilePrototypeOutput, selector: string) {
  const box = snap.hitBoxes.find((item) => item.selector === selector);
  assert.ok(box, `Missing ${selector} on ${snap.pageTitle}`);
  return { clickXPct: box.xPct + box.wPct / 2, clickYPct: box.yPct + box.hPct / 2 };
}

test("URL guard: capture a response with an empty HTTP status phrase", browserRequired, async (t) => {
  const server = createTcpServer((socket) => {
    socket.once("data", () => socket.end(
      "HTTP/1.1 200 \r\nContent-Type: text/html\r\nConnection: close\r\n\r\n" +
      "<title>Empty phrase</title><h1>Ready</h1>",
    ));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  t.after(async () => {
    disposeMobileRenderer();
    await new Promise<void>((r) => server.close(() => r()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const snap = await renderMobilePrototypeSnapshot({
    resolvedPath: `http://127.0.0.1:${addr.port}/`,
    sourceKind: "url",
    viewportWidth: 390,
    cleanChrome: false,
  });
  assert.equal(snap.pageTitle, "Empty phrase");
});

test("URL guard: short-lived workers and iframes do not delay capture until CDP timeout", browserRequired, async (t) => {
  const { params } = await snapshotSite(t, (path, port, res) => {
    if (path !== "/") {
      res.end("");
      return;
    }
    res.end(`<body><script>
      let count = 0;
      const interval = setInterval(() => {
        const worker = new Worker("/short.js");
        const frame = document.createElement("iframe");
        frame.src = "http://localhost:${port}/short";
        document.body.appendChild(frame);
        worker.terminate();
        frame.remove();
        if (++count === 20) {
          clearInterval(interval);
          document.title = document.body.textContent = "Finished";
        }
      }, 15);
    </script></body>`);
  });
  const start = Date.now();
  const snap = await renderMobilePrototypeSnapshot(params);
  assert.equal(snap.pageTitle, "Finished");
  assert.ok(Date.now() - start < 12_000, "snapshot waited for a detached session");
});

test("URL guard: cross-origin iframe requests and navigation fail without losing the parent", browserRequired, async (t) => {
  const { params, received } = await snapshotSite(t, (path, port, res) => {
    if (path === "/") {
      res.end(`<title>Parent</title><button id="parent" hidden>Main page</button>
        <script>onmessage = e => {
          if (e.data === "frame-ready") document.querySelector("button").hidden = false;
        }</script>
        <iframe src="http://localhost:${port}/frame"></iframe>`);
      return;
    }
    res.end(`<body><script>
      const image = new Promise(done => {
        const img = new Image();
        img.onload = img.onerror = done;
        img.src = "http://0.0.0.0:${port}/blocked/frame-image";
      });
      const request = fetch("http://0.0.0.0:${port}/blocked/frame-fetch", {mode:"no-cors"}).catch(() => {});
      Promise.all([image, request]).then(() => {
        parent.postMessage("frame-ready", "*");
        location.href = "http://0.0.0.0:${port}/blocked/frame-nav";
      });
    </script></body>`);
  });
  const snap = await renderMobilePrototypeSnapshot(params);
  assert.ok(snap.hitBoxes.some((box) => box.selector === "button#parent"));
  assert.ok(received.includes("/frame"));
  assertNoBlockedHits(t, received);
});

test("URL guard: WebSocket connects without changes to the document head", browserRequired, async (t) => {
  const { params, received } = await snapshotSite(t, (_path, port, res) => {
    res.end(`<head><title>Waiting</title></head><body><script>
      const ws = new WebSocket("ws://app.localhost:${port}/hmr");
      ws.onopen = () => {
        document.title = document.head.innerHTML;
        document.body.textContent = "Connected";
      };
    </script></body>`);
  });
  const snap = await renderMobilePrototypeSnapshot(params);
  assert.ok(received.includes("/hmr"));
  assert.equal(snap.pageTitle, "<title>Waiting</title>");
});

test("URL guard: ServiceWorker mocks the API while outbound HTTP remains guarded", browserRequired, async (t) => {
  const { params, received } = await snapshotSite(t, (path, port, res) => {
    if (path === "/service.js") {
      res.end(`self.addEventListener("activate", e => e.waitUntil(clients.claim()));
        self.addEventListener("fetch", e => {
          if (new URL(e.request.url).pathname !== "/api/data") return;
          e.respondWith(fetch("http://0.0.0.0:${port}/blocked/service", {mode:"no-cors"})
            .catch(() => new Response("mocked-by-sw")));
        });`);
    } else if (path === "/api/data") {
      res.end("real-server");
    } else {
      res.end(`<body><script>
        navigator.serviceWorker.oncontrollerchange = async () => {
          const result = await fetch("/api/data");
          document.title = document.body.textContent = await result.text();
        };
        navigator.serviceWorker.register("/service.js");
      </script></body>`);
    }
  });
  const snap = await renderMobilePrototypeSnapshot(params);
  assert.equal(snap.pageTitle, "mocked-by-sw");
  assertNoBlockedHits(t, received);
});

test("URL guard: SharedWorker requests and popups stay off the blocked server", browserRequired, async (t) => {
  const { params, received } = await snapshotSite(t, (path, port, res) => {
    const target = `http://0.0.0.0:${port}/blocked`;
    if (path === "/shared.js") {
      res.end(`onconnect = e => {
        fetch("${target}/shared", {mode:"no-cors"}).catch(() => {}).then(() => e.ports[0].postMessage("done"));
      };`);
    } else {
      res.end(`<meta name="viewport" content="width=device-width"><div id="links" hidden>
        <a id="blank" target="_blank" href="${target}/blank" onclick="document.title='clicked'">New tab</a>
        <button id="open" onclick="window.open('${target}/open'); document.title='opened'">Open</button>
      </div><script>
        const shared = new SharedWorker("/shared.js");
        shared.port.onmessage = () => document.getElementById("links").hidden = false;
      </script>`);
    }
  });
  t.after(() => assertNoBlockedHits(t, received));
  const start = await renderMobilePrototypeSnapshot(params);
  const clicked = await renderMobilePrototypeSnapshot({ ...params, ...clickBox(start, "a#blank") });
  assert.equal(clicked.pageTitle, "clicked");
  const opened = await renderMobilePrototypeSnapshot({ ...params, ...clickBox(clicked, "button#open") });
  assert.equal(opened.pageTitle, "opened");
});

test("URL guard: reject a blocked remote IP on a redirect hop", browserRequired, async (t) => {
  const { params, received } = await snapshotSite(t, (path, _port, res) => {
    if (path === "/") res.writeHead(302, { Location: "/landing" }).end();
    else res.end("<h1>Landing</h1>");
  });
  const check = urlGuard.assertAllowedRemoteAddress;
  t.mock.method(urlGuard, "assertAllowedRemoteAddress", (ip?: string) =>
    check(ip === "127.0.0.1" && !received.includes("/landing") ? "169.254.169.254" : ip));
  await assert.rejects(renderMobilePrototypeSnapshot(params), /remote IP: 169\.254\.169\.254/);
});

test("URL guard: reject a subresource and a redirect after a click", browserRequired, async (t) => {
  const { params, received } = await snapshotSite(t, (path, port, res) => {
    if (path === "/redirect") {
      res.writeHead(302, { Location: `http://0.0.0.0:${port}/blocked/click` }).end();
    } else {
      res.end(`<meta name="viewport" content="width=device-width">
        <img src="http://0.0.0.0:${port}/blocked/image"><a id="go" href="/redirect">Go</a>`);
    }
  });
  const start = await renderMobilePrototypeSnapshot(params);
  await assert.rejects(renderMobilePrototypeSnapshot({
    ...params, ...clickBox(start, "a#go"),
  }), /Blocked URL host: 0\.0\.0\.0/);
  assertNoBlockedHits(t, received);
});

test("URL guard: block link-local, zero-net, metadata and NAT64 destinations", async () => {
  for (const host of ["[fe90::1]", "[febf::1]", "0.0.0.1", "[fd00:ec2::254]", "[64:ff9b::a9fe:a9fe]"]) {
    await assert.rejects(urlGuard.assertAllowedUrl(`http://${host}/`), /Blocked URL host/);
  }
});

test("URL guard: switching to an HTML file leaves the URL session behind", browserRequired, async (t) => {
  const { params } = await snapshotSite(t, (_path, _port, res) => res.end("<h1>Live page</h1>"));
  await renderMobilePrototypeSnapshot(params);
  const root = mkdtempSync(join(tmpdir(), "html-proto-switch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "index.html");
  writeFileSync(file, "<title>File preview</title><button id='local'>Local</button>");
  const snap = await renderMobilePrototypeSnapshot({ ...params, resolvedPath: file, sourceKind: "file" });
  assert.equal(snap.pageTitle, "File preview");
  assert.ok(snap.hitBoxes.some((box) => box.selector === "button#local"));
});

test("URL guard: cancelling the first of two rapid navigations keeps the second page", browserRequired, async (t) => {
  let resume: (() => void) | undefined;
  urlGuard.setUrlLookupForTests(async () => {
    await new Promise<void>((resolve) => { resume = resolve; });
    return [{ address: "127.0.0.1", family: 4 }];
  });
  t.after(() => urlGuard.setUrlLookupForTests());
  const { params } = await snapshotSite(t, (path, port, res) => {
    if (path === "/second") {
      resume?.();
      res.end("<title>Second</title><h1>Ready</h1>");
    } else {
      res.end(`<script>
        location.href = "http://localhost:${port}/first";
        setTimeout(() => location.replace("/second"), 50);
      </script>`);
    }
  });
  const snap = await renderMobilePrototypeSnapshot(params);
  assert.ok(resume, "first navigation reached DNS before cancellation");
  assert.equal(snap.pageTitle, "Second");
});

test("URL guard: clicking a closed port keeps the browser error page", browserRequired, async (t) => {
  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", () => r()));
  const addr = closed.address();
  assert.ok(addr && typeof addr !== "string");
  const { params } = await snapshotSite(t, (_path, _port, res) => {
    res.end(`<meta name="viewport" content="width=device-width">
      <a id="offline" href="http://127.0.0.1:${addr.port}/">Offline</a>`);
  });
  await new Promise<void>((r) => closed.close(() => r()));
  const start = await renderMobilePrototypeSnapshot(params);
  const snap = await renderMobilePrototypeSnapshot({ ...params, ...clickBox(start, "a#offline") });
  assert.match(snap.imageDataUri, /^data:image\/jpeg;base64,.+/);
  assert.ok(!snap.hitBoxes.some((box) => box.selector === "a#offline"));
});
// end of tests
