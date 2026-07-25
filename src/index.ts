#!/usr/bin/env node

/**
 * lmvts —— LLM Visual Tool Server
 *
 * 通用 MCP Server，兼容任意 MCP 客户端（Claude Code、Continue.dev、VS Code 等）。
 *
 * 传输方式：
 *   - stdio（默认）：标准输入/输出，适合 Claude Code、Continue.dev 等
 *   - http（--port 参数）：HTTP + StreamableHTTP，适合远程部署、Web 客户端
 *
 * 提供能力：
 *   1. screenshot     —— 截取屏幕（全屏 / 窗口 / 区域 / 列出窗口）
 *   2. analyze_image  —— 将图片发送给外部视觉 API，返回纯文本分析
 *   3. resize_image   —— 缩放图片节省 token
 *   4. observe        —— 截图+分析一步到位
 *   5. get_apis       —— 查看可用 API 配置
 *
 * 关键设计：图片只发给外部 API，不暴露给 LLM。
 *
 * Resources:
 *   lmvts://configs              — 当前 API 配置列表
 *   lmvts://screenshots/latest   — 最近截图元数据
 *   lmvts://screenshots/history  — 截图历史列表
 *   lmvts://screenshots/{id}     — 指定 ID 的截图信息
 */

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
import {
  analyzeImage,
  getConfigs,
  VisionResponse,
} from "./lib/vision.js";
import { history } from "./lib/history.js";

// ──────────── Zod 校验 Schema ────────────

const ScreenshotArgs = z.object({
  mode: z
    .enum(["fullscreen", "window", "list", "region"])
    .default("fullscreen")
    .describe(
      "截图模式：fullscreen=全屏, window=指定窗口（需 windowId）, region=区域（需 x/y/width/height）, list=仅列出窗口"
    ),
  windowId: z
    .string()
    .optional()
    .describe("窗口模式下的窗口 id（由 mode=list 返回）"),
  region: z
    .object({
      x: z.number().describe("起始 X 坐标"),
      y: z.number().describe("起始 Y 坐标"),
      width: z.number().positive().describe("区域宽度"),
      height: z.number().positive().describe("区域高度"),
    })
    .optional()
    .describe("区域截图的坐标范围（仅 mode=region 时需要）"),
  scale: z
    .number()
    .min(0.1)
    .max(1.0)
    .optional()
    .describe("缩放比例（0.1~1.0），缩小图片可减少 API token 消耗"),
});

const AnalyzeImageArgs = z.object({
  image_base64: z
    .string()
    .min(1, "image_base64 不能为空——请先调用 screenshot 获取截图数据")
    .describe("图片的 base64 编码（PNG 格式），由 screenshot 工具返回"),
  prompt: z
    .string()
    .min(1, "prompt 不能为空")
    .describe("自由指定分析指令，告诉视觉 API 需要分析什么"),
  config_name: z
    .string()
    .optional()
    .describe("使用的 API 配置名（为空则使用默认配置，可用 get_apis 查看）"),
});

const ResizeImageArgs = z.object({
  image_base64: z.string().min(1, "image_base64 不能为空"),
  scale: z
    .number()
    .min(0.01)
    .max(1.0)
    .describe("缩放比例（0.01~1.0），如 0.5 表示缩小到 50%"),
});

const ObserveArgs = z.object({
  prompt: z
    .string()
    .min(1, "prompt 不能为空")
    .describe("分析指令，告诉视觉 API 需要关注什么"),
  target: z
    .string()
    .optional()
    .default("screen")
    .describe(
      "观察目标。不填或填 screen = 全屏；填窗口标题关键词 = 自动找到该窗口并截图分析，如 \"VS Code\"、\"Chrome\""
    ),
  config_name: z
    .string()
    .optional()
    .describe("使用的 API 配置名（为空则使用默认配置）"),
  scale: z
    .number()
    .min(0.1)
    .max(1.0)
    .optional()
    .default(0.5)
    .describe("截图缩放比例（0.1~1.0），默认 0.5 以节省 token"),
});

// ──────────── 创建 MCP Server ────────────

const server = new Server(
  {
    name: "lmvts",
    version: "0.3.0",
    description: "LLM Visual Tool Server —— 截图 + 外部视觉 API 分析",
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
  }
);

// ──────────── 工具定义 ────────────

