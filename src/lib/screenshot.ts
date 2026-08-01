/**
 * 截图模块 —— 支持全屏、指定窗口、窗口列表枚举
 *
 * 实现方案：
 * - Windows: PowerShell + .NET System.Drawing（最可靠，无需外部 exe）
 * - macOS: screencapture 命令
 * - Linux: import (ImageMagick) / scrot / gnome-screenshot
 * - 窗口枚举：各平台原生 API
 */

import { writeFile, mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

export interface WindowInfo {
  title: string;
  id: string;
  bounds: { x: number; y: number; width: number; height: number };
  visible: boolean;
}

export interface CaptureOptions {
  mode?: "fullscreen" | "window";
  windowId?: string;
  outputPath?: string;
}

export interface CaptureResult {
  filePath: string;
  base64: string;
  width: number;
  height: number;
  bounds: { x: number; y: number; width: number; height: number };
}

/**
 * 统一截图入口
 */
export async function capture(opts: CaptureOptions = {}): Promise<CaptureResult> {
  const mode = opts.mode ?? "fullscreen";
  if (mode === "fullscreen") {
    return captureFullscreen();
  }
  if (!opts.windowId) {
    throw new Error("window 模式需要提供 windowId");
  }
  const wins = await listWindows();
  const target = wins.find((w) => w.id === opts.windowId);
  if (!target) {
    throw new Error(`未找到窗口 id=${opts.windowId}`);
  }
  return captureWindow(target);
}

// ──────────── 全屏截图 ────────────

async function captureFullscreen(): Promise<CaptureResult> {
  const platform = process.platform;
  let png: Buffer;

  if (platform === "win32") {
    png = await captureFullscreenWin();
  } else if (platform === "darwin") {
    png = await captureFullscreenMac();
  } else {
    png = await captureFullscreenLinux();
  }

  const { width, height } = getImageSize(png);
  const filePath = await saveTemp(png);
  return {
    filePath,
    base64: png.toString("base64"),
    width,
    height,
    bounds: { x: 0, y: 0, width, height },
  };
}

/**
 * Windows 全屏截图 —— 使用 PowerShell + .NET System.Drawing
 * 无需外部 exe，所有 Windows 系统自带 .NET Framework
 */
async function captureFullscreenWin(): Promise<Buffer> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  const outPath = join(tmpdir(), `lmvts-fullscreen-${Date.now()}.png`);

  // 使用 Base64 编码路径，避免 PowerShell 特殊字符注入
  const pathBase64 = Buffer.from(outPath, "utf-8").toString("base64");

  // PowerShell 脚本：调用 .NET 屏幕截图
  const psScript = `
$outPath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${pathBase64}"))
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$screen = [System.Windows.Forms.Screen]::PrimaryScreen
$bounds = $screen.Bounds
$bitmap = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$graphics.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$bitmap.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose()
$bitmap.Dispose()
Write-Output "OK"
`;

  await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    psScript,
  ]);

  const { readFile } = await import("fs/promises");
  return readFile(outPath);
}

/**
 * macOS 全屏截图 —— 使用 screencapture 命令
 */
async function captureFullscreenMac(): Promise<Buffer> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  const outPath = join(tmpdir(), `lmvts-fullscreen-${Date.now()}.png`);
  await execFileAsync("screencapture", ["-x", outPath]);

  const { readFile } = await import("fs/promises");
  return readFile(outPath);
}

/**
 * Linux 全屏截图 —— 尝试多种工具
 */
async function captureFullscreenLinux(): Promise<Buffer> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  const outPath = join(tmpdir(), `lmvts-fullscreen-${Date.now()}.png`);

  // 尝试多种截图工具
  const tools = [
    ["import", "-window", "root", outPath],           // ImageMagick
    ["scrot", outPath],                                // scrot
    ["gnome-screenshot", "-f", outPath],               // GNOME
    ["xfce4-screenshooter", "-f", "-s", outPath],      // XFCE
  ];

  for (const args of tools) {
    try {
      await execFileAsync(args[0], args.slice(1));
      const { readFile } = await import("fs/promises");
      return readFile(outPath);
    } catch {
      continue;
    }
  }

  throw new Error("Linux 截图失败：未找到可用工具（import/scrot/gnome-screenshot）");
}

