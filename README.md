# lmvts —— LLM Visual Tool Server

> **截图 + 外部视觉 API 分析** 的 MCP Server，为 Claude Code 等 Agent 提供"通过外部视觉模型看世界"的能力。

## 核心理念

```
Claude (调度者) → screenshot → analyze_image → 外部视觉 API → 文字描述 → Claude 据此纠错/指导
```

- **截图**：截取屏幕（全屏 / 指定窗口 / 区域截图 / 列出窗口）
- **分析**：将图片发送给任意 OpenAI 兼容的视觉 API，返回纯文本结果
- **缩放**：截屏后可缩放图片，减少 API token 消耗
- **图片只给外部 API，不给 Claude**：Claude 通过 API 返回的文字描述来理解画面

## 安装

```bash
# 克隆项目后
cd lmvts
npm install
npm run build
```

## 配置

### 视觉 API 配置

默认自动探测本地 llama.cpp 服务（`http://127.0.0.1:8080/v1`）。

如需使用其他 OpenAI 兼容 API（OpenAI、Ollama、vLLM 等），通过环境变量配置：

```bash
# Windows PowerShell
$env:LMVTS_VISION_CONFIGS='[{"name":"openai","baseUrl":"https://api.openai.com/v1","apiKey":"sk-xxx","model":"gpt-4o","maxTokens":1024}]'

# macOS/Linux
export LMVTS_VISION_CONFIGS='[{"name":"openai","baseUrl":"https://api.openai.com/v1","apiKey":"sk-xxx","model":"gpt-4o"}]'
```

**配置字段**：

| 字段 | 必填 | 说明 |
|------|------|------|
| `name` | ✅ | 配置名称，供工具调用时选择 |
| `baseUrl` | ✅ | API 基础 URL（如 `https://api.openai.com/v1`） |
| `model` | ✅ | 多模态视觉模型名称 |
| `apiKey` | ❌ | API Key（本地服务可省略） |
| `maxTokens` | ❌ | 单次最大 token（默认 1024） |
| `timeoutMs` | ❌ | 请求超时（默认 120000ms） |

## Claude Code 集成

### 方式一：命令行全局注册（推荐）

lmvts 已通过 `claude mcp add` 注册到用户级配置，每次启动 Claude Code 自动生效：

```bash
claude mcp add lmvts --scope user -- node C:/Users/32559/Desktop/lmvts/dist/index.js
```

如需添加视觉 API 配置：

```bash
claude mcp add lmvts --scope user -e LMVTS_VISION_CONFIGS='[{"name":"local-llama","baseUrl":"http://127.0.0.1:8080/v1","model":"gemma-4-E4B-it-qat-UD-Q4_K_XL.gguf"}]' -- node C:/Users/32559/Desktop/lmvts/dist/index.js
```

注册后 `claude mcp list` 可看到：
```
lmvts: node C:/.../lmvts/dist/index.js - ✔ Connected
```

### 方式二：项目配置（`.mcp.json`）

在项目根目录创建 `.mcp.json`：

```json
{
  "mcpServers": {
    "lmvts": {
      "command": "node",
      "args": ["C:/Users/32559/Desktop/lmvts/dist/index.js"]
    }
  }
}
```
}
```

### 方式三：命令行临时添加

```bash
claude mcp add lmvts -- node ./dist/index.js
```

## 工具说明

### 1. `screenshot` —— 截图

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `mode` | `fullscreen` / `window` / `region` / `list` | ✅ | 截图模式 |
| `windowId` | string | ❌ | 窗口模式下的窗口 id（由 `mode=list` 返回） |
| `region` | `{x, y, width, height}` | ❌ | 区域模式的坐标范围（仅 `mode=region` 时需要） |
| `scale` | number (0.1~1.0) | ❌ | 缩放比例，缩小图片可减少 API token 消耗 |

**新增 `region` 模式**：截取屏幕的指定区域，适合只关注画面某一部分时使用。

**新增 `scale` 参数**：截图后自动缩放，减少 base64 体积和 API token 使用量。

**示例调用**：
```
Claude: 截取当前屏幕
→ screenshot({ mode: "fullscreen" })

Claude: 截取屏幕左上角 500x300 区域
→ screenshot({ mode: "region", region: { x: 0, y: 0, width: 500, height: 300 } })

