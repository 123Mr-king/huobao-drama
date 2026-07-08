# 图文动画导出（Motion Post）实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 新增一条纯 FFmpeg 的「图文动画」导出链路：把每个 storyboard 的静态图（`composed_image`）+ 文案，用 Ken Burns 运镜 + xfade 转场 + drawtext 字幕拼成 1080×1920 竖版视频，并挂上从预置曲库选取的 BGM。

**Architecture:** 在流水线末端新增一条与「AI 视频线」并列的分支，只消费 `storyboards.composed_image`（静态图），不依赖 `video_url`。三阶段 FFmpeg 管线：① 每张图 → 带运镜与字幕的片段；② 用 (N-1) 个 xfade 链接所有片段为无声视频；③ 混入 BGM（短则循环、长则截断、统一结尾淡出）。产物存入既有 `assets` 表。全程异步 + 状态轮询，复用现有 compose/merge 模式。现有视频线零改动。

**Tech Stack:** TypeScript、Hono、Drizzle + better-sqlite3、fluent-ffmpeg、Vue 3 / Nuxt 3。

## Global Constraints

- 输出分辨率固定 **1080×1920**（竖版 9:16），fps 固定 **30**。
- 段时长自适应：`duration` 字段 > 0 时优先用它；否则按文案字数 ÷ 4.5 字/秒估算；结果 **clamp 到 [2.5s, 8.0s]**。
- 运镜 **全自动**，按 `shot_type` 推断，无手动覆盖（后续迭代再加）。
- 转场固定 **xfade fade，时长 0.5s**。
- BGM 来源 = **预置曲库**（本地 `data/static/bgm/` 下的音频文件），前端下拉选择；时长自适应（短循环 / 长截断），结尾统一 **afade out 2s**。
- HTTP API 边界一律 **snake_case**（用 `toSnakeCase`）；返回统一走 `utils/response.ts` 的 `success`/`badRequest`。
- FFmpeg 路径转义、字幕滤镜可用性探测：复用 `ffmpeg-compose.ts` 中既有做法。
- 新链路不得修改 `ffmpeg-compose.ts` / `ffmpeg-merge.ts` / `compose.ts` / `merge.ts` 的现有导出行为。
- 数据库新增列需三处同步：`db/index.ts` 的 `CREATE TABLE`、存量库的 `ensureColumn()`、`schema.ts`（见 CLAUDE.md）。本计划不新增业务列，仅复用 `assets` 表与 storyboard `status` 字符串值。

---

## 文件结构

- **Create** `backend/src/services/motion-post.ts` — 核心：时长计算、运镜映射、单图→片段、xfade 拼接、BGM 混音、`exportMotionPost(episodeId, options)` 编排。
- **Create** `backend/src/routes/motionPost.ts` — Hono 子应用：导出触发 + 状态查询 + 曲库列表。
- **Create** `backend/src/services/motion-post.test.ts` — 纯函数单测（时长计算、运镜映射、xfade offset 计算、字幕转义）。
- **Modify** `backend/src/index.ts` — import 并 `api.route('/motion-post', motionPost)`。
- **Modify** `frontend/app/composables/useApi.ts` — 新增 `motionPostAPI`。
- **Modify** `frontend/app/pages/drama/[id]/episode/[episodeNumber].vue` — 「导出图文动画」按钮 + BGM 下拉 + 状态轮询。
- **Create（素材，非代码）** `data/static/bgm/*.mp3` — 若干免版权 BGM，由使用者放入。

纯函数（时长/运镜/offset/转义）全部集中在 `motion-post.ts` 顶部并导出，便于 Task 1 单测。FFmpeg 执行函数与编排函数放同文件下半部。

---

## Task 1: 纯函数基础（时长、运镜映射、xfade offset、字幕转义）

**Files:**
- Create: `backend/src/services/motion-post.ts`
- Test: `backend/src/services/motion-post.test.ts`