// ──────────── 窗口截图（原生捕获，不受遮挡影响） ────────────

async function captureWindow(win: WindowInfo): Promise<CaptureResult> {
  const platform = process.platform;
  let png: Buffer;

  try {
    if (platform === "win32") {
      png = await captureWindowWin(win);
    } else if (platform === "darwin") {
      png = await captureWindowMac(win);
    } else {
      png = await captureWindowLinux(win);
    }
  } catch {
    // 原生捕获失败时，回退到全屏截图 + 裁剪
    console.error("[lmvts] 原生窗口捕获失败，回退到全屏裁剪模式");
    return captureWindowFallback(win);
  }

  const { width, height } = getImageSize(png);
  const filePath = await saveTemp(png);
  return {
    filePath,
    base64: png.toString("base64"),
    width,
    height,
    bounds: { x: 0, y: 0, width, height },
  };
}

/**
 * Windows 原生窗口捕获 —— 使用 PrintWindow API
 * PrintWindow 从窗口自身的 DC 渲染内容，不受其他窗口遮挡影响
 */
async function captureWindowWin(win: WindowInfo): Promise<Buffer> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  const outPath = join(tmpdir(), `lmvts-window-${Date.now()}.png`);
  const pathBase64 = Buffer.from(outPath, "utf-8").toString("base64");
  const hwnd = win.id;

  // PW_RENDERFULLCONTENT = 0x00000002，确保捕获完整内容（包括 DWM 合成的窗口）
  const psScript = `
$outPath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${pathBase64}"))
$hwnd = [IntPtr]::new(${hwnd})

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinCapture {
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int nCmdShow);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@

Add-Type -AssemblyName System.Drawing

# 如果窗口最小化，先恢复
if ([WinCapture]::IsIconic($hwnd)) {
  [WinCapture]::ShowWindow($hwnd, 9) | Out-Null  # SW_RESTORE = 9
  Start-Sleep -Milliseconds 200
}

$rect = New-Object WinCapture+RECT
[WinCapture]::GetWindowRect($hwnd, [ref]$rect) | Out-Null
$w = $rect.Right - $rect.Left
$h = $rect.Bottom - $rect.Top

if ($w -le 0 -or $h -le 0) {
  throw "窗口尺寸无效: $($w)x$($h)"
}

$bitmap = New-Object System.Drawing.Bitmap($w, $h)
$graphics = [System.Drawing.Graphics]::FromImage($bitmap)
$hdc = $graphics.GetHdc()

# PrintWindow: nFlags=2 (PW_RENDERFULLCONTENT) 捕获完整窗口内容
$result = [WinCapture]::PrintWindow($hwnd, $hdc, 2)
$graphics.ReleaseHdc($hdc)

if (-not $result) {
  $graphics.Dispose()
  $bitmap.Dispose()
  throw "PrintWindow 调用失败"
}

$bitmap.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$graphics.Dispose()
$bitmap.Dispose()
Write-Output "OK"
`;

  await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    psScript,
  ]);

  const { readFile } = await import("fs/promises");
  return readFile(outPath);
}

/**
 * macOS 原生窗口捕获 —— 使用 screencapture -l<windowID>
 * 直接捕获指定窗口，即使被其他窗口遮挡
 */
async function captureWindowMac(win: WindowInfo): Promise<Buffer> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  const outPath = join(tmpdir(), `lmvts-window-${Date.now()}.png`);
  await execFileAsync("screencapture", ["-x", `-l${win.id}`, outPath]);

  const { readFile } = await import("fs/promises");
  return readFile(outPath);
}

/**
 * Linux 原生窗口捕获 —— 使用 import -window <id> (ImageMagick)
 * 直接捕取指定窗口内容
 */
