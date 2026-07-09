/**
 * ============================================================================
 * 后端服务入口文件
 * ----------------------------------------------------------------------------
 * 职责：创建 Hono 应用、注册全局中间件、挂载所有 API 路由、托管静态文件与前端，
 *       最后启动 HTTP 服务。这是整个后端的"总闸"，所有模块都从这里串联起来。
 *
 * 启动方式（见 package.json）：
 *   - 开发：npm run dev   → tsx watch src/index.ts（热重载）
 *   - 生产：npm start     → tsx src/index.ts
 * ============================================================================
 */

// ---- 第三方依赖 ----
import { serve } from '@hono/node-server'                    // 把 Hono 应用跑在 Node.js 运行时上
import { serveStatic } from '@hono/node-server/serve-static' // 静态文件托管中间件
import { Hono } from 'hono'                                  // 轻量 Web 框架（类似 Express/Koa）
import { cors } from 'hono/cors'                             // 跨域中间件
import path from 'path'
import { fileURLToPath } from 'url'

// ---- 业务路由模块 ----
// 每个文件导出一个 Hono 子应用，稍后通过 api.route() 挂到对应前缀下。
// 注意：导入路径用 .js 后缀（ESM 规范要求），实际源文件是 .ts，由 tsx/tsc 处理。
import dramas from './routes/dramas.js'             // 短剧项目 CRUD
import episodes from './routes/episodes.js'         // 剧集 CRUD、流水线状态
import storyboards from './routes/storyboards.js'   // 分镜 CRUD、生成配音
import scenes from './routes/scenes.js'             // 场景 CRUD、生成场景图
import characters from './routes/characters.js'     // 角色 CRUD、生成角色图/试听
import images from './routes/images.js'             // 图片生成任务
import videos from './routes/videos.js'             // 视频生成任务
import upload from './routes/upload.js'             // 文件上传
import aiConfigs, { aiProviders } from './routes/aiConfigs.js' // AI 服务配置 + 厂商预设列表
import agentConfigs from './routes/agentConfigs.js' // Agent 配置 CRUD
import agent from './routes/agent.js'               // Agent 对话（剧本改写/提取/分镜等）
import compose from './routes/compose.js'           // 单镜头 FFmpeg 合成
import merge from './routes/merge.js'               // 整集拼接
import motionPost from './routes/motionPost.js'   // 图文动画导出（纯 FFmpeg）
import grid from './routes/grid.js'                 // 宫格图提示词/生成/切分
import skills from './routes/skills.js'             // Skill（SKILL.md）编辑器
import webhooks from './routes/webhooks.js'         // 外部厂商异步回调（如 Vidu）
import aiVoices from './routes/aiVoices.js'         // 音色列表/同步

// ---- 全局中间件 ----
import { requestLogger, errorHandler } from './middleware/logger.js'

// __dirname 在 ESM 中不存在，需从 import.meta.url 手动推导
const __dirname = path.dirname(fileURLToPath(import.meta.url))
// 项目根目录（从 backend/src 向上两级），用于定位 data/ 和 frontend/dist
const projectRoot = path.resolve(__dirname, '../..')

// 创建 Hono 应用实例
const app = new Hono()

// ---- 全局中间件（按注册顺序对所有请求依次执行）----
// 顺序很重要：cors → requestLogger → errorHandler，请求进入时正序，响应返回时逆序。
app.use('*', cors({
  // 只允许前端开发端口(3013)和后端自身(5679)跨域访问
  origin: ['http://localhost:3013', 'http://localhost:5679'],
  credentials: true, // 允许携带 cookie/认证信息
}))
app.use('*', requestLogger) // 打印请求方法/路径/状态/耗时
app.use('*', errorHandler)  // 捕获未处理异常，统一返回 JSON 错误（避免裸奔的 500 文本）

// ---- 健康检查 ----
// 部署/探活用，返回 { status: 'ok', timestamp }
app.get('/api/v1/health', (c) => c.json({ status: 'ok', timestamp: new Date().toISOString() }))

// ---- API 路由注册 ----
// 先建一个子应用 api，把所有业务路由挂上去，最后统一加 /api/v1 前缀。
// 这样每个模块只关心自己的相对路径（如 dramas.ts 里写 '/'，实际是 /api/v1/dramas）。
const api = new Hono()
api.route('/dramas', dramas)              // → /api/v1/dramas/*
api.route('/episodes', episodes)          // → /api/v1/episodes/*
api.route('/storyboards', storyboards)    // → /api/v1/storyboards/*
api.route('/scenes', scenes)              // → /api/v1/scenes/*
api.route('/characters', characters)      // → /api/v1/characters/*
api.route('/images', images)              // → /api/v1/images/*
api.route('/videos', videos)              // → /api/v1/videos/*
api.route('/upload', upload)              // → /api/v1/upload/*
api.route('/ai-configs', aiConfigs)       // → /api/v1/ai-configs/*
api.route('/ai-providers', aiProviders)   // → /api/v1/ai-providers/*
api.route('/agent-configs', agentConfigs) // → /api/v1/agent-configs/*
api.route('/agent', agent)                // → /api/v1/agent/*
api.route('/compose', compose)            // → /api/v1/compose/*
api.route('/merge', merge)                // → /api/v1/merge/*
api.route('/motion-post', motionPost)     // → /api/v1/motion-post/*
api.route('/grid', grid)                  // → /api/v1/grid/*
api.route('/skills', skills)              // → /api/v1/skills/*
api.route('/ai-voices', aiVoices)         // → /api/v1/ai-voices/*

// 把整个 api 子应用挂到 /api/v1 前缀下
app.route('/api/v1', api)

// ---- Webhook 回调 ----
// 外部厂商（如 Vidu 视频生成完成）异步回调的入口。
// 特意放在 /api/v1 之外，因为回调 URL 由第三方保存，需保持路径稳定独立。
app.route('/webhooks', webhooks)

// ---- 静态资源托管 ----
// data/ 目录下的生成资源（图片/视频/音频）通过 /static/* 对外访问。
app.use('/static/*', serveStatic({ root: path.join(projectRoot, 'data') }))

// ---- 前端托管（生产/单服务模式）----
// 单服务模式下，后端同时托管前端构建产物 frontend/dist。
// 开发模式下前端由 Nuxt(3013) 单独跑，这里的 dist 可能不存在，不影响 API。
const distPath = path.join(projectRoot, 'frontend', 'dist')
app.use('*', serveStatic({ root: distPath }))                    // 优先匹配真实静态文件（js/css 等）
app.get('*', serveStatic({ root: distPath, path: 'index.html' })) // SPA 兜底：其余路径都回 index.html，交给前端路由

// ---- 启动 HTTP 服务 ----
// 端口优先读环境变量 PORT，默认 5679
const port = Number(process.env.PORT || 5679)
console.log(`🚀 Huobao Drama TS server on http://localhost:${port}`)
serve({ fetch: app.fetch, port })
