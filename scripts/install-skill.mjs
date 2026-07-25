#!/usr/bin/env node

/**
 * lmvts Skill 安装脚本
 *
 * 将 skill/SKILL.md 安装到 ~/.claude/skills/lmvts-mcp/
 * 使 Claude Code 能识别 /lmvts-mcp 命令和自动触发规则。
 *
 * 在 npm postinstall 中自动调用，也可手动运行：
 *   node scripts/install-skill.mjs
 */

import { mkdirSync, copyFileSync, existsSync, rmSync } from "fs";
import { homedir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..");

const SKILL_SRC = join(PROJECT_ROOT, "skill", "SKILL.md");
const SKILL_DIR = join(homedir(), ".claude", "skills", "lmvts-mcp");
const SKILL_DST = join(SKILL_DIR, "SKILL.md");
const RULES_SRC = join(PROJECT_ROOT, "skill", "lmvts.md");
const RULES_DST = join(homedir(), ".claude", "rules", "lmvts.md");

let installed = 0;

// 安装 skill
try {
  if (!existsSync(SKILL_SRC)) {
    console.error("[lmvts] 未找到 skill/SKILL.md，跳过安装");
    process.exit(0);
  }
  mkdirSync(SKILL_DIR, { recursive: true });
  copyFileSync(SKILL_SRC, SKILL_DST);
  installed++;
  console.error(`[lmvts] Skill 已安装 → ${SKILL_DST}`);
} catch (err) {
  console.error(`[lmvts] Skill 安装失败: ${err.message}`);
}

// 安装 rules（如果存在）
try {
  if (existsSync(RULES_SRC)) {
    const rulesDir = dirname(RULES_DST);
    mkdirSync(rulesDir, { recursive: true });
    copyFileSync(RULES_SRC, RULES_DST);
    installed++;
    console.error(`[lmvts] 规则已安装 → ${RULES_DST}`);
  }
} catch (err) {
  console.error(`[lmvts] 规则安装失败: ${err.message}`);
}

if (installed > 0) {
  console.error(`[lmvts] ✓ 安装完成，请重启 Claude Code 使 Skill 生效`);
} else {
  console.error(`[lmvts] ✗ 未安装任何文件`);
}