**Interfaces:**
- Consumes: 无（本任务是链路起点）。
- Produces:
  - `export function computeSegmentDuration(input: { duration?: number | null; text?: string | null }): number` — 返回秒数，clamp [2.5, 8.0]，保留 1 位小数。
  - `export type MotionType = 'zoom_in' | 'zoom_out' | 'pan'`
  - `export function pickMotion(shotType?: string | null, index?: number): MotionType` — 特写/近景→`zoom_in`；全景/远景→`zoom_out`（偶数 index）或 `pan`（奇数 index，交替）；其余→`zoom_in`。
  - `export function computeXfadeOffsets(durations: number[], transition: number): number[]` — 返回每个 xfade 的 offset 数组，长度 = `durations.length - 1`（durations 少于 2 时返回 `[]`）。
  - `export function escapeSubtitlePath(p: string): string` — 复刻 compose 的 `\\→/`、`:`、`'` 转义。
  - `export const OUTPUT_W = 1080`, `export const OUTPUT_H = 1920`, `export const FPS = 30`, `export const TRANSITION = 0.5`.

**说明（运镜/offset 的语义，供实现者对齐）：**
- xfade 拼接时，相邻片段重叠 `transition` 秒。第 k 个 xfade 的 offset = 前 k 段时长之和 − k×transition（k 从 1 计）。等价递推：`offset[0] = durations[0] - transition`；`offset[i] = offset[i-1] + durations[i] - transition`。
- 字数按 `text.replace(/\s/g,'').length` 计；空文案按 0 字，落到下限 2.5s。

- [ ] **Step 1: 写失败测试**

```ts
// backend/src/services/motion-post.test.ts
import { describe, it, expect } from 'vitest'
import {
  computeSegmentDuration, pickMotion, computeXfadeOffsets, escapeSubtitlePath,
} from './motion-post.js'

describe('computeSegmentDuration', () => {
  it('prefers positive duration field', () => {
    expect(computeSegmentDuration({ duration: 6, text: 'x'.repeat(100) })).toBe(6)
  })
  it('clamps duration field into range', () => {
    expect(computeSegmentDuration({ duration: 100 })).toBe(8)
    expect(computeSegmentDuration({ duration: 1 })).toBe(2.5)
  })
  it('estimates from text when no duration', () => {
    // 45 非空白字 / 4.5 = 10 → clamp 8
    expect(computeSegmentDuration({ text: '好'.repeat(45) })).toBe(8)
    // 空文案 → 下限
    expect(computeSegmentDuration({ text: '' })).toBe(2.5)
    // 空白被忽略
    expect(computeSegmentDuration({ text: '  ' })).toBe(2.5)
  })
})

describe('pickMotion', () => {
  it('close-up → zoom_in', () => {
    expect(pickMotion('特写')).toBe('zoom_in')
    expect(pickMotion('近景')).toBe('zoom_in')
  })
  it('wide shot alternates zoom_out / pan by index', () => {
    expect(pickMotion('全景', 0)).toBe('zoom_out')
    expect(pickMotion('远景', 1)).toBe('pan')
  })
  it('unknown → zoom_in default', () => {
    expect(pickMotion(null)).toBe('zoom_in')
    expect(pickMotion('中景')).toBe('zoom_in')
  })
})

describe('computeXfadeOffsets', () => {
  it('returns [] for <2 segments', () => {
    expect(computeXfadeOffsets([4], 0.5)).toEqual([])
    expect(computeXfadeOffsets([], 0.5)).toEqual([])
  })
  it('accumulates offsets minus transition', () => {
    // durations [4,3,5], transition 0.5
    // offset0 = 4 - 0.5 = 3.5
    // offset1 = 3.5 + 3 - 0.5 = 6.0
    expect(computeXfadeOffsets([4, 3, 5], 0.5)).toEqual([3.5, 6.0])
  })
})

describe('escapeSubtitlePath', () => {
  it('escapes backslash, colon, quote', () => {
    expect(escapeSubtitlePath("C:\\a\\b's.srt")).toBe("C\\:/a/b\\'s.srt")
  })
})
```

- [ ] **Step 2: 运行测试确认失败**

Run: `cd backend && npx vitest run src/services/motion-post.test.ts`
Expected: FAIL —— 模块 `./motion-post.js` 不存在 / 函数未定义。

（备注：若 `backend/package.json` 无 vitest，先 `npm i -D vitest` 并在 `package.json` 的 `scripts` 加 `"test": "vitest run"`；这一步并入本任务。）

- [ ] **Step 3: 写最小实现**

