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
