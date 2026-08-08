/**
 * 视觉 API —— 多供应商抽象层
 *
 * 统一接口 + 工厂函数，支持预设供应商和自定义兼容配置。
 *
 * 供应商切换：
 *   - 环境变量 VISION_PROVIDER=[预设供应商名]
 *   - 或 LMVTS_VISION_CONFIGS JSON 数组（旧方式，优先级高）
 *   - 未设置时默认 local-llama
 *
 * 预设供应商（均为 OpenAI 兼容格式）：
 *   local-llama, openai, deepseek, zhipu, siliconflow,
 *   qwen, volcengine, hunyuan, openrouter, together, groq,
 *   moonshot, github, mimo, custom
 */

import { logger } from "./logger.js";
import { withRetry } from "./retry.js";
import { readFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";

// ──── 接口 ────

export interface VisionClient {
  /** 分析图片 */
  analyzeImage(imageData: string | string[], prompt: string): Promise<string>;
  /** 供应商展示名 */
  readonly name: string;
  /** 模型名 */
  readonly model: string;
}

// ──── API 配置类型 ────

export interface ApiConfig {
  name: string;
  baseUrl: string;
  apiKey?: string;
  model?: string;
  maxTokens?: number;
  timeoutMs?: number;
}

// ──── 供应商注册表 ────

type ProviderFactory = (config: ApiConfig) => VisionClient;

interface ProviderDef {
  name: string;
  defaultModel: string;
  envKey: string;
  factory: ProviderFactory;
}

const PROVIDER_REGISTRY: Record<string, ProviderDef> = {
  // ──── 本地 ────
  "local-llama": {
    name: "本地 llama.cpp",
    defaultModel: "",
    envKey: "",
    factory: (c) => new BaseVisionClient(c, { displayName: "llama.cpp" }),
  },

  // ──── 海外主流 ────
  openai: {
    name: "OpenAI",
    defaultModel: "gpt-4o",
    envKey: "OPENAI_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "OpenAI" }),
  },
  deepseek: {
    name: "DeepSeek",
    // DeepSeek 官方 API 以文本模型为主，视觉能力存疑，不设默认模型
    // 使用 DeepSeek 时需显式设置 MODEL_NAME（如 deepseek-chat）
    defaultModel: "",
    envKey: "DEEPSEEK_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "DeepSeek" }),
  },
  openrouter: {
    name: "OpenRouter",
    defaultModel: "openai/gpt-4o",
    envKey: "OPENROUTER_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "OpenRouter" }),
  },
  together: {
    name: "Together AI",
    defaultModel: "meta-llama/Llama-3.2-90B-Vision-Instruct-Turbo",
    envKey: "TOGETHER_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "Together" }),
  },
  groq: {
    name: "Groq",
    defaultModel: "llama-3.2-90b-vision-preview",
    envKey: "GROQ_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "Groq" }),
  },
  github: {
    name: "GitHub Models",
    defaultModel: "gpt-4o",
    envKey: "GITHUB_TOKEN",
    factory: (c) => new BaseVisionClient(c, { displayName: "GitHub" }),
  },

  // ──── 国内主流 ────
  zhipu: {
    name: "智谱 GLM",
    defaultModel: "glm-4.6v",
    envKey: "ZHIPU_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "GLM" }),
  },
  siliconflow: {
    name: "硅基流动",
    defaultModel: "deepseek-ai/DeepSeek-OCR",
    envKey: "SILICONFLOW_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "SiliconFlow" }),
  },
  qwen: {
    name: "阿里 Qwen",
    defaultModel: "qwen3-vl-flash",
    envKey: "DASHSCOPE_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "Qwen" }),
  },
  volcengine: {
    name: "火山引擎 Doubao",
    defaultModel: "doubao-seed-1-6-flash-250828",
    envKey: "VOLCENGINE_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "Doubao" }),
  },
  hunyuan: {
    name: "腾讯混元",
    defaultModel: "hunyuan-t1-vision-20250916",
    envKey: "HUNYUAN_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "Hunyuan" }),
  },
  moonshot: {
    name: "月之暗面 Moonshot",
    defaultModel: "moonshot-v1-8k-vision-preview",
    envKey: "MOONSHOT_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "Moonshot" }),
  },
  mimo: {
    name: "小米 MiMo",
    defaultModel: "mimo-v2.5",
    envKey: "MIMO_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "MiMo" }),
  },

  // ──── 自定义（预留，用户提供完整 baseUrl） ────
  custom: {
    name: "自定义",
    defaultModel: "",
    envKey: "CUSTOM_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "Custom" }),
  },
};

// ──── 带状态码的错误类型 ────

/**
 * HTTP 状态码错误 —— 供重试机制判断是否需要重试
 * （4xx 客户端错误直接抛出，5xx/网络错误才重试）
 */
export class HttpStatusError extends Error {
  statusCode: number;

  constructor(message: string, statusCode: number) {
    super(message);
    this.name = "HttpStatusError";
    this.statusCode = statusCode;
  }
}

// ──── OpenAI 兼容基类 ────

interface ClientOptions {
  displayName: string;
}

class BaseVisionClient implements VisionClient {
  protected config: ApiConfig;
  protected displayName: string;

  constructor(config: ApiConfig, options: ClientOptions) {
    this.config = config;
    this.displayName = options.displayName;
  }

  get name(): string {
    return this.displayName;
  }

  get model(): string {
    return this.config.model || "auto（服务端默认）";
  }

  async analyzeImage(imageData: string | string[], prompt: string): Promise<string> {
    const apiKey = this.config.apiKey;
    const baseUrl = this.config.baseUrl.replace(/\/+$/, "");
    const model = this.config.model || undefined;
    const maxTokens = this.config.maxTokens ?? 4096;
    const timeoutMs = this.config.timeoutMs ?? 120000;

    // 构建消息体
    const imageUrls = Array.isArray(imageData) ? imageData : [imageData];
    const content: any[] = [
      ...imageUrls.map((url) => ({
        type: "image_url" as const,
        image_url: { url },
      })),
      { type: "text" as const, text: prompt },
    ];

    const body: Record<string, any> = {
      messages: [{ role: "user", content }],
      max_tokens: maxTokens,
    };
    if (model) body.model = model;

    const url = `${baseUrl}/chat/completions`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

    logger.info(`调用 ${this.displayName} API`, { model: model || "auto", url, images: imageUrls.length });

    const response = await fetchWithTimeout(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      timeout: timeoutMs,
    });

    // 检查 HTTP 状态码，返回人类可读的错误描述
    if (response.statusCode >= 400) {
      const codeHint = describeHttpStatus(response.statusCode);
      // 尝试解析响应 body 以获取更具体的 error 信息
      let detail = "";
      try {
        const errBody = JSON.parse(response.body);
        detail = errBody.error?.message || errBody.error?.code || "";
      } catch { /* ignore */ }

      const msg = [
        `❌ ${this.displayName} API 请求失败（${response.statusCode}）`,
        ``,
        codeHint,
        detail ? `\n    API 返回: ${detail}` : "",
        `\n    API 端点: ${baseUrl}`,
        `    模型: ${model || "未指定"}`,
      ].join("\n");
      throw new HttpStatusError(msg, response.statusCode);
    }

    const parsed = JSON.parse(response.body);
    if (parsed.error) {
      throw new Error(`${this.displayName} API 错误: ${parsed.error.message || JSON.stringify(parsed.error)}`);
    }

    const content_text: string = parsed.choices?.[0]?.message?.content ?? "";
    return content_text;
  }
}