```ts
// backend/src/services/motion-post.ts
export const OUTPUT_W = 1080
export const OUTPUT_H = 1920
export const FPS = 30
export const TRANSITION = 0.5

const MIN_DUR = 2.5
const MAX_DUR = 8.0
const CHARS_PER_SEC = 4.5

function clampDur(v: number): number {
  const c = Math.min(MAX_DUR, Math.max(MIN_DUR, v))
  return Math.round(c * 10) / 10
}

export function computeSegmentDuration(input: { duration?: number | null; text?: string | null }): number {
  if (input.duration && input.duration > 0) return clampDur(input.duration)
  const chars = (input.text || '').replace(/\s/g, '').length
  return clampDur(chars / CHARS_PER_SEC)
}

export type MotionType = 'zoom_in' | 'zoom_out' | 'pan'

export function pickMotion(shotType?: string | null, index = 0): MotionType {
  const s = (shotType || '').trim()
  if (/特写|近景|close/i.test(s)) return 'zoom_in'
  if (/全景|远景|大全|wide|long/i.test(s)) return index % 2 === 0 ? 'zoom_out' : 'pan'
  return 'zoom_in'
}

export function computeXfadeOffsets(durations: number[], transition: number): number[] {
  if (durations.length < 2) return []
  const offsets: number[] = []
  let acc = 0
  for (let i = 0; i < durations.length - 1; i++) {
    acc += durations[i] - transition
    offsets.push(Math.round(acc * 10) / 10)
  }
  return offsets
}

export function escapeSubtitlePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/:/g, '\\:').replace(/'/g, "\\'")
}
```

- [ ] **Step 4: 运行测试确认通过**

Run: `cd backend && npx vitest run src/services/motion-post.test.ts`
Expected: PASS（全部用例）。

- [ ] **Step 5: typecheck + 提交**

```bash
cd backend && npm run typecheck
git add backend/src/services/motion-post.ts backend/src/services/motion-post.test.ts backend/package.json backend/package-lock.json
git commit -m "feat(motion-post): 图文动画纯函数基础（时长/运镜/offset/转义）"
```

---

## Task 2: FFmpeg 单图→运镜片段

**Files:**
- Modify: `backend/src/services/motion-post.ts`

**Interfaces:**
- Consumes: Task 1 的 `OUTPUT_W/OUTPUT_H/FPS`、`MotionType`、`escapeSubtitlePath`、`computeSegmentDuration`。
- Produces:
  - `export async function renderSegment(args: { imagePath: string; duration: number; motion: MotionType; text?: string | null; outPath: string }): Promise<void>` —— 生成一段 duration 秒、1080×1920、无音轨的 mp4，含运镜与（可选）底部字幕。

**说明（zoompan / drawtext 关键点，避免踩坑）：**
- 先 `scale` 放大到 2 倍（2160×3840）再 zoompan，避免像素抖动与黑边；zoompan 的 `d = round(duration*FPS)`，`s=1080x1920`，`fps=FPS`。
- zoom_in：`z='min(zoom+0.0010,1.5)'`；zoom_out：起始放大、逐帧回落 `z='if(eq(on,0),1.5,max(1.0,zoom-0.0010))'`；pan：`z=1.15` 固定、`x='iw/2-(iw/zoom/2)+on*1.2'`。
- 文案叠底部：`drawtext`，`fontsize=48`、白字黑描边（`borderw=3`）、`x=(w-tw)/2`、`y=h-260`、前 0.5s 淡入 `alpha='if(lt(t,0.5),t*2,1)'`。字体：用 compose 已验证可用的 subtitles/drawtext 环境；drawtext 需指定 `fontfile`，Windows 下取 `C:/Windows/Fonts/msyh.ttc`，找不到则跳过字体（让 FFmpeg 用默认）——用 `fs.existsSync` 判断。文本需转义 `:` 与 `'`（drawtext 用 `\\:` 与 `\\'`，`%` 转 `\\%`）。
- 用 `-loop 1 -i image -t duration`，输出 `-c:v libx264 -preset fast -crf 23 -pix_fmt yuv420p -r FPS -an`。

- [ ] **Step 1: 写实现（追加到 motion-post.ts）**

