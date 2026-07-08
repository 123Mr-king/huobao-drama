# CLAUDE.md

本文件为 Claude Code (claude.ai/code) 在本仓库工作时提供指引。

## 项目概述

Huobao Drama（火宝短剧）—— 基于 AI 的短剧自动化生产平台。全 TypeScript 技术栈，实现从小说/剧本到成片的完整流水线：剧本改写 → 角色/场景提取 → 分镜拆解 → 图片生成 → 视频生成 → TTS 配音 → FFmpeg 合成 → 整集拼接导出。

## 常用命令

### 后端（`backend/`，端口 5679）
- `npm run dev` —— 用 `tsx watch` 启动开发服务器（热重载）
- `npm start` —— 生产模式启动（`tsx src/index.ts`）
- `npm run typecheck` —— `tsc --noEmit`（校验后端改动请用这个；项目无测试套件）
- `npm run build` —— `tsc`

### 前端（`frontend/`，Nuxt 3，端口 3013）
- `npm run dev` —— Nuxt 开发服务器；Vite 将 `/api` 和 `/static` 代理到 `http://localhost:5679`
- `npm run build` —— 生产构建
- `npm run generate` —— 生成静态 SPA 到 `frontend/dist/`（单服务模式下由后端托管）

### 完整启动（开发模式）
两个终端：`cd backend && npm run dev`，再 `cd frontend && npm run dev`。浏览器打开 `http://localhost:3013`。API Key 在 Web 界面「设置」页面配置，**不在**配置文件里。FFmpeg 必须已安装并在 PATH 中。

## 环境要求
- Node.js 20+，FFmpeg 4.0+（视频合成/拼接必需）

## 架构

### 运行时 AI 配置（关键）
存在**两层配置**，且数据库始终优先：
- `configs/config.yaml` —— 仅存放启动引导默认值（端口、存储路径、默认厂商名）。从 `config.example.yaml` 复制。注意：示例文件里端口是 5678/3012，实际应用用的是 **5679/3013**。
- **数据库表**保存真正的配置，通过 Web 界面编辑：
  - `ai_service_configs` —— 按服务类型（`text`|`image`|`video`|`audio`）存 provider/base_url/api_key/model。`services/ai.ts` 里的 `getActiveConfig(serviceType)` 选取 `priority` 最高的 active 行。`model` 列是 JSON 数组，取索引 `[0]`。
  - `agent_configs` —— 按 agent 类型覆盖 name/system_prompt/model/temperature。

新增调用 AI 厂商的功能时，一律通过 `services/ai.ts`（`getActiveConfig` / `getConfigById`）解析配置，**不要硬编码端点**。`getTextProviderBaseUrl` 会追加厂商专属路径后缀（`/v1`、`/api/v3`、`/api/v1`）。

### Mastra Agent 按请求创建（backend/src/agents/index.ts）
Agent **不是**单例。`createAgent(type, episodeId, dramaId)` 每次请求都新建一个 `Agent`，使工具闭包捕获当前的 `episodeId`/`dramaId`。指令按此顺序拼装：数据库 `system_prompt`（缺省时用硬编码的 `DEFAULT_PROMPTS` 兜底）+ 注入的 SKILL.md 内容。模型取自 `agent_configs.model` 或 active 的 text 配置。

五种 agent 类型（`validAgentTypes`）：`script_rewriter`、`extractor`、`storyboard_breaker`、`voice_assigner`、`grid_prompt_generator`。每种对应 `agents/tools/*` 里的一个工具工厂，并（可选）通过 `agents/skills.ts` 的 `AGENT_SKILL_MAP` 映射到一个 skill。新增 agent 类型需要：加一条 `DEFAULT_PROMPTS`、一个工具工厂、`createAgent` 的一个 `switch` 分支，以及可选的 skill 映射。对话端点为 `POST /api/v1/agent/:type/chat`（以 `maxSteps: 20` 运行 `agent.generate`）。

