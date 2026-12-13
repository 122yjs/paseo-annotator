import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  ScrollView,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { createElement, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Pressable,
  Text,
  useWindowDimensions,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from "react-native";
import {
  formatAnnotationsMarkdown,
  formatByteSize,
  normalizePrototypeUrl,
  type AnnotationPin,
} from "../shared/annotations";
import { instrumentHtmlForWebAnnotator } from "../shared/html-instrumenter";
import {
  assembleFullPrototypeHtml,
  loadHtmlPrototypeRpc,
  PROTOTYPE_HTML_CHUNK_CHARS,
  readPrototypeHtmlChunkRpc,
  renderMobilePrototypeRpc,
  submitPrototypeAnnotationsRpc,
  type DomHitBox,
  type LoadHtmlPrototypeOutput,
  type RenderMobilePrototypeOutput,
} from "../shared/rpc";

type RenderMobilePrototypeInput = {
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
};
import { prototypeAnnotatorSettings } from "../shared/settings";
import { saveHtmlStringToDevice } from "./encoding";
import { useProtoI18n } from "./i18n";

export type AnnotatorMode = "pin" | "box" | "interact";
export type StageViewportPreset = "responsive" | "tablet" | "mobile";

const INTERACT_SVG_ICON = {
  svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M4 4l7.07 17 2.51-7.39L21 11.07z"/><path d="M13.5 13.5L19 19"/></svg>`,
};

interface IframeDomNode {
  contentWindow?: {
    postMessage?: (message: unknown, targetOrigin: string) => void;
  } | null;
}

interface WindowMessageBridge {
  addEventListener?: (
    type: string,
    listener: (ev: { data?: unknown }) => void,
  ) => void;
  removeEventListener?: (
    type: string,
    listener: (ev: { data?: unknown }) => void,
  ) => void;
}

function makePinId(): string {
  return `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function clampPct(v: number): number {
  return Math.max(0, Math.min(100, Math.round(v * 10) / 10));
}

function isDarkSurface(hexOrRgb: string): boolean {
  const clean = hexOrRgb.trim().replace("#", "");
  if (/^[0-9a-fA-F]{6}$/.test(clean)) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    return (r * 299 + g * 587 + b * 114) / 1000 < 128;
  }
  return false;
}

function matchBestHitBox(
  hitBoxes: readonly DomHitBox[],
  xPct: number,
  yPct: number,
): DomHitBox | null {
  let best: DomHitBox | null = null;
  for (const b of hitBoxes) {
    if (
      xPct >= b.xPct &&
      xPct <= b.xPct + b.wPct &&
      yPct >= b.yPct &&
      yPct <= b.yPct + b.hPct
    ) {
      if (!best || b.area <= best.area) {
        best = b;
      }
    }
  }
  return best;
}

function matchEnclosedHitParts(
  hitBoxes: readonly DomHitBox[],
  left: number,
  top: number,
  width: number,
  height: number,
): {
  screen: string | null;
  part: string | null;
  selector?: string;
  domPath?: string;
  textSnippet?: string;
} {
  const names: string[] = [];
  let screen: string | null = null;
  let firstHit: DomHitBox | null = null;
  for (const b of hitBoxes) {
    const cx = b.xPct + b.wPct / 2;
    const cy = b.yPct + b.hPct / 2;
    if (cx >= left && cx <= left + width && cy >= top && cy <= top + height) {
      if (!firstHit) firstHit = b;
      if (!screen && b.screen) screen = b.screen;
      if (b.part && !names.includes(b.part)) {
        names.push(b.part);
        if (names.length >= 3) break;
      }
    }
  }
  return {
    screen,
    part: names.length > 0 ? names.join(" + ") : null,
    selector: firstHit?.selector,
    domPath: firstHit?.domPath,
    textSnippet: firstHit?.textSnippet,
  };
}

function normalizeScreenPrefix(screen: string): string {
  return (screen.split("·")[0] ?? "").trim();
}

function isPinOnActiveMobileScreen(
  pin: AnnotationPin,
  shot: RenderMobilePrototypeOutput,
  isActivePin: boolean,
): boolean {
  if (isActivePin) return true;
  const screens = shot.activeScreens ?? [];
  if (screens.length === 0) return true;
  const pinScreen = pin.screen.trim();
  const pinPrefix = normalizeScreenPrefix(pinScreen);
  for (const s of screens) {
    const cleanS = s.trim();
    if (cleanS === pinScreen) return true;
    const activePrefix = normalizeScreenPrefix(cleanS);
    if (activePrefix && pinPrefix && activePrefix === pinPrefix) {
      return true;
    }
  }
  if (shot.pageTitle && pinScreen === shot.pageTitle.trim()) {
    return true;
  }
  return false;
}

function resolveMobilePinGeometry(
  pin: AnnotationPin,
  effectiveMobileW: number,
): { cx: number; cy: number; cw?: number; ch?: number } {
  if (pin.canvasXPct !== undefined && pin.canvasYPct !== undefined) {
    return {
      cx: pin.canvasXPct,
      cy: pin.canvasYPct,
      cw: pin.canvasWPct ?? pin.wPct,
      ch: pin.canvasHPct ?? pin.hPct,
    };
  }
  // Remap legacy desktop-centered phone-frame body selections onto narrow mobile screen
  const rightEdge = pin.xPct + (pin.wPct ?? 0);
  if (
    effectiveMobileW <= 480 &&
    pin.selector === "body" &&
    pin.xPct >= 24 &&
    pin.xPct <= 40 &&
    rightEdge >= 60 &&
    rightEdge <= 78
  ) {
    return {
      cx: clampPct(((pin.xPct - 29.5) / 41) * 100),
      cy: clampPct(((pin.yPct - 5) / 90) * 100),
      cw: pin.wPct !== undefined ? clampPct((pin.wPct / 41) * 100) : undefined,
      ch: pin.hPct !== undefined ? clampPct((pin.hPct / 90) * 100) : undefined,
    };
  }
  return {
    cx: pin.xPct,
    cy: pin.yPct,
    cw: pin.wPct,
    ch: pin.hPct,
  };
}

export interface AgentTargetOption {
  id: string;
  title: string;
}

export interface PrototypeAnnotatorWorkspaceProps {
  rawPath: string;
  cwd?: string | null;
  agentId?: string | null;
  agentLabel?: string | null;
  agentOptions?: readonly AgentTargetOption[];
  onSelectAgent?: (agentId: string) => void;
  onBackToChat?: () => void;
  onChangePath?: (newPath: string) => void;
  theme: PluginTheme;
  platform: "ios" | "android" | "web";
  compact: boolean;
  stageHeight?: number;
  onSubmitted?: (sentToAgent: boolean) => void;
}

export function PrototypeAnnotatorWorkspace({
  rawPath,
  cwd,
  agentId,
  agentLabel,
  agentOptions,
  onSelectAgent,
  onBackToChat,
  onChangePath,
  theme,
  platform,
  compact,
  stageHeight,
  onSubmitted,
}: PrototypeAnnotatorWorkspaceProps) {
  const { t, locale } = useProtoI18n();
  const prefState = useSettings(prototypeAnnotatorSettings);
  const toast = useToast();
  const { width: winWidth, height: winHeight } = useWindowDimensions();
  const loadPrototype = useRpc(loadHtmlPrototypeRpc);
  const readPrototypeChunk = useRpc(readPrototypeHtmlChunkRpc);
  const renderMobilePrototype = useRpc(renderMobilePrototypeRpc);
  const submitAnnotations = useRpc(submitPrototypeAnnotationsRpc);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proto, setProto] = useState<LoadHtmlPrototypeOutput | null>(null);

  // Zero-port headless pipe snapshot for iOS / Android Native App
  const [mobileShot, setMobileShot] =
    useState<RenderMobilePrototypeOutput | null>(null);
  const [mobileRendering, setMobileRendering] = useState(false);
  const [mobileInteracting, setMobileInteracting] = useState(false);
  // Double-buffer: keep the previous frame painted underneath until the new
  // JPEG has decoded, so Android never flashes an empty canvas between taps.
  const [mobileBackdropUri, setMobileBackdropUri] = useState<string | null>(
    null,
  );
  const mobileShotRef = useRef<RenderMobilePrototypeOutput | null>(null);
  // Bumped whenever the prototype is (re)loaded so late results from a
  // previous target are never painted over the new one.
  const mobileGenRef = useRef(0);
  const showMobileShot = (next: RenderMobilePrototypeOutput | null) => {
    const prev = mobileShotRef.current;
    mobileShotRef.current = next;
    setMobileBackdropUri(
      next && prev && prev.imageDataUri !== next.imageDataUri
        ? prev.imageDataUri
        : null,
    );
    setMobileShot(next);
  };
  // Interaction queue: taps/swipes made while a render is in flight are kept
  // (latest tap wins, consecutive swipes are summed) instead of being dropped.
  const interactionBusyRef = useRef(false);
  const pendingInteractionRef = useRef<{
    gen: number;
    req: RenderMobilePrototypeInput;
  } | null>(null);
  const [mobileCanvasWidth, setMobileCanvasWidth] = useState(0);
  const [mobileStageHeight, setMobileStageHeight] = useState(0);
  const stageSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const lastRenderedVpRef = useRef<{ path: string; w: number; h: number } | null>(
    null,
  );

  const [mode, setMode] = useState<AnnotatorMode>("interact");
  const modeSeededRef = useRef(false);
  useEffect(() => {
    if (!modeSeededRef.current && prefState.status === "ready") {
      modeSeededRef.current = true;
      setMode(prefState.values.defaultMode);
    }
  }, [prefState]);
  const [cleanChrome, setCleanChrome] = useState(true);
  const [viewportPreset, setViewportPreset] =
    useState<StageViewportPreset>("responsive");
  const [pins, setPins] = useState<AnnotationPin[]>([]);
  const [activePinId, setActivePinId] = useState<string | null>(null);
  const [overallNote, setOverallNote] = useState("");
  const [showGlobalNote, setShowGlobalNote] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(!compact);
  const [pathPickerOpen, setPathPickerOpen] = useState(false);
  const [draftPathInput, setDraftPathInput] = useState(rawPath);
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [frameReadyCount, setFrameReadyCount] = useState(0);

  const [nativeDragRect, setNativeDragRect] = useState<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  } | null>(null);
  const tapStartRef = useRef<{
    pageX: number;
    pageY: number;
    lastPageX: number;
    lastPageY: number;
    locX: number;
    locY: number;
    moved: boolean;
    ts: number;
  } | null>(null);
  const webDragRef = useRef<{
    startX: number;
    startY: number;
    curX: number;
    curY: number;
    rect: { left: number; top: number; width: number; height: number };
  } | null>(null);

  const bridgeToken = useMemo(
    () => `tok-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`,
    [rawPath],
  );
  const iframeRef = useRef<IframeDomNode | null>(null);

  const isNarrowLayout = compact || winWidth < 900;
  const darkTheme = isDarkSurface(theme.colors.surface0);
  const canvasBackdrop = darkTheme ? "#0D1017" : "#EEF1F4";

  const isUrlSource = proto
    ? proto.sourceKind === "url"
    : Boolean(normalizePrototypeUrl(rawPath));
  const useSnapshotMode = platform !== "web" || isUrlSource;

  const fallbackStageW =
    platform === "web"
      ? Math.max(360, Math.min(1280, Math.round((winWidth || 1024) - (isNarrowLayout ? 24 : 340))))
      : Math.min(winWidth || 390, 540);
  const fallbackStageH = Math.max(
    560,
    Math.round((stageHeight || winHeight || 844) - (compact ? 148 : 88)),
  );
  const rawCanvasW = mobileCanvasWidth || fallbackStageW;
  const presetCapW =
    platform === "web" && useSnapshotMode
      ? viewportPreset === "mobile"
        ? 414
        : viewportPreset === "tablet"
          ? 840
          : rawCanvasW
      : rawCanvasW;
  const effectiveMobileW = Math.max(1, Math.min(rawCanvasW, presetCapW));
  const targetMobileVpW = Math.max(
    320,
    Math.min(1440, Math.round(effectiveMobileW)),
  );
  const targetMobileVpH = Math.max(
    560,
    Math.min(2400, Math.round(mobileStageHeight || fallbackStageH)),
  );

  useEffect(() => {
    setSidebarOpen(!isNarrowLayout);
  }, [isNarrowLayout]);

  useEffect(() => {
    setDraftPathInput(rawPath);
    const trimmed = rawPath.trim();
    if (!trimmed) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setProto(null);
    showMobileShot(null);
    mobileGenRef.current += 1;
    pendingInteractionRef.current = null;

    void (async () => {
      try {
        const willLikelyUseSnapshot =
          platform !== "web" || Boolean(normalizePrototypeUrl(trimmed));
        const loaded = await loadPrototype({
          rawPath: trimmed,
          cwd: cwd ?? null,
          omitHtml: willLikelyUseSnapshot,
          maxInlineChars: PROTOTYPE_HTML_CHUNK_CHARS,
        });
        if (cancelled) return;

        const needsSnapshot =
          platform !== "web" || loaded.sourceKind === "url";

        let finalProto = loaded;
        if (!needsSnapshot && !loaded.htmlComplete) {
          const fullHtml = await assembleFullPrototypeHtml(
            loaded,
            readPrototypeChunk,
            () => cancelled,
          );
          if (cancelled) return;
          finalProto = {
            ...loaded,
            bundledHtml: fullHtml,
            htmlComplete: true,
          };
        }

        setProto(finalProto);
        setPins(finalProto.savedPins ?? []);
        setOverallNote(finalProto.savedOverallNote ?? "");
        setShowGlobalNote(Boolean(finalProto.savedOverallNote?.trim()));
        setActivePinId(null);

        if (needsSnapshot) {
          setMobileRendering(true);
          try {
            const measuredW = stageSizeRef.current.w || fallbackStageW;
            const cappedW =
              platform === "web"
                ? viewportPreset === "mobile"
                  ? Math.min(414, measuredW)
                  : viewportPreset === "tablet"
                    ? Math.min(840, measuredW)
                    : measuredW
                : measuredW;
            const initW = Math.max(320, Math.min(1440, Math.round(cappedW)));
            const initH = Math.max(
              560,
              Math.min(
                2400,
                Math.round(stageSizeRef.current.h || fallbackStageH),
              ),
            );
            lastRenderedVpRef.current = {
              path: loaded.resolvedPath,
              w: initW,
              h: initH,
            };
            const snap = await renderMobilePrototype({
              resolvedPath: loaded.resolvedPath,
              sourceKind: loaded.sourceKind,
              viewportWidth: initW,
              viewportHeight: initH,
              cleanChrome: loaded.sourceKind === "url" ? false : true,
              resetSession: true,
            });
            if (!cancelled) showMobileShot(snap);
          } catch (renderErr) {
            if (!cancelled) {
              setError(
                renderErr instanceof Error
                  ? renderErr.message
                  : String(renderErr),
              );
            }
          } finally {
            if (!cancelled) setMobileRendering(false);
          }
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [rawPath, cwd, platform]);

  useEffect(() => {
    if (
      !useSnapshotMode ||
      !proto ||
      loading ||
      mobileRendering ||
      mobileInteracting ||
      (mobileCanvasWidth <= 0 && platform !== "web")
    ) {
      return;
    }
    const prev = lastRenderedVpRef.current;
    if (
      prev &&
      prev.path === proto.resolvedPath &&
      (Math.abs(prev.w - targetMobileVpW) > 8 ||
        Math.abs(prev.h - targetMobileVpH) > 16)
    ) {
      lastRenderedVpRef.current = {
        path: proto.resolvedPath,
        w: targetMobileVpW,
        h: targetMobileVpH,
      };
      void runMobileInteraction({});
    }
  }, [
    useSnapshotMode,
    platform,
    proto,
    loading,
    mobileRendering,
    mobileInteracting,
    mobileCanvasWidth,
    mobileStageHeight,
    targetMobileVpW,
    targetMobileVpH,
    cleanChrome,
  ]);

  const instrumentedHtml = useMemo(() => {
    if (!proto?.bundledHtml || useSnapshotMode) return "";
    return instrumentHtmlForWebAnnotator(proto.bundledHtml, bridgeToken, locale);
  }, [proto?.bundledHtml, useSnapshotMode, bridgeToken, locale]);

  // Web/Desktop postMessage listener
  useEffect(() => {
    if (platform !== "web") return;
    const win = globalThis as unknown as WindowMessageBridge;
    if (typeof win.addEventListener !== "function") return;

    const handleMessage = (ev: { data?: unknown }) => {
      const d = ev?.data as Record<string, unknown> | undefined;
      if (!d || d.source !== "paseo-proto-frame" || d.token !== bridgeToken) {
        return;
      }
      if (d.type === "ready") {
        setFrameReadyCount((c) => c + 1);
        return;
      }
      if (
        d.type === "set-mode" &&
        (d.mode === "interact" || d.mode === "pin" || d.mode === "box")
      ) {
        setMode(d.mode);
        return;
      }
      if (d.type === "select-pin" && typeof d.id === "string") {
        setActivePinId(d.id);
        return;
      }
      if (
        d.type === "update-pin-note" &&
        typeof d.id === "string" &&
        typeof d.note === "string"
      ) {
        const targetId = d.id;
        const nextNote = d.note;
        setPins((prev) =>
          prev.map((p) =>
            p.id === targetId
              ? { ...p, note: nextNote, sentAt: undefined }
              : p,
          ),
        );
        return;
      }
      if (d.type === "delete-pin" && typeof d.id === "string") {
        const targetId = d.id;
        setPins((prev) => {
          const next = prev.filter((p) => p.id !== targetId);
          setActivePinId((cur) =>
            cur === targetId ? (next[next.length - 1]?.id ?? null) : cur,
          );
          return next;
        });
        return;
      }
      if (d.type === "add-pin" && d.draft && typeof d.draft === "object") {
        const rawDraft = d.draft as Partial<AnnotationPin>;
        const newPin: AnnotationPin = {
          id: makePinId(),
          kind: rawDraft.kind === "box" ? "box" : "pin",
          screen: String(
            rawDraft.screen || proto?.title || t("studio.defaultScreen"),
          ),
          part: String(rawDraft.part || t("studio.defaultElement")),
          selector: rawDraft.selector ? String(rawDraft.selector) : undefined,
          domPath: rawDraft.domPath ? String(rawDraft.domPath) : undefined,
          textSnippet: rawDraft.textSnippet
            ? String(rawDraft.textSnippet)
            : undefined,
          xPct: clampPct(Number(rawDraft.xPct ?? 50)),
          yPct: clampPct(Number(rawDraft.yPct ?? 50)),
          wPct:
            rawDraft.kind === "box" && rawDraft.wPct !== undefined
              ? clampPct(Number(rawDraft.wPct))
              : undefined,
          hPct:
            rawDraft.kind === "box" && rawDraft.hPct !== undefined
              ? clampPct(Number(rawDraft.hPct))
              : undefined,
          note: "",
        };
        setPins((prev) => [...prev, newPin]);
        setActivePinId(newPin.id);
      }
    };

    win.addEventListener("message", handleMessage);
    return () => {
      win.removeEventListener?.("message", handleMessage);
    };
  }, [platform, bridgeToken, proto?.title]);

  useEffect(() => {
    if (platform !== "web") return;
    const contentWin = iframeRef.current?.contentWindow;
    if (contentWin && typeof contentWin.postMessage === "function") {
      contentWin.postMessage(
        {
          source: "paseo-proto-host",
          token: bridgeToken,
          type: "sync-state",
          mode,
          cleanChrome,
          pins,
          activePinId,
        },
        "*",
      );
    }
  }, [platform, bridgeToken, mode, cleanChrome, pins, activePinId, frameReadyCount]);

  const activePinIndex = useMemo(
    () => pins.findIndex((p) => p.id === activePinId),
    [pins, activePinId],
  );
  const activePin = activePinIndex >= 0 ? pins[activePinIndex] : null;

  const updatePin = (id: string, patch: Partial<AnnotationPin>) => {
    setPins((prev) =>
      prev.map((p) =>
        p.id === id
          ? {
              ...p,
              ...patch,
              ...(patch.note !== undefined ? { sentAt: undefined } : {}),
            }
          : p,
      ),
    );
  };

  const removePin = (id: string) => {
    setPins((prev) => {
      const next = prev.filter((p) => p.id !== id);
      if (activePinId === id) {
        setActivePinId(next[next.length - 1]?.id ?? null);
      }
      return next;
    });
  };

  const handleSaveOrSubmit = async (sendToAgent: boolean) => {
    if (!proto || submitting) return;
    setSubmitting(true);
    try {
      const approvedAsIs = pins.length === 0 && !overallNote.trim();
      const res = await submitAnnotations({
        resolvedPath: proto.resolvedPath,
        fileName: proto.fileName,
        agentId: agentId ?? null,
        pins,
        overallNote,
        approvedAsIs,
        sendToAgent,
        locale,
      });

      if (res.updatedPins) {
        setPins(res.updatedPins);
      }

      if (sendToAgent) {
        if (res.sentToAgent) {
          toast.show(
            pins.length > 0
              ? t("studio.toastSentPins", {
                  count: res.sentCount || pins.length,
                })
              : t("studio.toastSentApproved"),
            { variant: "success" },
          );
        } else {
          await copyText(res.markdown).catch(() => {});
          toast.show(t("studio.toastSavedCopied"), {
            variant: "info",
          });
        }
        onSubmitted?.(res.sentToAgent);
      } else {
        toast.show(t("studio.toastDraftSaved"), { variant: "success" });
      }
    } catch (err) {
      toast.error(
        t("studio.toastSubmitFailed", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleExportCurrentHtml = async () => {
    if (!proto) return;
    try {
      const fullHtml = proto.htmlComplete
        ? proto.bundledHtml
        : await assembleFullPrototypeHtml(proto, readPrototypeChunk);
      const msg = await saveHtmlStringToDevice(fullHtml, proto.fileName, {
        startedDownload: (name, size) =>
          t("save.startedDownload", { name, size }),
        openedShare: (name) => t("save.openedShare", { name }),
      });
      toast.show(msg, { variant: "success" });
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const handleCopyMarkdown = async () => {
    if (!proto) return;
    const md = formatAnnotationsMarkdown({
      fileName: proto.fileName,
      resolvedPath: proto.resolvedPath,
      pins,
      overallNote,
      approvedAsIs: pins.length === 0 && !overallNote.trim(),
      locale,
    });
    try {
      await copyText(md);
      toast.show(t("studio.toastCopied"), { variant: "success" });
    } catch {
      toast.error(t("studio.toastCopyFailed"));
    }
  };

  // Computed scaled image dimensions on Mobile Native
  const effectiveMobileH = useMemo(() => {
    if (!mobileShot) return targetMobileVpH;
    return Math.max(
      200,
      Math.round(effectiveMobileW * (mobileShot.docHeight / mobileShot.docWidth)),
    );
  }, [mobileShot, effectiveMobileW, targetMobileVpH]);

  const isFixedScreenProto = Boolean(
    mobileShot && mobileShot.docHeight <= targetMobileVpH + 16,
  );

  const handleRefreshSnapshot = async () => {
    if (!proto || !useSnapshotMode) return;
    await runMobileInteraction({ resetSession: true });
  };

  const runMobileInteraction = async (action: {
    resetSession?: boolean;
    clickXPct?: number;
    clickYPct?: number;
    scrollDeltaY?: number;
    scrollXPct?: number;
    scrollYPct?: number;
  }) => {
    if (!proto) return;
    const request: RenderMobilePrototypeInput = {
      resolvedPath: proto.resolvedPath,
      sourceKind: proto.sourceKind,
      viewportWidth: targetMobileVpW,
      viewportHeight: targetMobileVpH,
      cleanChrome: proto.sourceKind === "url" ? false : cleanChrome,
      ...action,
    };

    const gen = mobileGenRef.current;

    if (interactionBusyRef.current) {
      const queued = pendingInteractionRef.current;
      if (
        queued &&
        queued.gen === gen &&
        queued.req.scrollDeltaY !== undefined &&
        request.scrollDeltaY !== undefined
      ) {
        pendingInteractionRef.current = {
          gen,
          req: {
            ...request,
            scrollDeltaY: queued.req.scrollDeltaY + request.scrollDeltaY,
          },
        };
      } else {
        pendingInteractionRef.current = { gen, req: request };
      }
      return;
    }

    interactionBusyRef.current = true;
    setMobileInteracting(true);
    let next: { gen: number; req: RenderMobilePrototypeInput } | null = {
      gen,
      req: request,
    };
    try {
      while (next) {
        const current: { gen: number; req: RenderMobilePrototypeInput } = next;
        pendingInteractionRef.current = null;
        try {
          const updated = await renderMobilePrototype(current.req);
          // Drop results that belong to a previously loaded prototype.
          if (current.gen === mobileGenRef.current) {
            showMobileShot(updated);
          }
        } catch (err) {
          if (
            current.req.clickXPct !== undefined &&
            current.gen === mobileGenRef.current
          ) {
            toast.error(
              t("studio.toastInteractFailed", {
                error: err instanceof Error ? err.message : String(err),
              }),
            );
          }
          // Swipe / resize errors are transient; ignore them.
        }
        next = pendingInteractionRef.current;
      }
    } finally {
      interactionBusyRef.current = false;
      setMobileInteracting(false);
    }
  };

  const handleMobileSwipe = async (
    scrollDeltaY: number,
    scrollXPct: number,
    scrollYPct: number,
  ) => {
    if (!proto || !mobileShot) return;
    await runMobileInteraction({ scrollDeltaY, scrollXPct, scrollYPct });
  };

  const handleMobileTapAt = async (canvasXPct: number, canvasYPct: number) => {
    if (!proto || !mobileShot) return;

    if (mode === "interact") {
      await runMobileInteraction({ clickXPct: canvasXPct, clickYPct: canvasYPct });
      return;
    }

    const hit = matchBestHitBox(mobileShot.hitBoxes, canvasXPct, canvasYPct);
    const newPin: AnnotationPin = {
      id: makePinId(),
      kind: "pin",
      screen:
        hit?.screen ||
        mobileShot.activeScreens?.[0] ||
        proto.semanticScreens?.[0] ||
        mobileShot.pageTitle ||
        proto.title ||
        t("studio.defaultScreen"),
      part: hit?.part || t("studio.defaultElement"),
      selector: hit?.selector,
      domPath: hit?.domPath,
      textSnippet: hit?.textSnippet,
      xPct: hit ? hit.screenXPct : canvasXPct,
      yPct: hit ? hit.screenYPct : canvasYPct,
      canvasXPct,
      canvasYPct,
      note: "",
    };
    setPins((prev) => [...prev, newPin]);
    setActivePinId(newPin.id);
  };

  const commitBoxSelection = (rect: {
    startX: number;
    startY: number;
    curX: number;
    curY: number;
  }) => {
    if (!proto || !mobileShot) return;
    const left = clampPct(Math.min(rect.startX, rect.curX));
    const top = clampPct(Math.min(rect.startY, rect.curY));
    const w = clampPct(Math.abs(rect.curX - rect.startX));
    const h = clampPct(Math.abs(rect.curY - rect.startY));
    if (w < 2 && h < 2) {
      void handleMobileTapAt(rect.startX, rect.startY);
      return;
    }
    const enclosed = matchEnclosedHitParts(
      mobileShot.hitBoxes,
      left,
      top,
      w,
      h,
    );
    const newPin: AnnotationPin = {
      id: makePinId(),
      kind: "box",
      screen:
        enclosed.screen ||
        mobileShot.activeScreens?.[0] ||
        proto.semanticScreens?.[0] ||
        mobileShot.pageTitle ||
        proto.title ||
        t("studio.defaultScreen"),
      part: enclosed.part || t("studio.defaultRegion"),
      selector: enclosed.selector,
      domPath: enclosed.domPath,
      textSnippet: enclosed.textSnippet,
      xPct: left,
      yPct: top,
      wPct: w,
      hPct: h,
      canvasXPct: left,
      canvasYPct: top,
      canvasWPct: w,
      canvasHPct: h,
      note: "",
    };
    setPins((prev) => [...prev, newPin]);
    setActivePinId(newPin.id);
  };

  const onMobileImageTouchStart = (ev: GestureResponderEvent) => {
    const { pageX, pageY, locationX, locationY } = ev.nativeEvent;
    if (mode === "box") {
      const xPct = clampPct((locationX / effectiveMobileW) * 100);
      const yPct = clampPct((locationY / effectiveMobileH) * 100);
      setNativeDragRect({ startX: xPct, startY: yPct, curX: xPct, curY: yPct });
      return;
    }
    tapStartRef.current = {
      pageX,
      pageY,
      lastPageX: pageX,
      lastPageY: pageY,
      locX: locationX,
      locY: locationY,
      moved: false,
      ts: Date.now(),
    };
  };

  const onMobileImageTouchMove = (ev: GestureResponderEvent) => {
    if (mode === "box" && nativeDragRect) {
      const { locationX, locationY } = ev.nativeEvent;
      const xPct = clampPct((locationX / effectiveMobileW) * 100);
      const yPct = clampPct((locationY / effectiveMobileH) * 100);
      setNativeDragRect((prev) =>
        prev ? { ...prev, curX: xPct, curY: yPct } : null,
      );
      return;
    }
    if (tapStartRef.current) {
      tapStartRef.current.lastPageX = ev.nativeEvent.pageX;
      tapStartRef.current.lastPageY = ev.nativeEvent.pageY;
      const dx = ev.nativeEvent.pageX - tapStartRef.current.pageX;
      const dy = ev.nativeEvent.pageY - tapStartRef.current.pageY;
      if (Math.hypot(dx, dy) > 10) {
        tapStartRef.current.moved = true;
      }
    }
  };

  const onMobileImageTouchEnd = () => {
    if (mode === "box" && nativeDragRect && proto && mobileShot) {
      const rect = nativeDragRect;
      setNativeDragRect(null);
      commitBoxSelection(rect);
      return;
    }

    const start = tapStartRef.current;
    tapStartRef.current = null;
    if (!start) return;
    if (start.moved) {
      if (mode === "interact" && isFixedScreenProto) {
        const dx = start.lastPageX - start.pageX;
        const dy = start.lastPageY - start.pageY;
        if (Math.abs(dy) >= 24 && Math.abs(dy) > Math.abs(dx) * 1.15) {
          const sxPct = clampPct((start.locX / effectiveMobileW) * 100);
          const syPct = clampPct((start.locY / effectiveMobileH) * 100);
          void handleMobileSwipe(Math.round(-dy * 1.35), sxPct, syPct);
        }
      }
      return;
    }
    if (Date.now() - start.ts > 1500) return;
    const xPct = clampPct((start.locX / effectiveMobileW) * 100);
    const yPct = clampPct((start.locY / effectiveMobileH) * 100);
    void handleMobileTapAt(xPct, yPct);
  };

  const onWebSnapshotPointerDown = (ev: {
    button?: number;
    pointerId?: number;
    clientX: number;
    clientY: number;
    currentTarget: {
      getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
      setPointerCapture?: (pointerId: number) => void;
    };
  }) => {
    if (ev.button !== undefined && ev.button !== 0 && ev.button !== -1) return;
    const rect = ev.currentTarget.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    if (ev.pointerId !== undefined) {
      try {
        ev.currentTarget.setPointerCapture?.(ev.pointerId);
      } catch {
        // ignore
      }
    }
    const xPct = clampPct(((ev.clientX - rect.left) / rect.width) * 100);
    const yPct = clampPct(((ev.clientY - rect.top) / rect.height) * 100);
    webDragRef.current = { startX: xPct, startY: yPct, curX: xPct, curY: yPct, rect };
    if (mode === "box") {
      setNativeDragRect({ startX: xPct, startY: yPct, curX: xPct, curY: yPct });
    }
  };

  const onWebSnapshotPointerMove = (ev: { clientX: number; clientY: number }) => {
    const drag = webDragRef.current;
    if (!drag) return;
    const xPct = clampPct(((ev.clientX - drag.rect.left) / drag.rect.width) * 100);
    const yPct = clampPct(((ev.clientY - drag.rect.top) / drag.rect.height) * 100);
    drag.curX = xPct;
    drag.curY = yPct;
    if (mode === "box") {
      setNativeDragRect((prev) => (prev ? { ...prev, curX: xPct, curY: yPct } : null));
    }
  };

  const onWebSnapshotPointerUp = () => {
    const drag = webDragRef.current;
    webDragRef.current = null;
    if (!drag) return;
    if (mode === "box") {
      setNativeDragRect(null);
      commitBoxSelection(drag);
      return;
    }
    if (
      Math.abs(drag.curX - drag.startX) < 3 &&
      Math.abs(drag.curY - drag.startY) < 3
    ) {
      void handleMobileTapAt(drag.startX, drag.startY);
    }
  };

  const stageTargetMaxWidth =
    viewportPreset === "mobile"
      ? 414
      : viewportPreset === "tablet"
        ? 840
        : undefined;

  const renderSegmentItem = (
    id: AnnotatorMode,
    iconName: string,
    label: string,
    shortLabel: string,
  ) => {
    const active = mode === id;
    const activeBg = id === "interact" ? "#10B981" : "#F97316";
    const iconColor = active ? "#FFFFFF" : theme.colors.foregroundMuted;
    return (
      <Pressable
        key={id}
        accessibilityRole="button"
        onPress={() => {
          setMode(id);
          if (id === "interact") {
            setActivePinId(null);
          }
        }}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 4.5,
          paddingHorizontal: compact ? 9 : 11,
          height: 28,
          borderRadius: 7,
          backgroundColor: active ? activeBg : "transparent",
          opacity: pressed ? 0.8 : 1,
        })}
      >
        {id === "interact" ? (
          <Icon icon={INTERACT_SVG_ICON} size={13} color={iconColor} />
        ) : (
          <Icon name={iconName} size={13} color={iconColor} />
        )}
        <Text
          style={{
            fontSize: 12,
            fontWeight: active ? "700" : "500",
            color: active ? "#FFFFFF" : theme.colors.foregroundMuted,
          }}
        >
          {compact ? shortLabel : label}
        </Text>
      </Pressable>
    );
  };

  const renderIconButton = (
    iconName: string,
    label: string,
    onPress: () => void,
    active = false,
    badgeCount?: number,
  ) => (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
        height: 32,
        paddingHorizontal: badgeCount !== undefined ? 8 : 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
        opacity: pressed ? 0.75 : 1,
      })}
    >
      <Icon
        name={iconName}
        size={13.5}
        color={active ? theme.colors.accent : theme.colors.foreground}
      />
      {badgeCount !== undefined ? (
        <Text
          style={{
            fontSize: 11.5,
            fontWeight: "700",
            color: active ? theme.colors.accent : theme.colors.foreground,
          }}
        >
          {badgeCount}
        </Text>
      ) : null}
    </Pressable>
  );

  const unsentPinsCount = useMemo(
    () => pins.filter((p) => !p.sentAt).length,
    [pins],
  );
  const pendingSendCount = unsentPinsCount > 0 ? unsentPinsCount : pins.length;
  const hasSentPins = unsentPinsCount < pins.length;
  const hasFeedback = pins.length > 0 || Boolean(overallNote.trim());
  const isBusyLoading = loading || (useSnapshotMode && mobileRendering);

  return (
    <View
      style={{
        flex: 1,
        ...(stageHeight ? { height: stageHeight } : {}),
        backgroundColor: theme.colors.surface0,
      }}
    >
      {/* Single-Row Sleek Top Header (No 3-row wrapping on Mobile!) */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: compact ? "nowrap" : "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: compact ? 6 : 8,
          paddingHorizontal: compact ? 10 : 14,
          paddingVertical: 7,
          backgroundColor: theme.colors.surface1,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
        }}
      >
        {/* Desktop-only Left Cluster (Paseo's native nav bar already renders Back + Filename on Mobile!) */}
        {!compact ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              flexShrink: 1,
            }}
          >
            {onBackToChat ? (
              <Pressable
                accessibilityRole="button"
                onPress={onBackToChat}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  height: 30,
                  paddingHorizontal: 9,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  opacity: pressed ? 0.72 : 1,
                })}
              >
                <Icon
                  name="ArrowLeft"
                  size={13.5}
                  color={theme.colors.foreground}
                />
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: "600",
                    color: theme.colors.foreground,
                  }}
                >
                  {t("studio.backToChat")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              disabled={!onChangePath}
              onPress={() => {
                if (onChangePath) setPathPickerOpen((v) => !v);
              }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                maxWidth: 260,
                opacity: pressed && onChangePath ? 0.72 : 1,
              })}
            >
              <View
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: 6,
                  backgroundColor: "rgba(249, 115, 22, 0.14)",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Icon name="Layers" size={13} color="#F97316" />
              </View>
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 13,
                  fontWeight: "700",
                  color: theme.colors.foreground,
                  flexShrink: 1,
                }}
              >
                {proto?.fileName || t("studio.canvasFallback")}
              </Text>
            </Pressable>

            {agentId ? (
              <Pressable
                accessibilityRole="button"
                disabled={!agentOptions || agentOptions.length <= 1}
                onPress={() => setAgentPickerOpen((v) => !v)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  paddingHorizontal: 8,
                  height: 24,
                  borderRadius: 999,
                  backgroundColor: "rgba(16, 185, 129, 0.12)",
                }}
              >
                <View
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: "#10B981",
                  }}
                />
                <Text
                  numberOfLines={1}
                  style={{
                    maxWidth: 130,
                    fontSize: 11,
                    fontWeight: "600",
                    color: "#10B981",
                  }}
                >
                  {agentLabel || t("studio.connectedAgent")}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Mode Segmented Capsule */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              padding: 2.5,
              borderRadius: 10,
              backgroundColor: theme.colors.surface0,
              borderWidth: 1,
              borderColor: theme.colors.border,
              gap: 1,
            }}
          >
            {renderSegmentItem(
              "interact",
              "MousePointerClick",
              t("studio.modeInteract"),
              t("studio.modeInteractShort"),
            )}
            {renderSegmentItem(
              "pin",
              "MapPin",
              t("studio.modePin"),
              t("studio.modePinShort"),
            )}
            {renderSegmentItem(
              "box",
              "Scan",
              t("studio.modeBox"),
              t("studio.modeBoxShort"),
            )}
          </View>

          {!isNarrowLayout ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                padding: 2.5,
                borderRadius: 10,
                backgroundColor: theme.colors.surface0,
                borderWidth: 1,
                borderColor: theme.colors.border,
                gap: 2,
              }}
            >
              {(
                [
                  ["responsive", "Monitor", t("studio.vpResponsive")],
                  ["tablet", "Tablet", t("studio.vpTablet")],
                  ["mobile", "Smartphone", t("studio.vpMobile")],
                ] as const
              ).map(([preset, ic, tip]) => {
                const active = viewportPreset === preset;
                return (
                  <Pressable
                    key={preset}
                    accessibilityRole="button"
                    accessibilityLabel={tip}
                    onPress={() => setViewportPreset(preset)}
                    style={({ pressed }) => ({
                      width: 28,
                      height: 28,
                      borderRadius: 7,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: active
                        ? theme.colors.surface2
                        : "transparent",
                      opacity: pressed ? 0.75 : 1,
                    })}
                  >
                    <Icon
                      name={ic}
                      size={13.5}
                      color={
                        active
                          ? theme.colors.foreground
                          : theme.colors.foregroundMuted
                      }
                    />
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {platform === "web" && !compact && !isUrlSource ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("studio.cleanChromeA11y")}
              onPress={() => setCleanChrome((v) => !v)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                height: 32,
                paddingHorizontal: 9,
                borderRadius: 8,
                borderWidth: 1,
                borderColor: cleanChrome
                  ? "rgba(99, 102, 241, 0.45)"
                  : theme.colors.border,
                backgroundColor: cleanChrome
                  ? "rgba(99, 102, 241, 0.1)"
                  : theme.colors.surface0,
                opacity: pressed ? 0.75 : 1,
              })}
            >
              <Icon
                name="Sparkles"
                size={13}
                color={cleanChrome ? "#6366F1" : theme.colors.foregroundMuted}
              />
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: "600",
                  color: cleanChrome ? "#6366F1" : theme.colors.foregroundMuted,
                }}
              >
                {t("studio.cleanChrome")}
              </Text>
            </Pressable>
          ) : null}
        </View>

        {/* Right Cluster: Compact Drawer Toggle + Primary Submit */}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {compact && onChangePath
            ? renderIconButton(
                "FolderOpen",
                t("studio.switchPath"),
                () => setPathPickerOpen((v) => !v),
                pathPickerOpen,
              )
            : null}
          {useSnapshotMode && proto
            ? renderIconButton(
                "RefreshCw",
                t("studio.refreshSnapshot"),
                () => {
                  void handleRefreshSnapshot();
                },
                mobileInteracting,
              )
            : null}
          {!compact && proto
            ? renderIconButton("Copy", t("studio.copyMd"), () => {
                void handleCopyMarkdown();
              })
            : null}
          {!compact && proto && !isUrlSource
            ? renderIconButton(
                "Download",
                t("studio.downloadHtml", { size: formatByteSize(proto.byteSize) }),
                () => {
                  void handleExportCurrentHtml();
                },
              )
            : null}

          {renderIconButton(
            "PanelRight",
            t("studio.drawer"),
            () => setSidebarOpen((v) => !v),
            sidebarOpen,
            pins.length,
          )}

          <Pressable
            accessibilityRole="button"
            disabled={!proto || submitting}
            onPress={() => void handleSaveOrSubmit(true)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              height: 32,
              paddingHorizontal: compact ? 10 : 13,
              borderRadius: 8,
              backgroundColor: hasFeedback ? "#10B981" : theme.colors.accent,
              opacity: !proto || submitting ? 0.55 : pressed ? 0.85 : 1,
            })}
          >
            {submitting ? (
              <ActivityIndicator size="small" color="#FFFFFF" />
            ) : (
              <Icon
                name={hasFeedback ? "Send" : "Check"}
                size={13}
                color={hasFeedback ? "#FFFFFF" : theme.colors.accentForeground}
              />
            )}
            <Text
              style={{
                fontSize: 12,
                fontWeight: "700",
                color: hasFeedback ? "#FFFFFF" : theme.colors.accentForeground,
              }}
            >
              {submitting
                ? t("studio.sending")
                : agentId
                  ? hasFeedback
                    ? compact
                      ? t("studio.sendShort")
                      : t("studio.sendToAgent")
                    : compact
                      ? t("studio.approveShort")
                      : t("studio.approveBtn")
                  : t("studio.saveOnly")}
            </Text>
            {pendingSendCount > 0 ? (
              <View
                style={{
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 999,
                  backgroundColor: "rgba(255,255,255,0.24)",
                }}
              >
                <Text
                  style={{
                    fontSize: 10.5,
                    fontWeight: "800",
                    color: "#FFFFFF",
                  }}
                >
                  {pendingSendCount}
                </Text>
              </View>
            ) : null}
          </Pressable>
        </View>
      </View>

      {/* Optional Path Switcher (Desktop) */}
      {pathPickerOpen && onChangePath ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 14,
            paddingVertical: 8,
            backgroundColor: theme.colors.surface1,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
          }}
        >
          <Icon
            name="FolderOpen"
            size={14}
            color={theme.colors.foregroundMuted}
          />
          <TextInput
            value={draftPathInput}
            onChangeText={setDraftPathInput}
            onSubmitEditing={() => {
              if (draftPathInput.trim()) {
                onChangePath(draftPathInput.trim());
                setPathPickerOpen(false);
              }
            }}
            placeholder={t("studio.pathPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              flex: 1,
              height: 32,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              paddingHorizontal: 10,
              fontSize: 12.5,
            }}
          />
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              if (draftPathInput.trim()) {
                onChangePath(draftPathInput.trim());
                setPathPickerOpen(false);
              }
            }}
            style={{
              height: 32,
              paddingHorizontal: 12,
              borderRadius: 7,
              backgroundColor: theme.colors.accent,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text
              style={{
                fontSize: 12,
                fontWeight: "600",
                color: theme.colors.accentForeground,
              }}
            >
              {t("studio.switchPath")}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {/* Optional Session Selector Strip */}
      {agentPickerOpen && agentOptions && agentOptions.length > 1 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{
            maxHeight: 40,
            backgroundColor: theme.colors.surface1,
            borderBottomWidth: 1,
            borderBottomColor: theme.colors.border,
          }}
          contentContainerStyle={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 14,
            gap: 6,
          }}
        >
          <Text style={{ fontSize: 11.5, color: theme.colors.foregroundMuted }}>
            {t("studio.targetSession")}
          </Text>
          {agentOptions.map((opt) => {
            const active = opt.id === agentId;
            return (
              <Pressable
                key={opt.id}
                onPress={() => {
                  onSelectAgent?.(opt.id);
                  setAgentPickerOpen(false);
                }}
                style={{
                  paddingHorizontal: 9,
                  paddingVertical: 3.5,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: active ? "#10B981" : theme.colors.border,
                  backgroundColor: active
                    ? "rgba(16,185,129,0.12)"
                    : theme.colors.surface0,
                }}
              >
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: active ? "700" : "500",
                    color: active ? "#10B981" : theme.colors.foreground,
                  }}
                >
                  {opt.title}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}

      {/* Main Studio Body: Flex 1 Canvas + Flush Inspector Drawer */}
      <View
        style={{
          flex: 1,
          minHeight: 0,
          flexDirection: isNarrowLayout ? "column" : "row",
        }}
      >
        {/* Canvas Stage */}
        <View
          onLayout={
            useSnapshotMode
              ? (ev: LayoutChangeEvent) => {
                  const { width: w, height: h } = ev.nativeEvent.layout;
                  if (w > 0) {
                    stageSizeRef.current.w = w;
                    setMobileCanvasWidth((prev) =>
                      Math.abs(prev - w) > 1 ? w : prev,
                    );
                  }
                  if (h > 0 && !sidebarOpen && !activePinId) {
                    stageSizeRef.current.h = h;
                    setMobileStageHeight((prev) =>
                      Math.abs(prev - h) > 1 ? h : prev,
                    );
                  }
                }
              : undefined
          }
          style={{
            flex: 1,
            minHeight: 0,
            backgroundColor: canvasBackdrop,
            alignItems: "center",
            justifyContent: "center",
            padding:
              !useSnapshotMode && viewportPreset === "responsive"
                ? 0
                : useSnapshotMode && platform !== "web"
                  ? 0
                  : viewportPreset === "responsive"
                    ? 0
                    : isNarrowLayout
                      ? 6
                      : 16,
          }}
        >
          {isBusyLoading ? (
            <View style={{ alignItems: "center", gap: 10 }}>
              <ActivityIndicator color={theme.colors.accent} />
              <Text
                style={{ fontSize: 12.5, color: theme.colors.foregroundMuted }}
              >
                {useSnapshotMode
                  ? t("studio.loadingMobile")
                  : t("studio.loadingWeb")}
              </Text>
            </View>
          ) : error || !proto ? (
            <View
              style={{
                alignItems: "center",
                padding: 24,
                gap: 12,
                maxWidth: 420,
              }}
            >
              <Icon
                name="AlertCircle"
                size={26}
                color={theme.colors.statusDanger}
              />
              <Text
                selectable
                style={{
                  fontSize: 13,
                  color: theme.colors.statusDanger,
                  textAlign: "center",
                }}
              >
                {error || t("studio.selectFile")}
              </Text>
              {onChangePath ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => setPathPickerOpen(true)}
                  style={({ pressed }) => ({
                    height: 32,
                    paddingHorizontal: 14,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                    opacity: pressed ? 0.75 : 1,
                  })}
                >
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: "600",
                      color: theme.colors.foreground,
                    }}
                  >
                    {t("studio.switchPath")}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          ) : !useSnapshotMode ? (
            <View
              style={{
                width: "100%",
                maxWidth: stageTargetMaxWidth,
                flex: 1,
                backgroundColor: "#FFFFFF",
                borderRadius: viewportPreset === "responsive" ? 0 : 16,
                borderWidth: viewportPreset === "responsive" ? 0 : 1,
                borderColor: theme.colors.border,
                overflow: "hidden",
              }}
            >
              {createElement("iframe", {
                ref: iframeRef,
                title: proto.title || proto.fileName,
                srcDoc: instrumentedHtml,
                sandbox: "allow-scripts",
                referrerPolicy: "no-referrer",
                onLoad: () => setFrameReadyCount((c) => c + 1),
                style: {
                  width: "100%",
                  height: "100%",
                  border: "none",
                  display: "block",
                  backgroundColor: "#FFFFFF",
                },
              })}
            </View>
          ) : mobileShot ? (
            <View
              style={{
                flex: 1,
                width: "100%",
                alignItems: "center",
              }}
            >
              <ScrollView
                style={{
                  flex: 1,
                  width: "100%",
                }}
                contentContainerStyle={
                  platform === "web"
                    ? { alignItems: "center" }
                    : undefined
                }
                scrollEnabled={
                  mode !== "box" &&
                  !(
                    mode === "interact" &&
                    isFixedScreenProto &&
                    !sidebarOpen &&
                    !activePin
                  )
                }
                showsVerticalScrollIndicator
              >
                <View
                  style={{
                    width: effectiveMobileW,
                    height: effectiveMobileH,
                    position: "relative",
                    backgroundColor: "#FFFFFF",
                  }}
                >
                  {platform === "web" ? (
                    createElement(
                      "div",
                      {
                        onPointerDown: onWebSnapshotPointerDown,
                        onPointerMove: onWebSnapshotPointerMove,
                        onPointerUp: onWebSnapshotPointerUp,
                        onPointerCancel: () => {
                          if (webDragRef.current) {
                            webDragRef.current = null;
                            setNativeDragRect(null);
                          }
                        },
                        style: {
                          width: effectiveMobileW,
                          height: effectiveMobileH,
                          userSelect: "none",
                          touchAction: mode === "box" ? "none" : "pan-y",
                          cursor: mode === "interact" ? "pointer" : "crosshair",
                        },
                      },
                      createElement("img", {
                        src: mobileShot.imageDataUri,
                        alt: proto.title || proto.fileName,
                        draggable: false,
                        style: {
                          width: effectiveMobileW,
                          height: effectiveMobileH,
                          display: "block",
                          pointerEvents: "none",
                        },
                      }),
                    )
                  ) : (
                    <View
                      onTouchStart={onMobileImageTouchStart}
                      onTouchMove={onMobileImageTouchMove}
                      onTouchEnd={onMobileImageTouchEnd}
                      onTouchCancel={() => {
                        tapStartRef.current = null;
                        setNativeDragRect(null);
                      }}
                      style={{
                        width: effectiveMobileW,
                        height: effectiveMobileH,
                      }}
                    >
                      {mobileBackdropUri ? (
                        <Image
                          source={{ uri: mobileBackdropUri }}
                          resizeMode="stretch"
                          fadeDuration={0}
                          style={{
                            position: "absolute",
                            left: 0,
                            top: 0,
                            width: effectiveMobileW,
                            height: effectiveMobileH,
                          }}
                        />
                      ) : null}
                      <Image
                        source={{ uri: mobileShot.imageDataUri }}
                        resizeMode="stretch"
                        fadeDuration={0}
                        onLoad={() => setMobileBackdropUri(null)}
                        style={{
                          width: effectiveMobileW,
                          height: effectiveMobileH,
                        }}
                      />
                    </View>
                  )}

                  {/* Live drag box preview on iOS/Android */}
                  {nativeDragRect && mode === "box" ? (
                    <View
                      pointerEvents="none"
                      style={{
                        position: "absolute",
                        left: `${Math.min(nativeDragRect.startX, nativeDragRect.curX)}%`,
                        top: `${Math.min(nativeDragRect.startY, nativeDragRect.curY)}%`,
                        width: `${Math.abs(nativeDragRect.curX - nativeDragRect.startX)}%`,
                        height: `${Math.abs(nativeDragRect.curY - nativeDragRect.startY)}%`,
                        borderWidth: 1.5,
                        borderStyle: "dashed",
                        borderColor: "#F97316",
                        backgroundColor: "rgba(249, 115, 22, 0.14)",
                        borderRadius: 10,
                      }}
                    />
                  ) : null}

                  {/* Anchored Pins & Boxes on Mobile Canvas:
                      - In 'interact' mode: completely hidden unless user explicitly selected an activePin to inspect
                      - In 'pin'/'box' mode: filtered to active [data-screen]; inactive boxes show compact #N pills instead of overlapping dashed spiderwebs */}
                  <View
                    pointerEvents={mode === "interact" ? "none" : "box-none"}
                    style={{
                      position: "absolute",
                      top: 0,
                      right: 0,
                      bottom: 0,
                      left: 0,
                    }}
                  >
                    {pins.map((p, idx) => {
                      const isAct = p.id === activePinId;
                      if (mode === "interact" && !isAct) {
                        return null;
                      }
                      if (!isPinOnActiveMobileScreen(p, mobileShot, isAct)) {
                        return null;
                      }

                      const { cx, cy, cw, ch } = resolveMobilePinGeometry(
                        p,
                        effectiveMobileW,
                      );

                      if (p.kind === "box" && cw && ch && isAct) {
                        const tagInside = cy < 3.5;
                        return (
                          <Pressable
                            key={p.id}
                            onPress={() => setActivePinId(p.id)}
                            style={{
                              position: "absolute",
                              left: `${cx}%`,
                              top: `${cy}%`,
                              width: `${cw}%`,
                              height: `${ch}%`,
                              borderWidth: 1.8,
                              borderStyle: "solid",
                              borderColor: "#10B981",
                              backgroundColor: "rgba(16,185,129,0.12)",
                              borderRadius: 10,
                            }}
                          >
                            <View
                              style={{
                                position: "absolute",
                                top: tagInside ? 4 : -11,
                                left: tagInside ? 4 : -2,
                                paddingHorizontal: 6,
                                height: 20,
                                borderRadius: 999,
                                backgroundColor: "#10B981",
                                borderWidth: 2,
                                borderColor: "#FFFFFF",
                                alignItems: "center",
                                justifyContent: "center",
                              }}
                            >
                              <Text
                                style={{
                                  color: "#FFFFFF",
                                  fontSize: 10.5,
                                  fontWeight: "800",
                                }}
                              >
                                #{idx + 1}
                              </Text>
                            </View>
                          </Pressable>
                        );
                      }

                      if (p.kind === "box") {
                        const pillX = Math.max(1.5, Math.min(89, cx));
                        const pillY = Math.max(1.5, Math.min(94, cy));
                        return (
                          <Pressable
                            key={p.id}
                            onPress={() => setActivePinId(p.id)}
                            style={{
                              position: "absolute",
                              left: `${pillX}%`,
                              top: `${pillY}%`,
                              paddingHorizontal: 6.5,
                              height: 22,
                              borderRadius: 999,
                              backgroundColor: p.sentAt ? "#64748B" : "#F97316",
                              opacity: p.sentAt ? 0.8 : 1,
                              borderWidth: 2,
                              borderColor: "#FFFFFF",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Text
                              style={{
                                color: "#FFFFFF",
                                fontSize: 10.5,
                                fontWeight: "800",
                              }}
                            >
                              #{idx + 1}
                            </Text>
                          </Pressable>
                        );
                      }

                      const pinX = Math.max(3.5, Math.min(96.5, cx));
                      const pinY = Math.max(2.5, Math.min(96.5, cy));
                      return (
                        <Pressable
                          key={p.id}
                          onPress={() => setActivePinId(p.id)}
                          style={{
                            position: "absolute",
                            left: `${pinX}%`,
                            top: `${pinY}%`,
                            marginLeft: -13,
                            marginTop: -13,
                            width: 26,
                            height: 26,
                            borderRadius: 13,
                            backgroundColor: isAct
                              ? "#10B981"
                              : p.sentAt
                                ? "#64748B"
                                : "#F97316",
                            opacity: !isAct && p.sentAt ? 0.8 : 1,
                            borderWidth: 2,
                            borderColor: "#FFFFFF",
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Text
                            style={{
                              color: "#FFFFFF",
                              fontSize: 11.5,
                              fontWeight: "800",
                            }}
                          >
                            {idx + 1}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              </ScrollView>

              {mobileInteracting ? (
                <View
                  pointerEvents="none"
                  style={{
                    position: "absolute",
                    top: 10,
                    alignSelf: "center",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 6,
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 999,
                    backgroundColor: "rgba(15, 23, 42, 0.84)",
                  }}
                >
                  <ActivityIndicator size="small" color="#FFFFFF" />
                  <Text
                    style={{
                      color: "#FFFFFF",
                      fontSize: 11.5,
                      fontWeight: "600",
                    }}
                  >
                    {t("studio.respondingInteract")}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        {/* Right / Bottom Inspector Drawer */}
        {sidebarOpen && proto ? (
          <View
            style={{
              width: isNarrowLayout ? "100%" : 308,
              ...(isNarrowLayout ? { height: 280 } : {}),
              backgroundColor: theme.colors.surface1,
              borderLeftWidth: isNarrowLayout ? 0 : 1,
              borderTopWidth: isNarrowLayout ? 1 : 0,
              borderColor: theme.colors.border,
              display: "flex",
              flexDirection: "column",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 14,
                paddingVertical: 9,
                borderBottomWidth: 1,
                borderBottomColor: theme.colors.border,
              }}
            >
              <View
                style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
              >
                <Text
                  style={{
                    fontSize: 12.5,
                    fontWeight: "700",
                    color: theme.colors.foreground,
                  }}
                >
                  {t("studio.listHeader", { count: pins.length })}
                </Text>
              </View>

              <View
                style={{ flexDirection: "row", alignItems: "center", gap: 10 }}
              >
                {compact ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      void handleExportCurrentHtml();
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11.5,
                        fontWeight: "600",
                        color: theme.colors.foregroundMuted,
                      }}
                    >
                      {t("studio.exportHtml")}
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  accessibilityRole="button"
                  onPress={() => setShowGlobalNote((v) => !v)}
                >
                  <Text
                    style={{
                      fontSize: 11.5,
                      fontWeight: "600",
                      color: showGlobalNote
                        ? "#10B981"
                        : theme.colors.foregroundMuted,
                    }}
                  >
                    {t("studio.globalNoteToggle")}
                  </Text>
                </Pressable>

                {hasSentPins ? (
                  <Pressable
                    accessibilityRole="button"
                    onPress={() => {
                      setPins((prev) => prev.filter((p) => !p.sentAt));
                      setActivePinId(null);
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 11.5,
                        fontWeight: "600",
                        color: theme.colors.foregroundMuted,
                      }}
                    >
                      {t("studio.clearSent")}
                    </Text>
                  </Pressable>
                ) : null}

                {pins.length > 0 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={t("studio.clearAllA11y")}
                    onPress={() => {
                      setPins([]);
                      setActivePinId(null);
                    }}
                  >
                    <Icon
                      name="Trash2"
                      size={13.5}
                      color={theme.colors.foregroundMuted}
                    />
                  </Pressable>
                ) : null}
              </View>
            </View>

            <ScrollView
              style={{ flex: 1 }}
              contentContainerStyle={{ padding: 12, gap: 8 }}
            >
              {showGlobalNote ? (
                <View
                  style={{
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: theme.colors.border,
                    backgroundColor: theme.colors.surface0,
                    padding: 10,
                    gap: 6,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11.5,
                      fontWeight: "600",
                      color: theme.colors.foregroundMuted,
                    }}
                  >
                    {t("studio.globalNoteTitle")}
                  </Text>
                  <TextInput
                    value={overallNote}
                    onChangeText={setOverallNote}
                    placeholder={t("studio.globalNotePlaceholder")}
                    placeholderTextColor={theme.colors.foregroundMuted}
                    multiline
                    style={{
                      minHeight: 48,
                      color: theme.colors.foreground,
                      fontSize: 12.5,
                      padding: 0,
                      textAlignVertical: "top",
                    }}
                  />
                </View>
              ) : null}

              {pins.length === 0 ? (
                <View
                  style={{
                    paddingVertical: 28,
                    paddingHorizontal: 16,
                    alignItems: "center",
                    gap: 9,
                  }}
                >
                  {mode === "interact" ? (
                    <Icon icon={INTERACT_SVG_ICON} size={18} color="#10B981" />
                  ) : (
                    <Icon
                      name="MapPin"
                      size={18}
                      color="#F97316"
                    />
                  )}
                  <Text
                    style={{
                      fontSize: 12.5,
                      fontWeight: "600",
                      color: theme.colors.foreground,
                    }}
                  >
                    {mode === "interact"
                      ? t("studio.emptyInteractTitle")
                      : t("studio.emptyPinTitle")}
                  </Text>
                  <Text
                    style={{
                      fontSize: 11.5,
                      color: theme.colors.foregroundMuted,
                      textAlign: "center",
                      lineHeight: 17,
                    }}
                  >
                    {mode === "interact"
                      ? t("studio.emptyInteractHint")
                      : t("studio.emptyPinHint")}
                  </Text>
                  {mode === "interact" ? (
                    <Pressable
                      accessibilityRole="button"
                      onPress={() => setMode("pin")}
                      style={({ pressed }) => ({
                        marginTop: 2,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        height: 30,
                        paddingHorizontal: 12,
                        borderRadius: 8,
                        borderWidth: 1,
                        borderColor: "rgba(249, 115, 22, 0.42)",
                        backgroundColor: "rgba(249, 115, 22, 0.12)",
                        opacity: pressed ? 0.78 : 1,
                      })}
                    >
                      <Icon name="MapPin" size={12.5} color="#F97316" />
                      <Text
                        style={{
                          fontSize: 12,
                          fontWeight: "600",
                          color: "#F97316",
                        }}
                      >
                        {t("studio.switchToPin")}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              ) : (
                pins.map((pin, idx) => {
                  const isAct = pin.id === activePinId;
                  return (
                    <Pressable
                      key={pin.id}
                      onPress={() => setActivePinId(pin.id)}
                      style={{
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: isAct ? "#10B981" : theme.colors.border,
                        backgroundColor: theme.colors.surface0,
                        padding: 10,
                        gap: 6,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 6,
                        }}
                      >
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 6,
                            flex: 1,
                          }}
                        >
                          <View
                            style={{
                              minWidth: 20,
                              height: 20,
                              paddingHorizontal: 5,
                              borderRadius: 999,
                              backgroundColor: isAct
                                ? "#10B981"
                                : pin.sentAt
                                  ? "#64748B"
                                  : "#F97316",
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                          >
                            <Text
                              style={{
                                fontSize: 10.5,
                                fontWeight: "800",
                                color: "#FFFFFF",
                              }}
                            >
                              {idx + 1}
                            </Text>
                          </View>
                          <Text
                            numberOfLines={1}
                            style={{
                              fontSize: 12.5,
                              fontWeight: "600",
                              color: theme.colors.foreground,
                              flex: 1,
                            }}
                          >
                            {pin.part}
                          </Text>
                          {pin.sentAt ? (
                            <View
                              style={{
                                paddingHorizontal: 5,
                                paddingVertical: 1,
                                borderRadius: 4,
                                backgroundColor: theme.colors.surface2,
                              }}
                            >
                              <Text
                                style={{
                                  fontSize: 10,
                                  fontWeight: "600",
                                  color: theme.colors.foregroundMuted,
                                }}
                              >
                                {t("studio.sentBadge")}
                              </Text>
                            </View>
                          ) : null}
                        </View>

                        <Pressable
                          accessibilityRole="button"
                          onPress={() => removePin(pin.id)}
                          style={{ padding: 2 }}
                        >
                          <Icon
                            name="X"
                            size={13.5}
                            color={theme.colors.foregroundMuted}
                          />
                        </Pressable>
                      </View>

                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: 11,
                          color: theme.colors.foregroundMuted,
                        }}
                      >
                        {pin.screen} · {pin.xPct}%, {pin.yPct}%
                      </Text>

                      <TextInput
                        value={pin.note}
                        onChangeText={(txt) => updatePin(pin.id, { note: txt })}
                        placeholder={t("studio.notePlaceholder")}
                        placeholderTextColor={theme.colors.foregroundMuted}
                        multiline
                        style={{
                          minHeight: 40,
                          borderTopWidth: 1,
                          borderTopColor: theme.colors.border,
                          paddingTop: 6,
                          color: theme.colors.foreground,
                          fontSize: 12.5,
                          textAlignVertical: "top",
                        }}
                      />
                    </Pressable>
                  );
                })
              )}
            </ScrollView>

            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 12,
                paddingVertical: 8,
                borderTopWidth: 1,
                borderTopColor: theme.colors.border,
                gap: 8,
              }}
            >
              <Pressable
                accessibilityRole="button"
                disabled={submitting}
                onPress={() => void handleSaveOrSubmit(false)}
                style={{
                  paddingHorizontal: 10,
                  height: 32,
                  borderRadius: 8,
                  borderWidth: 1,
                  borderColor: theme.colors.border,
                  backgroundColor: theme.colors.surface0,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 12,
                    fontWeight: "600",
                    color: theme.colors.foregroundMuted,
                  }}
                >
                  {t("studio.saveDraft")}
                </Text>
              </Pressable>

              <Pressable
                accessibilityRole="button"
                disabled={submitting}
                onPress={() => void handleSaveOrSubmit(true)}
                style={{
                  flex: 1,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,
                  height: 32,
                  borderRadius: 8,
                  backgroundColor: hasFeedback ? "#10B981" : theme.colors.accent,
                }}
              >
                <Icon
                  name={hasFeedback ? "Send" : "Check"}
                  size={13}
                  color={hasFeedback ? "#FFFFFF" : theme.colors.accentForeground}
                />
                <Text
                  style={{
                    fontSize: 12.5,
                    fontWeight: "700",
                    color: hasFeedback
                      ? "#FFFFFF"
                      : theme.colors.accentForeground,
                  }}
                >
                  {agentId
                    ? hasFeedback
                      ? t("studio.sendCountToAgent", {
                          count: pendingSendCount,
                        })
                      : t("studio.approveNotify")
                    : t("studio.saveAndCopy")}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}
      </View>

      {/* Mobile Bottom Quick-Note Bar when Drawer is Closed */}
      {isNarrowLayout && !sidebarOpen && activePin ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: 12,
            paddingVertical: 8,
            backgroundColor: theme.colors.surface1,
            borderTopWidth: 1,
            borderTopColor: theme.colors.border,
          }}
        >
          <View
            style={{
              minWidth: 22,
              height: 22,
              paddingHorizontal: 6,
              borderRadius: 999,
              backgroundColor: "#10B981",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text style={{ fontSize: 11, fontWeight: "800", color: "#FFFFFF" }}>
              {activePinIndex + 1}
            </Text>
          </View>
          <TextInput
            value={activePin.note}
            onChangeText={(txt) => updatePin(activePin.id, { note: txt })}
            placeholder={t("studio.quickEditPlaceholder", {
              part: activePin.part,
            })}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={{
              flex: 1,
              height: 34,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
              color: theme.colors.foreground,
              paddingHorizontal: 10,
              fontSize: 12.5,
            }}
          />
          <Pressable
            accessibilityRole="button"
            onPress={() => setActivePinId(null)}
            style={{ padding: 5 }}
          >
            <Icon name="Check" size={16} color="#10B981" />
          </Pressable>
          <Pressable
            accessibilityRole="button"
            onPress={() => removePin(activePin.id)}
            style={{ padding: 5 }}
          >
            <Icon name="Trash2" size={15} color={theme.colors.statusDanger} />
          </Pressable>
        </View>
      ) : null}
    </View>
  );
}
