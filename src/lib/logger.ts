/**
 * 日志系统
 *
 * 输出到 stderr（不污染 MCP stdout）同时写入文件 ~/.lmvts/lmvts-YYYY-MM-DD.log
 * 重定向 console 方法到 logger，防止误用 stdout
 */

import { mkdirSync, appendFileSync, readdirSync, statSync, rmSync, existsSync, renameSync } from "fs";
import { join } from "path";
import { homedir } from "os";

const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 } as const;
type LogLevel = keyof typeof LOG_LEVELS;

/** 单日日志文件大小上限（超过后轮转为 .1 后缀） */
const MAX_LOG_BYTES = 10 * 1024 * 1024; // 10MB
/** 旧日志保留天数（启动时清理更早的日志文件） */
const MAX_LOG_KEEP_DAYS = 7;

class Logger {
  private logFilePath: string | null = null;
  private minLevel: LogLevel = "info";
  private initDone = false;

  constructor() {
    this.init();
  }

  private init() {
    if (this.initDone) return;
    this.initDone = true;

    // 读取日志级别
    if (process.env.LMVTS_DEBUG === "1" || process.env.LMVTS_DEBUG === "true") {
      this.minLevel = "debug";
    }
    if (process.env.LMVTS_LOG_LEVEL) {
      const lvl = process.env.LMVTS_LOG_LEVEL.toLowerCase() as LogLevel;
      if (lvl in LOG_LEVELS) this.minLevel = lvl;
    }

    // 初始化日志文件
    try {
      const homeDir = homedir();
      const logDir = join(homeDir, ".lmvts");
      mkdirSync(logDir, { recursive: true });
      // 启动时清理过期旧日志（超过保留天数的 lmvts-*.log）
      this.cleanupOldLogs(logDir);
      const dateStr = new Date().toISOString().split("T")[0];
      this.logFilePath = join(logDir, `lmvts-${dateStr}.log`);
    } catch {
      // 无法创建日志文件只输出到 stderr
    }
  }

  /** 清理超过保留天数的旧日志文件（防止磁盘被无限增长的日志占满） */
  private cleanupOldLogs(logDir: string) {
    const cutoffMs = Date.now() - MAX_LOG_KEEP_DAYS * 24 * 60 * 60 * 1000;
    let names: string[];
    try {
      names = readdirSync(logDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith("lmvts-") || !name.endsWith(".log")) continue;
      try {
        const filePath = join(logDir, name);
        if (statSync(filePath).mtimeMs < cutoffMs) {
          rmSync(filePath, { force: true });
        }
      } catch {
        // 单个文件清理失败忽略，不阻塞启动
      }
    }
  }

  private write(level: LogLevel, message: string, ...args: any[]) {
    if (LOG_LEVELS[level] < LOG_LEVELS[this.minLevel]) return;

    const timestamp = new Date().toISOString();
    const argsStr = args.length > 0 ? ` ${JSON.stringify(args)}` : "";
    const logLine = `[${timestamp}] ${level.toUpperCase()}: ${message}${argsStr}`;

    process.stderr.write(logLine + "\n");

    if (this.logFilePath) {
      try {
        // 当日日志超过大小上限时轮转（lmvts-YYYY-MM-DD.log → lmvts-YYYY-MM-DD.1.log），
        // 防止单文件无限增长；.1 文件下次轮转时被覆盖
        if (existsSync(this.logFilePath) && statSync(this.logFilePath).size > MAX_LOG_BYTES) {
          renameSync(this.logFilePath, `${this.logFilePath}.1`);
        }
        appendFileSync(this.logFilePath, logLine + "\n");
      } catch {
        // 文件写入失败静默忽略
      }
    }
  }

  debug(message: string, ...args: any[]) {
    this.write("debug", message, ...args);
  }
  info(message: string, ...args: any[]) {
    this.write("info", message, ...args);
  }
  warn(message: string, ...args: any[]) {
    this.write("warn", message, ...args);
  }
  error(message: string, ...args: any[]) {
    this.write("error", message, ...args);
  }
}

export const logger = new Logger();

/**
 * 重定向 console 到 logger，避免误用 stdout 污染 MCP 协议
 */
export function redirectConsole(): void {
  console.log = logger.info.bind(logger);
  console.info = logger.info.bind(logger);
  console.warn = logger.warn.bind(logger);
  console.error = logger.error.bind(logger);
  console.debug = logger.debug.bind(logger);
}
