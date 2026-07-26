---
name: lmvts-mcp
description: LLM Visual Tool Server —— 截图 + 外部视觉 API 分析。当用户需要截取屏幕、分析界面、查看画面状态、或进行视觉纠错时使用。也适用于需要"看到"界面以验证操作结果、检查 UI 显示、或描述屏幕内容的场景。可被 /lmvts-mcp 或 /lmvts 命令唤起。
---

# lmvts —— 通用 MCP 视觉工具指南

当 AI 需要"看到"屏幕上的内容时，使用 lmvts MCP 工具进行截图和视觉分析。

## 可用工具

### 1. `screenshot` —— 截图
截取屏幕画面，返回元数据 + history_id（如 shot-1），**不返回 base64** 以避免浪费 token。

**模式**：
- `fullscreen`（默认）：全屏截图
- `window`：指定窗口截图（先用 `list` 获取窗口列表）
- `region`：指定区域截图（提供 x, y, width, height）
- `list`：仅列出可见窗口，不截图

**可选参数**：
- `scale`（0.1~1.0）：缩放比例，高分辨率截图建议缩小节约 token

**后续使用**：将 history_id 传给 `analyze_image(image_base64="shot-1")` 来引用此截图。

### 2. `analyze_image` —— 视觉分析
将截图发给外部视觉 API 分析，返回文字描述。

**参数**：
- `image_base64`：截图返回的 history_id（如 `shot-1`），或 base64 / Data URI / 文件路径 / URL
- `prompt`：自由指定分析指令（如"描述界面布局"、"检查错误信息"）
- `config_name`：（可选）选择特定的视觉 API 配置

### 3. `resize_image` —— 缩放图片
在 analyze_image 之前缩放，大幅减少 token 消耗。

**参数**：
- `image_base64`：原始 base64 或 history_id（如 `shot-1`）
- `scale`：缩放比例（0.01~1.0）

### 4. `observe` —— 一步到位观察
**指定 prompt + 目标窗口（或全屏），直接返回分析结果**，无需分步调用。

**参数**：
- `prompt`（必填）：分析指令
- `target`（可选，默认 `screen`）：全屏或窗口标题关键词（如 `"VS Code"`、`"Chrome"`）
- `scale`（可选，默认 `0.5`）：截图缩放比例
- `config_name`：（可选）视觉 API 配置

**示例**：
```
observe({ prompt: "界面有什么问题？" })
observe({ prompt: "代码有什么错误？", target: "VS Code" })
observe({ prompt: "按钮位置在哪？", target: "Chrome", scale: 0.3 })
```

### 5. `get_apis` —— 查看 API 配置
列出当前可用的视觉 API 后端。

## 快速工作流

### 首选：一步观察
```
observe({ prompt: "描述这个界面" })
→ 直接返回分析文本
```

### 精细控制：多步截图分析（无 base64 污染）
```
screenshot({ mode: "fullscreen" })
→ analyze_image({ image_base64: "shot-1", prompt: "描述这个界面" })
```

### 窗口截图
```
screenshot({ mode: "list" })
→ screenshot({ mode: "window", windowId: "xxx" })
→ analyze_image({ image_base64: "shot-1", prompt: "检查窗口内容" })
```

### 区域分析 + 缩放
```
screenshot({ mode: "region", region: { x: 0, y: 0, width: 500, height: 300 }, scale: 0.5 })
→ analyze_image({ image_base64: "shot-1", prompt: "分析这个区域" })
```

## 资源（Resources）
- `lmvts://configs` —— API 配置详情
- `lmvts://screenshots/latest` —— 最近截图元数据
- `lmvts://screenshots/history` —— 截图历史列表

## 设计原则

- **图片 base64 不进入 LLM 上下文**：screenshot 只返回 ID，图片数据由服务器内部传给视觉 API
- **自由 prompt**：根据任务需要灵活指定分析指令
- **多配置切换**：可配置多个视觉 API 后端
