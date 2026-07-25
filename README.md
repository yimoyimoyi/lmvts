<p align="center">
  <img src="https://img.shields.io/badge/version-0.3.0-blue" alt="Version">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="License">
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey" alt="Platform">
  <img src="https://img.shields.io/badge/MCP-Server-orange" alt="MCP Server">
  <img src="https://img.shields.io/badge/transport-stdio%20%7C%20http-brightgreen" alt="Transport">
</p>

<h1 align="center">📷 lmvts</h1>
<p align="center"><b>L</b>anguage <b>M</b>odel <b>V</b>isual <b>T</b>ool <b>S</b>erver</p>
<p align="center"><i>通用 MCP Server —— 让 AI 通过外部视觉 API "看"到屏幕</i></p>

<p align="center">
  兼容任意 MCP 客户端：
  <b>Claude Code</b> ·
  <b>Continue.dev</b> ·
  <b>VS Code</b> ·
  <b>Cline</b> ·
  <b>自定义客户端</b>
</p>

---

## 概述

**lmvts** 是一个通用 MCP (Model Context Protocol) Server，为 AI Agent 提供屏幕截图和视觉分析能力。它解决了 LLM 的核心局限——**无法直接看到界面**。

### 工作方式

```
你: "帮我看看 VS Code 里有什么错误？"
  │
  ▼
AI Agent → observe({ prompt: "代码错误？", target: "VS Code" })
  │                           │
  │    ┌──────────────────────┘
  │    ▼
  │   screenshot（截取 VS Code 窗口）
  │    │
  │    ▼
  │   resize_image（缩放节省 token）
  │    │
  │    ▼
  │   analyze_image → llama.cpp / OpenAI / 其他视觉 API
  │    │
  │    ▼
  │   返回文字分析结果
  │
  ▼
你: "哦，第42行少了个括号，马上改"
```

### 关键设计

| 原则 | 说明 |
|------|------|
| 🛡️ **图片不给 LLM** | 截图只发给外部视觉 API，AI 只接收文字描述 |
| 🔧 **API 无关** | 兼容任意 OpenAI 格式的视觉模型（llama.cpp、GPT-4o、Ollama 等） |
| 🎯 **自由 prompt** | 分析指令由你决定，工具不预设模板 |
| 🔄 **多配置切换** | 可同时配置多个视觉后端，随时切换 |
| 🌐 **传输无关** | 支持 stdio 和 HTTP 两种传输方式 |

---

## 快速开始

### 前置条件

