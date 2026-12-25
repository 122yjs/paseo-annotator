import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const prototypeAnnotatorSettingsSchema = z.object({
  defaultMode: z.enum(["interact", "pin", "box"]).default("interact"),
  injectAgentPrompt: z.boolean().default(true),
  browserExecutablePath: z.string().max(1024).default(""),
});

export type PrototypeAnnotatorSettings = z.infer<
  typeof prototypeAnnotatorSettingsSchema
>;

export const prototypeAnnotatorSettings = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: prototypeAnnotatorSettingsSchema,
});

export const AGENT_PROTOTYPE_SNIPPET_EN = [
  "# HTML Prototype Preview and Pin Annotation Guidelines",
  "",
  "- When designing new screens, layout revamps, or multi-state dialogs, write a self-contained `.html` prototype under `.artifacts/prototypes/` before editing production code, and link it as `[prototype.html](file:///absolute/path/to/prototype.html)`.",
  "- Never start a local HTTP server or port tunnel to preview prototypes; UI Pinpoint opens HTML in Paseo’s native `HtmlFrame` and uses snapshots for existing HTTP(S) URLs.",
  "- Make buttons, tabs, modals, and drag gestures genuinely interactive, omit any built-in annotation toolbar/sidebar, add `data-screen=\"Screen Name\"` on screen containers, and add `data-part=\"Control Name\"` on key interactive elements.",
].join("\n");

export const AGENT_PROTOTYPE_SNIPPET_ZH = [
  "# HTML 交互原型预览与图钉标注规范",
  "",
  "- 涉及新页面设计、布局/视觉改版或复杂多状态交互时，先在 `.artifacts/prototypes/` 下编写自包含 `.html` 原型并在回复中附上 `[prototype.html](file:///绝对路径)`。",
  "- 严禁为预览原型启动任何本地 HTTP 端口或映射服务，UI 精准标注通过 Paseo 原生 `HtmlFrame` 预览 HTML，已有的 HTTP(S) 网址则使用快照。",
  "- 把按钮点击、Tab 切换、弹窗与滑动手势做成真实可交互状态，不要在 `.html` 内手写顶部打标栏或批注侧栏；给画板外层加 `data-screen=\"页面名\"`，给关键控件加 `data-part=\"控件语义名\"`。",
].join("\n");

export const AGENT_PROTOTYPE_SNIPPET_KO = [
  "# 인터랙티브 HTML 프로토타입 작성 규칙",
  "",
  "- 새 화면 설계, 레이아웃·시각 개편 또는 다중 상태 다이얼로그를 다룰 때는 실제 코드를 고치기 전에 `.artifacts/prototypes/` 아래에 자체 완결형 `.html` 프로토타입을 작성하고 `[prototype.html](file:///절대/경로/prototype.html)` 형식으로 링크하세요.",
  "- 프로토타입 미리보기를 위해 로컬 HTTP 서버나 포트 터널을 절대 띄우지 마세요. UI Pinpoint는 Paseo 기본 `HtmlFrame`에서 HTML을 실행하고 기존 HTTP(S) 주소는 스냅샷으로 보여 줍니다.",
  "- 버튼, 탭, 모달, 드래그 제스처를 실제로 동작하게 만들고, 자체 주석 툴바나 사이드바는 넣지 마세요. 화면 컨테이너에는 `data-screen=\"화면명\"`, 주요 인터랙티브 요소에는 `data-part=\"컨트롤명\"`을 추가하세요.",
].join("\n");
