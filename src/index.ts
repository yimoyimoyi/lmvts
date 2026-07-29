#!/usr/bin/env node

/**
 * lmvts —— LLM Visual Tool Server v0.5.0
 *
 * 通用 MCP Server，支持多供应商视觉 API、智能图片处理、Task Type 系统。
 *
 * 传输方式：
 *   - stdio（默认）：标准输入/输出
 *   - HTTP（--http 参数）：StreamableHTTP
 *
 * 提供工具：
 *   screenshot, analyze_image, resize_image, observe, get_apis
 *
 * Resources:
 *   lmvts://configs, lmvts://screenshots/{latest,history,id}
 *   lmvts://providers
 */

// 第一件事：重定向 console 到 stderr，不污染 MCP stdout
import { redirectConsole, logger } from "./lib/logger.js";
redirectConsole();

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import http from "http";

import {
  capture,
  listWindows,
  cleanupTemp,
  resizePng,
  resizeAndCropPng,
  getImageSize,
  CaptureResult,
} from "./lib/screenshot.js";
import { prepareImage, bufferToDataUri, computePixelHash, type PreparedImage } from "./lib/image.js";
import {
  resolveConfig,
  analyzeImageWithRetry,
  getAvailableProviders,
  getCurrentConfigInfo,
  type VisionClient,
} from "./lib/vision.js";
import { history, type HistoryEntry } from "./lib/history.js";
import { sanitizeError } from "./lib/retry.js";
import {
  resolveTaskType,
  shouldPreferText,
  shouldDisableCrop,
  buildFullPrompt,
  BASE_VISION_PROMPT,
  type TaskType,
} from "./lib/task.js";

const SERVER_VERSION = "0.5.0";

// ──── Zod Schema ────

const ScreenshotArgs = z.object({
  mode: z.enum(["fullscreen", "window", "list", "region"]).default("fullscreen"),
  windowId: z.string().optional(),
  region: z.object({
    x: z.number(), y: z.number(),
    width: z.number().positive(), height: z.number().positive(),
  }).optional(),
  scale: z.number().min(0.1).max(1.0).optional(),
});

const AnalyzeImageArgs = z.object({
  image_base64: z.string().min(1, "请提供 image_base64（截图数据或图片 Data URI）").describe("PNG base64 或 Data URI"),
  prompt: z.string().min(1, "prompt 不能为空"),
  config_name: z.string().optional(),
  task_type: z.enum(["auto", "general", "ocr", "ui", "debug", "describe"]).optional()
    .describe("任务类型：auto=自动推断, ocr=文字提取, ui=界面分析, debug=错误调试, describe=简洁描述, general=通用分析"),
});

const ResizeImageArgs = z.object({
  image_base64: z.string().min(1, "image_base64 不能为空"),
  scale: z.number().min(0.01).max(1.0),
});

const ObserveArgs = z.object({
  prompt: z.string().min(1, "prompt 不能为空"),
  target: z.string().optional().default("screen")
    .describe("观察目标。screen=全屏，或窗口标题关键词如 'VS Code'"),
  config_name: z.string().optional(),
  scale: z.number().min(0.1).max(1.0).optional().default(0.5),
  task_type: z.enum(["auto", "general", "ocr", "ui", "debug", "describe"]).optional()
    .describe("任务类型：auto=自动推断, ocr=文字提取, ui=界面分析, debug=错误调试, describe=简洁描述"),
});

const GetApisArgs = z.object({});

// ──── 创建 MCP Server ────

const server = new Server(
  { name: "lmvts", version: SERVER_VERSION, description: "LLM Visual Tool Server —— 截图 + 多供应商视觉 API 分析" },
  { capabilities: { tools: {}, resources: {} } }
);

// ──── 工具定义 ────