// ──── HTTP 状态码释义 ────

const STATUS_CODE_HINTS: Record<number, { title: string; cause: string; fix: string }> = {
  400: {
    title: "请求格式错误",
    cause: "发送的请求体不符合 API 要求（如 messages 格式错误、图片数据损坏等）",
    fix: "检查图片数据是否完整有效，或切换为较小的图片重试",
  },
  401: {
    title: "认证失败",
    cause: "API Key 无效、已过期、或被吊销",
    fix: "检查对应供应商的 API Key 是否正确设置，或重新生成",
  },
  402: {
    title: "余额不足 / 需要付费",
    cause: "账户余额不足或该模型需要付费才能使用",
    fix: "检查账户余额，充值后重试，或切换为免费模型",
  },
  403: {
    title: "无权访问",
    cause: "API Key 没有调用该模型的权限，或模型已被下架",
    fix: "确认该模型对你的账户可用，或切换为其他模型",
  },
  404: {
    title: "模型或接口不存在",
    cause: "请求的模型名不存在、API 路径错误、或服务已下线",
    fix: "检查 MODEL_NAME 是否正确，确认 API 端点和路径无误",
  },
  408: {
    title: "请求超时",
    cause: "API 服务端响应时间超过限制（图片过大或服务繁忙）",
    fix: "用 scale 缩小截图再试，或增加 timeoutMs 配置",
  },
  413: {
    title: "图片文件过大",
    cause: "发送的图片超过 API 的尺寸或大小限制",
    fix: "先用 resize_image 缩小图片，或降低 scale 值",
  },
  415: {
    title: "不支持的图片格式",
    cause: "API 不支持该图片的 MIME 类型",
    fix: "将图片转为 JPEG 或 PNG 格式后重试",
  },
  429: {
    title: "请求频率超限",
    cause: "短时间内请求次数过多，触发了速率限制",
    fix: "等待一段时间后重试（已内置自动重试机制）",
  },
  500: {
    title: "服务端内部错误",
    cause: "视觉 API 服务端发生临时故障",
    fix: "等待片刻后重试（已内置自动重试机制）",
  },
  502: {
    title: "网关错误",
    cause: "API 网关或上游服务暂时不可用",
    fix: "检查 API 端点 URL 是否正确，稍后重试",
  },
  503: {
    title: "服务暂不可用",
    cause: "API 服务正在维护或过载",
    fix: "稍后重试，或切换为其他供应商",
  },
  504: {
    title: "网关超时",
    cause: "API 服务端处理超时",
    fix: "检查网络连接，或减小图片尺寸后重试",
  },
};

