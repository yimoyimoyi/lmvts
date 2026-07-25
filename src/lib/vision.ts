/**
 * 视觉 API 模块 —— 兼容 OpenAI 格式的多配置视觉分析
 *
 * 设计要点：
 * - 支持任意 OpenAI 兼容的视觉 API（OpenAI、llama.cpp、Ollama、vLLM 等）
 * - 多配置管理：用户可预设多个 API，调用时选择
 * - 图片以 base64 data URI 方式发送（OpenAI 标准格式）
 * - 返回纯文本结果，不暴露图片给 Claude
 */

import http from "http";
import https from "https";

/** API 配置（单个视觉后端） */
export interface VisionApiConfig {
  /** 配置名称，供用户选择 */
  name: string;
  /** API 基础 URL（如 https://api.openai.com/v1 或 http://127.0.0.1:8080/v1） */
  baseUrl: string;
  /** API Key（如 openai key；本地服务可填空） */
  apiKey?: string;
  /**
   * 多模态视觉模型名称。
   * 可选——不填时请求体不传 model 字段，服务端使用当前默认加载的模型。
   * 适合本地 llama.cpp/Ollama 等需要频繁切换模型的场景。
   */
  model?: string;
  /** 单次请求最大 token 数 */
  maxTokens?: number;
  /** 请求超时（毫秒） */
  timeoutMs?: number;
}

/** 默认配置 —— 自动探测本地 llama.cpp */
export const DEFAULT_CONFIGS: VisionApiConfig[] = [
  {
    name: "local-llama",
    baseUrl: "http://127.0.0.1:8080/v1",
    // model 不填 → 请求不传 model 字段，用 llama.cpp 当前加载的模型
    maxTokens: 4096,
    timeoutMs: 120000,
  },
];

/** 分析请求参数 */
export interface VisionRequest {
  /** 图片 base64（PNG） */
  imageBase64: string;
  /** 用户自定义 prompt（由 Claude 自由指定） */
  prompt: string;
  /** 使用的 API 配置名（为空则用第一个） */
  configName?: string;
  /** 覆盖默认配置（临时指定） */
  configOverride?: Partial<VisionApiConfig>;
}

/** 分析响应 */
export interface VisionResponse {
  /** API 返回的文本内容 */
  content: string;
  /** 使用的模型 */
  model: string;
  /** 实际使用的配置名 */
  configName: string;
  /** token 用量（如有） */
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
  /** 原始响应（调试用） */
  raw?: unknown;
}

/**
 * 调用视觉 API 分析图片
 * 严格遵循 OpenAI /v1/chat/completions 多模态格式
 */
export async function analyzeImage(req: VisionRequest): Promise<VisionResponse> {
  const config = resolveConfig(req.configName, req.configOverride);
  const imageUrl = `data:image/png;base64,${req.imageBase64}`;

  // model 为可选——不传时服务端使用当前默认加载的模型
  const body: Record<string, any> = {
    messages: [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: imageUrl } },
          { type: "text", text: req.prompt },
        ],
      },
    ],
    max_tokens: config.maxTokens ?? 4096,
  };
  if (config.model) body.model = config.model;

  const url = new URL(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`);
  const isHttps = url.protocol === "https:";
  const data = JSON.stringify(body);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(data)),
  };
  if (config.apiKey) {
    headers["Authorization"] = `Bearer ${config.apiKey}`;
  }

  const port = url.port ? Number(url.port) : isHttps ? 443 : 80;
  const result = await httpRequest({
    method: "POST",
    hostname: url.hostname,
    port,
    path: url.pathname + url.search,
    headers,
    timeoutMs: config.timeoutMs ?? 120000,
    body: data,
  });

  const statusCode = result.statusCode ?? 0;
  if (statusCode < 200 || statusCode >= 300) {
    throw new Error(
      `视觉 API 请求失败 [${statusCode}]: ${result.body.slice(0, 500)}`
    );
  }

  let parsed: any;
  try {
    parsed = JSON.parse(result.body);
  } catch {
    throw new Error(`视觉 API 返回非 JSON: ${result.body.slice(0, 500)}`);
  }

  if (parsed.error) {
    throw new Error(
      `视觉 API 错误: ${parsed.error.message || JSON.stringify(parsed.error)}`
    );
  }

  const content: string = parsed.choices?.[0]?.message?.content ?? "";
  return {
    content,
    model: parsed.model ?? config.model ?? "auto（服务端当前默认模型）",
    configName: config.name,
    usage: parsed.usage
      ? {
          promptTokens: parsed.usage.prompt_tokens,
          completionTokens: parsed.usage.completion_tokens,
          totalTokens: parsed.usage.total_tokens,
        }
      : undefined,
    raw: parsed,
  };
}

/**
 * 解析最终使用的配置
 */
function resolveConfig(
  name?: string,
  override?: Partial<VisionApiConfig>
): VisionApiConfig {
  const configs = getConfigs();
  let base: VisionApiConfig;
  if (name) {
    const found = configs.find((c) => c.name === name);
    if (!found) {
      throw new Error(
        `未找到 API 配置 "${name}"，可用配置: ${configs
          .map((c) => c.name)
          .join(", ")}`
      );
    }
    base = found;
  } else {
    base = configs[0];
    if (!base) throw new Error("没有可用的视觉 API 配置");
  }
  if (override) {
    return { ...base, ...override };
  }
  return base;
}

/**
 * 获取所有可用配置（默认 + 用户自定义）
 */
export function getConfigs(): VisionApiConfig[] {
  // 读取用户自定义配置（环境变量 LMVTS_VISION_CONFIGS）
  const userConfigs = readUserConfigs();
  if (userConfigs.length > 0) return userConfigs;
  return DEFAULT_CONFIGS;
}

/**
 * 从环境变量读取用户自定义配置
 * 格式：LMVTS_VISION_CONFIGS='[{"name":"openai","baseUrl":"https://api.openai.com/v1","apiKey":"sk-xxx","model":"gpt-4o"}]'
 */
function readUserConfigs(): VisionApiConfig[] {
  const raw = process.env.LMVTS_VISION_CONFIGS;
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((c: any) => ({
      name: String(c.name),
      baseUrl: String(c.baseUrl),
      apiKey: c.apiKey ? String(c.apiKey) : undefined,
      model: c.model ? String(c.model) : undefined,
      maxTokens: c.maxTokens ? Number(c.maxTokens) : undefined,
      timeoutMs: c.timeoutMs ? Number(c.timeoutMs) : undefined,
    }));
  } catch {
    console.error("[lmvts] LMVTS_VISION_CONFIGS 解析失败，使用默认配置");
    return [];
  }
}

/** HTTP 请求封装 */
interface HttpRequestOptions {
  method: string;
  hostname: string;
  port: number;
  path: string;
  headers: Record<string, string>;
  timeoutMs: number;
  body: string;
}

interface HttpResponse {
  statusCode?: number;
  headers: Record<string, string>;
  body: string;
}

function httpRequest(opts: HttpRequestOptions): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = opts.port === 443;
    const lib = isHttps ? https : http;
    const req = lib.request(
      {
        method: opts.method,
        hostname: opts.hostname,
        port: opts.port,
        path: opts.path,
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers as Record<string, string>,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(opts.timeoutMs, () => {
      req.destroy(new Error(`请求超时 ${opts.timeoutMs}ms`));
    });
    req.write(opts.body);
    req.end();
  });
}