const TOOLS: Tool[] = [
  {
    name: "screenshot",
    description: "截取屏幕画面。支持全屏、窗口、区域和列出窗口。返回元数据 + history_id（如 shot-1），不返回 base64 以避免浪费 token。后续用 analyze_image(image_base64=\"shot-1\") 引用。",
    inputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["fullscreen", "window", "list", "region"] },
        windowId: { type: "string" },
        region: {
          type: "object", properties: {
            x: { type: "number" }, y: { type: "number" },
            width: { type: "number" }, height: { type: "number" },
          }, required: ["x", "y", "width", "height"],
        },
        scale: { type: "number" },
      },
      required: ["mode"],
    },
  },
  {
    name: "analyze_image",
    description: "将图片发送给视觉 API 分析，返回纯文本。支持 base64、Data URI、本地文件路径、远程 URL。",
    inputSchema: {
      type: "object",
      properties: {
        image_base64: { type: "string", description: "图片数据（base64、Data URI、文件路径、URL）或 screenshot 返回的 history_id（如 shot-1）" },
        prompt: { type: "string", description: "分析指令" },
        config_name: { type: "string", description: "API 配置名（可选）" },
        task_type: { type: "string", enum: ["auto", "general", "ocr", "ui", "debug", "describe"],
          description: "任务类型（可选）" },
      },
      required: ["image_base64", "prompt"],
    },
  },
  {
    name: "resize_image",
    description: "缩放图片 base64，减少 API token 消耗。",
    inputSchema: {
      type: "object",
      properties: {
        image_base64: { type: "string", description: "原始 base64 或 screenshot 返回的 history_id（如 shot-1）" },
        scale: { type: "number", description: "缩放比例 0.01~1.0" },
      },
      required: ["image_base64", "scale"],
    },
  },
  {
    name: "observe",
    description: "【一步到位】指定 prompt + 目标窗口，自动截图→分析→返回结果。支持 task_type 优化分析质量。",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "分析指令" },
        target: { type: "string", description: "screen 或窗口标题关键词" },
        config_name: { type: "string", description: "API 配置名" },
        scale: { type: "number", description: "截图缩放比例" },
        task_type: { type: "string", enum: ["auto", "general", "ocr", "ui", "debug", "describe"],
          description: "任务类型" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "get_apis",
    description: "查看当前视觉 API 配置和可用供应商列表。",
    inputSchema: { type: "object", properties: {} },
  },
];

// ──── Tool 请求处理 ────

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const rawArgs = (request.params.arguments ?? {}) as Record<string, any>;

  try {
    switch (name) {
      case "screenshot": return await handleScreenshot(rawArgs);
      case "analyze_image": return await handleAnalyzeImage(rawArgs);
      case "resize_image": return await handleResizeImage(rawArgs);
      case "observe": return await handleObserve(rawArgs);
      case "get_apis": return handleGetApis();
      default: return { content: [{ type: "text", text: `未知工具: ${name}` }], isError: true };
    }
  } catch (err: any) {
    const msg = sanitizeError(err.message || String(err));
    logger.error(`工具 ${name} 执行失败`, { error: msg });
    // 错误消息已自带格式时（如 HTTP 状态码友好提示），不加前缀
    const display = /^[❌🔥⚠️]/.test(msg) ? msg : `工具 ${name} 执行失败: ${msg}`;
    return { content: [{ type: "text", text: display }], isError: true };
  }
});

// ──── Resources ────

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  const dyn = history.getAll().map((e) => ({
    uri: `lmvts://screenshots/${e.id}`,
    name: `截图 ${e.id}`,
    description: `${e.mode} ${e.width}×${e.height}`,
    mimeType: "application/json" as const,
  }));
  return {
    resources: [
      { uri: "lmvts://configs", name: "API 配置", description: "当前视觉 API 配置详情", mimeType: "application/json" },
      { uri: "lmvts://providers", name: "供应商列表", description: "所有可用供应商", mimeType: "application/json" },
      { uri: "lmvts://screenshots/latest", name: "最近截图", description: "最近截图元数据", mimeType: "application/json" },
      { uri: "lmvts://screenshots/history", name: "截图历史", description: "截图历史列表", mimeType: "application/json" },
      ...dyn,
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params.uri;

  if (uri === "lmvts://configs") {
    const info = getCurrentConfigInfo();
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(info, null, 2) }] };
  }

  if (uri === "lmvts://providers") {
    const providers = getAvailableProviders();
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(providers, null, 2) }] };
  }

  // ── 截图资源：返回元数据，不返回 base64 以避免污染 LLM 上下文 ──

  /** 剥离 base64 字段后返回可安全暴露的元数据 */
  function sanitizeEntry(e: HistoryEntry) {
    const { base64: _, ...rest } = e;
    return rest;
  }

  if (uri === "lmvts://screenshots/latest") {
    const latest = history.getLatest();
    return {
      contents: [{
        uri, mimeType: "application/json",
        text: JSON.stringify(latest ? sanitizeEntry(latest) : { message: "暂无截图记录" }, null, 2),
      }],
    };
  }

  if (uri === "lmvts://screenshots/history") {
    const safe = history.getAll().map(sanitizeEntry);
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(safe, null, 2) }] };
  }

  const m = uri.match(/^lmvts:\/\/screenshots\/(shot-\d+)$/);
  if (m) {
    const entry = history.get(m[1]);
    if (!entry) throw new Error(`未找到截图: ${m[1]}`);
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(sanitizeEntry(entry), null, 2) }] };
  }

  throw new Error(`未知资源: ${uri}`);
});