Claude: 全屏截图并缩小到 50%
→ screenshot({ mode: "fullscreen", scale: 0.5 })

Claude: 列出所有窗口然后截取 VS Code
→ screenshot({ mode: "list" })
→ screenshot({ mode: "window", windowId: "134614" })
```

### 2. `analyze_image` —— 视觉分析

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `image_base64` | string | ✅ | PNG 图片的 base64（由 screenshot 返回） |
| `prompt` | string | ✅ | 自由指定分析指令 |
| `config_name` | string | ❌ | 使用的 API 配置名 |

**示例调用**：
```
Claude: 分析截图中的界面元素
→ analyze_image({
    image_base64: "...",
    prompt: "请描述这个界面的布局、按钮位置和文字内容"
  })
```

### 3. `resize_image` —— 缩放图片（新增）

| 参数 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `image_base64` | string | ✅ | 原始图片的 base64 |
| `scale` | number (0.01~1.0) | ✅ | 缩放比例，如 0.5 表示缩小到 50% |

在 `analyze_image` 之前使用，可大幅减少 token 消耗。高分辨率截图（如 4K）缩小到 50% 通常能减少 75% 的 base64 体积。

```
Claude: 缩小截图再分析
→ resize_image({ image_base64: "...", scale: 0.5 })
→ analyze_image({ image_base64: "缩小后的base64...", prompt: "分析界面" })
```

### 4. `get_apis` —— 查看可用 API 配置

无参数，返回当前可用的视觉 API 配置列表。

## Resources（新增）

lmvts 提供以下 MCP Resources，让 Claude 可以随时查询状态：

| URI | 说明 |
|-----|------|
| `lmvts://configs` | 当前所有 API 配置的 JSON 详情 |
| `lmvts://screenshots/latest` | 最近一次截图元数据 |
| `lmvts://screenshots/history` | 本次会话的所有截图历史 |
| `lmvts://screenshots/{shot-id}` | 指定 ID 的截图信息 |

## 典型工作流

### 视觉纠错循环

```
1. Claude 执行某个操作（如修改代码、点击按钮）
2. Claude 调用 screenshot 截图
3. (可选) Claude 调用 resize_image 缩小图片节省 token
4. Claude 调用 analyze_image 分析截图
5. Claude 根据 API 返回的文字描述判断操作是否成功
6. 如有问题，Claude 调整操作并重复 2-6
```

### 区域分析

```
1. 用户关注屏幕的某一部分（如 VS Code 的终端区域）
2. Claude 调用 screenshot({ mode: "region", region: {...} }) 只截取目标区域
3. 调用 analyze_image 分析该区域
4. 节省 token 且聚焦分析目标
```

## 平台支持

| 平台 | 全屏截图 | 窗口截图 | 窗口列表 | 区域截图 |
|------|---------|---------|---------|---------|
| Windows | ✅ PowerShell + .NET | ✅ PrintWindow API | ✅ Win32 API | ✅ 全屏+裁剪 |
| macOS | ✅ screencapture | ✅ screencapture -l | ✅ osascript | ✅ 全屏+裁剪 |
| Linux | ✅ import/scrot | ✅ import -window | ✅ wmctrl | ✅ 全屏+裁剪 |

## 项目结构

```
lmvts/
├── package.json
├── tsconfig.json
├── README.md
├── src/
│   ├── index.ts              # MCP Server 主入口（工具 + Resources）
│   └── lib/
│       ├── screenshot.ts     # 跨平台截图实现
│       ├── vision.ts         # OpenAI 兼容视觉 API 封装
│       └── history.ts        # 截图历史管理（新增）
└── dist/                     # 编译输出
```

## 开发

```bash
# 开发模式（自动重编译）
npm run dev

# 构建
npm run build

# 验证 MCP Server 连接
node dist/index.js
# 启动后通过 stdin/stdout 与 MCP 客户端通信
```

## 注意事项

- **图片不暴露给 Claude**：MCP 工具只返回 API 分析的文字结果，Claude 无法直接"看到"图片
- **prompt 自由指定**：工具不预设分析指令，由 Claude 根据任务需要自由决定如何分析
- **多配置切换**：可同时配置多个视觉 API，通过 `config_name` 参数切换
- **临时文件**：截图保存在系统临时目录，由 OS 自动清理
- **截图历史**：共保留 100 条记录，但 base64 数据仅保留最近 3 条以节省内存
