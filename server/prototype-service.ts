import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  resolve,
  sep,
} from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

type PaseoApi = PluginHandlerContext["paseo"];
import {
  annotationPinSchema,
  extractFileName,
  extractPrototypeDisplayName,
  extractSemanticTargetsFromHtml,
  formatAnnotationsMarkdown,
  formatByteSize,
  isHtmlFilePath,
  normalizeHtmlLinkToPath,
  normalizePrototypeUrl,
  type AnnotationPin,
} from "../shared/annotations";
import {
  MAX_BUNDLED_ASSET_BYTES,
  MAX_PROTOTYPE_HTML_BYTES,
  MAX_TOTAL_BUNDLED_BYTES,
  PROTOTYPE_HTML_CHUNK_CHARS,
  type LoadHtmlPrototypeOutput,
  type ReadPrototypeHtmlChunkOutput,
  type SubmitPrototypeAnnotationsOutput,
} from "../shared/rpc";

interface BundledHtmlCacheEntry {
  cacheKey: string;
  bundledHtml: string;
  rawHtml: string;
  byteSize: number;
  mtimeMs: number;
  modifiedAt: string;
  ts: number;
}

const bundledHtmlCache = new Map<string, BundledHtmlCacheEntry>();
const MAX_BUNDLED_CACHE_ENTRIES = 4;

function putBundledCache(canonicalPath: string, entry: BundledHtmlCacheEntry): void {
  bundledHtmlCache.delete(canonicalPath);
  bundledHtmlCache.set(canonicalPath, entry);
  while (bundledHtmlCache.size > MAX_BUNDLED_CACHE_ENTRIES) {
    const oldestKey = bundledHtmlCache.keys().next().value;
    if (oldestKey === undefined) break;
    bundledHtmlCache.delete(oldestKey);
  }
}

const ASSET_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
};

function hasErrorCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

export function resolvePrototypePath(
  rawInput: string,
  cwd?: string | null,
): string {
  const trimmed = rawInput.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Prototype path is empty or contains invalid characters.");
  }

  const normalized =
    normalizeHtmlLinkToPath(trimmed, { requirePathPrefixForPlain: false }) ??
    trimmed.replace(/^file:\/\/(?:localhost)?/i, "").split(/[?#]/)[0]?.trim() ??
    "";

  if (!normalized || normalized.includes("\0")) {
    throw new Error(`Unable to parse HTML prototype path: ${rawInput}`);
  }

  let decoded = normalized;
  try {
    decoded = decodeURIComponent(normalized);
  } catch {
    decoded = normalized;
  }

  let resolved: string;
  if (decoded === "~") {
    resolved = homedir();
  } else if (decoded.startsWith("~/")) {
    resolved = resolve(homedir(), decoded.slice(2));
  } else if (isAbsolute(decoded)) {
    resolved = resolve(decoded);
  } else {
    const baseDir = cwd?.trim();
    resolved =
      baseDir && isAbsolute(baseDir)
        ? resolve(baseDir, decoded)
        : resolve(homedir(), decoded);
  }

  if (!isHtmlFilePath(resolved)) {
    throw new Error(
      `Only .html/.htm prototype files or http(s) URLs are supported (got: ${extractFileName(resolved)}).`,
    );
  }
  return resolved;
}

export function resolvePrototypeTarget(
  rawInput: string,
  cwd?: string | null,
): { kind: "file" | "url"; target: string } {
  const url = normalizePrototypeUrl(rawInput);
  if (url) {
    return { kind: "url", target: url };
  }
  return { kind: "file", target: resolvePrototypePath(rawInput, cwd) };
}

export function isLocalRelativeAssetRef(ref: string): boolean {
  const t = ref.trim();
  if (!t || t.startsWith("#") || t.includes("\0")) return false;
  if (
    /^(?:https?:|data:|blob:|mailto:|tel:|javascript:|file:|\/\/)/i.test(t)
  ) {
    return false;
  }
  if (
    isAbsolute(t) ||
    t.startsWith("/") ||
    t.startsWith("\\") ||
    /^[a-zA-Z]:/.test(t)
  ) {
    return false;
  }
  return true;
}

function isStrictSubPath(childPath: string, allowedRoot: string): boolean {
  const normRoot = resolve(allowedRoot);
  const normChild = resolve(childPath);
  if (normChild === normRoot) return false;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normChild.startsWith(prefix);
}

async function readBoundedLocalAsset(
  canonicalHtmlDir: string,
  cleanRel: string,
  estimateInlinedBytes: (rawSize: number) => number,
  remainingTotalBytes: number,
): Promise<Buffer | null> {
  const candidate = resolve(canonicalHtmlDir, cleanRel);
  if (!isStrictSubPath(candidate, canonicalHtmlDir)) return null;

  const realAssetPath = await realpath(candidate);
  if (!isStrictSubPath(realAssetPath, canonicalHtmlDir)) return null;

  const openFlags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0);
  const handle = await open(realAssetPath, openFlags);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_BUNDLED_ASSET_BYTES) return null;
    if (estimateInlinedBytes(st.size) > remainingTotalBytes) return null;

    const verifiedPath = await realpath(candidate);
    if (!isStrictSubPath(verifiedPath, canonicalHtmlDir)) return null;
    const postStat = await lstat(verifiedPath);
    if (
      !postStat.isFile() ||
      postStat.dev !== st.dev ||
      postStat.ino !== st.ino
    ) {
      return null;
    }

    const buf = await handle.readFile();
    if (buf.byteLength > MAX_BUNDLED_ASSET_BYTES) return null;
    if (estimateInlinedBytes(buf.byteLength) > remainingTotalBytes) return null;
    return buf;
  } finally {
    await handle.close();
  }
}

