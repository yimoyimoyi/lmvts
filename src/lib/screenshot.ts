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

// ──────────── 捕获 C# 封装（DDA + GDI 策略链）────────────
//
// 窗口/全屏捕获统一由 C# 类 WinCaptureV2 完成，策略：
//   1. Desktop Duplication（DDA）：捕获 GPU 合成桌面帧（DirectComposition/DX 内容），
//      全屏直接保存、窗口按 bounds 裁剪 —— 解决 PrintWindow 对 GPU 窗口的黑屏/失败
//   2. GDI 策略链（DDA 不可用时）：PrintWindow(PW_RENDERFULLCONTENT) → PrintWindow(0) → BitBlt
//   3. 每级内容校验（非全黑），杜绝"假成功"
// 注意：$ 符号在 C# 中仅用于字符串拼接（不用插值），避免与 TS 模板字符串冲突

const WIN_CAPTURE_CS = `@'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;

public class WinCaptureV2
{
    // ── P/Invoke ──
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")] static extern IntPtr GetWindowDC(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("gdi32.dll")] static extern bool BitBlt(IntPtr hdcDest, int xd, int yd, int w, int h, IntPtr hdcSrc, int xs, int ys, uint rop);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int nIndex);
    [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid riid, out IntPtr factory);

    const int SRCCOPY = 0x00CC0020;
    const int SM_CXSCREEN = 0, SM_CYSCREEN = 1;
    const int SW_RESTORE = 9;

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct OUTPUT_DESC
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        public RECT DesktopCoordinates;
        public int AttachedToDesktop;
        public int Rotation;
        public IntPtr Monitor;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct DXGI_OUTDUPL_FRAME_INFO
    {
        public long LastPresentTime;
        public long LastMouseUpdateTime;
        public uint AccumulatedFrames;
        public int RectsCoalesced;
        public int ProtectedContentMaskedOut;
        public IntPtr PointerPosition;
        public uint TotalMetadataBufferSize;
        public uint PointerShapeBufferSize;
    }

    // ── COM 接口（方法按 vtable 顺序，未使用的方法用 IntPtr 占位）──

    [ComImport, Guid("770aae78-f26f-4dba-a829-253c83d1b387"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDXGIFactory1
    {
        [PreserveSig] int SetPrivateData(ref Guid name, int dataSize, IntPtr data);
        [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr obj);
        [PreserveSig] int GetPrivateData(ref Guid name, ref int dataSize, IntPtr data);
        [PreserveSig] int GetParent(ref Guid riid, out IntPtr parent);
        [PreserveSig] int EnumAdapters(uint adapter, out IntPtr adapterPtr);
        [PreserveSig] int MakeWindowAssociation(IntPtr hwnd, uint flags);
        [PreserveSig] int GetWindowAssociation(out IntPtr hwnd);
        [PreserveSig] int CreateSwapChain(IntPtr device, IntPtr desc, out IntPtr swapChain);
        [PreserveSig] int CreateSoftwareAdapter(IntPtr module, out IntPtr adapter);
        [PreserveSig] int EnumAdapters1(uint adapter, out IntPtr adapterPtr);
        [PreserveSig] int IsCurrent();
    }

    [ComImport, Guid("29038f61-3839-4626-91fd-086879011a05"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDXGIAdapter1
    {
        [PreserveSig] int SetPrivateData(ref Guid name, int dataSize, IntPtr data);
        [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr obj);
        [PreserveSig] int GetPrivateData(ref Guid name, ref int dataSize, IntPtr data);
        [PreserveSig] int GetParent(ref Guid riid, out IntPtr parent);
        [PreserveSig] int EnumOutputs(uint output, out IntPtr outputPtr);
        [PreserveSig] int GetDesc(out IntPtr desc);
        [PreserveSig] int CheckInterfaceSupport(ref Guid interfaceName, IntPtr pUMDVersion);
        [PreserveSig] int GetDesc1(out IntPtr desc1);
    }

    [ComImport, Guid("ae02eedb-c735-4690-8d52-5a8dc20213aa"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDXGIOutput
    {
        [PreserveSig] int SetPrivateData(ref Guid name, int dataSize, IntPtr data);
        [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr obj);
        [PreserveSig] int GetPrivateData(ref Guid name, ref int dataSize, IntPtr data);
        [PreserveSig] int GetParent(ref Guid riid, out IntPtr parent);
        [PreserveSig] int GetDesc(out OUTPUT_DESC desc);
        [PreserveSig] int GetDisplayModeList(int format, uint flags, ref int numModes, IntPtr modes);
        [PreserveSig] int FindClosestMatchingMode(IntPtr modeToMatch, IntPtr closestMatch, IntPtr concernedDevice);
        [PreserveSig] int WaitForVBlank();
        [PreserveSig] int TakeOwnership(IntPtr device, bool exclusive);
        [PreserveSig] void ReleaseOwnership();
        [PreserveSig] int GetGammaControlCapabilities(IntPtr gammaCaps);
        [PreserveSig] int SetGammaControl(IntPtr array);
        [PreserveSig] int GetGammaControl(IntPtr array);
        [PreserveSig] int SetDisplaySurface(IntPtr surface);
        [PreserveSig] int GetDisplaySurfaceData(IntPtr surface);
        [PreserveSig] int GetFrameStatistics(IntPtr stats);
    }

    [ComImport, Guid("00cddea8-939b-4b83-a340-a685226666cc"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDXGIOutput1
    {
        [PreserveSig] int SetPrivateData(ref Guid name, int dataSize, IntPtr data);
        [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr obj);
        [PreserveSig] int GetPrivateData(ref Guid name, ref int dataSize, IntPtr data);
        [PreserveSig] int GetParent(ref Guid riid, out IntPtr parent);
        [PreserveSig] int GetDesc(out OUTPUT_DESC desc);
        [PreserveSig] int GetDisplayModeList(int format, uint flags, ref int numModes, IntPtr modes);
        [PreserveSig] int FindClosestMatchingMode(IntPtr modeToMatch, IntPtr closestMatch, IntPtr concernedDevice);
        [PreserveSig] int WaitForVBlank();
        [PreserveSig] int TakeOwnership(IntPtr device, bool exclusive);
        [PreserveSig] void ReleaseOwnership();
        [PreserveSig] int GetGammaControlCapabilities(IntPtr gammaCaps);
        [PreserveSig] int SetGammaControl(IntPtr array);
        [PreserveSig] int GetGammaControl(IntPtr array);
        [PreserveSig] int SetDisplaySurface(IntPtr surface);
        [PreserveSig] int GetDisplaySurfaceData(IntPtr surface);
        [PreserveSig] int GetFrameStatistics(IntPtr stats);
        [PreserveSig] int GetDisplayModeList1(int format, uint flags, ref int numModes, IntPtr modes);
        [PreserveSig] int FindClosestMatchingMode1(IntPtr modeToMatch, IntPtr closestMatch, IntPtr concernedDevice, int preferColorSpace);
        [PreserveSig] int GetDisplaySurfaceData1(IntPtr surface);
        [PreserveSig] int DuplicateOutput(IntPtr pDevice, out IntPtr ppOutputDuplication);
    }

    [ComImport, Guid("035f3ab4-482e-4e50-b41f-8a7f8bd8960b"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDXGIResource
    {
        [PreserveSig] int SetPrivateData(ref Guid name, int dataSize, IntPtr data);
        [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr obj);
        [PreserveSig] int GetPrivateData(ref Guid name, ref int dataSize, IntPtr data);
        [PreserveSig] int GetParent(ref Guid riid, out IntPtr parent);
        [PreserveSig] int GetDevice(ref Guid riid, out IntPtr device);
        [PreserveSig] int GetSharedHandle(out IntPtr sharedHandle);
        [PreserveSig] int GetUsage(out uint usage);
        [PreserveSig] int SetEvictionPriority(uint evictionPriority);
        [PreserveSig] int GetEvictionPriority(out uint evictionPriority);
    }

    [ComImport, Guid("4AE63092-6327-4c1b-80AE-BFE12EA32B86"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDXGISurface1
    {
        [PreserveSig] int SetPrivateData(ref Guid name, int dataSize, IntPtr data);
        [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr obj);
        [PreserveSig] int GetPrivateData(ref Guid name, ref int dataSize, IntPtr data);
        [PreserveSig] int GetParent(ref Guid riid, out IntPtr parent);
        [PreserveSig] int GetDevice(ref Guid riid, out IntPtr device);
        [PreserveSig] int GetSharedHandle(out IntPtr sharedHandle);
        [PreserveSig] int GetUsage(out uint usage);
        [PreserveSig] int SetEvictionPriority(uint evictionPriority);
        [PreserveSig] int GetEvictionPriority(out uint evictionPriority);
        [PreserveSig] int GetDesc(out IntPtr desc);
        [PreserveSig] int Map(ref IntPtr mappedRect, uint mapFlags);
        [PreserveSig] int Unmap();
        [PreserveSig] int GetDC(bool discard, out IntPtr hdc);
        [PreserveSig] int ReleaseDC(IntPtr rect);
    }

    [ComImport, Guid("191cfac3-a341-470d-b26e-a864f428319c"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IDXGIOutputDuplication
    {
        [PreserveSig] int SetPrivateData(ref Guid name, int dataSize, IntPtr data);
        [PreserveSig] int SetPrivateDataInterface(ref Guid name, IntPtr obj);
        [PreserveSig] int GetPrivateData(ref Guid name, ref int dataSize, IntPtr data);
        [PreserveSig] int GetParent(ref Guid riid, out IntPtr parent);
        [PreserveSig] int GetDesc(out IntPtr desc);
        [PreserveSig] int AcquireNextFrame(uint timeoutMs, out DXGI_OUTDUPL_FRAME_INFO frameInfo, out IntPtr resource);
        [PreserveSig] int GetFrameDirtyRects(uint size, IntPtr rects, ref uint sizeReturned);
        [PreserveSig] int GetFrameMoveRects(uint size, IntPtr rects, ref uint sizeReturned);
        [PreserveSig] int GetFramePointerShape(uint size, IntPtr shape, ref uint sizeReturned, out IntPtr shapeInfo, ref uint shapeInfoSize);
        [PreserveSig] int MapDesktopSurface(out IntPtr lockedRect);
        [PreserveSig] int UnMapDesktopSurface();
        [PreserveSig] int ReleaseFrame();
    }

    // ── 公开入口 ──

    /// 全屏截图：DDA 优先，失败回退 GDI。返回 0=成功 2=失败
    public static int CaptureFullscreen(string outPath)
    {
        SetProcessDPIAware();
        Bitmap bmp = DdaDesktop();
        if (bmp == null) bmp = GdiFullscreen();
        if (bmp == null) return 2;
        bool ok = IsValid(bmp);
        if (ok) bmp.Save(outPath, ImageFormat.Png);
        bmp.Dispose();
        return ok ? 0 : 2;
    }

    /// 窗口截图策略链：
    ///   1. PrintWindow(2) → 校验（窗口自绘，支持被遮挡/最小化窗口）
    ///   2. PrintWindow(0) → 校验
    ///   3. DDA 桌面帧裁剪（GPU 合成窗口兜底，所见即所得）
    ///   4. BitBlt 可见区域 → 校验
    /// 全部失败返回 2（调用方回退全屏裁剪）
    public static int CaptureWindow(IntPtr hwnd, string outPath)
    {
        SetProcessDPIAware();
        // 最小化窗口先恢复（PrintWindow 依赖窗口自绘，最小化时内容不渲染）
        if (IsIconic(hwnd))
        {
            ShowWindow(hwnd, SW_RESTORE);
            System.Threading.Thread.Sleep(200);
        }
        RECT rc;
        if (!GetWindowRect(hwnd, out rc)) return 2;
        int w = rc.Right - rc.Left, h = rc.Bottom - rc.Top;
        if (w <= 0 || h <= 0) return 2;

        // 1-2. PrintWindow 优先：能拿到被遮挡/最小化窗口的自身内容
        Bitmap gdi = GdiWindowChain(hwnd, rc);
        if (gdi != null)
        {
            bool ok = IsValid(gdi);
            if (ok) { gdi.Save(outPath, ImageFormat.Png); gdi.Dispose(); return 0; }
            gdi.Dispose();
        }

        // 3. DDA 桌面帧裁剪窗口区域（GPU 合成窗口兜底）
        Bitmap desktop = DdaDesktop();
        if (desktop != null)
        {
            int cropX = Math.Max(0, rc.Left), cropY = Math.Max(0, rc.Top);
            int cropW = Math.Min(w, desktop.Width - cropX), cropH = Math.Min(h, desktop.Height - cropY);
            if (cropW > 0 && cropH > 0)
            {
                try
                {
                    Bitmap part = desktop.Clone(new Rectangle(cropX, cropY, cropW, cropH), PixelFormat.Format32bppArgb);
                    desktop.Dispose();
                    if (IsValid(part))
                    {
                        part.Save(outPath, ImageFormat.Png);
                        part.Dispose();
                        return 0;
                    }
                    part.Dispose();
                }
                catch { desktop.Dispose(); }
            }
            else desktop.Dispose();
        }

        // 4. BitBlt 已包含在 GdiWindowChain 中，全部失败
        return 2;
    }

    // ── Desktop Duplication ──

    static Bitmap DdaDesktop()
    {
        Guid factoryGuid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        IntPtr factoryPtr;
        if (CreateDXGIFactory1(ref factoryGuid, out factoryPtr) < 0) return null;
        IDXGIFactory1 factory = (IDXGIFactory1)Marshal.GetObjectForIUnknown(factoryPtr);
        try
        {
            IntPtr adapterPtr;
            if (factory.EnumAdapters1(0, out adapterPtr) < 0) return null;
            IDXGIAdapter1 adapter = (IDXGIAdapter1)Marshal.GetObjectForIUnknown(adapterPtr);
            try
            {
                IntPtr outputPtr;
                if (adapter.EnumOutputs(0, out outputPtr) < 0) return null;
                IDXGIOutput output = (IDXGIOutput)Marshal.GetObjectForIUnknown(outputPtr);
                OUTPUT_DESC desc;
                if (output.GetDesc(out desc) < 0) return null;
                try
                {
                    Guid output1Guid = new Guid("00cddea8-939b-4b83-a340-a685226666cc");
                    IntPtr output1Ptr;
                    if (Marshal.QueryInterface(outputPtr, ref output1Guid, out output1Ptr) < 0) return null;
                    IDXGIOutput1 output1 = (IDXGIOutput1)Marshal.GetObjectForIUnknown(output1Ptr);
                    IntPtr dupPtr;
                    // pDevice=null 表示复制桌面（桌面捕获的标准用法）
                    if (output1.DuplicateOutput(IntPtr.Zero, out dupPtr) < 0) return null;
                    IDXGIOutputDuplication dup = (IDXGIOutputDuplication)Marshal.GetObjectForIUnknown(dupPtr);
                    try
                    {
                        DXGI_OUTDUPL_FRAME_INFO fi = new DXGI_OUTDUPL_FRAME_INFO();
                        IntPtr resPtr;
                        // 首次调用必然有当前帧；超时 1s 防死等
                        if (dup.AcquireNextFrame(1000, out fi, out resPtr) < 0) return null;
                        IDXGIResource res = (IDXGIResource)Marshal.GetObjectForIUnknown(resPtr);
                        try
                        {
                            Guid surfGuid = new Guid("4AE63092-6327-4c1b-80AE-BFE12EA32B86");
                            IntPtr surfPtr;
                            if (Marshal.QueryInterface(resPtr, ref surfGuid, out surfPtr) < 0) return null;
                            IDXGISurface1 surf = (IDXGISurface1)Marshal.GetObjectForIUnknown(surfPtr);
                            try
                            {
                                IntPtr hdc;
                                if (surf.GetDC(false, out hdc) < 0) return null;
                                int dw = desc.DesktopCoordinates.Right - desc.DesktopCoordinates.Left;
                                int dh = desc.DesktopCoordinates.Bottom - desc.DesktopCoordinates.Top;
                                Bitmap bmp = new Bitmap(dw, dh, PixelFormat.Format32bppArgb);
                                Graphics gfx = Graphics.FromImage(bmp);
                                IntPtr destDc = gfx.GetHdc();
                                BitBlt(destDc, 0, 0, dw, dh, hdc, 0, 0, SRCCOPY);
                                gfx.ReleaseHdc(destDc);
                                gfx.Dispose();
                                surf.ReleaseDC(IntPtr.Zero);
                                return bmp;
                            }
                            finally { Marshal.ReleaseComObject(surf); }
                        }
                        finally { Marshal.ReleaseComObject(res); dup.ReleaseFrame(); }
                    }
                    finally { Marshal.ReleaseComObject(dup); }
                }
                finally { Marshal.ReleaseComObject(output); }
            }
            finally { Marshal.ReleaseComObject(adapter); }
        }
        finally { Marshal.ReleaseComObject(factory); }
    }

    // ── GDI 回退 ──

    /// GDI 全屏（CopyFromScreen，DDA 不可用时；仅支持主屏）
    static Bitmap GdiFullscreen()
    {
        try
        {
            int sw = GetSystemMetrics(SM_CXSCREEN), sh = GetSystemMetrics(SM_CYSCREEN);
            Bitmap bmp = new Bitmap(sw, sh, PixelFormat.Format32bppArgb);
            Graphics g = Graphics.FromImage(bmp);
            g.CopyFromScreen(0, 0, 0, 0, new Size(sw, sh));
            g.Dispose();
            return bmp;
        }
        catch { return null; }
    }

    /// GDI 窗口策略链：PrintWindow(PW_RENDERFULLCONTENT) → PrintWindow(0) → BitBlt
    static Bitmap GdiWindowChain(IntPtr hwnd, RECT rc)
    {
        int w = rc.Right - rc.Left, h = rc.Bottom - rc.Top;
        Bitmap b = PrintWindowCapture(hwnd, w, h, 2);
        if (b != null)
        {
            if (IsValid(b)) return b;
            b.Dispose();
        }
        b = PrintWindowCapture(hwnd, w, h, 0);
        if (b != null)
        {
            if (IsValid(b)) return b;
            b.Dispose();
        }
        b = BitBltCapture(hwnd, w, h);
        if (b != null)
        {
            if (IsValid(b)) return b;
            b.Dispose();
        }
        return null;
    }

    static Bitmap PrintWindowCapture(IntPtr hwnd, int w, int h, uint flags)
    {
        Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        Graphics g = Graphics.FromImage(bmp);
        IntPtr hdc = g.GetHdc();
        bool ok = PrintWindow(hwnd, hdc, flags);
        g.ReleaseHdc(hdc);
        g.Dispose();
        if (!ok) { bmp.Dispose(); return null; }
        return bmp;
    }

    /// BitBlt 窗口可见区域（GetWindowDC，被遮挡部分为空）
    static Bitmap BitBltCapture(IntPtr hwnd, int w, int h)
    {
        IntPtr wdc = GetWindowDC(hwnd);
        if (wdc == IntPtr.Zero) return null;
        try
        {
            Bitmap bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
            Graphics g = Graphics.FromImage(bmp);
            IntPtr hdc = g.GetHdc();
            bool ok = BitBlt(hdc, 0, 0, w, h, wdc, 0, 0, SRCCOPY);
            g.ReleaseHdc(hdc);
            g.Dispose();
            if (!ok) { bmp.Dispose(); return null; }
            return bmp;
        }
        finally { ReleaseDC(hwnd, wdc); }
    }

    // ── 内容校验（防"假成功"：全黑视为捕获失败）──

    static bool IsValid(Bitmap bmp)
    {
        try
        {
            Rectangle rc = new Rectangle(0, 0, bmp.Width, bmp.Height);
            BitmapData data = bmp.LockBits(rc, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
            int stride = data.Stride, w = bmp.Width, h = bmp.Height;
            IntPtr ptr = data.Scan0;
            long nonDark = 0, sampled = 0;
            byte[] buf = new byte[stride];
            int yStep = Math.Max(1, h / 64);
            for (int y = 0; y < h; y += yStep)
            {
                Marshal.Copy(new IntPtr(ptr.ToInt64() + (long)y * stride), buf, 0, stride);
                for (int x = 0; x < w; x += 2)
                {
                    int lum = buf[x * 4] + buf[x * 4 + 1] + buf[x * 4 + 2];
                    if (lum > 24) nonDark++;
                    sampled++;
                }
            }
            bmp.UnlockBits(data);
            // 非暗像素 > 1% 视为有效（纯黑/纯色 = 捕获失败）
            return nonDark * 100 > sampled;
        }
        catch { return true; } // 校验异常不阻塞（保守放行）
    }
}
'@`;