- **Node.js** >= 18
- **视觉 API**（任选其一）：
  - 本地 [llama.cpp](https://github.com/ggerganov/llama.cpp) 服务器（默认）
  - OpenAI / DeepSeek / Ollama / 任意 OpenAI 兼容 API

### 安装

```bash
git clone https://github.com/YOUR_USERNAME/lmvts.git
cd lmvts
npm install
npm run build
```

## 连接方式

lmvts 支持两种传输方式，适配不同的使用场景：

### 方式一：stdio（默认）—— 桌面 MCP 客户端

适用于 Claude Code、Continue.dev、VS Code 扩展等桌面端 MCP 客户端。

**启动：**

```bash
node dist/index.js
# 默认 stdio 模式，通过标准输入/输出与客户端通信
```

**注册到 Claude Code：**

```bash
claude mcp add lmvts --scope user -- node /绝对路径/to/lmvts/dist/index.js
```

**注册到其他 MCP 客户端：**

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

### 方式二：HTTP —— 远程/Web MCP 客户端

适用于远程部署、Web 应用、或任意支持 StreamableHTTP 协议的客户端。

**启动：**

```bash
# 默认端口 3100
node dist/index.js --http

# 指定端口
node dist/index.js --http --port=8080

# 自定义跨域
node dist/index.js --http --port=8080 --origin=https://myapp.com
```

**验证连接：**

```bash
curl -X POST http://localhost:3100 \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

### Claude Code Skill 自动安装

如果使用 Claude Code，`npm install` 会自动通过 `postinstall` 脚本安装 Skill 和规则文件：

- **`/lmvts-mcp`** 命令唤起技能指南
- 提到"截图""分析界面"时自动触发

> 如果未生效，可手动运行：`npm run setup`

---

## 工具

### 🔍 `observe` —— 一步到位观察

**截图 + 分析一步完成，直接返回文字结果。** 最常用的工具。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `prompt` | string | ✅ | 分析指令 |
| `target` | string | ❌ | 观察目标：`"screen"`（全屏）或窗口标题关键词 |
| `scale` | number | ❌ | 缩放比例 0.1~1.0（默认 0.5） |
| `config_name` | string | ❌ | 指定视觉 API 配置 |

**示例：**

```
# 观察全屏
observe({ prompt: "桌面有哪些窗口？" })

# 观察指定窗口（自动按标题模糊匹配）
observe({ prompt: "代码编译有错误吗？", target: "VS Code" })

# 区域观察+精细控制
observe({ prompt: "按钮位置", target: "Chrome", scale: 0.3 })
```

### 📸 `screenshot` —— 截图

截图保存到临时目录，返回 base64 数据供后续分析。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `mode` | enum | ✅ | `fullscreen` / `window` / `region` / `list` |
| `windowId` | string | ❌ | 窗口 ID（`mode=window` 时需要） |
| `region` | object | ❌ | `{x, y, width, height}`（`mode=region` 时需要） |
| `scale` | number | ❌ | 缩放比例 0.1~1.0 |

### 🧠 `analyze_image` —— 视觉分析

将截图的 base64 发给视觉 API 分析。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `image_base64` | string | ✅ | 截图 base64 数据 |
| `prompt` | string | ✅ | 分析指令 |
| `config_name` | string | ❌ | 视觉 API 配置名 |

### 📏 `resize_image` —— 缩放图片

高分辨率截图缩小后可减少 70%+ token 消耗。

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `image_base64` | string | ✅ | 原始 base64 |
| `scale` | number | ✅ | 缩放比例 0.01~1.0 |

### ⚙️ `get_apis` —— 查看配置

列出当前所有可用的视觉 API 配置。

---

## 视觉 API 配置

### 默认配置

lmvts 默认连接本地 `http://127.0.0.1:8080/v1`（llama.cpp）。不指定 `model` 时将使用服务端当前加载的模型。

### 自定义 API

通过环境变量配置任意 OpenAI 兼容 API：

```bash
claude mcp add lmvts --scope user ^
  -e LMVTS_VISION_CONFIGS='[{"name":"openai","baseUrl":"https://api.openai.com/v1","apiKey":"sk-xxx","model":"gpt-4o"}]' ^
  -- node /path/to/lmvts/dist/index.js
```

**配置字段：**

| 字段 | 必填 | 说明 |
|------|------|------|
| `name` | ✅ | 配置名称（供 `config_name` 选择） |
| `baseUrl` | ✅ | API 地址（如 `https://api.openai.com/v1`） |
| `model` | ❌ | 模型名。**不填 = 使用服务端默认模型**，方便本地切换 |
| `apiKey` | ❌ | API Key（本地服务可省略） |
| `maxTokens` | ❌ | 最大 token（默认 4096） |
| `timeoutMs` | ❌ | 超时毫秒（默认 120000） |

**多配置示例：**

```json
[
  {"name": "openai", "baseUrl": "https://api.openai.com/v1", "apiKey": "sk-xxx", "model": "gpt-4o"},
  {"name": "local", "baseUrl": "http://127.0.0.1:8080/v1"},
  {"name": "ollama", "baseUrl": "http://localhost:11434/v1", "model": "llava"}
]
```

---

## Resources（内置资源）

通过 MCP Resources 协议提供截图历史和配置查询：

| URI | 内容 |
|-----|------|
| `lmvts://configs` | 当前 API 配置 JSON |
| `lmvts://screenshots/latest` | 最近截图元数据 |
| `lmvts://screenshots/history` | 会话内截图历史 |
| `lmvts://screenshots/{id}` | 指定 ID 的截图信息 |

---

## 工作流示例

### 调试代码

```
用户: "帮我看看终端里的报错"
Claude: → observe({ prompt: "终端中的错误信息和行号", target: "终端" })
       → "TypeError: Cannot read property 'x' of undefined at line 42"
用户: "哦，明白了"
```

### 验证界面修改

```
用户: "把我刚才改的页面截个图"
Claude: → screenshot({ mode: "fullscreen", scale: 0.5 })
       → analyze_image({ image_base64: "...", prompt: "页面布局是否正确？" })
       → "按钮位置正确，标题显示正常，间距略大"
```

### 对比前后变化

```
用户: "点一下登录按钮，看看弹窗对不对"
Claude: → screenshot({ mode: "region", region: { x: 500, y: 300, width: 400, height: 300 } })
       → analyze_image({ image_base64: "...", prompt: "弹窗内容是什么？" })
```

---

## 项目结构

```
lmvts/
├── package.json
├── tsconfig.json
├── README.md
├── skill/
│   ├── SKILL.md              # Claude Code Skill（/lmvts-mcp 命令）
│   └── lmvts.md              # 自动触发规则文件
├── scripts/
│   └── install-skill.mjs     # postinstall 安装脚本
├── src/
│   ├── index.ts              # MCP Server 主入口（工具 + Resources）
│   └── lib/
│       ├── screenshot.ts     # 跨平台截图实现
│       ├── vision.ts         # OpenAI 兼容视觉 API 封装
│       └── history.ts        # 截图历史管理
└── dist/                     # 编译输出
```

## 传输方式对比

| 特性 | stdio | HTTP |
|------|-------|------|
| 启动命令 | `node dist/index.js` | `node dist/index.js --http` |
| 端口 | — | 3100（可通过 `--port` 修改） |
| 协议 | 标准输入/输出 | StreamableHTTP |
| 适用场景 | 桌面 MCP 客户端 | 远程部署、Web 应用 |
| 典型客户端 | Claude Code、Continue.dev、VS Code、Cline | 自定义 Web 客户端、跨网络访问 |
| 安全性 | 本地进程，无需鉴权 | 需要自行管理网络访问控制 |

## 平台支持

| 功能 | Windows | macOS | Linux |
|------|---------|-------|-------|
| 全屏截图 | ✅ PowerShell + .NET | ✅ screencapture | ✅ import/scrot |
| 窗口截图 | ✅ PrintWindow API | ✅ screencapture -l | ✅ import -window |
| 窗口列表 | ✅ Win32 API | ✅ osascript | ✅ wmctrl |
| 区域截图 | ✅ 全屏 + 裁剪 | ✅ 全屏 + 裁剪 | ✅ 全屏 + 裁剪 |

## 开发

```bash
# 开发模式（自动重编译）
npm run dev

# 构建
npm run build

# 测试 MCP Server
node dist/index.js
```

---

## 技术细节

- **截图**：Windows 使用 PowerShell + .NET `System.Drawing` / `PrintWindow`；macOS 使用 `screencapture`；Linux 使用 `import`/`scrot`
- **图片缩放**：基于 `pngjs` 最近邻插值，纯 JS 实现，无需额外系统依赖
- **通信**：通过 MCP stdio 传输协议与 Claude Code 双向通信
- **临时文件**：截图保存在系统临时目录，进程退出时自动清理
- **历史管理**：保留最近 100 条记录，base64 数据仅保留最近 3 条以节省内存

## 许可

MIT