```ts
import ffmpeg from 'fluent-ffmpeg'
import fs from 'fs'

const FONT_CANDIDATES = ['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf', '/System/Library/Fonts/PingFang.ttc']
function findFont(): string | null {
  for (const f of FONT_CANDIDATES) { if (fs.existsSync(f)) return f }
  return null
}
function escDrawtext(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/%/g, '\\%')
}
function zoompanExpr(motion: MotionType, frames: number): string {
  const base = `scale=${OUTPUT_W * 2}:${OUTPUT_H * 2}:force_original_aspect_ratio=increase,crop=${OUTPUT_W * 2}:${OUTPUT_H * 2}`
  let z: string, x = "iw/2-(iw/zoom/2)", y = "ih/2-(ih/zoom/2)"
  if (motion === 'zoom_in') z = "'min(zoom+0.0010,1.5)'"
  else if (motion === 'zoom_out') z = "'if(eq(on,0),1.5,max(1.0,zoom-0.0010))'"
  else { z = "1.15"; x = "'iw/2-(iw/zoom/2)+on*1.2'" }
  return `${base},zoompan=z=${z}:x=${x}:y=${y}:d=${frames}:s=${OUTPUT_W}x${OUTPUT_H}:fps=${FPS}`
}

export async function renderSegment(args: {
  imagePath: string; duration: number; motion: MotionType; text?: string | null; outPath: string
}): Promise<void> {
  const frames = Math.round(args.duration * FPS)
  const filters = [zoompanExpr(args.motion, frames)]
  const clean = (args.text || '').replace(/^.+?[:：]\s*/, '').replace(/[（(].+?[)）]/g, '').trim()
  const font = findFont()
  if (clean) {
    const fontPart = font ? `fontfile='${font}':` : ''
    filters.push(
      `drawtext=${fontPart}text='${escDrawtext(clean)}':fontsize=48:fontcolor=white:borderw=3:bordercolor=black:x=(w-tw)/2:y=h-260:alpha='if(lt(t,0.5),t*2,1)'`
    )
  }
  await new Promise<void>((resolve, reject) => {
    ffmpeg(args.imagePath)
      .inputOptions(['-loop', '1', '-t', String(args.duration)])
      .videoFilter(filters.join(','))
      .outputOptions(['-c:v', 'libx264', '-preset', 'fast', '-crf', '23', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-an'])
      .output(args.outPath)
      .on('end', () => resolve())
      .on('error', (err) => reject(err))
      .run()
  })
}
```

- [ ] **Step 2: 手动冒烟验证（无自动断言，属 FFmpeg I/O）**

Run（准备一张任意图片 `data/static/composed/<某图>` 后）:
```bash
cd backend && npx tsx -e "import('./src/services/motion-post.ts').then(async m => { await m.renderSegment({ imagePath: process.argv[1], duration: 3, motion: 'zoom_in', text: '测试字幕', outPath: './seg-test.mp4' }); console.log('done') })" "<绝对图片路径>"
```
Expected: 生成 `backend/seg-test.mp4`，`ffprobe seg-test.mp4` 显示时长≈3s、1080×1920、无音轨。验证后删除 `seg-test.mp4`。

- [ ] **Step 3: typecheck + 提交**

```bash
cd backend && npm run typecheck
git add backend/src/services/motion-post.ts
git commit -m "feat(motion-post): 单图 Ken Burns 运镜片段渲染"
```

---

## Task 3: xfade 拼接 + BGM 混音 + 编排 exportMotionPost

**Files:**
- Modify: `backend/src/services/motion-post.ts`

**Interfaces:**
- Consumes: Task 1 全部纯函数、Task 2 `renderSegment`；DB `schema.storyboards`/`schema.assets`/`schema.episodes`；`utils/response.ts` 的 `now`；`utils/task-logger.ts`。
- Produces:
  - `export function listBgm(): string[]` —— 返回 `data/static/bgm/` 下音频文件相对 URL（`static/bgm/xxx.mp3`）数组；目录不存在返回 `[]`。
  - `export async function exportMotionPost(episodeId: number, options: { bgmUrl?: string | null }): Promise<number>` —— 立即在 `assets` 插入一行 `type='motion_post'`、`category='processing'`，返回该 asset id；后台异步渲染，完成时更新该行 `url` + `category='completed'`，失败置 `category='failed'` + `description=错误信息`。

