import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { DomHitBox, RenderMobilePrototypeOutput } from "../shared/rpc";
import {
  getCachedBundledPrototype,
  resolvePrototypeTarget,
} from "./prototype-service";
import {
  assertAllowedFinalUrl,
  assertAllowedRemoteAddress,
  assertAllowedUrl,
} from "./url-guard";

const CLEAN_CHROME_CSS = `
  .topbar:has(#toggleAnnotateBtn),
  .hint-banner:has(#serverStatus),
  .sidebar:has(#pinList),
  .pin-marker {
    display: none !important;
  }
  .workspace:has(.sidebar #pinList) {
    grid-template-columns: 1fr !important;
    max-width: 1360px !important;
    padding: 12px 10px !important;
  }
`;

let customBrowserPathOverride = "";

function readNumberEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = Number(process.env[name]);
  if (!Number.isFinite(raw) || raw <= 0) return fallback;
  return Math.max(min, Math.min(max, raw));
}

// Snapshot cost knobs. The snapshot is shown at roughly CSS-pixel size on the
// phone, so 1.5x keeps text crisp while cutting pixels ~44% vs 2x, and JPEG
// quality 72 roughly halves bytes again vs 88. Override via env if needed.
const SNAPSHOT_MAX_DPR = readNumberEnv("PASEO_PROTOTYPE_SNAPSHOT_DPR", 1.5, 1, 3);
const SNAPSHOT_JPEG_QUALITY = Math.round(
  readNumberEnv("PASEO_PROTOTYPE_SNAPSHOT_QUALITY", 72, 30, 95),
);

export function setCustomBrowserExecutablePath(pathValue: string): void {
  customBrowserPathOverride = pathValue.trim();
}

export function discoverHeadlessBrowserBinary(
  explicitOverride?: string,
): string | null {
  const custom =
    explicitOverride?.trim() ||
    customBrowserPathOverride ||
    process.env.PASEO_PROTOTYPE_BROWSER_PATH?.trim() ||
    process.env.CHROME_PATH?.trim();
  if (custom && existsSync(custom)) {
    return custom;
  }

  const playwrightRoots: string[] = [];
  if (process.platform === "darwin") {
    playwrightRoots.push(join(homedir(), "Library", "Caches", "ms-playwright"));
  } else if (process.platform === "win32") {
    const localAppData =
      process.env.LOCALAPPDATA?.trim() ||
      join(homedir(), "AppData", "Local");
    playwrightRoots.push(join(localAppData, "ms-playwright"));
  } else {
    playwrightRoots.push(join(homedir(), ".cache", "ms-playwright"));
  }

  for (const pwRoot of playwrightRoots) {
    if (!existsSync(pwRoot)) continue;
    try {
      const shells = readdirSync(pwRoot)
        .filter((d) => d.startsWith("chromium_headless_shell-"))
        .sort()
        .reverse();
      for (const dir of shells) {
        const subCandidates =
          process.platform === "darwin"
            ? [
                join(
                  pwRoot,
                  dir,
                  "chrome-headless-shell-mac-arm64",
                  "chrome-headless-shell",
                ),
                join(
                  pwRoot,
                  dir,
                  "chrome-headless-shell-mac-x64",
                  "chrome-headless-shell",
                ),
              ]
            : process.platform === "win32"
              ? [
                  join(
                    pwRoot,
                    dir,
                    "chrome-headless-shell-win64",
                    "chrome-headless-shell.exe",
                  ),
                ]
              : [
                  join(
                    pwRoot,
                    dir,
                    "chrome-headless-shell-linux",
                    "chrome-headless-shell",
                  ),
                ];
        for (const bin of subCandidates) {
          if (existsSync(bin)) return bin;
        }
      }
    } catch {
      // ignore unreadable cache dir
    }
  }

  const candidates: string[] = [];
  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else if (process.platform === "win32") {
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
    for (const root of [pf, pf86, local]) {
      candidates.push(
        join(root, "Google", "Chrome", "Application", "chrome.exe"),
        join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
        join(root, "Chromium", "Application", "chrome.exe"),
      );
    }
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
      "/usr/bin/brave-browser",
    );
  }

  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