const TOOLS: Tool[] = [
  {
    name: "screenshot",
    description:
      "截取屏幕画面。支持全屏截图、列出可见窗口、截取指定窗口、以及区域截图。" +
      "截图保存到临时目录，返回文件路径、尺寸、base64 数据。" +
      "数据仅供后续 analyze_image 调用，不会直接暴露给 Claude。",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["fullscreen", "window", "list", "region"],
          description:
            "截图模式：fullscreen=全屏, window=指定窗口（需 windowId）, region=区域（需 x/y/width/height）, list=仅列出窗口",
        },
        windowId: {
          type: "string",
          description: "窗口模式下的窗口 id（由 mode=list 返回）",
        },
        region: {
          type: "object",
          properties: {
            x: { type: "number", description: "起始 X 坐标" },
            y: { type: "number", description: "起始 Y 坐标" },
            width: { type: "number", description: "区域宽度" },
            height: { type: "number", description: "区域高度" },
          },
          required: ["x", "y", "width", "height"],
          description: "区域截图的坐标范围（仅 mode=region 时需要）",
        },
        scale: {
          type: "number",
          description:
            "缩放比例（0.1~1.0），缩小图片可减少 API token 消耗",
        },
      },
      required: ["mode"],
    },
  },
  {
    name: "analyze_image",
    description:
      "将图片发送给外部视觉 API 进行分析，返回纯文本结果。" +
      "你可以自由指定 prompt 来告诉 API 需要分析什么（例如：界面有什么问题？文字内容是什么？有哪些可见元素？）。" +
      "图片不会暴露给 Claude，你只会收到 API 返回的文字描述。",
    inputSchema: {
      type: "object",
      properties: {
        image_base64: {
          type: "string",
          description: "图片的 base64 编码（PNG 格式），通常由 screenshot 工具返回",
        },
        prompt: {
          type: "string",
          description: "自由指定分析指令，告诉视觉 API 需要分析什么",
        },
        config_name: {
          type: "string",
          description:
            "使用的 API 配置名（可选，为空则使用默认配置）。可用配置可通过 get_apis 查看",
        },
      },
      required: ["image_base64", "prompt"],
    },
  },
  {
    name: "resize_image",
    description:
      "缩放图片，减小 base64 体积以节省 API token 消耗。" +
      "适合在 analyze_image 之前使用，特别是高分辨率截图。",
    inputSchema: {
      type: "object",
      properties: {
        image_base64: {
          type: "string",
          description: "原始图片的 base64 编码",
        },
        scale: {
          type: "number",
          description: "缩放比例（0.01~1.0），如 0.5 表示缩小到 50%",
        },
      },
      required: ["image_base64", "scale"],
    },
  },
  {
    name: "observe",
    description:
      "【一步到位】指定 prompt + 目标窗口（或全屏），自动截图→分析→返回结果。" +
      "无需手动分两步调用 screenshot + analyze_image。例如：observe({ prompt: \"代码有什么错误？\", target: \"VS Code\" })",
    inputSchema: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "分析指令，告诉视觉 API 需要关注什么",
        },
        target: {
          type: "string",
          description:
            "观察目标。不填或填 screen = 全屏；填窗口标题关键词 = 自动找到该窗口",
        },
        config_name: {
          type: "string",
          description: "使用的 API 配置名（为空则使用默认配置）",
        },
        scale: {
          type: "number",
          description: "截图缩放比例（0.1~1.0），默认 0.5 以节省 token",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "get_apis",
    description:
      "列出当前可用的视觉 API 配置（名称、baseUrl、model），供选择使用",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

// ──────────── Tools 请求处理 ────────────

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: TOOLS };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const rawArgs = (request.params.arguments ?? {}) as Record<string, any>;

  try {
    switch (name) {
      case "screenshot":
        return await handleScreenshot(rawArgs);
      case "analyze_image":
        return await handleAnalyzeImage(rawArgs);
      case "resize_image":
        return await handleResizeImage(rawArgs);
      case "observe":
        return await handleObserve(rawArgs);
      case "get_apis":
        return handleGetApis();
      default:
        return {
          content: [{ type: "text", text: `未知工具: ${name}` }],
          isError: true,
        };
    }
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: `工具 ${name} 执行失败: ${err.message || String(err)}`,
        },
      ],
      isError: true,
    };
  }
});

// ──────────── Resources 支持 ────────────

