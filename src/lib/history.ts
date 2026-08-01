/**
 * 截图历史管理模块
 *
 * 追踪本次会话中的所有截图记录，支持：
 * - 自动记录每次截图
 * - 按 ID 或时间查询
 * - 像素 hash 比对查重（避免重复调用视觉 API）
 * - 分析结果缓存
 * - 资源协议查询（供 MCP Resources 使用）
 */

export interface HistoryEntry {
  /** 唯一标识（如 shot-1） */
  id: string;
  /** 截图时间戳（ms） */
  timestamp: number;
  /** 截图文件路径 */
  filePath: string;
  /** 图片宽度 */
  width: number;
  /** 图片高度 */
  height: number;
  /** 截图模式 */
  mode: string;
  /** 截取区域 */
  bounds: { x: number; y: number; width: number; height: number };
  /** 图片 base64（仅保留最近 3 条，供链式工具使用） */
  base64?: string;
  /** 像素级 SHA-256 散列（用于比对画面是否变化） */
  hash?: string;
  /** 上次分析结果缓存（画面无变化时直接复用） */
  cachedAnalysis?: string;
}

class ScreenshotHistoryManager {
  private entries: HistoryEntry[] = [];
  private maxEntries = 100;
  /** 保留 base64 的条数，可通过环境变量 LMVTS_HISTORY_BASE64_KEEP 配置（默认 3） */
  private base64KeepCount = Math.max(1, parseInt(process.env.LMVTS_HISTORY_BASE64_KEEP || "3", 10) || 3);
  private counter = 0;

  /** 当前配置的 base64 保留条数（供错误提示使用） */
  get base64Keep(): number {
    return this.base64KeepCount;
  }

  /**
   * 添加一条截图记录
   */
  add(entry: Omit<HistoryEntry, 'id' | 'timestamp'>): HistoryEntry {
    const full: HistoryEntry = {
      ...entry,
      id: `shot-${++this.counter}`,
      timestamp: Date.now(),
    };

    // 只保留最近 N 条的 base64，节省内存
    if (this.entries.length >= this.base64KeepCount) {
      const toTrim = this.entries[this.base64KeepCount - 1];
      if (toTrim) delete toTrim.base64;
    }

    this.entries.unshift(full);
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(0, this.maxEntries);
    }
    return full;
  }

  /**
   * 更新某条记录的缓存分析结果
   */
  updateAnalysis(id: string, text: string): void {
    const entry = this.entries.find((e) => e.id === id);
    if (entry) {
      entry.cachedAnalysis = text;
    }
  }

  /**
   * 获取最近一次截图
   */
  getLatest(): HistoryEntry | undefined {
    return this.entries[0];
  }

  /**
   * 获取全部截图历史
   */
  getAll(): HistoryEntry[] {
    return [...this.entries];
  }

  /**
   * 按 ID 查找截图
   */
  get(id: string): HistoryEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  /**
   * 根据像素 hash 查找已有分析结果的截图
   * 用于画面无变化时跳过 API 调用，直接复用缓存
   */
  findByHash(hash: string): HistoryEntry | undefined {
    return this.entries.find((e) => e.hash === hash && e.cachedAnalysis);
  }

  /**
   * 检查新截图是否与上一张像素一致
   */
  isSameAsPrevious(hash: string): HistoryEntry | undefined {
    if (this.entries.length === 0) return undefined;
    const prev = this.entries[0]; // 上次插入的在索引 0
    if (prev.hash === hash) return prev;
    return undefined;
  }

  /**
   * 获取总条数
   */
  get count(): number {
    return this.entries.length;
  }

  /**
   * 清空历史
   */
  clear(): void {
    this.entries = [];
    this.counter = 0;
  }
}

/** 全局单例 */
export const history = new ScreenshotHistoryManager();
