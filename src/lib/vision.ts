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
 *   qwen, volcengine, hunyuan, openrouter, together, grog,
 *   moonshot, github, custom
 */

import { logger } from "./logger.js";
import { withRetry } from "./retry.js";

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
    defaultModel: "deepseek-vl2",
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

  // ──── 自定义（预留，用户提供完整 baseUrl） ────
  custom: {
    name: "自定义",
    defaultModel: "",
    envKey: "CUSTOM_API_KEY",
    factory: (c) => new BaseVisionClient(c, { displayName: "Custom" }),
  },
};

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

    const parsed = JSON.parse(response.body);
    if (parsed.error) {
      throw new Error(`${this.displayName} API 错误: ${parsed.error.message || JSON.stringify(parsed.error)}`);
    }

    const content_text: string = parsed.choices?.[0]?.message?.content ?? "";
    return content_text;
  }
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

  // 2. 读取 VISION_PROVIDER（新方式）
  const providerName = (process.env.VISION_PROVIDER || "local-llama").toLowerCase().trim();
  const def = PROVIDER_REGISTRY[providerName];
  if (!def) {
    throw new Error(
      `不支持的 VISION_PROVIDER: "${providerName}"。可用: ${Object.keys(PROVIDER_REGISTRY).join(", ")}`
    );
  }

  // 解析 baseUrl
  let baseUrl = getEndpointFor(providerName);
  if (!baseUrl) {
    // custom 强制要求环境变量
    baseUrl = process.env.CUSTOM_BASE_URL || "";
    if (!baseUrl) throw new Error("自定义供应商需设置 CUSTOM_BASE_URL");
  }

  // 解析 API Key
  const apiKey = def.envKey ? (process.env[def.envKey] || "") : "";

  // custom 强制要求 API Key
  if (providerName === "custom" && !apiKey) {
    throw new Error("自定义供应商需设置 CUSTOM_API_KEY");
  }

  // 解析模型名
  const model = process.env.MODEL_NAME || def.defaultModel || undefined;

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
  return Object.entries(PROVIDER_REGISTRY).map(([id, def]) => ({
    id,
    name: def.name,
    configured: def.envKey ? !!process.env[def.envKey] : true,
  }));
}

/** 获取当前配置的展示信息 */
export function getCurrentConfigInfo(): { provider: string; model: string; baseUrl: string; hasKey: boolean } {
  const provider = (process.env.VISION_PROVIDER || "local-llama").toLowerCase().trim();
  const def = PROVIDER_REGISTRY[provider];
  const apiKey = def?.envKey ? (process.env[def.envKey] || "") : "";
  return {
    provider: def?.name || provider,
    model: process.env.MODEL_NAME || def?.defaultModel || "auto",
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