**说明：**
- 取 storyboards：`episodeId` 过滤、按 `storyboardNumber` 排序、`composedImage` 非空者参与；无可用图则 throw `'No storyboards have composed_image yet'`。
- 每段：`computeSegmentDuration({ duration: sb.duration, text: sb.dialogue || sb.description })` + `pickMotion(sb.shotType, i)` → `renderSegment` 到临时目录 `static/temp/`。
- 拼接：≥2 段用 `filter_complex` 串 xfade（offset 用 `computeXfadeOffsets`，transition=`TRANSITION`）；仅 1 段则直接用该段。产出无声视频。
- BGM：`options.bgmUrl` 存在且文件存在时，混入：`-stream_loop -1 -i bgm`（循环）、`-shortest`（对齐视频，长则截断）、`afade=t=out:st=<总时长-2>:d=2` 结尾淡出。总时长 = `sum(durations) - (段数-1)*TRANSITION`。无 BGM 则输出保持无声。
- 输出目录 `static/motion_posts/`，文件名 `${uuid()}.mp4`；写 `assets.url = static/motion_posts/xxx.mp4`。
- 清理临时片段与列表文件。
- 全程 `logTaskStart/Progress/Success/Error`，标签 `'MotionPostTask'`。

- [ ] **Step 1: 写实现（追加到 motion-post.ts）**

```ts
import path from 'path'
import { fileURLToPath } from 'url'
import { v4 as uuid } from 'uuid'
import { db, schema } from '../db/index.js'
import { eq } from 'drizzle-orm'
import { now } from '../utils/response.js'
import { logTaskStart, logTaskProgress, logTaskSuccess, logTaskError } from '../utils/task-logger.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const STORAGE_ROOT = process.env.STORAGE_PATH || path.resolve(__dirname, '../../../data/static')
const DATA_ROOT = path.resolve(__dirname, '../../../data')
function toAbsPath(rel: string): string {
  if (path.isAbsolute(rel)) return rel
  if (rel.startsWith('static/')) return path.join(DATA_ROOT, rel)
  return path.join(STORAGE_ROOT, rel)
}

export function listBgm(): string[] {
  const dir = path.join(STORAGE_ROOT, 'bgm')
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter(f => /\.(mp3|wav|m4a|aac)$/i.test(f))
    .map(f => `static/bgm/${f}`)
}

async function concatWithXfade(segPaths: string[], durations: number[], outPath: string): Promise<void> {
  if (segPaths.length === 1) { fs.copyFileSync(segPaths[0], outPath); return }
  const offsets = computeXfadeOffsets(durations, TRANSITION)
  const cmd = ffmpeg()
  segPaths.forEach(p => cmd.input(p))
  const parts: string[] = []
  let prev = '0:v'
  for (let i = 1; i < segPaths.length; i++) {
    const out = i === segPaths.length - 1 ? 'vout' : `v${i}`
    parts.push(`[${prev}][${i}:v]xfade=transition=fade:duration=${TRANSITION}:offset=${offsets[i - 1]}[${out}]`)
    prev = out
  }
  await new Promise<void>((resolve, reject) => {
    cmd.complexFilter(parts.join(';'), 'vout')
      .outputOptions(['-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-pix_fmt', 'yuv420p', '-r', String(FPS)])
      .output(outPath).on('end', () => resolve()).on('error', reject).run()
  })
}

async function muxBgm(videoPath: string, bgmAbs: string, totalDur: number, outPath: string): Promise<void> {
  const fadeStart = Math.max(0, totalDur - 2)
  await new Promise<void>((resolve, reject) => {
    ffmpeg(videoPath)
      .input(bgmAbs).inputOptions(['-stream_loop', '-1'])
      .complexFilter([`[1:a]afade=t=out:st=${fadeStart}:d=2[a]`], undefined as any)
      .outputOptions(['-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-shortest', '-movflags', '+faststart'])
      .output(outPath).on('end', () => resolve()).on('error', reject).run()
  })
}

export async function exportMotionPost(episodeId: number, options: { bgmUrl?: string | null }): Promise<number> {
  const [ep] = db.select().from(schema.episodes).where(eq(schema.episodes.id, episodeId)).all()
  if (!ep) throw new Error('Episode not found')
  const sbs = db.select().from(schema.storyboards)
    .where(eq(schema.storyboards.episodeId, episodeId))
    .orderBy(schema.storyboards.storyboardNumber).all()
    .filter(s => !!s.composedImage)
  if (sbs.length === 0) throw new Error('No storyboards have composed_image yet')

  const ts = now()
  const ins = db.insert(schema.assets).values({
    dramaId: ep.dramaId, episodeId, type: 'motion_post', category: 'processing',
    name: `图文动画 - 第${ep.episodeNumber ?? episodeId}集`, createdAt: ts, updatedAt: ts,
  }).run()
  const assetId = Number(ins.lastInsertRowid)

  ;(async () => {
    const tmpDir = path.join(STORAGE_ROOT, 'temp'); fs.mkdirSync(tmpDir, { recursive: true })
    const outDir = path.join(STORAGE_ROOT, 'motion_posts'); fs.mkdirSync(outDir, { recursive: true })
    const segPaths: string[] = []
    try {
      logTaskStart('MotionPostTask', 'export', { episodeId, assetId, clips: sbs.length })
      const durations: number[] = []
      for (let i = 0; i < sbs.length; i++) {
        const sb = sbs[i]
        const d = computeSegmentDuration({ duration: sb.duration, text: sb.dialogue || sb.description })
        const seg = path.join(tmpDir, `${uuid()}.mp4`)
        await renderSegment({ imagePath: toAbsPath(sb.composedImage!), duration: d, motion: pickMotion(sb.shotType, i), text: sb.dialogue || sb.description, outPath: seg })
        segPaths.push(seg); durations.push(d)
        logTaskProgress('MotionPostTask', 'segment', { assetId, index: i + 1, total: sbs.length })
      }
      const totalDur = durations.reduce((a, b) => a + b, 0) - (durations.length - 1) * TRANSITION
      const silent = path.join(tmpDir, `${uuid()}.mp4`)
      await concatWithXfade(segPaths, durations, silent)

      const outFile = `${uuid()}.mp4`
      const outAbs = path.join(outDir, outFile)
      const bgmAbs = options.bgmUrl ? toAbsPath(options.bgmUrl) : null
      if (bgmAbs && fs.existsSync(bgmAbs)) await muxBgm(silent, bgmAbs, totalDur, outAbs)
      else fs.copyFileSync(silent, outAbs)

      const rel = `static/motion_posts/${outFile}`
      db.update(schema.assets).set({ url: rel, category: 'completed', updatedAt: now() }).where(eq(schema.assets.id, assetId)).run()
      logTaskSuccess('MotionPostTask', 'export', { episodeId, assetId, output: rel })
      try { fs.unlinkSync(silent) } catch {}
      for (const s of segPaths) { try { fs.unlinkSync(s) } catch {} }
    } catch (err: any) {
      db.update(schema.assets).set({ category: 'failed', description: err.message, updatedAt: now() }).where(eq(schema.assets.id, assetId)).run()
      logTaskError('MotionPostTask', 'export', { episodeId, assetId, error: err.message })
      for (const s of segPaths) { try { fs.unlinkSync(s) } catch {} }
    }
  })()

  return assetId
}
```

