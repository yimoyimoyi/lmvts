/**
 * 统一图片处理模块
 *
 * 支持输入：
 *   - data:image/...;base64,... Data URI
 *   - 本地文件路径
 *   - HTTP(S) URL
 *   - 裸 base64 字符串
 *
 * 处理管线：加载 → 校验 → 压缩/缩放 → 编码为 Data URI
 *            ↓
 *       （可选）智能裁剪为多 tile
 */

import { readFile, stat, realpath } from "fs/promises";
import { createHash } from "crypto";
import { resolve, normalize, sep, delimiter } from "path";
import axios from "axios";
import sharp from "sharp";
import { isUrl } from "./helpers.js";
import { logger } from "./logger.js";
import ipaddr from "ipaddr.js";

// ──── 常量 ────

const SUPPORTED_MIME = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const SUPPORTED_EXT = ["jpg", "jpeg", "png", "webp", "gif"];
const MAX_PIXELS = 16_000_000; // sharp 安全上限
const MAX_FILE_MB = 10;
const REMOTE_TIMEOUT_MS = 30000;
const COMPRESS_THRESHOLD = 2 * 1024 * 1024; // 2MB 以上触发压缩
const COMPRESS_MAX_DIM = 2048; // 压缩后最大边长
const COMPRESS_MAX_DIM_TEXT = 3072; // 文本优先模式的更大尺寸
const COMPRESS_QUALITY = 85;
const COMPRESS_QUALITY_TEXT = 90;

// ──── 类型 ────

export interface ImageLoadResult {
  buffer: Buffer;
  mimeType: string;
}

export interface ImageProcessOptions {
  /** 文本优先模式（保留更高清的文字细节） */
  preferText?: boolean;
  /** 大图自动裁剪为多 tile（最大 tile 数） */
  maxTiles?: number;
}

export interface PreparedImage {
  /** 单张 Data URI 或 多 tile Data URI 数组 */
  data: string | string[];
  /** 图片提示（多 tile 时的阅读顺序说明） */
  hint?: string;
}

// ──── LRU 缓存 ────

class LRUCache<K, V> {
  private cache = new Map<K, V>();
  constructor(private maxSize = 50) {}

  get(key: K): V | undefined {
    if (!this.cache.has(key)) return undefined;
    const v = this.cache.get(key)!;
    this.cache.delete(key);
    this.cache.set(key, v);
    return v;
  }

  set(key: K, value: V) {
    if (this.cache.has(key)) this.cache.delete(key);
    else if (this.cache.size >= this.maxSize) {
      const first = this.cache.keys().next().value;
      if (first !== undefined) this.cache.delete(first);
    }
    this.cache.set(key, value);
  }

  clear() { this.cache.clear(); }
}

const imageCache = new LRUCache<string, PreparedImage>(50);

// ──── 工具函数 ────

function isDataUri(s: string): boolean {
  return typeof s === "string" && s.startsWith("data:") && s.includes(";base64,");
}

function getMimeFromDataUri(s: string): string | null {
  const m = s.match(/^data:([^;]+);base64,/i);
  return m ? m[1].toLowerCase() : null;
}

function getMimeFromExt(filePath: string): string {
  const ext = filePath.toLowerCase().split(".").pop();
  switch (ext) {
    case "jpg": case "jpeg": return "image/jpeg";
    case "png": return "image/png";
    case "webp": return "image/webp";
    case "gif": return "image/gif";
    default: return "image/jpeg";
  }
}

function ensureMime(mime: string | null): string {
  if (!mime || !SUPPORTED_MIME.includes(mime)) {
    throw new Error(`不支持的图片格式: ${mime || "未知"}。支持: ${SUPPORTED_MIME.join(", ")}`);
  }
  return mime;
}

function cacheKey(source: string, opts?: ImageProcessOptions): string {
  const optStr = JSON.stringify(opts ?? {});
  if (source.length <= 256 && !isDataUri(source)) return `${source}::${optStr}`;
  const hash = createHash("sha256").update(source).update(optStr).digest("hex");
  return `sha256:${hash}`;
}

// ──── SSRF 防护 ────

/**
 * 判断 IP 是否为内网/保留地址（含 IPv6）
 *
 * 使用 ipaddr.js 统一解析，覆盖：
 *   - IPv4: 环回、私有段、链路本地、CGNAT、组播、广播、0.0.0.0
 *   - IPv6: ::1、IPv4-mapped（::ffff:a.b.c.d 自动解包）、ULA fc00::/7、
 *           链路本地 fe80::、组播 ff00::、未指定 ::、文档地址 2001:db8::、
 *           6to4/Teredo 内嵌私有地址
 */