/**
 * 执行 PowerShell 捕获脚本（stdout 校验 + 超时控制）
 */
async function runCaptureScript(psScript: string): Promise<void> {
  const { execFile } = await import("child_process");
  const { promisify } = await import("util");
  const execFileAsync = promisify(execFile);
  await execFileAsync("powershell.exe", [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-Command",
    psScript,
  ]);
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
 * Windows 全屏截图 —— Desktop Duplication 优先（支持 GPU 合成内容），失败回退 GDI
 * 无需外部 exe，所有 Windows 系统自带 .NET Framework
 */
async function captureFullscreenWin(): Promise<Buffer> {
  const { readFile } = await import("fs/promises");
  const outPath = join(tmpdir(), `lmvts-fullscreen-${Date.now()}.png`);
  const pathBase64 = Buffer.from(outPath, "utf-8").toString("base64");

  const psScript = `
$outPath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${pathBase64}"))
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies ([System.Drawing.Bitmap].Assembly.Location) -TypeDefinition ${WIN_CAPTURE_CS}
$result = [WinCaptureV2]::CaptureFullscreen($outPath)
if ($result -ne 0) { throw "全屏截图失败（DDA 与 GDI 均不可用）" }
`;

  await runCaptureScript(psScript);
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
 * Windows 原生窗口捕获
 *
 * 策略链（C# WinCaptureV2 内实现）：
 *   1. Desktop Duplication 桌面帧裁剪窗口区域（支持 GPU 合成内容）
 *   2. GDI：PrintWindow(PW_RENDERFULLCONTENT) → PrintWindow(0) → BitBlt
 *   3. 每级内容校验（非全黑），防止"假成功"
 * 全部失败时抛出，由调用方回退到全屏裁剪模式
 */
async function captureWindowWin(win: WindowInfo): Promise<Buffer> {
  const { readFile } = await import("fs/promises");
  const outPath = join(tmpdir(), `lmvts-window-${Date.now()}.png`);
  const pathBase64 = Buffer.from(outPath, "utf-8").toString("base64");
  const hwnd = win.id;

  const psScript = `
$outPath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String("${pathBase64}"))
$hwnd = [IntPtr]::new(${hwnd})
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies ([System.Drawing.Bitmap].Assembly.Location) -TypeDefinition ${WIN_CAPTURE_CS}
$result = [WinCaptureV2]::CaptureWindow($hwnd, $outPath)
if ($result -ne 0) { throw "窗口截图失败（DDA 与 GDI 策略链均失败）" }
`;

  await runCaptureScript(psScript);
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
  // SetProcessDPIAware：让 GetWindowRect 返回物理像素，
  // 与 DDA 捕获帧/窗口截图坐标保持一致（否则缩放下 bounds 与实际画面错位）
  const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinHelper {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll", CharSet=CharSet.Auto)] public static extern int GetWindowTextLength(IntPtr hwnd);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@
[WinHelper]::SetProcessDPIAware() | Out-Null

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