// ──── 工具实现 ────

/**
 * 解析图片输入：支持 history_id（shot-N）引用，返回实际 base64
 * 避免在 LLM 上下文间传递大段 base64 数据
 */
function resolveImageInput(input: string): string {
  // 格式: "shot-1" 或 "history://shot-1"
  let id: string | null = null;
  if (/^shot-\d+$/.test(input)) {
    id = input;
  } else if (/^history:\/\/shot-\d+$/.test(input)) {
    id = input.replace("history://", "");
  }

  if (id) {
    const entry = history.get(id);
    if (!entry) {
      throw new Error(`截图历史记录 ${id} 不存在。使用 screenshot 截图后可通过此 ID 引用。`);
    }
    if (!entry.base64) {
      throw new Error(`截图历史记录 ${id} 的 base64 数据已过期（仅保留最近 3 条），请重新截图。`);
    }
    return entry.base64;
  }

  return input;
}

async function handleScreenshot(rawArgs: Record<string, any>) {
  const args = ScreenshotArgs.parse(rawArgs);
  const mode = args.mode;

  if (mode === "list") {
    const wins = await listWindows();
    const text = `找到 ${wins.length} 个可见窗口：\n\n` +
      wins.map((w, i) => `${i + 1}. [id=${w.id}] ${w.title} (${w.bounds.width}×${w.bounds.height})`).join("\n");
    return { content: [{ type: "text", text }] };
  }

  // 始终存原始尺寸截图，不在此缩放（确保 hash 比对精确）
  // scale 参数仅影响后续 analyze_image/observe 送 API 时的缩放
  let result: CaptureResult;

  if (mode === "region" && args.region) {
    const full = await capture({ mode: "fullscreen" });
    const fullBuf = Buffer.from(full.base64, "base64");
    const scale = args.scale ?? 1.0;
    const cropped = await resizeAndCropPng(fullBuf, scale, args.region.x, args.region.y, args.region.width, args.region.height);
    result = {
      filePath: full.filePath.replace(/\.png$/, "-region.png"),
      base64: cropped.toString("base64"),
      width: Math.round(args.region.width * scale),
      height: Math.round(args.region.height * scale),
      bounds: { x: args.region.x, y: args.region.y, width: Math.round(args.region.width * scale), height: Math.round(args.region.height * scale) },
    };
  } else {
    result = await capture({ mode: mode as "fullscreen" | "window", windowId: args.windowId });
  }

  // 基于原始像素计算感知 hash，供后续 analyze/observe 查重
  const hash = await computePixelHash(result.base64).catch(() => undefined);
  const sameAsPrev = hash ? history.isSameAsPrevious(hash) : undefined;

  const entry = history.add({
    filePath: result.filePath, width: result.width, height: result.height,
    bounds: result.bounds, mode, base64: result.base64, hash,
  });

  if (sameAsPrev) {
    return {
      content: [
        {
          type: "text",
          text: `截图完成（${entry.id}）：${result.width}×${result.height}，画面与 ${sameAsPrev.id} 完全一致，无变化。\n` +
            `调用 analyze_image(image_base64="${entry.id}") 可复用上次分析结果。`,
        },
      ],
    };
  }

  // 不再返回完整 base64（避免污染 LLM 上下文），仅返回元数据 + history_id
  return {
    content: [
      {
        type: "text",
        text: `截图完成（${entry.id}）：${result.width}×${result.height}，路径: ${result.filePath}\n` +
          `调用 analyze_image(image_base64="${entry.id}", prompt="你的分析指令") 分析此截图。`,
      },
    ],
  };
}