function isPrivateIP(ip: string): boolean {
  try {
    const addr = ipaddr.parse(ip.trim());
    // IPv4-mapped IPv6（::ffff:10.0.0.1）解包为 IPv4 后统一判断
    if (addr instanceof ipaddr.IPv6 && addr.isIPv4MappedAddress()) {
      return isPrivateIPv4(addr.toIPv4Address());
    }
    const range = addr.range();
    const blocked = [
      "loopback", "linkLocal", "uniqueLocal", "multicast",
      "unspecified", "private", "carrierGradeNat",
      "6to4", "teredo", "documentation",
    ];
    return blocked.includes(range);
  } catch {
    // 解析失败（畸形地址）视为不可信，拒绝
    return true;
  }
}

/** IPv4 私有/保留地址判断（ipaddr.js 已封装 IPv4 段，此处处理解包后的地址） */
function isPrivateIPv4(addr: ipaddr.IPv4): boolean {
  const range = addr.range();
  return [
    "loopback", "linkLocal", "private", "carrierGradeNat",
    "multicast", "unspecified", "broadcast",
  ].includes(range);
}

// ──── 加载图片 ────

/**
 * 从各种来源加载图片 Buffer
 */
export async function loadImage(source: string): Promise<ImageLoadResult> {
  // Data URI
  if (isDataUri(source)) {
    const mimeType = ensureMime(getMimeFromDataUri(source));
    const base64 = source.split(",")[1] || "";
    if (!base64) throw new Error("无效的 Data URI");
    const buffer = Buffer.from(base64, "base64");
    await checkFileSize(buffer);
    return { buffer, mimeType };
  }

  // 裸 base64（长度较长且只含 base64 字符）
  if (/^[A-Za-z0-9+/=]{100,}$/.test(source)) {
    // 尝试猜测格式——根据 PNG/JPEG 文件头
    const buf = Buffer.from(source, "base64");
    let mimeType = "image/jpeg";
    if (buf[0] === 0x89 && buf[1] === 0x50) mimeType = "image/png";
    else if (buf[0] === 0x52 && buf[1] === 0x49) mimeType = "image/webp";
    else if (buf[0] === 0x47 && buf[1] === 0x49) mimeType = "image/gif";
    await checkFileSize(buf);
    return { buffer: buf, mimeType };
  }

  // HTTP(S) URL
  if (isUrl(source)) {
    return fetchRemoteImage(source);
  }

  // 本地文件
  return loadLocalFile(source);
}

async function checkFileSize(buffer: Buffer) {
  const mb = buffer.length / (1024 * 1024);
  if (mb > MAX_FILE_MB) {
    throw new Error(`图片文件过大: ${mb.toFixed(2)}MB (最大 ${MAX_FILE_MB}MB)`);
  }
}

async function fetchRemoteImage(url: string): Promise<ImageLoadResult> {
  logger.info("正在拉取远程图片", { url });

  const parsed = new URL(url);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, ""); // 去掉 IPv6 字面量的方括号
  const { lookup } = await import("dns/promises");

  // SSRF 防护：检查是否内网地址（域名解析出的所有地址任一命中即拒绝）
  const net = await import("net");
  let resolvedIPs: string[];
  if (net.isIP(hostname) !== 0) {
    resolvedIPs = [hostname]; // IP 字面量（IPv4/IPv6）
  } else {
    const records = await lookup(hostname, { all: true });
    resolvedIPs = records.map((r) => r.address);
    if (resolvedIPs.length === 0) {
      throw new Error(`无法解析主机名: ${hostname}`);
    }
  }
  for (const ip of resolvedIPs) {
    if (isPrivateIP(ip)) {
      throw new Error(`远程图片指向内网地址 ${ip}，已拒绝（SSRF 防护）`);
    }
  }

  // 固定使用第一个解析地址发起请求，避免 DNS 重绑（TOCTOU）
  const resolvedIP = resolvedIPs[0];
  const lookupFn: any = (_host: string, _opts: any, cb: any) =>
    cb(null, { address: resolvedIP, family: net.isIP(resolvedIP) === 6 ? 6 : 4 });

  try {
    const resp = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: REMOTE_TIMEOUT_MS,
      maxContentLength: MAX_FILE_MB * 1024 * 1024,
      maxRedirects: 0,
      lookup: lookupFn,
    });
    const mimeType = ensureMime(
      (resp.headers["content-type"] as string)?.split(";")[0]?.trim().toLowerCase() ||
        getMimeFromExt(url)
    );
    const buffer = Buffer.from(resp.data as ArrayBuffer);
    await checkFileSize(buffer);
    return { buffer, mimeType };
  } catch (err: any) {
    if (axios.isAxiosError(err)) {
      throw new Error(`拉取远程图片失败: ${err.message}`);
    }
    throw err;
  }
}

