# lmvts 项目已知问题分析

> 分析日期：2026-08-01
> 分析范围：README.md、package.json、tsconfig.json、src/ 全部源码、skill/ 技能文件、scripts/ 安装脚本

---

## 一、版本与元数据不一致

### 1.1 版本号三处不一致
| 文件 | 版本号 |
|------|--------|
| `package.json` | **0.4.0** |
| `README.md`（徽章 + 标题） | **0.5.0** |
| `src/index.ts`（`SERVER_VERSION`） | **0.5.0** |

**影响**：发布到 npm 时版本号混乱，用户无法判断实际功能版本；`get_apis` 等展示信息与包版本可能不符。

**建议**：统一为单一版本号，建议以 `package.json` 为准，或引入单一版本源（如从 package.json 读取）。

### 1.2 供应商数量描述不准确
- README 声称"14 家供应商预设"，但实际注册表（`vision.ts`）中预设供应商为 **13 家**（local-llama、openai、deepseek、openrouter、together、groq、github、zhipu、siliconflow、qwen、volcengine、hunyuan、moonshot）+ 1 个 `custom` 自定义预留。
- README 表格中"自定义 🛠️"也被计入 14 家，但自定义并非预设供应商。

**建议**：明确区分"预设供应商"与"自定义预留"，修正数量描述。

### 1.3 注释拼写错误
`src/lib/vision.ts` 第 13 行注释中供应商列表写为 `grog`，实际注册表键为 `groq`。（已修复）

---

## 二、代码逻辑问题

### 2.1 region 模式截图 filePath 指向错误文件（Bug）
`src/index.ts` `handleScreenshot` 中 region 模式：
```ts
result = {
  filePath: full.filePath.replace(/\.png$/, "-region.png"),  // ← 指向不存在的文件
  base64: cropped.toString("base64"),
  ...
};
```
- `full.filePath` 指向的是**全屏截图**的临时文件，`replace` 后得到的 `-region.png` 路径**从未被创建**。
- 返回的 `filePath` 与实际裁剪内容（`base64`）不一致，用户若按 `filePath` 读取会得到错误文件或文件不存在。

**建议**：将裁剪后的 buffer 保存为新临时文件，并返回真实路径。

### 2.2 重试机制无法识别 4xx 错误（逻辑缺陷）
`src/lib/retry.ts` 使用 `axios.isAxiosError(error)` 判断 4xx 错误，但：
- `src/lib/vision.ts` 的 `BaseVisionClient.analyzeImage` 使用**自定义 `fetchWithTimeout`**（基于 `http/https` 模块），抛出的错误**不是 axios 错误**。
- 因此 `axios.isAxiosError(error)` 恒为 `false`，**所有 4xx 错误（401、403、404 等）都会被重试**，与注释"4xx 客户端错误直接抛出"的意图不符，浪费 API 调用并延迟错误返回。

**建议**：在 `BaseVisionClient` 中为 HTTP 状态码错误附加标记（如 `error.statusCode`），`retry.ts` 据此判断，而非依赖 axios。

### 2.3 `history://shot-N` 引用无法缓存分析结果
`src/index.ts` `handleAnalyzeImage`：
```ts
const isHistoryRef = /^shot-\d+$/i.test(args.image_base64);
```
- `resolveImageInput` 支持 `history://shot-N` 格式，但 `isHistoryRef` 只匹配 `shot-N`，导致通过 `history://` 引用时**不会缓存分析结果**，后续查重失效。

**建议**：统一判断逻辑，将 `history://` 前缀也纳入识别。

### 2.4 HTTP 模式多客户端会话冲突
`src/index.ts` `startHttp`：
```ts
const transport = new StreamableHTTPServerTransport({});
...
await server.connect(transport);
```
- 只创建**一个** `StreamableHTTPServerTransport` 实例并 `connect` 一次。
- StreamableHTTP 协议要求**每个客户端会话**创建独立 transport 实例，多个客户端同时连接时会发生状态冲突、消息串扰。

**建议**：为每个 HTTP 请求/会话创建独立 transport 并管理生命周期。

### 2.5 `getImageSize` 仅支持 PNG
`src/lib/screenshot.ts` `getImageSize` 直接读取 PNG 文件头（第 16-23 字节）：
```ts
const width = png.readUInt32BE(16);
const height = png.readUInt32BE(20);
```
- 截图流程输出均为 PNG，此函数在截图场景可用。
- 但 `resizePng`、`cropPng` 等也假设输入为 PNG，若未来支持 JPEG/WebP 输入会解析错误。