function describeHttpStatus(statusCode: number): string {
  const hint = STATUS_CODE_HINTS[statusCode];
  if (!hint) {
    return `HTTP ${statusCode}：请求失败`;
  }
  return [
    `🔥 ${hint.title}`,
    `   原因：${hint.cause}`,
    `   建议：${hint.fix}`,
  ].join("\n");
}

// ──── HTTP 请求 ────

import https from "https";
import http from "http";

interface FetchResult {
  statusCode: number;
  body: string;
}

function fetchWithTimeout(url: string, opts: {
  method: string;
  headers: Record<string, string>;
  body: string;
  timeout: number;
}): Promise<FetchResult> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === "https:";
    const lib = isHttps ? https : http;
    const port = parsed.port ? parseInt(parsed.port) : isHttps ? 443 : 80;

    const req = lib.request(
      {
        method: opts.method,
        hostname: parsed.hostname,
        port,
        path: parsed.pathname + parsed.search,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(opts.timeout, () => {
      req.destroy(new Error(`请求超时 ${opts.timeout}ms`));
    });
    req.write(opts.body);
    req.end();
  });
}

// ──── 配置解析 ────

// ──── 持久化配置文件（~/.lmvts/config.json）────
//
// MCP 客户端的环境变量配置（如 .claude.json 的 env）可能在重启时被覆盖/清空，
// 导致供应商每次回退默认值。配置文件提供持久化兜底，启动时自动读取：
//   { "provider": "mimo", "apiKey": "sk-xxx", "model": "mimo-v2.5" }
// 优先级：环境变量 > 配置文件 > 默认 local-llama

interface FileConfig {
  provider?: string;
  apiKey?: string;
  model?: string;
}

function readFileConfig(): FileConfig | null {
  try {
    const path = join(homedir(), ".lmvts", "config.json");
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    return {
      provider: parsed.provider ? String(parsed.provider) : undefined,
      apiKey: parsed.apiKey ? String(parsed.apiKey) : undefined,
      model: parsed.model ? String(parsed.model) : undefined,
    };
  } catch {
    return null; // 文件不存在或解析失败 → 不启用文件配置
  }
}

/** 获取当前生效的视觉 API 配置 */
export function resolveConfig(): { client: VisionClient; raw: ApiConfig } {
  // 1. 优先读取 LMVTS_VISION_CONFIGS（旧方式兼容）
  const jsonConfigs = readJsonConfigs();
  if (jsonConfigs.length > 0) {
    const cfg = jsonConfigs[0];
    return {
      client: new BaseVisionClient(cfg, { displayName: cfg.name }),
      raw: cfg,
    };
  }

  // 2. 读取 VISION_PROVIDER（环境变量）→ 持久化配置文件兜底
  const fileCfg = readFileConfig();
  const providerName = (
    process.env.VISION_PROVIDER || fileCfg?.provider || "local-llama"
  ).toLowerCase().trim();
  const def = PROVIDER_REGISTRY[providerName];
  if (!def) {
    throw new Error(
      `不支持的 VISION_PROVIDER: "${providerName}"。可用: ${Object.keys(PROVIDER_REGISTRY).join(", ")}`
    );
  }

  // 解析 baseUrl
  let baseUrl = getEndpointFor(providerName);
  if (!baseUrl) {
    // custom 强制要求 CUSTOM_BASE_URL（环境变量）
    baseUrl = process.env.CUSTOM_BASE_URL || "";
    if (!baseUrl) throw new Error("自定义供应商需设置 CUSTOM_BASE_URL");
  }

  // 解析 API Key：环境变量 > 配置文件
  const apiKey = def.envKey
    ? (process.env[def.envKey] || fileCfg?.apiKey || "")
    : "";

  // custom 强制要求 API Key
  if (providerName === "custom" && !apiKey) {
    throw new Error("自定义供应商需设置 CUSTOM_API_KEY");
  }

  // 解析模型名：环境变量 > 配置文件 > 预设默认
  const model = process.env.MODEL_NAME || fileCfg?.model || def.defaultModel || undefined;

  const config: ApiConfig = { name: def.name, baseUrl, apiKey, model };
  return { client: def.factory(config), raw: config };
}