const RESOURCES = [
  {
    uri: "lmvts://configs",
    name: "视觉 API 配置列表",
    description: "当前所有可用的视觉 API 配置（名称、模型、地址）",
    mimeType: "application/json",
  },
  {
    uri: "lmvts://screenshots/latest",
    name: "最近截图",
    description: "最近一次截图的元数据信息",
    mimeType: "application/json",
  },
  {
    uri: "lmvts://screenshots/history",
    name: "截图历史",
    description: "本次会话的所有截图历史记录",
    mimeType: "application/json",
  },
];

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  // 动态添加历史中每条截图的资源
  const dynamicResources = history.getAll().map((entry) => ({
    uri: `lmvts://screenshots/${entry.id}`,
    name: `截图 ${entry.id}`,
    description: `${entry.mode} 模式截图 (${entry.width}×${entry.height}) —— ${new Date(entry.timestamp).toLocaleString()}`,
    mimeType: "application/json" as const,
  }));

  return { resources: [...RESOURCES, ...dynamicResources] };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const uri = request.params.uri;

  // lmvts://configs
  if (uri === "lmvts://configs") {
    const configs = getConfigs().map((c) => ({
      name: c.name,
      baseUrl: c.baseUrl,
      model: c.model ?? null, // null = 使用服务端当前默认模型
      hasApiKey: !!c.apiKey,
      maxTokens: c.maxTokens,
      timeoutMs: c.timeoutMs,
    }));
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(configs, null, 2),
        },
      ],
    };
  }

  // lmvts://screenshots/latest
  if (uri === "lmvts://screenshots/latest") {
    const latest = history.getLatest();
    if (!latest) {
      return {
        contents: [
          {
            uri,
            mimeType: "application/json",
            text: JSON.stringify({ message: "暂无截图记录" }),
          },
        ],
      };
    }
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(latest, null, 2),
        },
      ],
    };
  }

  // lmvts://screenshots/history
  if (uri === "lmvts://screenshots/history") {
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(history.getAll(), null, 2),
        },
      ],
    };
  }

  // lmvts://screenshots/{id}
  const match = uri.match(/^lmvts:\/\/screenshots\/(shot-\d+)$/);
  if (match) {
    const entry = history.get(match[1]);
    if (!entry) {
      throw new Error(`未找到截图: ${match[1]}`);
    }
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(entry, null, 2),
        },
      ],
    };
  }

  throw new Error(`未知资源: ${uri}`);
});

// ──────────── 工具实现 ────────────

async function handleScreenshot(rawArgs: Record<string, any>) {
  const args = ScreenshotArgs.parse(rawArgs);
  const mode = args.mode;

  // 仅列出窗口
  if (mode === "list") {
    const wins = await listWindows();
    const text =
      `找到 ${wins.length} 个可见窗口：\n\n` +
      wins
        .map(
          (w, i) =>
            `${i + 1}. [id=${w.id}] ${w.title} (${w.bounds.width}×${w.bounds.height})`
        )
        .join("\n");
    return {
      content: [{ type: "text", text }],
    };
  }

  // 执行截图
  let result: CaptureResult;
  const scale = args.scale ?? 1.0;

  if (mode === "region" && args.region) {
    // 区域模式：截全屏 → 裁剪指定区域 → 可选缩放
    const full = await capture({ mode: "fullscreen" });
    const fullBuf = Buffer.from(full.base64, "base64");
    const cropped = await resizeAndCropPng(
      fullBuf,
      scale,
      args.region.x,
      args.region.y,
      args.region.width,
      args.region.height
    );
    result = {
      filePath: full.filePath.replace(/\.png$/, "-region.png"),
      base64: cropped.toString("base64"),
      width: Math.round(args.region.width * scale),
      height: Math.round(args.region.height * scale),
      bounds: {
        x: args.region.x,
        y: args.region.y,
        width: Math.round(args.region.width * scale),
        height: Math.round(args.region.height * scale),
      },
    };
  } else {
    // 标准截图（fullscreen / window）
    result = await capture({
      mode: mode as "fullscreen" | "window",
      windowId: args.windowId,
    });

    // 需要缩放
    if (scale < 1.0) {
      const buf = Buffer.from(result.base64, "base64");
      const resized = await resizePng(buf, scale);
      result = {
        ...result,
        base64: resized.toString("base64"),
        width: Math.round(result.width * scale),
        height: Math.round(result.height * scale),
      };
    }
  }

  // 记录历史
  const entry = history.add({
    filePath: result.filePath,
    width: result.width,
    height: result.height,
    bounds: result.bounds,
    mode,
    base64: result.base64,
  });

  const text =
    `截图完成（${entry.id}）：\n` +
    `- 文件路径: ${result.filePath}\n` +
    `- 尺寸: ${result.width}×${result.height}\n` +
    `- 历史编号: ${entry.id}\n` +
    `- base64 长度: ${result.base64.length} 字符\n\n` +
    `如需分析此截图，请使用 analyze_image 工具，传入 image_base64 参数。\n` +
    `如需查看历史，可访问资源 lmvts://screenshots/history`;

  return {
    content: [
      { type: "text", text },
      {
        type: "text",
        text: JSON.stringify({
          file_path: result.filePath,
          width: result.width,
          height: result.height,
          base64: result.base64,
          history_id: entry.id,
        }),
      },
    ],
  };
}

