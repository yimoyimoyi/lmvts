<p align="center">
  <img src="https://img.shields.io/badge/version-0.5.0-blue" alt="Version">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="License">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey" alt="Platform">
  <img src="https://img.shields.io/badge/MCP-Server-orange" alt="MCP Server">
  <img src="https://img.shields.io/badge/transport-stdio%20%7C%20http-brightgreen" alt="Transport">
  <img src="https://img.shields.io/badge/providers-13%20presets-purple" alt="13 Providers">
</p>

<h1 align="center">📷 lmvts</h1>
<p align="center"><b>L</b>anguage <b>M</b>odel <b>V</b>isual <b>T</b>ool <b>S</b>erver</p>
<p align="center"><i>通用 MCP Server —— 让 AI 通过视觉 API "看"到你的屏幕</i></p>

<p align="center">
  兼容任意 MCP 客户端：
  <b>Claude Code</b> ·
  <b>Continue.dev</b> ·
  <b>VS Code (Cline)</b> ·
  <b>自定义客户端</b>
</p>

---

## 📋 目录

- [概述](#-概述)
- [快速开始](#-快速开始)
- [供应商配置](#-供应商配置)
- [工具参考](#-工具参考)
- [Task Type 系统](#-task-type-系统)
- [智能图片处理](#-智能图片处理)
- [工作流示例](#-工作流示例)
- [Claude Code 集成](#-claude-code-集成)
- [传输方式](#-传输方式)
- [Resources](#-resources)
- [项目结构](#-项目结构)
- [技术细节](#-技术细节)
- [常见问题](#-常见问题)

---

## 🚀 概述

**lmvts** 是一个通用 MCP Server，为 AI Agent 提供**屏幕截图**和**视觉分析**能力。AI 可以"看到"你的屏幕、分析界面、检查错误、验证改动效果。

### 工作方式

```
你: "帮我看看 VS Code 里有什么错误？"
  │
  ▼
AI → observe({ prompt: "代码错误？", target: "VS Code", task_type: "debug" })
  │
  ├─ 1. 截图：找到 VS Code 窗口并截取
  ├─ 2. 压缩：sharp 引擎自动压缩至最佳尺寸
  ├─ 3. 分析：调用视觉 API（llama.cpp / GPT-4o / 其他）
  └─ 4. 返回："终端显示 TypeError at line 42..."
```

### 核心特性

| 特性 | 说明 |
|------|------|
| 🛡️ **图片不给 LLM** | 截图只发给外部视觉 API，AI 只接收文字描述，数据安全 |
| 🔌 **14 家预设供应商 + 自定义预留** | 国内外主流视觉 API 一键切换，无需改配置 |
| 🎯 **任务感知分析** | `task_type` 自动优化压缩策略 + 追加专业提示词 |
| 🖼️ **智能图片处理** | sharp 引擎：自动压缩、长图裁剪、SSRF 防护、LRU 缓存 |
| 🧠 **画面查重免 API** | 感知哈希比对，相同画面自动复用缓存，不浪费 API 调用 |
| 🌐 **双传输模式** | stdio（桌面客户端）+ HTTP StreamableHTTP（远程部署） |
| 🔄 **自动视觉验证** | UI 改动后自动截图验证（搭配 `/visual-verify` skill） |

---

## ⚡ 快速开始

### 安装

```bash
git clone https://github.com/YOUR_USERNAME/lmvts.git
cd lmvts
npm install
npm run build
```

### 启动

```bash
# stdio 模式（默认，桌面 MCP 客户端用）
node dist/index.js

# HTTP 模式（远程部署 / Web 客户端）
node dist/index.js --http --port=3100

# HTTP 模式 + Token 鉴权（推荐公网部署时使用，请求需带 Authorization: Bearer <token>）
node dist/index.js --http --port=3100 --token=my-secret-token
# 或环境变量: LMVTS_TOKEN=my-secret-token

# CORS：仅显式配置 --origin 时才会下发跨域头（默认同源收紧）
node dist/index.js --http --origin=https://your-app.com
```

### 注册到 MCP 客户端

**Claude Code：**
```bash
claude mcp add lmvts --scope user -- node /绝对路径/to/lmvts/dist/index.js
```

**其他客户端（Continue.dev / VS Code Cline / 等）：** 在 MCP 配置中添加：

```json
{
  "mcpServers": {
    "lmvts": {
      "command": "node",
      "args": ["/path/to/lmvts/dist/index.js"]
    }
  }
}
```

---

## 🔌 供应商配置

lmvts 支持 13 家预设供应商 + 1 个自定义预留，全部使用 OpenAI 兼容格式。

### 一键切换

设置 `VISION_PROVIDER` + 对应 API Key 即可切换：

```bash
# 示例：切换到阿里 Qwen
export VISION_PROVIDER=qwen
export DASHSCOPE_API_KEY=sk-xxx
```

> **持久化配置（推荐）**：MCP 客户端的环境变量可能在重启时被覆盖/清空，
> 可将供应商配置写入 `~/.lmvts/config.json`，启动时自动读取（优先级低于环境变量）：
>
> ```json
> {
>   "provider": "mimo",
>   "apiKey": "sk-xxx",
>   "model": "mimo-v2.5"
> }
> ```
> 支持 `provider`、`apiKey`、`model` 三个字段（`custom` 供应商的 baseUrl 仍需 `CUSTOM_BASE_URL` 环境变量）。

| 供应商 | 环境变量 | 默认模型 |
|--------|---------|----------|
| **local-llama** ⭐默认 | — | auto（当前加载的模型） |
| **OpenAI** | `OPENAI_API_KEY` | gpt-4o |
| **DeepSeek** | `DEEPSEEK_API_KEY` | auto（服务端默认，需显式设 `MODEL_NAME`） |
| **OpenRouter** | `OPENROUTER_API_KEY` | openai/gpt-4o |
| **Together AI** | `TOGETHER_API_KEY` | Llama-3.2-90B-Vision |
| **Groq** | `GROQ_API_KEY` | llama-3.2-90b-vision-preview |
| **GitHub Models** | `GITHUB_TOKEN` | gpt-4o |
| **智谱 GLM** 🇨🇳 | `ZHIPU_API_KEY` | glm-4.6v |
| **硅基流动** 🇨🇳 | `SILICONFLOW_API_KEY` | deepseek-ai/DeepSeek-OCR |
| **阿里 Qwen** 🇨🇳 | `DASHSCOPE_API_KEY` | qwen3-vl-flash |
| **火山引擎 Doubao** 🇨🇳 | `VOLCENGINE_API_KEY` | doubao-seed-1-6-flash-250828 |
| **腾讯混元** 🇨🇳 | `HUNYUAN_API_KEY` | hunyuan-t1-vision-20250916 |
| **月之暗面 Moonshot** 🇨🇳 | `MOONSHOT_API_KEY` | moonshot-v1-8k-vision-preview |
| **小米 MiMo** 🇨🇳 | `MIMO_API_KEY` | mimo-v2.5 |
| **自定义** 🛠️ | `CUSTOM_API_KEY` + `CUSTOM_BASE_URL` | 自定义 |

### 自定义端点

所有供应商支持环境变量覆盖默认 API 地址：

```bash
# 格式：{供应商名大写}_BASE_URL
export OPENAI_BASE_URL=https://my-proxy.com/v1
export DEEPSEEK_BASE_URL=https://custom-deepseek-endpoint.com/v1
export ZHIPU_BASE_URL=https://your-glm-proxy.com/v1
```

### 自定义供应商（万能预留）

适配任意 OpenAI 兼容 API：

```bash
export VISION_PROVIDER=custom
export CUSTOM_API_KEY=sk-xxx
export CUSTOM_BASE_URL=https://your-api.com/v1
export MODEL_NAME=your-model-name
```

> 支持不同的认证方式：Bearer Token、X-API-Key、自定义 Header（`CUSTOM_AUTH_HEADER`）

### 旧方式兼容

原有的 `LMVTS_VISION_CONFIGS` JSON 数组仍可用，优先级高于 `VISION_PROVIDER`：

```bash
export LMVTS_VISION_CONFIGS='[
  {"name":"my-openai","baseUrl":"https://api.openai.com/v1","apiKey":"sk-xxx","model":"gpt-4o"},
  {"name":"my-local","baseUrl":"http://127.0.0.1:8080/v1"}
]'
```

---

## 🛠 工具参考

### 🔍 `observe` — 一步到位观察 ⭐

**截图 + 分析一步完成，直接返回文字。** 最常用的工具。

| 参数 | 类型 | 必填 | 默认 | 说明 |
|------|------|------|------|------|
| `prompt` | string | ✅ | — | 分析指令 |
| `target` | string | ❌ | `"screen"` | `screen`/`fullscreen`=全屏，或窗口标题关键词（如 `"VS Code"`） |
| `scale` | number | ❌ | `0.5` | 截图缩放比例 |
| `task_type` | enum | ❌ | `"auto"` | 任务类型（见下方） |
| `config_name` | string | ❌ | — | 指定 API 配置 |

```js
observe({ prompt: "代码有错误吗？", target: "VS Code", task_type: "debug" })
observe({ prompt: "这个页面的布局有什么问题？", task_type: "ui" })
observe({ prompt: "提取所有可见文字", task_type: "ocr" })
observe({ prompt: "按钮位置在哪？", target: "Chrome", scale: 0.3 })
```

### 📸 `screenshot` — 截图

截图保存到临时目录，返回元数据 + `history_id`（如 `shot-1`），**不返回 base64** 以避免污染 LLM 上下文。
后续通过 `analyze_image(image_base64="shot-1")` 引用截图。截图存原始尺寸，hash 基于感知哈希缩略图，
相同画面二次截图自动标识"无变化"。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `mode` | enum | ✅ | `fullscreen` / `window` / `region` / `list` |
| `windowId` | string | ❌ | 窗口 ID（`mode=window` 时需要） |
| `region` | object | ❌ | `{x, y, width, height}`（`mode=region` 时需要） |
| `scale` | number | ❌ | 仅 region 模式生效；全屏/窗口模式缩放在分析时进行 |

```js
screenshot({ mode: "fullscreen" })                       // 全屏（存原图）
screenshot({ mode: "list" })                              // 列出窗口
screenshot({ mode: "window", windowId: "123" })           // 指定窗口
screenshot({ mode: "region", region: { x: 0, y: 0, width: 500, height: 300 } })
```

### 🧠 `analyze_image` — 视觉分析

将图片发送给视觉 API 分析，返回文字描述。支持多种输入格式。
**自动查重**：画面与之前某张完全一致时，直接复用缓存结果，不调视觉 API。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `image_base64` | string | ✅ | 图片数据，或 screenshot 返回的 `history_id`（如 `shot-1`） |
| `prompt` | string | ✅ | 分析指令 |
| `task_type` | enum | ❌ | 任务类型 |
| `config_name` | string | ❌ | API 配置名 |

```js
analyze_image({ image_base64: "shot-1", prompt: "描述这个界面", task_type: "ui" })
analyze_image({ image_base64: "data:image/png;base64,...", prompt: "提取文字", task_type: "ocr" })
analyze_image({ image_base64: "/path/to/screenshot.png", prompt: "有什么问题？" })
analyze_image({ image_base64: "https://example.com/screenshot.png", prompt: "分析" })
```

> **本地文件访问白名单**：出于安全考虑，仅允许读取当前工作目录下的图片文件。
> 可通过环境变量 `LMVTS_ALLOWED_DIRS`（路径分隔符分隔）扩展白名单：
>
> ```bash
> export LMVTS_ALLOWED_DIRS="/data/images;C:\Users\me\pics"
> ```
> 白名单外的路径（含用户主目录）会被拒绝。

### 📏 `resize_image` — 缩放图片

高分辨率截图缩小后可减少 70%+ token 消耗。支持 `history_id` 引用。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `image_base64` | string | ✅ | 原始 base64 或 screenshot 返回的 `history_id`（如 `shot-1`） |
| `scale` | number | ✅ | 缩放比例 0.01~1.0 |

### ⚙️ `get_apis` — 查看配置

列出当前供应商信息和所有可用供应商列表。

---

## 🎯 Task Type 系统

`observe` 和 `analyze_image` 支持 `task_type` 参数，自动优化图片压缩策略和追加专业提示词：

| task_type | 用途 | 压缩策略 | 多 tile | 提示词 |
|-----------|------|---------|---------|--------|
| `auto` ⭐ | 根据 prompt 自动推断 | 智能判断 | ✅ | — |
| `general` | 通用全面分析 | 普通 | ✅ | — |
| `ocr` | 文字提取、OCR | **3072px 高清** | ❌ | 逐字提取，保留结构 |
| `ui` | 界面布局分析 | **3072px 高清** | ✅ | 描述组件层次和空间关系 |
| `debug` | 错误/日志调试 | **3072px 高清** | ✅ | 提取错误信息，分析故障点 |
| `describe` | 简洁描述 | 普通 | ✅ | 简短概括 |

不传 `task_type` 时行为与旧版完全一致。

---

## 🖼️ 智能图片处理

基于 **sharp** 的专业图片处理管线：

```
输入 → 加载 → 格式校验 → 分辨率检查 → 自动压缩 → 编码 Data URI
                                              ↓
                                        （可选）长图裁剪 → 多 tile
```

| 功能 | 说明 |
|------|------|
| **多格式输入** | base64、Data URI、本地文件、HTTP(S) URL |
| **格式支持** | JPEG / PNG / WebP / GIF |
| **自动压缩** | >2MB 图片自动压缩至 2048px（文本模式 3072px） |
| **长图裁剪** | 大图/长图按阅读方向拆分为多 tile + 全图概览 |
| **SSRF 防护** | DNS 解析 → IP 校验，拒绝内网/私有地址 |
| **LRU 缓存** | 相同图片重复处理直接命中缓存（50 条） |
| **回退机制** | sharp 不可用时自动回退 pngjs |

---

## 💡 工作流示例

### 调试代码

```
你: "帮我看看终端里的报错"
AI: → observe({ prompt: "提取错误信息", target: "终端", task_type: "debug" })
   → "TypeError: Cannot read property 'x' of undefined at line 42"
你: "哦，明白了"
```

### 验证界面修改（搭配 /visual-verify skill）

```
你: "把登录按钮改成蓝色"
AI: → 修改 CSS 代码...
   → observe({ prompt: "登录按钮颜色和位置是否正确？", task_type: "ui" })
   → "按钮已变为蓝色，位置正常，但旁边间距偏大"
AI: → 继续调整间距...
   → observe({ prompt: "间距是否已修复？", task_type: "ui" })
   → "间距已修复，整体布局正确"
```

### 多步对比分析（无 base64 污染）

```
# 改前截屏 → shot-1
screenshot({ mode: "fullscreen" })

# 执行改动...

# 改后截屏 → shot-2（如画面无变化会提示"完全一致"）
screenshot({ mode: "fullscreen" })

# 分别分析
analyze_image({ image_base64: "shot-1", prompt: "改前布局", task_type: "ui" })
analyze_image({ image_base64: "shot-2", prompt: "改后布局，列出与改前的差异", task_type: "ui" })
```

### 窗口区域精细分析

```
# 只关注屏幕某区域——节省 token 且聚焦目标
screenshot({ mode: "region", region: { x: 100, y: 200, width: 600, height: 400 } })
→ analyze_image({ image_base64: "shot-1", prompt: "这个弹窗有什么选项？" })
```

### 画面无变化时自动跳过

```
# 连续两次截图同一窗口（内容未变时）
screenshot({ mode: "window", windowId: "123" })   → shot-1: 正常截图
screenshot({ mode: "window", windowId: "123" })   → shot-2: 画面与 shot-1 完全一致，无变化

# 再次分析同一画面时自动复用缓存
analyze_image({ image_base64: "shot-2", ... })    → 复用 shot-1 的分析结果，不调 API
```

---

## 🤖 Claude Code 集成

### 自动 Skill 安装

`npm install` 会自动通过 `postinstall` 脚本安装以下内容：

| 技能 | 命令 | 用途 |
|------|------|------|
| **lmvts-mcp** | `/lmvts-mcp` | lmvts 功能使用指南，自动触发规则 |
| **visual-verify** | `/visual-verify` | UI 改动后自动截图验证工作流 |

如果未生效，可手动运行：`npm run setup`

### 配置视觉 API

通过环境变量传递供应商配置：

```bash
claude mcp add lmvts --scope user \
  -e VISION_PROVIDER=openai \
  -e OPENAI_API_KEY=sk-xxx \
  -- node /path/to/lmvts/dist/index.js
```

或使用 JSON 配置：
```bash
claude mcp add lmvts --scope user \
  -e LMVTS_VISION_CONFIGS='[{"name":"gpt4","baseUrl":"https://api.openai.com/v1","apiKey":"sk-xxx","model":"gpt-4o"}]' \
  -- node /path/to/lmvts/dist/index.js
```

---

## 🌐 传输方式

| 特性 | stdio（默认） | HTTP |
|------|:-------------:|:----:|
| 启动命令 | `node dist/index.js` | `node dist/index.js --http` |
| 端口 | — | 3100（`--port` 调整） |
| 协议 | 标准输入/输出 | StreamableHTTP |
| 适用场景 | 桌面 MCP 客户端 | 远程部署、Web 应用 |
| 典型客户端 | Claude Code / Continue.dev / Cline | 自定义 Web 客户端 |
| 安全性 | 本地进程，无需鉴权 | 支持 `--token`/`LMVTS_TOKEN` 鉴权；未配置时仅建议本机/内网使用 |

---

## 📦 Resources

| URI | 内容 |
|-----|------|
| `lmvts://configs` | 当前 API 配置 JSON |
| `lmvts://providers` | 所有可用供应商列表 |
| `lmvts://screenshots/latest` | 最近截图元数据 |
| `lmvts://screenshots/history` | 截图历史记录 |
| `lmvts://screenshots/{id}` | 指定 ID 的截图信息 |

---

## 📁 项目结构

```
lmvts/
├── package.json
├── tsconfig.json
├── README.md
├── skill/                         # Claude Code 技能
│   ├── SKILL.md                   #   lmvts-mcp 技能主文件
│   ├── visual-verify/             #   visual-verify 技能
│   │   └── SKILL.md
│   └── lmvts.md                   #   自动触发规则
├── scripts/
│   └── install-skill.mjs          # postinstall 技能安装脚本
├── src/
│   ├── index.ts                   # MCP Server 主入口
│   └── lib/
│       ├── vision.ts              # 多供应商视觉 API 抽象层（14 家预设 + 自定义）
│       ├── image.ts               # 智能图片处理（sharp）
│       ├── screenshot.ts          # 跨平台截图（Win/Mac/Linux）
│       ├── task.ts                # Task Type 系统
│       ├── logger.ts              # 日志系统（stderr + 文件）
│       ├── retry.ts               # 重试机制（指数退避）
│       ├── helpers.ts             # 工具函数
│       └── history.ts             # 截图历史管理含感知哈希比对 + 缓存
└── dist/                          # 编译输出
```

---

## 🖥 平台支持

| 功能 | Windows | macOS | Linux |
|------|---------|-------|-------|
| 全屏截图 | ✅ PowerShell + .NET | ✅ screencapture | ✅ import/scrot |
| 窗口截图 | ✅ PrintWindow API | ✅ screencapture -l | ✅ import -window |
| 窗口列表 | ✅ Win32 API | ✅ osascript | ✅ wmctrl |
| 区域截图 | ✅ 全屏 + 裁剪 | ✅ 全屏 + 裁剪 | ✅ 全屏 + 裁剪 |

---

## 🔧 技术细节

### 架构
- **截图**：Windows → PowerShell + .NET `System.Drawing` / `PrintWindow`；macOS → `screencapture`；Linux → `import`/`scrot`
- **图片处理**：sharp（主力，支持 JPEG/PNG/WebP/GIF）+ pngjs（回退）
- **通信**：MCP stdio 协议（默认）或 StreamableHTTP（`--http` 参数）
- **临时文件**：截图保存在系统临时目录 `os.tmpdir()`，进程退出时自动清理

### 配置优先级
```
LMVTS_VISION_CONFIGS (JSON)  >  VISION_PROVIDER (供应商预设)  >  默认 local-llama
```

### 调试
```bash
# 开启 debug 日志
export LMVTS_DEBUG=1
# 日志文件位置：~/.lmvts/lmvts-YYYY-MM-DD.log
# 日志自动管理：单日文件超 10MB 自动轮转（.1 后缀）；启动时自动清理 7 天前的旧日志

# 手动安装 skill
npm run setup
```

### 安全
- 图片不暴露给 AI 模型本身，只发给配置的视觉 API
- 远程图片下载有 SSRF 防护（拒绝内网地址）
- 错误消息中 API Key 自动脱敏
- 重试机制不对 4xx 错误重试（429/408 除外）

---

## ❓ 常见问题

**Q: 启动后工具调用失败？**
A: 检查视觉 API 是否可用，运行 `get_apis` 查看配置状态。默认使用本地 `localhost:8080`（llama.cpp）。

**Q: 如何更换视觉 API？**
A: 设置 `VISION_PROVIDER` + 对应 API Key 即可，无需重启 MCP 服务。

**Q: 截图尺寸太大，token 消耗高？**
A: 截图存原图（保精度），缩放只在送视觉 API 时进行。`observe` 默认 scale=0.5 可平衡清晰度和消耗。也可先用 `resize_image("shot-1", scale=0.3)` 缩放后再分析。相同画面自动复用缓存，不重复消耗。

**Q: 支持哪些 MCP 客户端？**
A: 所有支持 MCP 协议的客户端均可使用。stdio 模式下通过标准输入输出通信，HTTP 模式下通过 REST API 通信。

**Q: 如何配置多个 API Key？**
A: 同时设置所有需要的环境变量，用 `VISION_PROVIDER` 切换当前使用的供应商。

---

## 许可

MIT