async function captureWindowLinux(win: WindowInfo): Promise<Buffer> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  const outPath = join(tmpdir(), `lmvts-window-${Date.now()}.png`);
  await execFileAsync("import", ["-window", win.id, outPath]);

  const { readFile } = await import("fs/promises");
  return readFile(outPath);
}

/**
 * 回退方案：全屏截图 + 裁剪（当原生捕获失败时使用）
 */
async function captureWindowFallback(win: WindowInfo): Promise<CaptureResult> {
  const full = await captureFullscreen();
  const fullPng = Buffer.from(full.base64, "base64");
  const { width: fullW, height: fullH } = getImageSize(fullPng);

  const b = win.bounds;
  const x = Math.max(0, Math.round(b.x));
  const y = Math.max(0, Math.round(b.y));
  const w = Math.min(Math.round(b.width), fullW - x);
  const h = Math.min(Math.round(b.height), fullH - y);

  if (w <= 0 || h <= 0) {
    throw new Error(`窗口裁剪区域无效: ${w}×${h}`);
  }

  const cropped = await cropPng(fullPng, x, y, w, h);
  const filePath = await saveTemp(cropped);
  return {
    filePath,
    base64: cropped.toString("base64"),
    width: w,
    height: h,
    bounds: { x, y, width: w, height: h },
  };
}

// ──────────── 窗口枚举 ────────────

export async function listWindows(): Promise<WindowInfo[]> {
  const platform = process.platform;
  if (platform === "win32") return listWindowsWin();
  if (platform === "darwin") return listWindowsMac();
  return listWindowsLinux();
}

async function listWindowsWin(): Promise<WindowInfo[]> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  // PowerShell 脚本：获取可见窗口信息
  // 使用 UTF-8 输出避免中文乱码
  const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinHelper {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetWindowTextLength(IntPtr hwnd);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@

$results = @()
$procList = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 }
foreach ($p in $procList) {
  $hwnd = $p.MainWindowHandle
  if ([WinHelper]::IsWindowVisible($hwnd)) {
    $length = [WinHelper]::GetWindowTextLength($hwnd)
    $sb = New-Object System.Text.StringBuilder($length + 1)
    [WinHelper]::GetWindowText($hwnd, $sb, $sb.Capacity) | Out-Null
    $title = $sb.ToString()
    if ($title -ne "") {
      $rect = New-Object WinHelper+RECT
      [WinHelper]::GetWindowRect($hwnd, [ref]$rect) | Out-Null
      $results += [PSCustomObject]@{
        id = $hwnd.ToInt64().ToString()
        title = $title
        x = $rect.Left
        y = $rect.Top
        width = $rect.Right - $rect.Left
        height = $rect.Bottom - $rect.Top
      }
    }
  }
}
$results | ConvertTo-Json -Compress
`;

  const { stdout } = await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    psScript,
  ]);
  const raw = stdout.trim();
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  return arr
    .filter((w: any) => w.width > 0 && w.height > 0)
    .map((w: any) => ({
      id: String(w.id),
      title: String(w.title),
      bounds: {
        x: Number(w.x),
        y: Number(w.y),
        width: Number(w.width),
        height: Number(w.height),
      },
      visible: true,
    }));
}

async function listWindowsMac(): Promise<WindowInfo[]> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  const script = `
tell application "System Events"
  set output to ""
  set procList to every process whose background only is false
  repeat with p in procList
    try
      set procName to name of p
      set winList to every window of p
      repeat with w in winList
        try
          set winName to name of w
          set winPos to position of w
          set winSize to size of w
          set winId to id of w
          set output to output & winId & "|||" & procName & " - " & winName & "|||" & (item 1 of winPos) & "|||" & (item 2 of winPos) & "|||" & (item 1 of winSize) & "|||" & (item 2 of winSize) & "\\n"
        end try
      end repeat
    end try
  end repeat
  return output
