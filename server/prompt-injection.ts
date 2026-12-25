import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const HTML_PROTOTYPE_PROMPT_SIGNATURE =
  "# HTML Prototype Preview and Pin Annotation Guidelines";

const LEGACY_HTML_PROTOTYPE_PROMPT_SIGNATURE = "# HTML 交互原型预览与图钉标注规范";

export const HTML_PROTOTYPE_DELIVERY_PROMPT = [
  HTML_PROTOTYPE_PROMPT_SIGNATURE,
  "",
  "Use the `paseo-annotator` plugin to preview HTML through Paseo's native HtmlFrame. Do not start a local HTTP listener or tunnel to serve the prototype.",
  "- **When to prototype**: For new screens, visual or layout redesigns, competing designs, or complex interactions, align with the user on a lightweight, self-contained HTML prototype in `.artifacts/prototypes/` before changing production code or delegating. Proceed directly for logic changes, API integration, or clearly specified tweaks.",
  "- **How to deliver**: Make buttons, tabs, dialogs, and gestures work in the preview. Leave annotation controls to the plugin. Add `data-screen=\"screen-name\"` to screen containers and `data-part=\"control-name\"` to key controls. Share an absolute file link such as `[prototype.html](file:///absolute/path/prototype.html)`. The user can interact with the preview, switch to pin mode, and send feedback to the conversation.",
  "- **How to apply feedback**: Read the `<prototype-feedback version=\"1\" status=\"approved|changes_requested\" ...>` block. Use each pin's screen, control name, percentage coordinates, DOM path, and element text to locate the requested change. Give each revision a distinct filename, such as `v2.html`, to keep review rounds clear.",
].join("\n");

export function getDefaultPrototypePromptFilePath(): string {
  return join(homedir(), ".paseo", "paseo-annotator", "delivery-prompt.txt");
}

export function ensurePrototypePromptFile(
  filePath: string = getDefaultPrototypePromptFilePath(),
): string | null {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const desired = `${HTML_PROTOTYPE_DELIVERY_PROMPT}\n`;
    if (existsSync(filePath) && readFileSync(filePath, "utf8") === desired) {
      return filePath;
    }
    writeFileSync(filePath, desired, "utf8");
    return filePath;
  } catch {
    return null;
  }
}

export function appendColonPath(
  existing: string | undefined,
  targetPath: string,
): string {
  const trimmed = targetPath.trim();
  if (!trimmed) return existing ?? "";
  const parts = (existing ?? "")
    .split(":")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.includes(trimmed)) {
    parts.push(trimmed);
  }
  return parts.join(":");
}

export interface OpenBeforeLike {
  purpose?: "interactive" | "history";
  readonly labels?: Readonly<Record<string, string>>;
  env: Record<string, string>;
}

export interface CreateBeforeLike {
  config: {
    internal?: boolean;
    title?: string | null;
    systemPrompt?: string;
  };
  env?: Record<string, string>;
}

export function applyPrototypeOpenPrompt<T extends OpenBeforeLike>(
  request: T,
  promptFilePath: string | null,
): T {
  if (request.purpose === "history") return request;
  const isSubagent = Boolean(request.labels?.["paseo.parent-agent-id"]);
  const nextEnv: Record<string, string> = {
    ...(request.env ?? {}),
    HPA_IS_TOP_LEVEL: isSubagent ? "0" : "1",
  };
  if (!isSubagent && promptFilePath) {
    nextEnv.PASEO_APPEND_PROMPT_FILES = appendColonPath(
      nextEnv.PASEO_APPEND_PROMPT_FILES,
      promptFilePath,
    );
  }
  request.env = nextEnv;
  return request;
}

export function applyPrototypeCreatePrompt<T extends CreateBeforeLike>(
  request: T,
): T {
  const marker = request.env?.HPA_IS_TOP_LEVEL;
  const isSubagent =
    Boolean(request.config.internal) ||
    Boolean(request.env?.PASEO_PARENT_AGENT_ID) ||
    (marker === "0"
      ? true
      : marker === "1"
        ? false
        : Boolean(request.config.title));

  if (isSubagent) return request;

  const existing = request.config.systemPrompt ?? "";
  if (
    existing.includes(HTML_PROTOTYPE_PROMPT_SIGNATURE) ||
    existing.includes(LEGACY_HTML_PROTOTYPE_PROMPT_SIGNATURE)
  ) {
    return request;
  }

  request.config.systemPrompt = existing.trim()
    ? `${existing.trimEnd()}\n\n${HTML_PROTOTYPE_DELIVERY_PROMPT}`
    : HTML_PROTOTYPE_DELIVERY_PROMPT;
  return request;
}