**建议**：增加格式检测或统一使用 sharp 读取尺寸。

### 2.6 `uncaughtException` / `unhandledRejection` 直接退出进程
`src/index.ts`：
```ts
process.on("uncaughtException", (err) => { ...; process.exit(1); });
process.on("unhandledRejection", (reason) => { ...; process.exit(1); });
```
- 任何未捕获异常都会**直接终止 MCP 服务进程**，导致客户端连接中断。
- 对于可恢复的异常（如单次 API 调用失败），应记录日志并继续服务。

**建议**：区分致命/非致命错误，非致命错误仅记录日志，不退出进程。

---

## 三、安全与配置问题

### 3.1 HTTP 模式默认无鉴权 + 宽松 CORS
`src/index.ts` `parseArgs`：
```ts
const allowedOrigin = args.find((a) => a.startsWith("--origin="))?.split("=")[1] || "*";
```
- 默认 `Access-Control-Allow-Origin: *`，且 HTTP 模式无任何鉴权机制。
- README 也承认"需自行管理网络访问"，但默认配置过于宽松，若部署到公网存在被任意调用风险。

**建议**：默认拒绝跨域或要求显式配置 `--origin`；提供可选的 API Token 鉴权。

### 3.2 SSRF 防护对 IPv6 覆盖不完整
`src/lib/image.ts` `isPrivateIP`：
```ts
if (ip.startsWith("fc") || ip.startsWith("fd")) return true;
```
- 仅检查 IPv6 的 `fc`/`fd`（ULA）前缀，未覆盖 `::1`（已处理）、`fe80::`（链路本地）、`::ffff:127.0.0.1`（IPv4 映射）等。
- 对 IPv4 映射的 IPv6 地址（如 `::ffff:10.0.0.1`）无法正确识别为内网。

**建议**：使用 Node 内置 `net.isIP` + 更完整的私有地址判断，或引入成熟库。

### 3.3 本地文件路径访问限制过宽
`src/lib/image.ts` `loadLocalFile`：
```ts
const allowedDirs = [process.cwd(), homedir()].map((d) => normalize(d).toLowerCase());
```
- 允许访问整个 `homedir()`（用户主目录），范围过大，可能读取到敏感文件（如 `.ssh`、`.aws` 等）。
- 且 `startsWith` 判断存在路径前缀绕过风险（如 `/home/user` 与 `/home/user2`）。

**建议**：限制为更小的白名单目录，并使用路径分隔符边界判断。

---

## 四、文档与实现不一致

### 4.1 `visual-verify` 技能文档与实现不符
`skill/visual-verify/SKILL.md` 多步对比示例：
```
screenshot({ mode: "fullscreen", scale: 0.5 })
→ 保存 base64_A
```
- 实际 `screenshot` 工具**不返回 base64**（只返回 `history_id`），且 `scale` 参数在 fullscreen 模式下不生效（README 明确说明"全屏/窗口模式缩放在分析时进行"）。
- 文档引导用户保存不存在的 `base64_A`，会造成困惑。

**建议**：更新文档为使用 `history_id` 引用，或移除 `scale` 参数。

### 4.2 README 供应商表格与代码默认模型不一致
| 供应商 | README 默认模型 | 代码默认模型（vision.ts） |
|--------|----------------|--------------------------|
| Together | `Llama-3.2-90B-Vision` | `meta-llama/Llama-3.2-90B-Vision-Instruct-Turbo` |
| 火山 Doubao | `doubao-seed-1-6-flash` | `doubao-seed-1-6-flash-250828` |
| 腾讯混元 | `hunyuan-t1-vision` | `hunyuan-t1-vision-20250916` |
| Moonshot | `moonshot-v1-vision-preview` | `moonshot-v1-8k-vision-preview` |

**影响**：用户按 README 配置的模型名可能与代码默认值不同，导致模型不存在或行为差异。

**建议**：统一 README 与代码中的默认模型名。

### 4.3 README 声称"14 家供应商"但表格实际列出 14 行（含 local-llama 与 custom）
- 预设供应商实际为 13 家（含 local-llama）+ custom（自定义预留）= 14 个条目，但"预设"与"自定义"混为一谈。（已修复为"13 家预设 + 自定义预留"）

---

## 五、资源与性能问题

### 5.1 截图历史 base64 仅保留 3 条，但错误提示可能误导
`src/lib/history.ts`：
```ts
private base64KeepCount = 3;
```
- 只保留最近 3 条截图的 base64，更早的截图 `analyze_image` 会报"base64 数据已过期"。
- 对于需要多步对比（改前/改后）的场景，若中间穿插其他截图，可能丢失关键数据。