end tell
`;

  const { stdout } = await execFileAsync("osascript", ["-e", script]);
  const lines = stdout.trim().split("\n").filter(Boolean);
  return lines
    .map((line) => {
      const [id, title, x, y, width, height] = line.split("|||");
      return {
        id: id || "",
        title: title || "Unknown",
        bounds: {
          x: Number(x) || 0,
          y: Number(y) || 0,
          width: Number(width) || 0,
          height: Number(height) || 0,
        },
        visible: true,
      };
    })
    .filter((w) => w.bounds.width > 0 && w.bounds.height > 0);
}

async function listWindowsLinux(): Promise<WindowInfo[]> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);

  try {
    const { stdout } = await execFileAsync("wmctrl", ["-lG"]);
    const lines = stdout.trim().split("\n").filter(Boolean);
    return lines
      .map((line) => {
        const parts = line.trim().split(/\s+/);
        const id = parts[0];
        const x = Number(parts[2]);
        const y = Number(parts[3]);
        const width = Number(parts[4]);
        const height = Number(parts[5]);
        const title = parts.slice(7).join(" ") || "Unknown";
        return { id, title, bounds: { x, y, width, height }, visible: true };
      })
      .filter((w) => w.bounds.width > 0 && w.bounds.height > 0);
  } catch {
    throw new Error(
      "Linux 窗口枚举失败：请安装 wmctrl（sudo apt install wmctrl）"
    );
  }
}

// ──────────── 图片处理工具 ────────────

/**
 * 从 PNG Buffer 读取宽高（PNG 文件头：第 16-23 字节为宽高）
 */
export function getImageSize(png: Buffer): { width: number; height: number } {
  if (png.length < 24) throw new Error("无效的 PNG 数据");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  return { width, height };
}

/**
 * 裁剪 PNG 图片
 * 优先使用 sharp（已安装），回退到 pngjs
 */
export async function cropPng(
  png: Buffer,
  x: number,
  y: number,
  w: number,
  h: number
): Promise<Buffer> {
  // 优先使用 sharp（更高效）
  try {
    const sharp = (await import("sharp")).default;
    return await sharp(png).extract({ left: x, top: y, width: w, height: h }).toBuffer();
  } catch {
    // sharp 不可用时回退 pngjs
  }

  // @ts-ignore - pngjs 回退
  const { PNG } = await import("pngjs").catch(() => {
    throw new Error("图片裁剪需要 sharp 或 pngjs 依赖");
  });
  const img = PNG.sync.read(png);
  const out = new PNG({ width: w, height: h });
  for (let dy = 0; dy < h; dy++) {
    for (let dx = 0; dx < w; dx++) {
      const srcIdx = ((y + dy) * img.width + (x + dx)) << 2;
      const dstIdx = (dy * w + dx) << 2;
      out.data[dstIdx] = img.data[srcIdx];
      out.data[dstIdx + 1] = img.data[srcIdx + 1];
      out.data[dstIdx + 2] = img.data[srcIdx + 2];
      out.data[dstIdx + 3] = img.data[srcIdx + 3];
    }
  }
  return PNG.sync.write(out);
}

/**
 * 缩放 PNG 图片
 * @param png 原始 PNG Buffer
 * @param scale 缩放比例（0.01~1.0）
 */
export async function resizePng(png: Buffer, scale: number): Promise<Buffer> {
  const srcSize = getImageSize(png);
  const rW = Math.max(1, Math.round(srcSize.width * scale));
  const rH = Math.max(1, Math.round(srcSize.height * scale));
  if (rW === srcSize.width && rH === srcSize.height) return png;

  // 优先使用 sharp（更高质量）
  try {
    const sharp = (await import("sharp")).default;
    return await sharp(png).resize(rW, rH, { fit: "fill" }).toBuffer();
  } catch {
    // sharp 不可用时回退 pngjs
  }

  // @ts-ignore - pngjs 回退
  const { PNG } = await import("pngjs").catch(() => {
    throw new Error("图片缩放需要 sharp 或 pngjs 依赖");
  });
  const img = PNG.sync.read(png);

  const out = new PNG({ width: rW, height: rH });
  for (let dy = 0; dy < rH; dy++) {
    for (let dx = 0; dx < rW; dx++) {
      const srcX = Math.min(Math.floor(dx / scale), img.width - 1);
      const srcY = Math.min(Math.floor(dy / scale), img.height - 1);
      const srcIdx = (srcY * img.width + srcX) << 2;
      const dstIdx = (dy * rW + dx) << 2;
      out.data[dstIdx] = img.data[srcIdx];
      out.data[dstIdx + 1] = img.data[srcIdx + 1];
      out.data[dstIdx + 2] = img.data[srcIdx + 2];
      out.data[dstIdx + 3] = img.data[srcIdx + 3];
    }
  }
  return PNG.sync.write(out);
}

/**
 * 缩放并裁剪 PNG（先缩放再裁剪，适合 region + scale 组合操作）
 */
export async function resizeAndCropPng(
  png: Buffer,
  scale: number,
  x: number,
  y: number,
  w: number,
  h: number
): Promise<Buffer> {
  if (scale !== 1.0) {
    const resized = await resizePng(png, scale);
    const sx = Math.round(x * scale);
    const sy = Math.round(y * scale);
    const sw = Math.round(w * scale);
    const sh = Math.round(h * scale);
    return cropPng(resized, sx, sy, sw, sh);
  }
  return cropPng(png, x, y, w, h);
}

// ──────────── 临时文件管理 ────────────

/** 已创建的临时目录，用于进程退出时清理 */
const tempDirs: string[] = [];

/**
 * 保存 Buffer 到临时文件
 * 目录前缀带 PID，便于启动时识别并清理其他进程残留的临时目录
 */
export async function saveTemp(buf: Buffer): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `lmvts-${process.pid}-`));
  const filePath = join(dir, `screenshot-${Date.now()}.png`);
  await writeFile(filePath, buf);
  tempDirs.push(dir);
  return filePath;
}

/**
 * 启动时清理残留的临时截图目录
 *
 * 进程被强杀（SIGKILL）或崩溃时，process.on("exit") 清理不会执行，会残留
 * `lmvts-<pid>-*` 目录。本函数在启动时调用：
 *   - 删除前缀 PID 不等于当前进程的目录（其他进程的残留）
 *   - mtime 兜底：超过 24h 的目录一律删除（覆盖 PID 复用场景）
 * 当前进程活跃使用的目录（前缀 PID 相同且刚创建）绝不会被误删。
 */
export async function cleanupStaleTemp(): Promise<void> {
  const { readdir } = await import("fs/promises");
  let names: string[];
  try {
    names = await readdir(tmpdir());
  } catch {
    return;
  }

  const now = Date.now();
  const staleMs = 24 * 60 * 60 * 1000; // 24 小时
  for (const name of names) {
    if (!name.startsWith("lmvts-")) continue;
    const dir = join(tmpdir(), name);

    // 解析前缀中的 PID（格式: lmvts-<pid>-<random>）
    const pidMatch = name.match(/^lmvts-(\d+)-/);
    if (pidMatch && pidMatch[1] === String(process.pid)) continue; // 本进程的目录，跳过

    try {
      const { stat } = await import("fs/promises");
      const st = await stat(dir);
      if (now - st.mtimeMs > staleMs) {
        await rm(dir, { recursive: true, force: true });
      }
    } catch {
      // 目录不存在或无法访问，忽略
    }
  }
}

/**
 * 清理所有临时截图文件
 * 在进程退出时自动调用
 */
export async function cleanupTemp(): Promise<void> {
  for (const dir of tempDirs) {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理错误
    }
  }
  tempDirs.length = 0;
}

// 进程退出时自动清理
process.on("exit", () => {
  // exit 事件中只能使用同步方法
  for (const dir of tempDirs) {
    try {
      require("fs").rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理错误
    }
  }
});