async function loadLocalFile(filePath: string): Promise<ImageLoadResult> {
  // 安全校验：检查路径是否在允许范围内
  // 白名单：当前工作目录 + 环境变量 LMVTS_ALLOWED_DIRS（分隔符分隔的额外目录）
  const resolved = resolve(filePath);
  const allowedDirs = [process.cwd()]
    .concat(process.env.LMVTS_ALLOWED_DIRS?.split(delimiter).filter(Boolean) ?? [])
    .map((d) => normalize(d).toLowerCase());

  // 用 realpath 解析符号链接/junction，防止指向白名单外目录的绕过
  // 文件不存在时 realpath 抛 ENOENT，回落到 resolve 结果，由下方 stat 报"文件不存在"
  const realPath = normalize(await realpath(resolved).catch(() => resolved)).toLowerCase();
  // 使用路径分隔符边界判断，避免前缀绕过（如 /home/user 误匹配 /home/user2）
  const isAllowed = allowedDirs.some((d) =>
    realPath === d || realPath.startsWith(d + sep.toLowerCase())
  );

  if (!isAllowed) {
    throw new Error("禁止访问指定路径以外的文件（白名单: 工作目录或 LMVTS_ALLOWED_DIRS 配置的目录）");
  }

  let stats;
  try {
    stats = await stat(resolved);
  } catch {
    throw new Error(`图片文件不存在: ${resolved}`);
  }

  if (stats.size > MAX_FILE_MB * 1024 * 1024) {
    throw new Error(`图片文件过大: ${(stats.size / 1024 / 1024).toFixed(2)}MB`);
  }

  const ext = resolved.toLowerCase().split(".").pop();
  if (!ext || !SUPPORTED_EXT.includes(ext)) {
    throw new Error(`不支持的图片格式: ${ext}`);
  }

  const buffer = await readFile(resolved);
  const mimeType = getMimeFromExt(resolved);
  return { buffer, mimeType };
}

// ──── 图片处理 ────

/**
 * 检查图片分辨率是否超限
 */
async function checkResolution(buffer: Buffer): Promise<void> {
  try {
    const meta = await sharp(buffer).metadata();
    const pixels = (meta.width || 0) * (meta.height || 0);
    if (pixels > MAX_PIXELS) {
      throw new Error(`图片分辨率超出上限 (${MAX_PIXELS} 像素)`);
    }
  } catch (err: any) {
    if (err.message?.includes("分辨率超出")) throw err;
    // sharp 读取失败可能因为格式问题，交给下游处理
  }
}

/**
 * 压缩/缩放图片
 */
export async function compressImage(
  buffer: Buffer,
  mimeType: string,
  options?: { preferText?: boolean }
): Promise<ImageLoadResult> {
  if (mimeType === "image/gif" || buffer.length < COMPRESS_THRESHOLD) {
    return { buffer, mimeType };
  }

  const preferText = options?.preferText ?? false;
  const maxDim = preferText ? COMPRESS_MAX_DIM_TEXT : COMPRESS_MAX_DIM;

  try {
    const pipeline = sharp(buffer).resize(maxDim, maxDim, {
      fit: "inside",
      withoutEnlargement: true,
    });

    if (mimeType === "image/png") {
      const out = await pipeline.png({ compressionLevel: preferText ? 3 : 6 }).toBuffer();
      return { buffer: out, mimeType: "image/png" };
    }
    if (mimeType === "image/webp") {
      const out = await pipeline.webp({ quality: preferText ? COMPRESS_QUALITY_TEXT : COMPRESS_QUALITY }).toBuffer();
      return { buffer: out, mimeType: "image/webp" };
    }
    const out = await pipeline.jpeg({ quality: preferText ? COMPRESS_QUALITY_TEXT : COMPRESS_QUALITY }).toBuffer();
    return { buffer: out, mimeType: "image/jpeg" };
  } catch {
    // sharp 处理失败时返回原始数据
    return { buffer, mimeType };
  }
}

/**
 * 智能裁剪：将大图/长图切分为多个 tile
 */