（备注：`schema.assets` 若无 `episodeNumber` 等字段访问，请以 `schema.ts` 实际列为准；`ep.episodeNumber` 若不存在则退回 `episodeId`。实现时先 Read `schema.ts` 的 `episodes`/`assets` 定义确认列名。）

- [ ] **Step 2: typecheck**

Run: `cd backend && npm run typecheck`
Expected: 无类型错误。若报 `assets` 列不存在，按实际列名修正插入/更新字段。

- [ ] **Step 3: 提交**

```bash
git add backend/src/services/motion-post.ts
git commit -m "feat(motion-post): xfade 拼接 + BGM 混音 + 导出编排"
```

---

## Task 4: 路由（导出 / 状态 / 曲库）+ 挂载

**Files:**
- Create: `backend/src/routes/motionPost.ts`
- Modify: `backend/src/index.ts`

**Interfaces:**
- Consumes: `exportMotionPost`、`listBgm`（Task 3）；`success`/`badRequest`（`utils/response.ts`）；`toSnakeCase`（`utils/transform.ts`）。
- Produces（HTTP，snake_case）:
  - `POST /api/v1/motion-post/episodes/:id/export` body `{ bgm_url?: string }` → `{ asset_id, status: 'processing' }`
  - `GET  /api/v1/motion-post/episodes/:id/status` → 该集最新 `type='motion_post'` asset 的 `toSnakeCase`（无则 `null`）
  - `GET  /api/v1/motion-post/bgm` → `{ items: string[] }`

- [ ] **Step 1: 写路由**