### 运行时 Skill 加载（skills/ + agents/skills.ts）
`skills/<id>/SKILL.md` 文件在创建 agent 时被读取、剥离 frontmatter，追加到 agent 指令中。修改 SKILL.md 可改变 agent 行为而无需改代码。另有 `/api/v1/skills` CRUD 路由，为 UI 中的 skill 编辑器提供支持。

### 厂商 Adapter 注册表（services/adapters/registry.ts）
所有外部媒体厂商都实现 `ImageProviderAdapter` / `VideoProviderAdapter` / `TTSProviderAdapter`（`adapters/types.ts`）。`getImageAdapter`/`getVideoAdapter`/`getTTSAdapter` 按厂商名查找，未知厂商**回退到 MiniMax**。新增厂商 = 新建 adapter 类 + 在 `registry.ts` 注册。图片厂商：minimax、openai、gemini、volcengine、ali、chatfire。视频：minimax、volcengine（Seedance）、vidu、ali。TTS：minimax。

### 异步媒体生成 + Webhook
图片/视频/TTS 生成会插入一行记录（`image_generations` / `video_generations`），置 `status: 'processing'` 并返回 id；完成状态通过状态查询端点轮询，或经 `/webhooks/*`（在 `/api/v1` 之外，如 Vidu 回调）送达。前端轮询状态端点（如 `videoAPI.get`、`composeAPI.status`、`mergeAPI.status`）。

### 数据库（backend/src/db/index.ts + schema.ts）
- better-sqlite3 + Drizzle，WAL 模式，`busy_timeout=30000`。DB 路径：`data/huobao_drama.db`，可用 `DB_PATH` 环境变量覆盖。
- **Schema 在启动时以命令式方式创建** —— `db/index.ts` 在导入时对所有表执行 `CREATE TABLE IF NOT EXISTS`，并用 `ensureColumn()` 做增量列迁移。`schema.ts` 是用于类型化查询的 Drizzle 镜像。虽有 `drizzle-kit` 脚本（`db:generate`/`db:push`），但真正生效的 schema 是那段 `CREATE TABLE` 代码，而非迁移文件。新增列时：在 `CREATE TABLE` 中加入、为存量库补一个 `ensureColumn()` 调用，并更新 `schema.ts`。
- 关联表：`episode_characters`、`episode_scenes`、`storyboard_characters`。

### snake_case API 边界
Drizzle 返回 camelCase；HTTP API 使用 **snake_case**（为兼容旧 Go 后端）。返回数据库行时用 `toSnakeCase`/`toSnakeCaseArray`（`utils/transform.ts`），前端也发送 snake_case 请求体。

### HTTP 层（backend/src/index.ts）
Hono 应用。全局中间件顺序：`cors`（放行 localhost:3013/5679）→ `requestLogger` → `errorHandler`。路由挂在 `/api/v1/*` 下；`/webhooks/*` 和 `/static/*` 在其之外。生产模式下后端还会把 `frontend/dist` 作为 SPA 兜底托管。路由处理器通过 `utils/response.ts` 的辅助函数返回（`success`/`badRequest`/`notFound`/`serverError`，均为 JSON `{ code, data, message }`）。

### 前端（frontend/app/）
- Nuxt 3 SPA 模式（`ssr: false`，`srcDir: 'app/'`），文件路由，纯 CSS + 变量（暗色主题），Lucide 图标。
- 所有 HTTP 都走 `app/composables/useApi.ts` —— 一个轻量 fetch 封装，暴露 `api.get/post/put/del` 及各领域 API 对象（`dramaAPI`、`episodeAPI`、`storyboardAPI` 等）。它解包 `json.data`，在 `code >= 400` 时抛错。注意：它无条件调用 `resp.json()`，因此后端返回非 JSON（如裸的 500 响应体）时会表现为 JSON 解析错误，而非真实状态码。

## 静态文件
本地存储位于 `data/`，通过 `/static/*` 提供访问。`storage.ts` 负责下载以及把参考图转为压缩后的 data-URL 供厂商请求使用。