async function handleAnalyzeImage(rawArgs: Record<string, any>) {
  const args = AnalyzeImageArgs.parse(rawArgs);
  const taskType = resolveTaskType(args.task_type as TaskType | undefined, args.prompt);

  // 解析历史引用（shot-N），避免 LLM 上下文间传递大段 base64
  const imageInput = resolveImageInput(args.image_base64);

  // 像素 hash 查重 —— 画面与之前某张完全一致时复用缓存，不调 API
  const hash = await computePixelHash(imageInput).catch(() => undefined);
  if (hash) {
    const cached = history.findByHash(hash);
    if (cached) {
      const text = `分析结果（画面与 ${cached.id} 完全一致，复用缓存）：\n\n${cached.cachedAnalysis}`;
      return { content: [{ type: "text", text }] };
    }
  }

  // 用 prepareImage 统一处理输入
  const prepared = await prepareImage(imageInput, {
    preferText: shouldPreferText(taskType, args.prompt),
    maxTiles: shouldDisableCrop(taskType) ? 1 : 5,
  });

  const fullPrompt = buildFullPrompt(args.prompt, taskType, BASE_VISION_PROMPT);

  const { client } = resolveConfig();
  const content = await analyzeImageWithRetry(client, prepared.data, fullPrompt);

  // 分析结果缓存：如果输入是历史引用，缓存到该条目
  const isHistoryRef = /^shot-\d+$/i.test(args.image_base64);
  if (isHistoryRef) {
    history.updateAnalysis(args.image_base64, content);
  } else if (hash) {
    // 非引用输入（如直接传 base64），也尝试缓存到匹配 hash 的条目
    const match = history.getAll().find((e) => e.hash === hash);
    if (match) history.updateAnalysis(match.id, content);
  }

  const text = `分析结果（供应商: ${client.name}, 模型: ${client.model}, 任务: ${taskType}）：\n\n${content}`;
  return { content: [{ type: "text", text }] };
}

async function handleResizeImage(rawArgs: Record<string, any>) {
  const args = ResizeImageArgs.parse(rawArgs);
  // 解析历史引用
  const imageInput = resolveImageInput(args.image_base64);
  const buf = Buffer.from(imageInput, "base64");
  const resized = await resizePng(buf, args.scale);
  const { width, height } = getImageSize(resized);
  const newBase64 = resized.toString("base64");
  const reduction = Math.round((1 - newBase64.length / imageInput.length) * 100);

  return {
    content: [
      {
        type: "text",
        text: `缩放完成: ${width}×${height}，缩减 ${reduction}%（${imageInput.length} → ${newBase64.length} 字符）`,
      },
      {
        type: "text",
        text: JSON.stringify({ width, height, original_length: imageInput.length, new_length: newBase64.length }),
      },
    ],
  };
}

async function handleObserve(rawArgs: Record<string, any>) {
  const args = ObserveArgs.parse(rawArgs);
  const taskType = resolveTaskType(args.task_type as TaskType | undefined, args.prompt);
  const target = args.target?.toLowerCase().trim() || "screen";

  // 截图
  let shotResult: CaptureResult;
  if (target === "screen") {
    shotResult = await capture({ mode: "fullscreen" });
  } else {
    const wins = await listWindows();
    const match = wins.find((w) => w.title.toLowerCase().includes(target));
    if (!match) {
      throw new Error(
        `未找到标题包含 "${target}" 的窗口。可用窗口：\n` +
        wins.slice(0, 10).map((w) => `  [${w.id}] ${w.title}`).join("\n")
      );
    }
    shotResult = await capture({ mode: "window", windowId: match.id });
  }

  // 先用原始像素 hash 查重（缩放前，确保比对准确定高）
  const hash = await computePixelHash(shotResult.base64).catch(() => undefined);
  if (hash) {
    const cached = history.findByHash(hash);
    if (cached) {
      history.add({
        filePath: shotResult.filePath, width: shotResult.width, height: shotResult.height,
        bounds: shotResult.bounds, mode: target === "screen" ? "fullscreen" : "window",
        base64: shotResult.base64, hash,
      });
      const text = `🔍 画面无变化（与 ${cached.id} 完全一致），复用上次分析结果：\n\n${cached.cachedAnalysis}`;
      return { content: [{ type: "text", text }] };
    }
  }

  // 新画面 → 缩放后送 API 分析
  const scale = args.scale ?? 0.5;
  let apiBase64 = shotResult.base64;
  if (scale < 1.0) {
    const buf = Buffer.from(apiBase64, "base64");
    const resized = await resizePng(buf, scale);
    apiBase64 = resized.toString("base64");
  }

  const shotWidth = Math.round(shotResult.width * scale);
  const shotHeight = Math.round(shotResult.height * scale);

  const dataUri = bufferToDataUri(Buffer.from(apiBase64, "base64"));
  const prepared = await prepareImage(dataUri, {
    preferText: shouldPreferText(taskType, args.prompt),
    maxTiles: shouldDisableCrop(taskType) ? 1 : 5,
  });

  const fullPrompt = buildFullPrompt(args.prompt, taskType, BASE_VISION_PROMPT);

  const { client } = resolveConfig();
  const content = await analyzeImageWithRetry(client, prepared.data, fullPrompt);

  // 记录历史 + 缓存分析结果（存原图，缩放只在送 API 时做）
  const entry = history.add({
    filePath: shotResult.filePath, width: shotResult.width, height: shotResult.height,
    bounds: shotResult.bounds, mode: target === "screen" ? "fullscreen" : "window",
    base64: shotResult.base64, hash,
  });
  if (entry && content) {
    history.updateAnalysis(entry.id, content);
  }

  const text = `🔍 观察结果（目标: ${target === "screen" ? "全屏" : target}，供应商: ${client.name}, 模型: ${client.model}, 任务: ${taskType}）：\n\n${content}`;
  return { content: [{ type: "text", text }] };
}