interface CdpPendingCall {
  resolve: (value: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

interface PageSession {
  targetId: string;
  sessionId: string;
  frameId: string;
  loadedKey: string;
  docWidth: number;
  docHeight: number;
  /** Last Emulation.setDeviceMetricsOverride applied, to skip redundant relayouts. */
  metricsKey: string;
  urlSessions?: Set<string>;
  navigationChecks: Set<Promise<void>>;
  blocked?: Error;
  protocolError?: Error;
  stopping?: Promise<void>;
}

interface PausedRequest {
  requestId: string;
  request: { url: string };
  resourceType: string;
  frameId: string;
  responseStatusCode?: number;
  responseStatusText?: string;
  responseErrorReason?: string;
  responseHeaders?: Array<{ name: string; value: string }>;
}

const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
const REQUEST_STAGE = { urlPattern: "*", requestStage: "Request" };
const CONNECT_POLICY = {
  name: "Content-Security-Policy",
  value: [
    "connect-src http: https: data: blob:",
    "ws://localhost ws://localhost:* ws://127.0.0.1 ws://127.0.0.1:* ws://[::1] ws://[::1]:*",
    "wss://localhost wss://localhost:* wss://127.0.0.1 wss://127.0.0.1:* wss://[::1] wss://[::1]:*",
  ].join(" "),
};

// Chromium can retain a navigation's already-parsed policies when
// Fetch.continueResponse changes the raw headers. Apply the same policy as
// soon as the parser creates <head>, without replacing the network response.
const DOCUMENT_CONNECT_POLICY = `(() => {
  const apply = () => {
    if (!document.head) return;
    observer.disconnect();
    const meta = document.createElement("meta");
    meta.httpEquiv = "Content-Security-Policy";
    meta.content = ${JSON.stringify(CONNECT_POLICY.value)};
    document.head.prepend(meta);
  };
  const observer = new MutationObserver(apply);
  observer.observe(document, { childList: true, subtree: true });
  apply();
})()`;

function isCancelledCdpRequest(err: unknown): boolean {
  return err instanceof Error &&
    /Invalid InterceptionId|No resource with given identifier|Target closed|Session with given id not found|No session with given id|No target with given id/i.test(err.message);
}

export function buildHeadlessBrowserArgs(profileDir: string): string[] {
  return [
    "--headless",
    `--user-data-dir=${profileDir}`,
    "--incognito",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--remote-debugging-pipe",
    "about:blank",
  ];
}

export function formatSandboxedBrowserLaunchError(
  binary: string,
  err: unknown,
): Error {
  const detail = err instanceof Error ? err.message : String(err);
  return new Error(
    `Failed to start headless Chromium in sandboxed mode (${binary}): ${detail}. ` +
      "UI Pinpoint keeps the browser sandbox enabled and will not retry with it disabled. " +
      "On Linux, run the Paseo daemon as a non-root user with Chromium's user-namespace sandbox enabled, or configure a working Chromium-family browser path in Settings → Plugins → UI Pinpoint.",
  );
}

class ZeroPortPipeBrowser {
  private proc: ChildProcess | null = null;
  private pipeWrite: Writable | null = null;
  private tempProfileDir: string | null = null;
  private nextId = 1;
  private pending = new Map<number, CdpPendingCall>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private pageSession: PageSession | null = null;
  private mutex: Promise<void> = Promise.resolve();

  private touchIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.dispose();
    }, 180_000);
    this.idleTimer.unref?.();
  }

  private cleanupTempProfile(): void {
    if (!this.tempProfileDir) return;
    const dir = this.tempProfileDir;
    this.tempProfileDir = null;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore best-effort cleanup
    }
  }

  public dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.pageSession = null;
    for (const [, p] of this.pending) {
      p.reject(new Error("Headless browser closed"));
    }
    this.pending.clear();
    if (this.proc) {
      try {
        this.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      this.proc = null;
      this.pipeWrite = null;
    }
    this.cleanupTempProfile();
  }

  private async ensureStarted(): Promise<PageSession> {
    this.touchIdleTimer();
    if (this.proc && this.pipeWrite && this.pageSession) {
      return this.pageSession;
    }

    this.dispose();
    const binary = discoverHeadlessBrowserBinary();
    if (!binary) {
      throw new Error(
        "No local Chrome, Chromium, Edge, or Playwright headless shell was found on the daemon host to render mobile snapshots.",
      );
    }

    try {
      return await this.launchSandboxed(binary);
    } catch (err) {
      this.dispose();
      throw formatSandboxedBrowserLaunchError(binary, err);
    }
  }

  private async launchSandboxed(binary: string): Promise<PageSession> {
    const profileDir = mkdtempSync(join(tmpdir(), "paseo-proto-cdp-"));
    this.tempProfileDir = profileDir;

    const args = buildHeadlessBrowserArgs(profileDir);

    const child = spawn(binary, args, {
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    });

    const writeStream = child.stdio[3] as Writable;
    const readStream = child.stdio[4] as Readable;
    writeStream.on("error", () => {});
    readStream.on("error", () => {});
    this.proc = child;
    this.pipeWrite = writeStream;

    let buffer = "";
    readStream.setEncoding("utf8");
    readStream.on("data", (chunk: string) => {
      if (this.proc !== child) return;
      buffer += chunk;
      let nulIdx: number;
      while ((nulIdx = buffer.indexOf("\0")) !== -1) {
        const raw = buffer.slice(0, nulIdx);
        buffer = buffer.slice(nulIdx + 1);
        if (!raw) continue;
        try {
          const msg = JSON.parse(raw) as {
            id?: number;
            method?: string;
            params?: Record<string, unknown>;
            sessionId?: string;
            result?: Record<string, unknown>;
            error?: { message?: string };
          };
          if (msg.id && this.pending.has(msg.id)) {
            const entry = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || "CDP error"));
            } else {
              entry.resolve(msg.result ?? {});
            }
          } else if (msg.method && msg.params) {
            this.onCdpEvent(msg.sessionId, msg.method, msg.params);
          }
        } catch {
          // ignore malformed event frame
        }
      }
    });

    const onProcessClosed = (reason: string) => {
      if (this.proc !== child) return;
      this.proc = null;
      this.pipeWrite = null;
      this.pageSession = null;
      for (const [, p] of this.pending) {
        p.reject(new Error(reason));
      }
      this.pending.clear();
    };

    child.on("error", (err) => {
      onProcessClosed(`Headless browser spawn error: ${err.message}`);
    });
    child.on("exit", (code, signal) => {
      const suffix =
        code !== null ? ` (code ${code})` : signal ? ` (signal ${signal})` : "";
      onProcessClosed(`Headless browser exited${suffix}`);
    });

    const targetsRes = await this.sendCdp("Target.getTargets", {}, undefined, 5_000);
    const infos = (targetsRes.targetInfos as Array<{
      targetId: string;
      type: string;
    }>) ?? [];
    let targetId = infos.find((t) => t.type === "page")?.targetId;
    if (!targetId) {
      const created = await this.sendCdp("Target.createTarget", {
        url: "about:blank",
      });
      targetId = String(created.targetId ?? "");
    }

    const attached = await this.sendCdp("Target.attachToTarget", {
      targetId,
      flatten: true,
    });
    const sessionId = String(attached.sessionId ?? "");
    await this.sendCdp("Page.enable", {}, sessionId);
    const treeRes = await this.sendCdp("Page.getFrameTree", {}, sessionId);
    const frameTree = treeRes.frameTree as { frame?: { id?: string } } | undefined;
    const frameId = String(frameTree?.frame?.id ?? "");

    this.pageSession = {
      targetId,
      sessionId,
      frameId,
      loadedKey: "",
      docWidth: 414,
      docHeight: 800,
      metricsKey: "",
      navigationChecks: new Set(),
    };
    this.touchIdleTimer();
    return this.pageSession;
  }

  private async enableUrlGuard(page: PageSession): Promise<void> {
    page.urlSessions = new Set([page.sessionId]);
    // Install browser-wide interception before any worker script or new frame
    // can load. A redirect to a file may never produce a second request event.
    await this.sendCdp("Fetch.enable", {
      patterns: [REQUEST_STAGE, { urlPattern: "*", requestStage: "Response" }],
    });
    await this.sendCdp("Target.setAutoAttach", {
      ...AUTO_ATTACH,
      filter: [{ type: "page" }, { type: "shared_worker" }, { type: "service_worker" }],
    });
    await this.guardSession(page.sessionId, "page");
  }

  private async guardSession(sessionId: string, type: string): Promise<void> {
    // Dedicated workers use their creator's loader and have no Fetch domain.
    // Only the browser-level interceptor modifies response headers.
    const setup = [
      this.sendCdp("Network.enable", {}, sessionId),
      this.sendCdp("Network.setBypassServiceWorker", { bypass: true }, sessionId),
      this.sendCdp("Target.setAutoAttach", {
        ...AUTO_ATTACH,
        filter: [{ type: "iframe" }, { type: "worker" }],
      }, sessionId),
    ];
    if (type !== "worker") {
      setup.push(this.sendCdp("Fetch.enable", { patterns: [REQUEST_STAGE] }, sessionId));
    }
    if (type === "page" || type === "iframe") {
      setup.push(this.sendCdp("Page.addScriptToEvaluateOnNewDocument", {
        source: DOCUMENT_CONNECT_POLICY,
        worldName: "paseo-url-guard",
      }, sessionId));
      // Synchronous window.open can hold the opener's renderer while the
      // popup waits for the debugger. Do not create that window at all.
      setup.push(this.sendCdp("Page.addScriptToEvaluateOnNewDocument", {
        source: `(() => {
          const open = window.open;
          window.open = function(url, target, features) {
            return /^_(self|parent|top)$/i.test(target)
              ? open.call(this, url, target, features) : null;
          };
        })()`,
      }, sessionId));
    }
    await Promise.all(setup);
  }

  private stopPage(page: PageSession): Promise<void> {
    if (this.pageSession !== page) return Promise.resolve();
    return page.stopping ??= this.sendCdp("Page.stopLoading", {}, page.sessionId)
      .catch(() => {})
      .then(() => {
        if (this.pageSession === page) this.dispose();
      });
  }

  private onCdpEvent(
    sessionId: string | undefined,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const page = this.pageSession;
    if (!page?.urlSessions || (sessionId && !page.urlSessions.has(sessionId))) return;

    let task: Promise<unknown>;
    if (method === "Target.attachedToTarget") {
      const { targetId, type } = params.targetInfo as { targetId: string; type: string };
      // The initial page already has a manually attached session.
      if (targetId === page.targetId) return;
      const childId = params.sessionId as string;
      if (type === "page") {
        task = this.sendCdp("Target.closeTarget", { targetId });
      } else {
        page.urlSessions.add(childId);
        task = this.guardSession(childId, type).then(async () => {
          if (this.pageSession === page && page.urlSessions?.has(childId)) {
            await this.sendCdp("Runtime.runIfWaitingForDebugger", {}, childId);
          }
        });
      }
    } else if (method === "Target.detachedFromTarget") {
      page.urlSessions.delete(params.sessionId as string);
      return;
    } else if (method === "Fetch.requestPaused") {
      task = this.handlePausedRequest(page, sessionId, params as unknown as PausedRequest);
    } else if (method === "Network.responseReceived" || method === "Network.requestWillBeSent") {
      const response = (
        method === "Network.responseReceived" ? params.response : params.redirectResponse
      ) as { remoteIPAddress?: string } | undefined;
      try {
        if (response) assertAllowedRemoteAddress(response.remoteIPAddress);
      } catch (err) {
        page.blocked ??= err as Error;
        void this.stopPage(page);
      }
      return;
    } else {
      return;
    }

    const check = task.then(() => {}, (err) => {
      if (this.pageSession !== page || isCancelledCdpRequest(err)) return;
      page.protocolError ??= err;
      if (method === "Fetch.requestPaused") {
        void this.sendCdp("Fetch.failRequest", {
          requestId: params.requestId,
          errorReason: "BlockedByClient",
        }, sessionId).catch(() => {});
      }
      return this.stopPage(page);
    });
    if (method === "Target.attachedToTarget" || params.resourceType === "Document") {
      page.navigationChecks.add(check);
      void check.then(() => page.navigationChecks.delete(check));
    }
  }

  private async handlePausedRequest(
    page: PageSession,
    sessionId: string | undefined,
    event: PausedRequest,
  ): Promise<void> {
    const { requestId, resourceType, responseStatusCode, responseHeaders } = event;
    const document = resourceType === "Document";
    const main = document && event.frameId === page.frameId;
    const redirect = [301, 302, 303, 307, 308].includes(responseStatusCode ?? 0);
    try {
      if (page.blocked) throw page.blocked;
      if (responseStatusCode === undefined && !event.responseErrorReason) {
        await assertAllowedUrl(event.request.url, main);
      } else if (redirect) {
        const location = responseHeaders?.find((h) => h.name.toLowerCase() === "location");
        if (location) {
          await assertAllowedUrl(new URL(location.value, event.request.url).href, main);
        }
      }
    } catch (err) {
      if (this.pageSession !== page) return;
      if (document) {
        const reason = err instanceof Error ? err.message : String(err);
        page.blocked ??= new Error(`URL navigation failed: ${reason}`);
      }
      await this.sendCdp("Fetch.failRequest", {
        requestId,
        errorReason: "BlockedByClient",
      }, sessionId).catch(() => {});
      if (document) await this.stopPage(page);
      return;
    }

    // A superseded navigation can invalidate its interception ID at any time.
    // Keep CDP command errors separate from the policy decisions above.
    if (this.pageSession !== page || (sessionId && !page.urlSessions?.has(sessionId))) return;
    if (
      !redirect && responseStatusCode && responseHeaders &&
      (document || resourceType === "Script" || resourceType === "Other")
    ) {
      await this.sendCdp("Fetch.continueResponse", {
        requestId,
        responseCode: responseStatusCode,
        responsePhrase: event.responseStatusText,
        responseHeaders: [...responseHeaders, CONNECT_POLICY],
      }, sessionId);
    } else {
      await this.sendCdp("Fetch.continueRequest", { requestId }, sessionId);
    }
  }

  private sendCdp(
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
    timeoutMs = 12_000,
  ): Promise<Record<string, unknown>> {
    return new Promise((resolvePromise, rejectPromise) => {
      if (!this.pipeWrite) {
        rejectPromise(new Error("CDP pipe not available"));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          rejectPromise(new Error(`CDP timeout on ${method}`));
        }
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolvePromise(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        },
      });

      const payload = JSON.stringify({
        id,
        method,
        params,
        ...(sessionId ? { sessionId } : {}),
      });
      this.pipeWrite.write(`${payload}\0`);
    });
  }

  /**
   * Apply device metrics only when they actually change. Every override forces
   * a full relayout (and resize events for 100vh apps), so skipping no-op
   * overrides removes a relayout + settle wait from each tap/swipe.
   */
  private async applyDeviceMetrics(
    sessionId: string,
    metrics: { width: number; height: number; deviceScaleFactor: number; mobile: boolean },
  ): Promise<boolean> {
    const key = `${metrics.width}x${metrics.height}@${metrics.deviceScaleFactor}${metrics.mobile ? "m" : "d"}`;
    if (this.pageSession && this.pageSession.metricsKey === key) return false;
    await this.sendCdp("Emulation.setDeviceMetricsOverride", metrics, sessionId);
    if (this.pageSession) this.pageSession.metricsKey = key;
    return true;
  }

  /**
   * readyState === "complete" fires before SPA frameworks (React/Vite) paint:
   * an empty <div id="root"> already counts as a body child. Instead, wait
   * until the page shows real content (text or media) and its DOM signature
   * (node count, text length, scroll height) has been stable for two polls,
   * then let web fonts finish. Bounded so a busy page still renders.
   */
  private async waitForUrlRenderSettled(page: PageSession): Promise<void> {
    const { sessionId } = page;
    const deadline = Date.now() + 6_000;
    let lastSig = "";
    let stablePolls = 0;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      if (page.blocked) throw page.blocked;
      if (page.protocolError) throw page.protocolError;
      const res = await this.sendCdp(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const b = document.body;
            const textLen = b ? b.innerText.trim().length : 0;
            const media = b ? b.querySelectorAll("img,canvas,svg,video").length : 0;
            const nodes = document.getElementsByTagName("*").length;
            const h = document.documentElement ? document.documentElement.scrollHeight : 0;
            return {
              state: document.readyState,
              content: textLen > 0 || media > 0,
              sig: nodes + ":" + textLen + ":" + h
            };
          })()`,
          returnByValue: true,
        },
        sessionId,
      ).catch(() => ({}) as Record<string, unknown>);
      const val = (
        res.result as
          | { value?: { state?: string; content?: boolean; sig?: string } }
          | undefined
      )?.value;
      if (!val || val.state !== "complete" || !val.content) {
        stablePolls = 0;
        lastSig = "";
        continue;
      }
      if (val.sig === lastSig) {
        stablePolls += 1;
        if (stablePolls >= 2) break;
      } else {
        stablePolls = 0;
        lastSig = val.sig ?? "";
      }
    }
    await this.sendCdp(
      "Runtime.evaluate",
      {
        expression: `Promise.race([
          document.fonts ? document.fonts.ready.then(() => true) : Promise.resolve(true),
          new Promise((r) => setTimeout(() => r(false), 800))
        ])`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    ).catch(() => {});
  }

  public runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutex.then(fn, fn);
    this.mutex = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  public async renderOrInteract(params: {
    resolvedPath: string;
    sourceKind: "file" | "url";
    bundledHtml: string;
    modifiedAt: string;
    viewportWidth: number;
    viewportHeight: number;
    cleanChrome: boolean;
    clickXPct?: number;
    clickYPct?: number;
    scrollDeltaY?: number;
    scrollXPct?: number;
    scrollYPct?: number;
    resetSession?: boolean;
  }): Promise<RenderMobilePrototypeOutput> {
    const targetVpH = Math.max(
      480,
      Math.min(2400, Math.round(params.viewportHeight || 520)),
    );
    const key = `${params.sourceKind}|${params.resolvedPath}|${params.modifiedAt}|${params.viewportWidth}x${targetVpH}|${params.cleanChrome ? "clean" : "raw"}`;
    const render = async (page: PageSession, needsReload: boolean) => {
      const { sessionId, frameId } = page;

      if (needsReload) {
        await this.applyDeviceMetrics(sessionId, {
          width: params.viewportWidth,
          height: targetVpH,
          deviceScaleFactor: SNAPSHOT_MAX_DPR,
          mobile: params.viewportWidth <= 540,
        });

        if (params.sourceKind === "url") {
          if (!page.urlSessions) await this.enableUrlGuard(page);
          const navRes = await this.sendCdp(
            "Page.navigate",
            { url: params.resolvedPath },
            sessionId,
            20_000,
          );
          const errorText =
            typeof navRes.errorText === "string" ? navRes.errorText : "";
          if (errorText) {
            throw new Error(
              `Failed to load URL ${params.resolvedPath}: ${errorText}`,
            );
          }

          await this.waitForUrlRenderSettled(page);
        } else {
          let htmlToLoad = params.cleanChrome
            ? params.bundledHtml.replace(
                /<\/head>/i,
                `<style>${CLEAN_CHROME_CSS}</style></head>`,
              )
            : params.bundledHtml;
          if (
            params.viewportWidth <= 540 &&
            !/<meta\b[^>]*name=["']viewport["']/i.test(htmlToLoad)
          ) {
            htmlToLoad = /<head\b[^>]*>/i.test(htmlToLoad)
              ? htmlToLoad.replace(
                  /<head\b[^>]*>/i,
                  (m) =>
                    `${m}<meta name="viewport" content="width=device-width, initial-scale=1">`,
                )
              : `<meta name="viewport" content="width=device-width, initial-scale=1">${htmlToLoad}`;
          }

          // setDocumentContent keeps the previous document's JS realm, so a
          // reload (resize, refresh) re-runs top-level const/let/class and dies
          // on "already declared". Navigating first gives a fresh realm.
          await this.sendCdp("Page.navigate", { url: "about:blank" }, sessionId);
          await this.sendCdp(
            "Page.setDocumentContent",
            { frameId, html: htmlToLoad },
            sessionId,
          );
          await new Promise((r) => setTimeout(r, 95));
        }

        if (this.pageSession) {
          this.pageSession.loadedKey = key;
          this.pageSession.docWidth = params.viewportWidth;
          this.pageSession.docHeight = targetVpH;
        }
      }

      // Measure initial document dimensions before optional click / swipe
      const preEval = await this.sendCdp(
        "Runtime.evaluate",
        {
          expression: `(() => ({
            w: Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0, window.innerWidth, 1),
            h: Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0, ${targetVpH})
          }))()`,
          returnByValue: true,
        },
        sessionId,
      );
      const preSize = ((preEval.result as { value?: { w: number; h: number } })
        ?.value) ?? { w: params.viewportWidth, h: targetVpH };

      if (
        params.scrollDeltaY !== undefined &&
        Math.abs(params.scrollDeltaY) >= 4 &&
        this.pageSession
      ) {
        const prevW = this.pageSession.docWidth || preSize.w;
        const prevH = this.pageSession.docHeight || Math.min(preSize.h, 7600);
        const sx = Math.max(4, Math.min(prevW - 4, Math.round(((params.scrollXPct ?? 50) / 100) * prevW)));
        const sy = Math.max(4, Math.min(prevH - 4, Math.round(((params.scrollYPct ?? 50) / 100) * prevH)));
        const dy = Math.round(params.scrollDeltaY);

        // Check if element under (sx, sy) sits inside an inner overflow-y scrollable container;
        // if so, scroll it directly + wheel; otherwise dispatch touch/pointer vertical swipe for feed players!
        const scrolledInner = await this.sendCdp(
          "Runtime.evaluate",
          {
            expression: `(() => {
              let el = document.elementFromPoint(${sx}, ${sy});
              while (el && el !== document.body && el !== document.documentElement) {
                const st = window.getComputedStyle(el);
                if ((st.overflowY === "auto" || st.overflowY === "scroll") && el.scrollHeight > el.clientHeight + 2) {
                  const before = el.scrollTop;
                  el.scrollTop = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, before + (${dy})));
                  el.dispatchEvent(new Event("scroll", { bubbles: true }));
                  return true;
                }
                el = el.parentElement;
              }
              return false;
            })()`,
            returnByValue: true,
          },
          sessionId,
        );
        const didScrollInner = Boolean((scrolledInner.result as { value?: boolean })?.value);
        if (!didScrollInner) {
          await this.sendCdp(
            "Input.dispatchMouseEvent",
            { type: "mouseWheel", x: sx, y: sy, deltaX: 0, deltaY: dy },
            sessionId,
          ).catch(() => {});
          const swipeTravel = Math.max(-240, Math.min(240, -dy));
          const endY = Math.max(12, Math.min(prevH - 12, sy + swipeTravel));
          await this.sendCdp(
            "Input.dispatchTouchEvent",
            { type: "touchStart", touchPoints: [{ x: sx, y: sy, radiusX: 4, radiusY: 4, force: 1, id: 1 }] },
            sessionId,
          ).catch(() => {});
          for (let step = 1; step <= 4; step++) {
            const curY = Math.round(sy + ((endY - sy) * step) / 4);
            await this.sendCdp(
              "Input.dispatchTouchEvent",
              { type: "touchMove", touchPoints: [{ x: sx, y: curY, radiusX: 4, radiusY: 4, force: 1, id: 1 }] },
              sessionId,
            ).catch(() => {});
          }
          await this.sendCdp(
            "Input.dispatchTouchEvent",
            { type: "touchEnd", touchPoints: [] },
            sessionId,
          ).catch(() => {});
        }
        await new Promise((r) => setTimeout(r, 110));
      } else if (
        params.clickXPct !== undefined &&
        params.clickYPct !== undefined &&
        this.pageSession
      ) {
        const prevW = this.pageSession.docWidth || preSize.w;
        const prevH = this.pageSession.docHeight || Math.min(preSize.h, 7600);
        const x = Math.max(1, Math.round((params.clickXPct / 100) * prevW));
        const y = Math.max(1, Math.round((params.clickYPct / 100) * prevH));
        await this.sendCdp(
          "Input.dispatchMouseEvent",
          { type: "mouseMoved", x, y, button: "none" },
          sessionId,
        );
        await this.sendCdp(
          "Input.dispatchMouseEvent",
          {
            type: "mousePressed",
            x,
            y,
            button: "left",
            buttons: 1,
            clickCount: 1,
          },
          sessionId,
        );
        await this.sendCdp(
          "Input.dispatchMouseEvent",
          {
            type: "mouseReleased",
            x,
            y,
            button: "left",
            buttons: 0,
            clickCount: 1,
          },
          sessionId,
        );
        await new Promise((r) => setTimeout(r, 95));
      }

      // Re-measure full height & set exact viewport so full-page layout + hitBoxes match 1:1
      const measureRes = await this.sendCdp(
        "Runtime.evaluate",
        {
          expression: `(() => {
            // Capture the settled frame, not a mid-animation one: fast-forward the
            // finite animations a tap/load started (entrance effects, accordion
            // height). Paused and scroll-driven ones are left alone; infinite
            // ones throw on finish() and keep running.
            for (const a of document.getAnimations()) {
              if (a.playState !== "running" || a.timeline !== document.timeline) continue;
              try { a.finish(); } catch (e) {}
            }
            const docW = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0, window.innerWidth, 1);
            const rawScrollH = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0, ${targetVpH});
            const docH = Math.min(7600, rawScrollH);
            return { docW, docH };
          })()`,
          returnByValue: true,
        },
        sessionId,
      );
      const { docW, docH } = ((
        measureRes.result as { value?: { docW: number; docH: number } }
      )?.value) ?? { docW: params.viewportWidth, docH: targetVpH };

      const safeDpr = Math.min(
        SNAPSHOT_MAX_DPR,
        Math.max(1, Math.floor((7200 / docH) * 10) / 10),
      );
      const metricsChanged = await this.applyDeviceMetrics(sessionId, {
        width: params.viewportWidth,
        height: docH,
        deviceScaleFactor: safeDpr,
        mobile: params.viewportWidth <= 540,
      });
      if (metricsChanged) {
        await new Promise((r) => setTimeout(r, 35));
      }

      // A click can start a navigation whose DNS check outlasts the tap delay.
      if (page.urlSessions) {
        await Promise.all(page.navigationChecks);
        if (page.blocked) throw page.blocked;
        if (page.protocolError) throw page.protocolError;
      }

      // Extract exact DOM HitBoxes + currently visible [data-screen] names
      const hitRes = await this.sendCdp(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const docW = ${docW};
            const docH = ${docH};
            const clean = (s, n = 60) => {
              const t = String(s || "").replace(/\\s+/g, " ").trim();
              return t.length > n ? t.slice(0, n) + "…" : t;
            };
            const shortSel = (el) => {
              const tag = el.tagName.toLowerCase();
              if (el.id) return tag + "#" + el.id;
              const cls = typeof el.className === "string"
                ? el.className.split(/\\s+/).filter(Boolean).slice(0, 2)
                : [];
              return cls.length ? tag + "." + cls.join(".") : tag;
            };
            const buildDomPath = (el, stopEl) => {
              const parts = [];
              let cur = el;
              let depth = 0;
              while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 5) {
                let seg = shortSel(cur);
                if (!cur.id && cur.parentElement) {
                  const sameTag = Array.from(cur.parentElement.children).filter((c) => c.tagName === cur.tagName);
                  if (sameTag.length > 1) {
                    seg += ":nth-of-type(" + (sameTag.indexOf(cur) + 1) + ")";
                  }
                }
                parts.unshift(seg);
                if (cur === stopEl || cur === document.body) break;
                cur = cur.parentElement;
                depth += 1;
              }
              return parts.join(" > ");
            };
            const isHiddenChain = (el) => {
              let cur = el;
              while (cur && cur !== document.documentElement) {
                const st = window.getComputedStyle(cur);
                if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return true;
                if (cur.classList && (cur.classList.contains("hidden") || cur.classList.contains("hidden-el"))) return true;
                cur = cur.parentElement;
              }
              return false;
            };
            const activeScreens = [];
            for (const sEl of document.querySelectorAll("[data-screen]")) {
              if (isHiddenChain(sEl)) continue;
              const sr = sEl.getBoundingClientRect();
              if (sr.width < 20 || sr.height < 20) continue;
              const sName = clean(sEl.getAttribute("data-screen"), 80);
              if (sName && !activeScreens.includes(sName)) activeScreens.push(sName);
            }
            const pageTitle = clean(document.title, 80);

            const nodes = document.querySelectorAll("[data-part], button, a, input, select, textarea, [role='button']");
            const boxes = [];
            for (const el of nodes) {
              if (isHiddenChain(el)) continue;
              const r = el.getBoundingClientRect();
              if (r.width < 8 || r.height < 8) continue;
              const pageLeft = r.left + window.scrollX;
              const pageTop = r.top + window.scrollY;
              if (pageTop > docH || pageTop + r.height < 0) continue;

              const ds = el.closest("[data-screen]");
              const screenName = ds ? (clean(ds.getAttribute("data-screen"), 80) || "画板") : (pageTitle || "主画板");
              let sx = (pageLeft + r.width / 2) / docW * 100;
              let sy = (pageTop + r.height / 2) / docH * 100;
              if (ds) {
                const sr = ds.getBoundingClientRect();
                if (sr.width > 0 && sr.height > 0) {
                  sx = ((r.left + r.width / 2 - sr.left) / sr.width) * 100;
                  sy = ((r.top + r.height / 2 - sr.top) / sr.height) * 100;
                }
              }

              const partAttr = el.getAttribute("data-part");
              const rawText = clean(el.innerText || el.textContent || "", 84);
              const label = clean(partAttr || el.getAttribute("aria-label") || rawText || "", 56) || shortSel(el);
              boxes.push({
                screen: screenName,
                part: label,
                selector: shortSel(el),
                domPath: buildDomPath(el, ds || document.body),
                ...(rawText && rawText !== label ? { textSnippet: rawText } : {}),
                xPct: Math.round((pageLeft / docW) * 1000) / 10,
                yPct: Math.round((pageTop / docH) * 1000) / 10,
                wPct: Math.round((r.width / docW) * 1000) / 10,
                hPct: Math.round((r.height / docH) * 1000) / 10,
                screenXPct: Math.max(0, Math.min(100, Math.round(sx * 10) / 10)),
                screenYPct: Math.max(0, Math.min(100, Math.round(sy * 10) / 10)),
                area: Math.round(r.width * r.height)
              });
              if (boxes.length >= 180) break;
            }
            return { boxes, activeScreens, pageTitle, href: window.location.href };
          })()`,
          returnByValue: true,
        },
        sessionId,
      );

      const evalVal = ((hitRes.result as {
        value?: { boxes?: DomHitBox[]; activeScreens?: string[]; pageTitle?: string; href?: string };
      })?.value) ?? {};
      const hitBoxes = evalVal.boxes ?? [];
      const activeScreens = evalVal.activeScreens ?? [];
      const pageTitle = evalVal.pageTitle ?? "";

      // Chromium renders its own error page when a link fails to connect.
      if (page.urlSessions && !evalVal.href?.startsWith("chrome-error:")) {
        await assertAllowedFinalUrl(evalVal.href);
      }
      const shotRes = await this.sendCdp(
        "Page.captureScreenshot",
        {
          format: "jpeg",
          quality: SNAPSHOT_JPEG_QUALITY,
          clip: { x: 0, y: 0, width: docW, height: docH, scale: 1 },
          // The viewport is already sized to docH above, so the clip lies
          // inside it. captureBeyondViewport=true would make Chrome resize the
          // viewport for every capture, firing resize + relayout in 100vh apps.
          captureBeyondViewport: false,
        },
        sessionId,
      );
      const b64 = String(shotRes.data ?? "");

      if (this.pageSession) {
        this.pageSession.docWidth = docW;
        this.pageSession.docHeight = docH;
      }
      this.touchIdleTimer();

      return {
        imageDataUri: `data:image/jpeg;base64,${b64}`,
        docWidth: docW,
        docHeight: docH,
        hitBoxes,
        activeScreens,
        pageTitle,
      };
    };

    return this.runSerialized(async () => {
      const needsReload = !!params.resetSession || this.pageSession?.loadedKey !== key;
      if (params.sourceKind === "url" && needsReload) {
        await assertAllowedUrl(params.resolvedPath);
      }
      // Never leave a live URL document running with interception disabled.
      if (params.sourceKind === "file" && this.pageSession?.urlSessions) this.dispose();
      const page = await this.ensureStarted();
      try {
        const snapshot = await render(page, needsReload);
        if (page.urlSessions) {
          await Promise.all(page.navigationChecks);
          if (page.blocked) throw page.blocked;
          if (page.protocolError) throw page.protocolError;
        }
        return snapshot;
      } catch (err) {
        if (params.sourceKind === "url") await this.stopPage(page);
        throw page.blocked ?? page.protocolError ?? err;
      }
    });
  }
}