```ts
// backend/src/routes/motionPost.ts
import { Hono } from 'hono'
import { and, eq } from 'drizzle-orm'
import { db, schema } from '../db/index.js'
import { success, badRequest } from '../utils/response.js'
import { toSnakeCase } from '../utils/transform.js'
import { exportMotionPost, listBgm } from '../services/motion-post.js'
import { logTaskStart, logTaskSuccess, logTaskError } from '../utils/task-logger.js'

const app = new Hono()

app.get('/bgm', (c) => success(c, { items: listBgm() }))

app.post('/episodes/:id/export', async (c) => {
  const episodeId = Number(c.req.param('id'))
  const body = await c.req.json().catch(() => ({}))
  try {
    logTaskStart('MotionPostAPI', 'export', { episodeId })
    const assetId = await exportMotionPost(episodeId, { bgmUrl: body?.bgm_url ?? null })
    logTaskSuccess('MotionPostAPI', 'export', { episodeId, assetId })
    return success(c, { asset_id: assetId, status: 'processing' })
  } catch (err: any) {
    logTaskError('MotionPostAPI', 'export', { episodeId, error: err.message })
    return badRequest(c, err.message)
  }
})

app.get('/episodes/:id/status', (c) => {
  const episodeId = Number(c.req.param('id'))
  const rows = db.select().from(schema.assets)
    .where(and(eq(schema.assets.episodeId, episodeId), eq(schema.assets.type, 'motion_post')))
    .all()
  const latest = rows[rows.length - 1]
  return success(c, latest ? toSnakeCase(latest) : null)
})

export default app
```

- [ ] **Step 2: 挂载到 index.ts**

在 import 区加：
```ts
import motionPost from './routes/motionPost.js'   // 图文动画导出（纯 FFmpeg）
```
在 `api.route('/merge', merge)` 附近加：
```ts
api.route('/motion-post', motionPost)     // → /api/v1/motion-post/*
```

- [ ] **Step 3: typecheck + 启动冒烟**

Run:
```bash
cd backend && npm run typecheck && npm run dev
```
另开终端：`curl http://localhost:5679/api/v1/motion-post/bgm`
Expected: `{"code":200,"data":{"items":[...]},"message":...}`（曲库为空则 `items: []`）。停掉 dev。

- [ ] **Step 4: 提交**

```bash
git add backend/src/routes/motionPost.ts backend/src/index.ts
git commit -m "feat(motion-post): 导出/状态/曲库路由并挂载"
```

---

## Task 5: 前端 API + 工作台按钮 + 轮询

**Files:**
- Modify: `frontend/app/composables/useApi.ts`
- Modify: `frontend/app/pages/drama/[id]/episode/[episodeNumber].vue`

**Interfaces:**
- Consumes: Task 4 的三个端点。
- Produces: `motionPostAPI`：
  - `bgm()` → `GET /motion-post/bgm`
  - `export(epId, bgmUrl)` → `POST /motion-post/episodes/:id/export`（body `{ bgm_url }`）
  - `status(epId)` → `GET /motion-post/episodes/:id/status`

- [ ] **Step 1: 加 API 封装（useApi.ts，紧邻 mergeAPI）**

```ts
export const motionPostAPI = {
  bgm: () => api.get<{ items: string[] }>('/motion-post/bgm'),
  export: (epId: number, bgmUrl?: string | null) =>
    api.post(`/motion-post/episodes/${epId}/export`, { bgm_url: bgmUrl ?? null }),
  status: (epId: number) => api.get(`/motion-post/episodes/${epId}/status`),
}
```

- [ ] **Step 2: 工作台加入口（`[episodeNumber].vue`）**

在「合成视频 / 拼接」区域附近，参照现有 `composeAPI`/`mergeAPI` 的按钮与轮询写法，新增：
- 一个 BGM `<BaseSelect>`（onMounted 时 `motionPostAPI.bgm()` 填充 options，允许「无 BGM」空选项）。
- 一个「导出图文动画」按钮：点击 `motionPostAPI.export(episodeId, selectedBgm)`，然后 `setInterval` 每 3s 调 `motionPostAPI.status(episodeId)`，`category==='completed'` 时停止轮询并显示 `data.url` 的可下载/预览链接；`category==='failed'` 时提示 `data.description`。

（此步遵循该文件既有的 loading/轮询/toast 模式，不引入新模式。实现者需先在文件内检索 `mergeAPI`/`composeAPI.status` 用法对齐样式。）

