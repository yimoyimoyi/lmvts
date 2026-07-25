#!/usr/bin/env node

/**
 * lmvts Skill 安装脚本
 *
 * 将 skill/ 下的所有技能安装到 ~/.claude/skills/
 * 使 Claude Code 能识别 /lmvts-mcp、/visual-verify 等命令。
 *
 * 自动发现 skill/ 目录下含 SKILL.md 的子目录。
 *
 * 在 npm postinstall 中自动调用，也可手动运行：
 *   node scripts/install-skill.mjs
 */

import { mkdirSync, copyFileSync, existsSync, readdirSync, statSync } from "fs";
import { homedir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..");
const SKILL_BASE = join(PROJECT_ROOT, "skill");

let installed = 0;

// 安装根目录 skill/SKILL.md → lmvts-mcp（向后兼容）
const ROOT_SKILL = join(SKILL_BASE, "SKILL.md");
const LMVTS_SKILL_DIR = join(homedir(), ".claude", "skills", "lmvts-mcp");
if (existsSync(ROOT_SKILL)) {
  try {
    mkdirSync(LMVTS_SKILL_DIR, { recursive: true });
    copyFileSync(ROOT_SKILL, join(LMVTS_SKILL_DIR, "SKILL.md"));
    installed++;
    console.error(`[lmvts] Skill 已安装: lmvts-mcp → ${LMVTS_SKILL_DIR}\\SKILL.md`);
  } catch (err) {
    console.error(`[lmvts] Skill 安装失败: lmvts-mcp - ${(err instanceof Error ? err.message : String(err))}`);
  }
}

// 扫描 skill/ 下子目录（每个子目录为一个独立 skill）
try {
  const entries = readdirSync(SKILL_BASE);
  for (const entry of entries) {
    const skillDir = join(SKILL_BASE, entry);
    const skillFile = join(skillDir, "SKILL.md");
    if (!statSync(skillDir).isDirectory()) continue;
    if (!existsSync(skillFile)) continue;

    const targetDir = join(homedir(), ".claude", "skills", entry);
    const targetFile = join(targetDir, "SKILL.md");
    try {
      mkdirSync(targetDir, { recursive: true });
      copyFileSync(skillFile, targetFile);
      installed++;
      console.error(`[lmvts] Skill 已安装: ${entry} → ${targetDir}\\SKILL.md`);
    } catch (err) {
      console.error(`[lmvts] Skill 安装失败: ${entry} - ${(err instanceof Error ? err.message : String(err))}`);
    }
  }
} catch (err) {
  console.error(`[lmvts] 扫描 skill 目录失败: ${(err instanceof Error ? err.message : String(err))}`);
}

// 安装 rules
const RULES_SRC = join(SKILL_BASE, "lmvts.md");
const RULES_DST = join(homedir(), ".claude", "rules", "lmvts.md");
try {
  if (existsSync(RULES_SRC)) {
    const rulesDir = dirname(RULES_DST);
    mkdirSync(rulesDir, { recursive: true });
    copyFileSync(RULES_SRC, RULES_DST);
    installed++;
    console.error(`[lmvts] 规则已安装 → ${RULES_DST}`);
  }
} catch (err) {
  console.error(`[lmvts] 规则安装失败: ${(err instanceof Error ? err.message : String(err))}`);
}

if (installed > 0) {
  console.error(`[lmvts] ✓ 安装完成，请重启 Claude Code 使 Skill 生效`);
} else {
  console.error(`[lmvts] ✗ 未安装任何文件`);
}