async function handleAnalyzeImage(rawArgs: Record<string, any>) {
  const args = AnalyzeImageArgs.parse(rawArgs);

  const result: VisionResponse = await analyzeImage({
    imageBase64: args.image_base64,
    prompt: args.prompt,
    configName: args.config_name,
  });

  const usageText = result.usage
    ? `\n[token 用量: prompt=${result.usage.promptTokens ?? "?"}, completion=${result.usage.completionTokens ?? "?"}, total=${result.usage.totalTokens ?? "?"}]`
    : "";

  const text =
    `视觉 API 分析结果（配置: ${result.configName}, 模型: ${result.model}）：\n\n` +
    result.content +
    usageText;

  return {
    content: [{ type: "text", text }],
  };
}

async function handleResizeImage(rawArgs: Record<string, any>) {
  const args = ResizeImageArgs.parse(rawArgs);
  const buf = Buffer.from(args.image_base64, "base64");
  const resized = await resizePng(buf, args.scale);
  const { width, height } = getImageSize(resized);
  const newBase64 = resized.toString("base64");

  const text =
    `图片缩放完成：\n` +
    `- 缩放比例: ${args.scale}\n` +
    `- 新尺寸: ${width}×${height}\n` +
    `- 原 base64 长度: ${args.image_base64.length} 字符\n` +
    `- 新 base64 长度: ${newBase64.length} 字符 (减少 ${Math.round((1 - newBase64.length / args.image_base64.length) * 100)}%)\n\n` +
    `新 base64 已在下方返回，可直接用于 analyze_image。`;

  return {
    content: [
      { type: "text", text },
      {
        type: "text",
        text: JSON.stringify({
          width,
          height,
          base64: newBase64,
          original_length: args.image_base64.length,
          new_length: newBase64.length,
        }),
      },
    ],
  };
}

async function handleObserve(rawArgs: Record<string, any>) {
  const args = ObserveArgs.parse(rawArgs);

  // 1. 确定截图目标
  let shotResult: CaptureResult;
  const target = args.target?.toLowerCase().trim() || "screen";

  if (target === "screen") {
    // 全屏截图
    shotResult = await capture({ mode: "fullscreen" });
  } else {
    // 按窗口标题关键词查找
    const wins = await listWindows();
    const match = wins.find((w) => w.title.toLowerCase().includes(target));
    if (!match) {
      throw new Error(
        `未找到标题包含 "${target}" 的窗口。可用窗口：\n` +
          wins
            .slice(0, 10)
            .map((w) => `  [${w.id}] ${w.title}`)
            .join("\n")
      );
    }
    shotResult = await capture({ mode: "window", windowId: match.id });
  }

  // 2. 缩放
  const scale = args.scale ?? 0.5;
  let base64 = shotResult.base64;
  if (scale < 1.0) {
    const buf = Buffer.from(base64, "base64");
    const resized = await resizePng(buf, scale);
    base64 = resized.toString("base64");
  }

  // 3. 分析
  const visionResult: VisionResponse = await analyzeImage({
    imageBase64: base64,
    prompt: args.prompt,
    configName: args.config_name,
  });

  // 4. 记录到历史
  history.add({
    filePath: shotResult.filePath,
    width: Math.round(shotResult.width * scale),
    height: Math.round(shotResult.height * scale),
    bounds: shotResult.bounds,
    mode: target === "screen" ? "fullscreen" : "window",
    base64,
  });

  const usageText = visionResult.usage
    ? `\n[token 用量: prompt=${visionResult.usage.promptTokens ?? "?"}, completion=${visionResult.usage.completionTokens ?? "?"}, total=${visionResult.usage.totalTokens ?? "?"}]`
    : "";

  const text =
    `🔍 观察结果（目标: ${target === "screen" ? "全屏" : target}，模型: ${visionResult.model}）：\n\n` +
    visionResult.content +
    usageText;

  return {
    content: [{ type: "text", text }],
  };
}

