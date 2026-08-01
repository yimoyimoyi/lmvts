/**
 * 重试机制
 *
 * - 4xx 客户端错误直接抛出（429 Too Many Requests / 408 Request Timeout 除外）
 * - 其他错误使用指数退避 + 随机抖动
 */

import axios from "axios";

/**
 * 带重试的异步函数包装
 */
export function withRetry<T>(
  fn: (...args: any[]) => Promise<T>,
  maxRetries = 2,
  initialDelay = 1000
): (...args: any[]) => Promise<T> {
  return async (...args: any[]): Promise<T> => {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn(...args);
      } catch (error: any) {
        // 4xx 错误不重试（429/408 除外）
        // 兼容两类错误来源：自定义 HttpStatusError（vision.ts 的 fetchWithTimeout）与 axios 错误
        const status =
          error?.statusCode ??
          (axios.isAxiosError(error) ? error.response?.status : undefined);
        if (typeof status === "number" && status >= 400 && status < 500 && status !== 429 && status !== 408) {
          throw error;
        }

        if (attempt === maxRetries) throw error;

        // 指数退避 + 随机抖动
        const delay = initialDelay * Math.pow(2, attempt) * (1 + Math.random() * 0.5);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
    throw new Error("Unreachable");
  };
}

/**
 * 从错误消息中移除敏感信息
 */
export function sanitizeError(msg: string): string {
  return msg
    .replace(/([?&](api[_-]?key|token|key|secret|password)=)[^&\s]+/gi, "$1***")
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer ***")
    .replace(/sk-[A-Za-z0-9]{10,48}/g, "sk-***");
}
