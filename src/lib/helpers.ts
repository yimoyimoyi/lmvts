/**
 * 工具函数
 */

/** 判断字符串是否为 HTTP(S) URL */
export function isUrl(s: string): boolean {
  try {
    const url = new URL(s);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

/** 创建 MCP 成功响应 */
export function successResponse(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

/** 创建 MCP 错误响应 */
export function errorResponse(message: string) {
  return {
    content: [{ type: "text" as const, text: `错误: ${message}` }],
    isError: true,
  };
}