function handleGetApis() {
  const info = getCurrentConfigInfo();
  const providers = getAvailableProviders();

  const text =
    `当前配置：\n` +
    `- 供应商: ${info.provider}\n` +
    `- 模型: ${info.model}\n` +
    `- 端点: ${info.baseUrl}\n` +
    `- API Key: ${info.hasKey ? "已设置 ✓" : "未设置"}\n\n` +
    `所有可用供应商：\n` +
    providers.map((p) => `  ${p.configured ? "✓" : "○"} ${p.id}: ${p.name}`).join("\n") +
    `\n\n配置方式：\n` +
    `  1. 设 VISION_PROVIDER=供应商名（如 zhipu、siliconflow、openai 等）\n` +
    `  2. 设对应 API Key 环境变量\n` +
    `  3. 或设 LMVTS_VISION_CONFIGS JSON 数组（旧方式兼容）`;

  return { content: [{ type: "text", text }] };
}

// ──── 启动 Server ────

function parseArgs() {
  const args = process.argv.slice(2);
  const useHttp = args.includes("--http") || args.includes("-H");
  const portStr = args.find((a) => a.startsWith("--port="))?.split("=")[1] ||
    args.find((a) => a.startsWith("-p="))?.split("=")[1] ||
    process.env.LMVTS_PORT || "3100";
  const port = parseInt(portStr, 10);
  const allowedOrigin = args.find((a) => a.startsWith("--origin="))?.split("=")[1] || "*";
  return { useHttp, port, allowedOrigin };
}

async function startStdio() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info(`MCP Server v${SERVER_VERSION} (stdio) 已启动`);
}

async function startHttp(port: number, allowedOrigin: string) {
  const transport = new StreamableHTTPServerTransport({});
  const httpServer = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
    if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    try {
      await transport.handleRequest(req, res);
    } catch (err: any) {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message || "Internal Server Error" }));
      }
    }
  });
  await server.connect(transport);
  httpServer.listen(port, () => {
    logger.info(`MCP Server v${SERVER_VERSION} (HTTP) 已启动 → http://localhost:${port}`);
  });
  const shutdown = async () => { await cleanupTemp(); await transport.close(); httpServer.close(); process.exit(0); };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main() {
  const { useHttp, port, allowedOrigin } = parseArgs();
  if (useHttp) {
    await startHttp(port, allowedOrigin);
  } else {
    await startStdio();
    process.on("SIGINT", async () => { await cleanupTemp(); process.exit(0); });
    process.on("SIGTERM", async () => { await cleanupTemp(); process.exit(0); });
  }
}

// 全局异常
process.on("uncaughtException", (err) => {
  logger.error("未捕获异常", { error: err.message, stack: err.stack });
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logger.error("未处理 Promise 拒绝", { reason });
  process.exit(1);
});

main().catch((err) => {
  logger.error("启动失败", { error: err.message });
  process.exit(1);
});