```ts
// 轮询骨架示意（放入 <script setup>）
const motionBgm = ref<string | null>(null)
const motionBgmOptions = ref<{ label: string; value: string | null }[]>([{ label: '无 BGM', value: null }])
const motionStatus = ref<string>('')
const motionUrl = ref<string>('')
let motionTimer: any = null

async function loadBgm() {
  const r = await motionPostAPI.bgm()
  motionBgmOptions.value = [{ label: '无 BGM', value: null }, ...r.items.map((u) => ({ label: u.split('/').pop() || u, value: u }))]
}
async function exportMotionPost() {
  motionStatus.value = 'processing'; motionUrl.value = ''
  await motionPostAPI.export(episodeId, motionBgm.value)
  motionTimer = setInterval(async () => {
    const s: any = await motionPostAPI.status(episodeId)
    if (!s) return
    motionStatus.value = s.category
    if (s.category === 'completed') { motionUrl.value = s.url; clearInterval(motionTimer) }
    if (s.category === 'failed') { clearInterval(motionTimer) }
  }, 3000)
}
onBeforeUnmount(() => { if (motionTimer) clearInterval(motionTimer) })
```

- [ ] **Step 3: 构建校验**

Run: `cd frontend && npm run build`
Expected: 构建成功，无类型/编译错误。

- [ ] **Step 4: 提交**

```bash
git add frontend/app/composables/useApi.ts "frontend/app/pages/drama/[id]/episode/[episodeNumber].vue"
git commit -m "feat(motion-post): 前端导出图文动画入口 + BGM 选择 + 轮询"
```

---

## Task 6: 端到端手动验证

**Files:** 无（验收）。

- [ ] **Step 1: 准备素材** —— 放 1~2 个 mp3 到 `data/static/bgm/`；选一个已完成图片生成（storyboards 有 `composed_image`）的剧集。

- [ ] **Step 2: 启动** —— `cd backend && npm run dev`；`cd frontend && npm run dev`；浏览器开 `http://localhost:3013`。

- [ ] **Step 3: 操作** —— 进入该剧集工作台，选一条 BGM，点「导出图文动画」，观察状态从 processing → completed。

- [ ] **Step 4: 验收产物** —— 打开 `data/static/motion_posts/<file>.mp4`：
  - 分辨率 1080×1920、时长 ≈ 各段自适应时长之和 − 转场重叠；
  - 每段图有明显缓慢运镜、段间有 0.5s 淡入淡出转场；
  - 底部字幕正确、淡入；
  - BGM 全程有声、结尾淡出；无 BGM 时为静音。

- [ ] **Step 5: 失败路径** —— 对一个没有任何 `composed_image` 的剧集点导出，确认返回 `badRequest`（前端提示「No storyboards have composed_image yet」）。

---

## Self-Review

- **Spec coverage：** 竖版 1080×1920（Task 1 常量 + Task 2 输出）✓；时长自适应（Task 1 `computeSegmentDuration`）✓；全自动运镜按 shot_type（Task 1 `pickMotion` + Task 2 zoompan）✓；xfade fade 0.5s（Task 1 offset + Task 3 concat）✓；预置曲库（Task 3 `listBgm` + Task 4 `/bgm`）✓；BGM 循环/截断/淡出（Task 3 `muxBgm`）✓；异步+轮询复用现有模式（Task 3/4/5）✓；产物入 assets 表（Task 3）✓；现有视频线零改动（仅新增文件 + index.ts 两行 + useApi 追加）✓。
- **Placeholder scan：** 各代码步含完整可运行代码；FFmpeg I/O 步用手动 ffprobe 验证替代自动断言（已注明原因）；前端 Step 2 给出轮询骨架并指明对齐既有模式（该文件 4312 行，不宜整段复制，已明确检索锚点）。
- **Type consistency：** `MotionType`、`computeXfadeOffsets`、`renderSegment`、`exportMotionPost`、`listBgm`、`motionPostAPI` 名称在 Task 1→5 间一致；`assets` 列名以实现时 Read `schema.ts` 为准（Task 3 已标注核对点）。
- **待实现者确认的外部事实（2 处，已在任务内标注）：** ① `backend` 是否已装 vitest（Task 1 Step 2）；② `schema.assets` 与 `episodes` 的确切列名（Task 3 Step 1 备注）。二者均不改变计划结构。