function handleGetApis() {
  const configs = getConfigs();
  const text =
    `可用视觉 API 配置（共 ${configs.length} 个）：\n\n` +
    configs
      .map(
        (c) =>
          `- ${c.name}: baseUrl=${c.baseUrl}, model=${c.model || "auto（服务端当前模型）"}, apiKey=${c.apiKey ? "已设置" : "未设置"}`
      )
      .join("\n") +
    `\n\n可通过环境变量 LMVTS_VISION_CONFIGS 添加自定义配置。\n` +
    `也可通过资源 lmvts://configs 查看详细配置信息。`;

  return {
    content: [{ type: "text", text }],
  };
}

// ──────────── 启动 Server ────────────

/**
 * 解析命令行参数
 */
function parseArgs() {
  const args = process.argv.slice(2);

  // --http 或 --port 启用 HTTP 模式
  const useHttp = args.includes("--http") || args.includes("-H");
  const portStr =
    args.find((a) => a.startsWith("--port="))?.split("=")[1] ||
    args.find((a) => a.startsWith("-p="))?.split("=")[1] ||
    process.env.LMVTS_PORT ||
    "3100";
  const port = parseInt(portStr, 10);

  // 允许跨域（HTTP 模式下）
  const allowedOrigin = args.find((a) => a.startsWith("--origin="))?.split("=")[1] || "*";

  return { useHttp, port, allowedOrigin };
}

/**
 * stdio 模式 —— 标准输入/输出
 * 适用于 Claude Code、Continue.dev 等桌面端 MCP 客户端
 */
async function startStdio() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[lmvts] MCP Server v0.3.0 (stdio) 已启动，等待连接...");
  console.error(`[lmvts] 工具: screenshot, analyze_image, resize_image, observe, get_apis`);
  console.error(`[lmvts] 资源: lmvts://configs, lmvts://screenshots/{latest,history,id}`);
}

/**
 * HTTP 模式 —— 通过 HTTP + StreamableHTTP 协议通信
 * 适用于远程部署、Web 客户端、任意 MCP 兼容工具
 */
async function startHttp(port: number, allowedOrigin: string) {
  const transport = new StreamableHTTPServerTransport({});

  const httpServer = http.createServer(async (req, res) => {
    // CORS 头
    res.setHeader("Access-Control-Allow-Origin", allowedOrigin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

    // 预检请求
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      await transport.handleRequest(req, res);
    } catch (err: any) {
      // handleRequest 内部已处理错误，但以防万一
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message || "Internal Server Error" }));
      }
    }
  });

  await server.connect(transport);
  httpServer.listen(port, () => {
    console.error(`[lmvts] MCP Server v0.3.0 (HTTP) 已启动`);
    console.error(`[lmvts]   地址: http://localhost:${port}`);
    console.error(`[lmvts]   协议: StreamableHTTP (MCP) — 任意 MCP 客户端均可连接`);
    console.error(`[lmvts]   工具: screenshot, analyze_image, resize_image, observe, get_apis`);
    console.error(`[lmvts]   资源: lmvts://configs, lmvts://screenshots/{latest,history,id}`);
  });

  // 优雅关闭
  const shutdown = async () => {
    await cleanupTemp();
    await transport.close();
    httpServer.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main() {
  const { useHttp, port, allowedOrigin } = parseArgs();

  if (useHttp) {
    await startHttp(port, allowedOrigin);
  } else {
    await startStdio();

    // stdio 模式下的进程退出处理
    process.on("SIGINT", async () => {
      await cleanupTemp();
      process.exit(0);
    });
    process.on("SIGTERM", async () => {
      await cleanupTemp();
      process.exit(0);
    });
  }
}

main().catch((err) => {
  console.error("[lmvts] 致命错误:", err);
  process.exit(1);
});