/**
 * Inlines local relative `<link rel="stylesheet" href="...">` and `<img src="...">`
 * so multi-file HTML prototypes render 100% zero-port across Relay/Mobile/Web.
 * Rejects absolute paths and resolves `realpath` on both the HTML file's directory
 * and each candidate asset to prevent traversal or symlink escapes outside that directory.
 */
export async function bundleLocalHtmlAssets(
  rawHtml: string,
  htmlFilePath: string,
): Promise<string> {
  let canonicalHtmlDir: string;
  try {
    const realHtmlPath = await realpath(htmlFilePath);
    canonicalHtmlDir = await realpath(dirname(realHtmlPath));
  } catch {
    return rawHtml;
  }
  let totalInlinedBytes = Buffer.byteLength(rawHtml, "utf8");

  // 1. Inline local relative stylesheets
  const linkRe = /<link\b([^>]*?)>/gi;
  let result = rawHtml;
  const linkMatches = [...result.matchAll(linkRe)];
  for (const m of linkMatches) {
    const fullTag = m[0];
    const attrs = m[1] ?? "";
    if (!/\brel\s*=\s*["']stylesheet["']/i.test(attrs)) continue;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
    const rawAttr = hrefMatch?.[1] ?? hrefMatch?.[2] ?? "";
    if (!rawAttr || rawAttr.includes("\0")) continue;
    const rawHref = rawAttr.split(/[?#]/)[0]?.trim() ?? "";
    if (!isLocalRelativeAssetRef(rawHref)) continue;

    try {
      const buf = await readBoundedLocalAsset(
        canonicalHtmlDir,
        rawHref,
        (size) => size,
        MAX_TOTAL_BUNDLED_BYTES - totalInlinedBytes,
      );
      if (!buf) continue;
      const cssText = buf.toString("utf8");
      if (cssText.includes("</style")) continue;
      totalInlinedBytes += buf.byteLength;
      result = result.replace(
        fullTag,
        () => `<style data-inlined-href="${rawHref}">\n${cssText}\n</style>`,
      );
    } catch {
      // leave tag untouched if missing or unreadable
    }
  }

  // 2. Inline local relative <img src="..."> (skip data:/http:/blob: directly in regex so multi-MB Base64 tags cost ~0ms)
  const imgRe =
    /(<img\b[^>]*?\bsrc\s*=\s*)(?:"(?!(?:data:|https?:|blob:|\/\/))([^"]{1,2048})"|'(?!(?:data:|https?:|blob:|\/\/))([^']{1,2048})')([^>]*>)/gi;
  const imgMatches = [...result.matchAll(imgRe)];
  for (const m of imgMatches) {
    const fullTag = m[0];
    const prefix = m[1] ?? "";
    const rawSrc = m[2] ?? m[3] ?? "";
    const suffix = m[4] ?? "";
    if (!rawSrc || rawSrc.includes("\0")) continue;
    const cleanRel = rawSrc.split(/[?#]/)[0]?.trim() ?? "";
    if (!isLocalRelativeAssetRef(cleanRel)) continue;

    const imgCandidate = resolve(canonicalHtmlDir, cleanRel);
    if (!isStrictSubPath(imgCandidate, canonicalHtmlDir)) continue;
    const ext = extname(imgCandidate).toLowerCase();
    const mime = ASSET_MIME_BY_EXT[ext];
    if (!mime) continue;

    try {
      const buf = await readBoundedLocalAsset(
        canonicalHtmlDir,
        cleanRel,
        (size) => Math.ceil(size * 1.37),
        MAX_TOTAL_BUNDLED_BYTES - totalInlinedBytes,
      );
      if (!buf) continue;
      const dataUri = `data:${mime};base64,${buf.toString("base64")}`;
      if (totalInlinedBytes + dataUri.length > MAX_TOTAL_BUNDLED_BYTES) continue;
      totalInlinedBytes += dataUri.length;
      result = result.replace(fullTag, () => `${prefix}"${dataUri}"${suffix}`);
    } catch {
      // leave tag untouched if missing or unreadable
    }
  }

  return result;
}

export function getAnnotationSidecarPaths(resolvedHtmlPath: string): {
  dir: string;
  jsonPath: string;
  markdownPath: string;
} {
  if (/^https?:\/\//i.test(resolvedHtmlPath.trim())) {
    const paseoHome =
      process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
    const dir = join(paseoHome, "paseo-annotator", "url-annotations");
    const display = extractPrototypeDisplayName(resolvedHtmlPath);
    const slug =
      display
        .replace(/[^a-zA-Z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48) || "page";
    const hash = createHash("sha256")
      .update(resolvedHtmlPath)
      .digest("hex")
      .slice(0, 10);
    const stem = `${slug}-${hash}`;
    return {
      dir,
      jsonPath: join(dir, `${stem}.annotations.json`),
      markdownPath: join(dir, `${stem}.annotations.md`),
    };
  }
  const dir = join(dirname(resolvedHtmlPath), ".annotations");
  const stem = basename(resolvedHtmlPath, extname(resolvedHtmlPath));
  return {
    dir,
    jsonPath: join(dir, `${stem}.annotations.json`),
    markdownPath: join(dir, `${stem}.annotations.md`),
  };
}

export async function getCachedBundledPrototype(
  rawPath: string,
  cwd?: string | null,
): Promise<{
  canonicalPath: string;
  fileName: string;
  rawHtml: string;
  bundledHtml: string;
  byteSize: number;
  mtimeMs: number;
  modifiedAt: string;
}> {
  const candidatePath = resolvePrototypePath(rawPath, cwd);

  let fileStat;
  try {
    fileStat = await stat(candidatePath);
  } catch (err) {
    if (hasErrorCode(err, "ENOENT")) {
      throw new Error(`Prototype file not found on host: ${candidatePath}`);
    }
    if (hasErrorCode(err, "EACCES") || hasErrorCode(err, "EPERM")) {
      throw new Error(
        `Permission denied reading prototype file: ${candidatePath}`,
      );
    }
    throw new Error(
      `Failed to read prototype file: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!fileStat.isFile()) {
    throw new Error(`Target is not a regular HTML file: ${candidatePath}`);
  }
  if (fileStat.size > MAX_PROTOTYPE_HTML_BYTES) {
    throw new Error(
      `HTML prototype size (${formatByteSize(fileStat.size)}) exceeds the limit (${formatByteSize(MAX_PROTOTYPE_HTML_BYTES)}).`,
    );
  }

  const canonicalPath = await realpath(candidatePath).catch(() => candidatePath);
  const fileName =
    extractFileName(candidatePath) || extractFileName(canonicalPath);
  const mtimeMs = Math.floor(fileStat.mtimeMs);
  const cacheKey = `${canonicalPath}|${fileStat.size}|${mtimeMs}`;

  const hit = bundledHtmlCache.get(canonicalPath);
  if (hit && hit.cacheKey === cacheKey) {
    hit.ts = Date.now();
    return {
      canonicalPath,
      fileName,
      rawHtml: hit.rawHtml,
      bundledHtml: hit.bundledHtml,
      byteSize: hit.byteSize,
      mtimeMs: hit.mtimeMs,
      modifiedAt: hit.modifiedAt,
    };
  }

  const rawHtml = await readFile(canonicalPath, "utf8");
  const bundledHtml = await bundleLocalHtmlAssets(rawHtml, canonicalPath);
  const modifiedAt = fileStat.mtime.toISOString();

  putBundledCache(canonicalPath, {
    cacheKey,
    rawHtml,
    bundledHtml,
    byteSize: fileStat.size,
    mtimeMs,
    modifiedAt,
    ts: Date.now(),
  });

  return {
    canonicalPath,
    fileName,
    rawHtml,
    bundledHtml,
    byteSize: fileStat.size,
    mtimeMs,
    modifiedAt,
  };
}

export async function loadHtmlPrototype(params: {
  rawPath: string;
  cwd?: string | null;
  omitHtml?: boolean;
  maxInlineChars?: number;
}): Promise<LoadHtmlPrototypeOutput> {
  const target = resolvePrototypeTarget(params.rawPath, params.cwd);

  const readSavedSidecar = async (resolvedTarget: string) => {
    let savedPins: AnnotationPin[] = [];
    let savedOverallNote = "";
    const sidecar = getAnnotationSidecarPaths(resolvedTarget);
    try {
      const rawSaved = JSON.parse(await readFile(sidecar.jsonPath, "utf8")) as {
        pins?: unknown[];
        overallNote?: unknown;
      };
      if (Array.isArray(rawSaved.pins)) {
        savedPins = rawSaved.pins
          .map((p) => annotationPinSchema.safeParse(p))
          .filter((r): r is { success: true; data: AnnotationPin } => r.success)
          .map((r) => r.data);
      }
      if (typeof rawSaved.overallNote === "string") {
        savedOverallNote = rawSaved.overallNote;
      }
    } catch {
      // No saved draft yet
    }
    return { savedPins, savedOverallNote };
  };

  if (target.kind === "url") {
    const displayName = extractPrototypeDisplayName(target.target);
    const { savedPins, savedOverallNote } = await readSavedSidecar(
      target.target,
    );
    return {
      sourceKind: "url",
      resolvedPath: target.target,
      fileName: displayName,
      title: displayName,
      byteSize: 0,
      modifiedAt: "url-live",
      bundledHtml: "",
      totalHtmlChars: 0,
      htmlComplete: true,
      semanticScreens: [],
      semanticParts: [],
      savedPins,
      savedOverallNote,
    };
  }

  const {
    canonicalPath,
    fileName,
    rawHtml,
    bundledHtml,
    byteSize,
    modifiedAt,
  } = await getCachedBundledPrototype(target.target, params.cwd);

  const semantics = extractSemanticTargetsFromHtml(rawHtml);
  const { savedPins, savedOverallNote } = await readSavedSidecar(canonicalPath);

  const totalHtmlChars = bundledHtml.length;
  let inlineSlice = bundledHtml;
  let htmlComplete = true;

  if (params.omitHtml) {
    inlineSlice = "";
    htmlComplete = totalHtmlChars === 0;
  } else if (
    params.maxInlineChars !== undefined &&
    totalHtmlChars > params.maxInlineChars
  ) {
    inlineSlice = bundledHtml.slice(0, params.maxInlineChars);
    htmlComplete = false;
  }

  return {
    sourceKind: "file",
    resolvedPath: canonicalPath,
    fileName,
    title: semantics.title || fileName,
    byteSize,
    modifiedAt,
    bundledHtml: inlineSlice,
    totalHtmlChars,
    htmlComplete,
    semanticScreens: semantics.screens,
    semanticParts: semantics.parts,
    savedPins,
    savedOverallNote,
  };
}

export async function readPrototypeHtmlChunk(params: {
  resolvedPath: string;
  offset: number;
  maxChars?: number;
}): Promise<ReadPrototypeHtmlChunkOutput> {
  if (resolvePrototypeTarget(params.resolvedPath, null).kind === "url") {
    return {
      chunk: "",
      nextOffset: 0,
      totalChars: 0,
      eof: true,
    };
  }
  const { bundledHtml } = await getCachedBundledPrototype(
    params.resolvedPath,
    null,
  );
  const totalChars = bundledHtml.length;
  const safeOffset = Math.min(Math.max(0, params.offset), totalChars);
  const step = Math.max(
    4096,
    Math.min(4_000_000, params.maxChars ?? PROTOTYPE_HTML_CHUNK_CHARS),
  );
  const nextOffset = Math.min(totalChars, safeOffset + step);
  return {
    chunk: bundledHtml.slice(safeOffset, nextOffset),
    nextOffset,
    totalChars,
    eof: nextOffset >= totalChars,
  };
}

export async function submitPrototypeAnnotations(params: {
  resolvedPath: string;
  fileName: string;
  agentId?: string | null;
  pins: readonly AnnotationPin[];
  overallNote?: string;
  approvedAsIs?: boolean;
  sendToAgent: boolean;
  locale?: string | null;
  paseo: PaseoApi;
}): Promise<SubmitPrototypeAnnotationsOutput> {
  const canonicalPath = resolvePrototypeTarget(params.resolvedPath, null).target;
  const sidecar = getAnnotationSidecarPaths(canonicalPath);
  await mkdir(sidecar.dir, { recursive: true });

  const unsentPins = params.pins.filter((p) => !p.sentAt);
  const pinsForDelivery =
    params.sendToAgent && unsentPins.length > 0 ? unsentPins : params.pins;

  const deliveryMarkdown = formatAnnotationsMarkdown({
    fileName: params.fileName,
    resolvedPath: canonicalPath,
    savedMarkdownPath: sidecar.markdownPath,
    pins: pinsForDelivery,
    overallNote: params.overallNote,
    approvedAsIs: params.approvedAsIs,
    locale: params.locale,
  });

  const fullArchiveMarkdown =
    pinsForDelivery.length === params.pins.length
      ? deliveryMarkdown
      : formatAnnotationsMarkdown({
          fileName: params.fileName,
          resolvedPath: canonicalPath,
          savedMarkdownPath: sidecar.markdownPath,
          pins: params.pins,
          overallNote: params.overallNote,
          approvedAsIs: params.approvedAsIs,
          locale: params.locale,
        });

  const targetAgentId = params.agentId?.trim() || null;
  let sentToAgent = false;

  if (params.sendToAgent && targetAgentId) {
    await params.paseo.agents.ref(targetAgentId).send(deliveryMarkdown, {
      activeTurnBehavior: "steer",
    });
    sentToAgent = true;
  }

  const stampedNow = new Date().toISOString();
  const nextPins: AnnotationPin[] = sentToAgent
    ? params.pins.map((p) => (p.sentAt ? p : { ...p, sentAt: stampedNow }))
    : [...params.pins];

  const payloadJson = {
    updatedAt: stampedNow,
    prototypePath: canonicalPath,
    fileName: params.fileName,
    approvedAsIs: Boolean(params.approvedAsIs),
    overallNote: params.overallNote ?? "",
    pins: nextPins,
  };

  await writeFile(sidecar.jsonPath, `${JSON.stringify(payloadJson, null, 2)}\n`, "utf8");
  await writeFile(sidecar.markdownPath, `${fullArchiveMarkdown}\n`, "utf8");

  return {
    savedJsonPath: sidecar.jsonPath,
    savedMarkdownPath: sidecar.markdownPath,
    markdown: deliveryMarkdown,
    sentToAgent,
    targetAgentId,
    sentCount: sentToAgent ? pinsForDelivery.length : 0,
    updatedPins: nextPins,
  };
}