function getEndpointFor(provider: string): string {
  const endpoints: Record<string, string> = {
    "local-llama": "http://127.0.0.1:8080/v1",
    openai: "https://api.openai.com/v1",
    deepseek: "https://api.deepseek.com/v1",
    openrouter: "https://openrouter.ai/api/v1",
    together: "https://api.together.xyz/v1",
    groq: "https://api.groq.com/openai/v1",
    github: "https://models.inference.ai.azure.com",
    zhipu: "https://open.bigmodel.cn/api/paas/v4",
    siliconflow: "https://api.siliconflow.cn/v1",
    qwen: "https://dashscope.aliyun.com/compatible-mode/v1",
    volcengine: "https://ark.cn-beijing.volces.com/api/v3",
    hunyuan: "https://api.hunyuan.cloud.tencent.com/v1",
    moonshot: "https://api.moonshot.cn/v1",
    mimo: "https://api.xiaomimimo.com/v1",
    custom: "",
  };
  // 环境变量可覆盖默认端点
  const envOverride = process.env[`${provider.toUpperCase().replace(/-/g, "_")}_BASE_URL`];
  return envOverride || endpoints[provider] || "";
}

/** 读取 LMVTS_VISION_CONFIGS 环境变量 */
function readJsonConfigs(): ApiConfig[] {
  const raw = process.env.LMVTS_VISION_CONFIGS;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((c: any) => ({
      name: String(c.name || "unnamed"),
      baseUrl: String(c.baseUrl),
      apiKey: c.apiKey ? String(c.apiKey) : undefined,
      model: c.model ? String(c.model) : undefined,
      maxTokens: c.maxTokens ? Number(c.maxTokens) : undefined,
      timeoutMs: c.timeoutMs ? Number(c.timeoutMs) : undefined,
    }));
  } catch {
    logger.warn("LMVTS_VISION_CONFIGS 解析失败，使用 VISION_PROVIDER");
    return [];
  }
}

/** 获取所有可用的供应商列表 */
export function getAvailableProviders(): { id: string; name: string; configured: boolean }[] {
  const fileCfg = readFileConfig();
  return Object.entries(PROVIDER_REGISTRY).map(([id, def]) => {
    // 配置文件中的 apiKey 仅对配置的 provider 生效
    const fileKey = fileCfg?.provider?.toLowerCase() === id ? fileCfg.apiKey : undefined;
    return {
      id,
      name: def.name,
      configured: def.envKey ? !!(process.env[def.envKey] || fileKey) : true,
    };
  });
}

/** 获取当前配置的展示信息 */
export function getCurrentConfigInfo(): { provider: string; model: string; baseUrl: string; hasKey: boolean } {
  const fileCfg = readFileConfig();
  const provider = (process.env.VISION_PROVIDER || fileCfg?.provider || "local-llama").toLowerCase().trim();
  const def = PROVIDER_REGISTRY[provider];
  const apiKey = def?.envKey
    ? (process.env[def.envKey] || fileCfg?.apiKey || "")
    : "";
  return {
    provider: def?.name || provider,
    model: process.env.MODEL_NAME || fileCfg?.model || def?.defaultModel || "auto",
    baseUrl: getEndpointFor(provider),
    hasKey: !!apiKey,
  };
}

/** 带重试的分析调用 */
export const analyzeImageWithRetry = withRetry(
  async (client: VisionClient, imageData: string | string[], prompt: string) => {
    return client.analyzeImage(imageData, prompt);
  },
  2,
  1000
);