export async function splitIntoTiles(
  buffer: Buffer,
  maxTiles = 5
): Promise<Buffer[]> {
  try {
    const meta = await sharp(buffer).metadata();
    const w = meta.width || 0;
    const h = meta.height || 0;
    if (w * h < 3_500_000 || Math.max(w, h) < 1800) return []; // 小图不裁剪

    const extraTiles = Math.max(0, maxTiles - 1);
    if (extraTiles === 0) return [];

    let rows = 1, cols = 1;
    const aspect = w / h;

    // 长图纵向切
    if (h / w >= 1.6) {
      rows = Math.min(extraTiles, 4);
    }
    // 宽图横向切
    else if (w / h >= 1.6) {
      cols = Math.min(extraTiles, 4);
    }
    // 接近正方形的大图用 2x2
    else if (extraTiles >= 4) { rows = 2; cols = 2; }
    else if (extraTiles >= 2) { cols = 2; }

    const overlapX = cols > 1 ? Math.min(96, Math.floor(w * 0.06)) : 0;
    const overlapY = rows > 1 ? Math.min(96, Math.floor(h * 0.06)) : 0;
    const baseW = cols > 1 ? Math.ceil((w + overlapX * (cols - 1)) / cols) : w;
    const baseH = rows > 1 ? Math.ceil((h + overlapY * (rows - 1)) / rows) : h;
    const stepX = cols > 1 ? baseW - overlapX : w;
    const stepY = rows > 1 ? baseH - overlapY : h;

    const tiles: Buffer[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (tiles.length >= extraTiles) return tiles;
        const left = cols > 1 ? Math.min(c * stepX, Math.max(0, w - baseW)) : 0;
        const top = rows > 1 ? Math.min(r * stepY, Math.max(0, h - baseH)) : 0;
        const tw = Math.min(baseW, w - left);
        const th = Math.min(baseH, h - top);
        try {
          const tile = await sharp(buffer).extract({ left, top, width: tw, height: th }).toBuffer();
          tiles.push(tile);
        } catch { /* 跳过裁剪失败的 tile */ }
      }
    }
    return tiles;
  } catch {
    return [];
  }
}

/**
 * 完整预处理管线：加载 → 校验 → 压缩 → 编码为 Data URI
 */
async function encodeToDataUri(
  source: string,
  options?: { preferText?: boolean }
): Promise<string> {
  const { buffer, mimeType } = await loadImage(source);
  await checkResolution(buffer);
  const compressed = await compressImage(buffer, mimeType, options);
  return `data:${compressed.mimeType};base64,${compressed.buffer.toString("base64")}`;
}

/**
 * 准备图片供视觉 API 使用
 *
 * - 小图/非文本图 → 返回单张 Data URI
 * - 大图/长图 → 返回 [全图, tile1, tile2, ...] 多图
 */
export async function prepareImage(
  source: string,
  options?: ImageProcessOptions
): Promise<PreparedImage> {
  const key = cacheKey(source, options);
  const cached = imageCache.get(key);
  if (cached) return cached;

  // 先编码单张
  const dataUri = await encodeToDataUri(source, options);

  // 是否需要多 tile
  if (options?.maxTiles && options.maxTiles > 1) {
    try {
      const { buffer } = await loadImage(source);
      const tiles = await splitIntoTiles(buffer, options.maxTiles);
      if (tiles.length > 0) {
        const tileUris = await Promise.all(
          tiles.map((t) => {
            const mime = "image/png";
            return `data:${mime};base64,${t.toString("base64")}`;
          })
        );
        const allUris = [dataUri, ...tileUris];
        const result: PreparedImage = {
          data: allUris,
          hint: `图片已拆分为 ${allUris.length} 个区域。第1张为全图概览，第2~${allUris.length}张为按阅读顺序排列的局部裁剪。`,
        };
        imageCache.set(key, result);
        return result;
      }
    } catch { /* 多 tile 失败则回退到单张 */ }
  }

  const result: PreparedImage = { data: dataUri };
  imageCache.set(key, result);
  return result;
}

/**
 * 将截图 Buffer 编码为 Data URI（给 screenshot 工具用）
 */
export function bufferToDataUri(buffer: Buffer, mimeType = "image/png"): string {
  return `data:${mimeType};base64,${buffer.toString("base64")}`;
}

/**
 * 计算图片感知哈希
 *
 * 策略：先缩放到 16×16 灰度图再 SHA-256，消除像素级细微差异
 * （抗锯齿、光标闪烁、GPU 合成抖动等），保留内容结构特征。
 *
 * 对比方式：找出 hash 完全一致的条目即视为同一画面（复用缓存）。
 * 适合：同一窗口连续截图在内容未变时返回相同 hash。
 */
export async function computePixelHash(base64OrDataUri: string): Promise<string> {
  // 提取裸 base64
  let b64 = base64OrDataUri;
  if (b64.startsWith("data:")) {
    b64 = b64.split(",")[1] || "";
    if (!b64) throw new Error("无效的 Data URI");
  }
  const buf = Buffer.from(b64, "base64");
  try {
    // 缩放到 16×16 灰度 → 消除高频率像素差异
    const small = await sharp(buf)
      .resize(16, 16, { fit: "fill" })
      .grayscale()
      .raw()
      .toBuffer();
    return createHash("sha256").update(small).digest("hex");
  } catch {
    // sharp 处理失败时退回到文件级 hash
    return createHash("sha256").update(buf).digest("hex");
  }
}
