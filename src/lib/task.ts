/**
 * Task Type 系统
 *
 * 为图片分析提供任务类型感知的提示词和预处理策略
 */

export const TASK_TYPES = ["auto", "general", "ocr", "ui", "debug", "describe"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

/** 高文本密度的 prompt 模式 */
const TEXT_HEAVY = /ocr|extract|text|code|error|stack|ui|layout|form|table|document|screenshot|文字|文本|代码|报错|界面|布局|表格|文档|截图|终端/i;

/** 各任务类型的系统提示后缀 */
const TASK_PROMPTS: Record<Exclude<TaskType, "auto" | "general">, string> = {
  ocr: [
    "任务类型：OCR / 文字提取",
    "准确提取图片中所有可见文字，保留缩进、表格结构和代码格式。",
    "模糊不清的文字标记为 [无法辨认]，不要编造缺失字符。",
  ].join("\n"),
  ui: [
    "任务类型：UI / 界面布局分析",
    "描述界面层次结构（区域、组件）、空间关系、可交互元素和视觉状态。",
    "使用相对位置术语而非像素坐标。",
  ].join("\n"),
  debug: [
    "任务类型：错误调试",
    "提取错误信息、堆栈跟踪和日志内容。",
    "总结可能的故障点和下一步检查方向，不要编造栈帧。",
  ].join("\n"),
  describe: [
    "任务类型：简洁描述",
    "说明图像类型、主要内容和关键视觉元素。保持简洁。",
  ].join("\n"),
};

/** 通用分析的基础提示词 */
export const BASE_VISION_PROMPT = [
  "你是一个高级视觉分析引擎。请对图片内容进行客观、结构化的分析。",
  "",
  "分析要点：",
  "1. 场景分类：判断图片类型（UI截图、照片、图表、代码等）",
  "2. 布局分析：描述结构层次和空间关系",
  "3. 元素检查：内容、文字、状态、颜色",
  "4. 异常检测：是否有截断、遮挡、错位等问题",
  "",
  "规则：只报告可见事实；使用结构化 Markdown；不确定时注明'不确定'。",
].join("\n");

/** 是否启用文本优先处理 */
const PREFER_TEXT_TASKS: ReadonlySet<string> = new Set(["ocr", "ui", "debug"]);

/** OCR 任务禁用多 tile 裁剪 */
const DISABLE_CROP_TASKS: ReadonlySet<string> = new Set(["ocr"]);

/**
 * 解析有效任务类型
 */
export function resolveTaskType(taskType: TaskType | undefined, prompt: string): Exclude<TaskType, "auto"> {
  if (!taskType || taskType === "auto") {
    if (TEXT_HEAVY.test(prompt)) {
      if (/ocr|extract|文字|文本/i.test(prompt)) return "ocr";
      if (/error|stack|报错|日志|debug/i.test(prompt)) return "debug";
      if (/ui|layout|界面|布局|组件/i.test(prompt)) return "ui";
    }
    return "general";
  }
  return taskType as Exclude<TaskType, "auto">;
}

/** 是否应启用文本优先模式 */
export function shouldPreferText(taskType: Exclude<TaskType, "auto">, prompt: string): boolean {
  if (PREFER_TEXT_TASKS.has(taskType)) return true;
  if (taskType === "describe") return false;
  return TEXT_HEAVY.test(prompt);
}

/** 是否禁用多 tile 裁剪 */
export function shouldDisableCrop(taskType: Exclude<TaskType, "auto">): boolean {
  return DISABLE_CROP_TASKS.has(taskType);
}

/** 构建完整 prompt：基础提示 + 用户任务 + 任务特定指引 */
export function buildFullPrompt(
  userPrompt: string,
  taskType: Exclude<TaskType, "auto">,
  basePrompt?: string
): string {
  const parts: string[] = [];
  if (basePrompt) parts.push(basePrompt);
  parts.push(`用户任务描述：\n${userPrompt.trim()}`);
  const addon = taskType !== "general" ? TASK_PROMPTS[taskType] : undefined;
  if (addon) parts.push(addon);
  return parts.join("\n\n");
}