const singletonRenderer = new ZeroPortPipeBrowser();

export function disposeMobileRenderer(): void {
  singletonRenderer.dispose();
}

export async function renderMobilePrototypeSnapshot(params: {
  resolvedPath: string;
  sourceKind?: "file" | "url";
  viewportWidth: number;
  viewportHeight?: number;
  cleanChrome: boolean;
  clickXPct?: number;
  clickYPct?: number;
  scrollDeltaY?: number;
  scrollXPct?: number;
  scrollYPct?: number;
  resetSession?: boolean;
}): Promise<RenderMobilePrototypeOutput> {
  const target =
    params.sourceKind === "url"
      ? { kind: "url" as const, target: params.resolvedPath }
      : resolvePrototypeTarget(params.resolvedPath, null);

  if (target.kind === "url") {
    return singletonRenderer.renderOrInteract({
      resolvedPath: target.target,
      sourceKind: "url",
      bundledHtml: "",
      modifiedAt: "url",
      viewportWidth: params.viewportWidth,
      viewportHeight: params.viewportHeight ?? 520,
      cleanChrome: params.cleanChrome,
      clickXPct: params.clickXPct,
      clickYPct: params.clickYPct,
      scrollDeltaY: params.scrollDeltaY,
      scrollXPct: params.scrollXPct,
      scrollYPct: params.scrollYPct,
      resetSession: params.resetSession,
    });
  }

  const { canonicalPath, bundledHtml, byteSize, mtimeMs } =
    await getCachedBundledPrototype(target.target, null);
  return singletonRenderer.renderOrInteract({
    resolvedPath: canonicalPath,
    sourceKind: "file",
    bundledHtml,
    modifiedAt: `${byteSize}-${mtimeMs}`,
    viewportWidth: params.viewportWidth,
    viewportHeight: params.viewportHeight ?? 520,
    cleanChrome: params.cleanChrome,
    clickXPct: params.clickXPct,
    clickYPct: params.clickYPct,
    scrollDeltaY: params.scrollDeltaY,
    scrollXPct: params.scrollXPct,
    scrollYPct: params.scrollYPct,
    resetSession: params.resetSession,
  });
}