**建议**：提供可配置的保留数量，或支持从磁盘文件重新加载 base64（`filePath` 仍保留）。

### 5.2 临时文件清理依赖进程退出
`src/lib/screenshot.ts` 通过 `process.on("exit")` 和 `cleanupTemp()` 清理临时文件。
- 若进程被强杀（SIGKILL）或崩溃，临时文件会残留。
- 每次截图都创建独立临时目录（`mkdtemp`），长期运行会产生大量目录。

**建议**：增加启动时清理旧临时目录的逻辑，或使用固定目录 + 定期清理。

### 5.3 LRU 缓存键对长 base64 使用 SHA-256
`src/lib/image.ts` `cacheKey`：
```ts
if (source.length <= 256 && !isDataUri(source)) return `${source}::${optStr}`;
const hash = createHash("sha256").update(source).update(optStr).digest("hex");
```
- 对长 base64 计算 SHA-256 本身有 CPU 开销，但可接受。
- 缓存键包含完整 base64 的哈希，相同图片不同压缩选项会生成不同键，缓存命中率可能偏低。

---

## 六、其他小问题

### 6.1 `src/lib/provider/` 目录为空
项目结构中存在 `src/lib/provider/` 目录但无任何文件，可能是遗留的空目录。

### 6.2 `helpers.ts` 中 `successResponse` / `errorResponse` 未被使用
`src/lib/helpers.ts` 定义了 `successResponse` 和 `errorResponse`，但 `index.ts` 中均未引用，属于死代码。

### 6.3 `observe` 中窗口匹配大小写处理
`src/index.ts` `handleObserve`：
```ts
const target = args.target?.toLowerCase().trim() || "screen";
...
const match = wins.find((w) => w.title.toLowerCase().includes(target));
```
- `target` 已 `toLowerCase`，窗口标题也 `toLowerCase`，匹配正确。
- 但若 `target` 为 `"screen"` 时走全屏分支，用户无法截取标题恰好为 "screen" 的窗口。

### 6.4 DeepSeek 默认模型 `deepseek-vl2` 可能不支持视觉
README 与代码中 DeepSeek 默认模型为 `deepseek-vl2`，但 DeepSeek 官方 API 目前以文本模型为主，视觉能力存疑，可能导致调用失败。

---

## 七、问题优先级汇总

| 优先级 | 问题 | 类别 |
|--------|------|------|
| 🔴 高 | 2.1 region 截图 filePath 指向错误文件 | Bug |
| 🔴 高 | 2.2 重试机制无法识别 4xx 错误 | 逻辑缺陷 |
| 🔴 高 | 2.4 HTTP 模式多客户端会话冲突 | 架构问题 |
| 🟠 中 | 3.1 HTTP 模式无鉴权 + 宽松 CORS | 安全 |
| 🟠 中 | 2.3 `history://` 引用无法缓存 | 逻辑缺陷 |
| 🟠 中 | 2.6 未捕获异常直接退出进程 | 稳定性 |
| 🟠 中 | 3.2 SSRF 对 IPv6 覆盖不完整 | 安全 |
| 🟠 中 | 3.3 本地文件访问范围过宽 | 安全 |
| 🟡 低 | 1.1 版本号不一致 | 元数据 |
| 🟡 低 | 1.2 / 4.3 供应商数量描述不准确 | 文档 |
| 🟡 低 | 4.1 visual-verify 文档与实现不符 | 文档 |
| 🟡 低 | 4.2 默认模型名不一致 | 文档/配置 |
| 🟡 低 | 5.1 base64 仅保留 3 条 | 资源 |
| 🟡 低 | 5.2 临时文件清理依赖退出 | 资源 |
| ⚪ 提示 | 6.1 空目录、6.2 死代码、6.3 匹配边界、6.4 DeepSeek 模型 | 其他 |

---

## 八、改进建议摘要

1. **统一版本号**：以 package.json 为单一版本源。
2. **修复 region 截图 filePath**：保存裁剪结果到真实临时文件。
3. **重构重试判断**：基于自定义错误标记而非 axios。
4. **HTTP 模式按会话管理 transport**：为每个客户端创建独立实例。
5. **加强安全**：HTTP 模式默认拒绝跨域、提供鉴权；完善 SSRF IPv6 检测；收紧本地文件访问白名单。
6. **统一文档与实现**：修正供应商数量、默认模型名、visual-verify 示例。
7. **提升稳定性**：区分致命/非致命异常，避免直接退出进程。
8. **资源管理**：可配置 base64 保留数量、启动时清理残留临时文件。