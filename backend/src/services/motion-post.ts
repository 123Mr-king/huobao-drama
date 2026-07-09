// backend/src/services/motion-post.ts
import ffmpeg from 'fluent-ffmpeg'
import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'
import { fileURLToPath } from 'url'
import { v4 as uuid } from 'uuid'
import { db, schema } from '../db/index.js'
import { eq } from 'drizzle-orm'
import { now } from '../utils/response.js'
import { logTaskStart, logTaskProgress, logTaskSuccess, logTaskError } from '../utils/task-logger.js'

// FFmpeg shared build requires fontconfig dir to locate fonts.conf
const ffmpegBinDir = (() => {
  try {
    const result = execSync('which ffmpeg 2>/dev/null', { encoding: 'utf8' }).trim().split(/\r?\n/)[0]
    if (result) return path.dirname(result)
  } catch { /* ignore */ }
  return null
})()
if (ffmpegBinDir && !process.env.FONTCONFIG_PATH) {
  process.env.FONTCONFIG_PATH = ffmpegBinDir
}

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
    const fontPart = font ? `fontfile='${font.replace(/:/g, '\\:')}':` : ''
    filters.push(
      `drawtext=${fontPart}text='${escDrawtext(clean)}':fontsize=48:fontcolor=white:borderw=3:bordercolor=black:x=(w-tw)/2:y=h-260:alpha='if(lt(t,0.5),t*2,1)'`
    )
  }
  await new Promise<void>((resolve, reject) => {
    ffmpeg(args.imagePath)
      .inputOptions(['-loop', '1'])
      .videoFilter(filters.join(','))
      .outputOptions(['-c:v', 'libx264', '-preset', 'fast', '-crf', '23', '-pix_fmt', 'yuv420p', '-r', String(FPS), '-an', '-t', String(args.duration)])
      .output(args.outPath)
      .on('end', () => resolve())
      .on('error', (err) => reject(err))
      .run()
  })
}

// ---------------------------------------------------------------------------
// orchestration: xfade concat + BGM mux + export
// ---------------------------------------------------------------------------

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
      .complexFilter([`[1:a]afade=t=out:st=${fadeStart}:d=2[a]`])
      // concat & single-segment paths already produce H.264 (libx264), so -c:v copy is safe;
      // if that ever changes, this mux must re-encode instead.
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
    let silent: string | null = null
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
      silent = path.join(tmpDir, `${uuid()}.mp4`)
      await concatWithXfade(segPaths, durations, silent)

      const outFile = `${uuid()}.mp4`
      const outAbs = path.join(outDir, outFile)
      const bgmAbs = options.bgmUrl ? toAbsPath(options.bgmUrl) : null
      if (bgmAbs && fs.existsSync(bgmAbs)) await muxBgm(silent, bgmAbs, totalDur, outAbs)
      else fs.copyFileSync(silent, outAbs)

      const rel = `static/motion_posts/${outFile}`
      db.update(schema.assets).set({ url: rel, category: 'completed', updatedAt: now() }).where(eq(schema.assets.id, assetId)).run()
      logTaskSuccess('MotionPostTask', 'export', { episodeId, assetId, output: rel })
      if (silent) { try { fs.unlinkSync(silent) } catch {} }
      for (const s of segPaths) { try { fs.unlinkSync(s) } catch {} }
    } catch (err: any) {
      db.update(schema.assets).set({ category: 'failed', description: err.message, updatedAt: now() }).where(eq(schema.assets.id, assetId)).run()
      logTaskError('MotionPostTask', 'export', { episodeId, assetId, error: err.message })
      if (silent) { try { fs.unlinkSync(silent) } catch {} }
      for (const s of segPaths) { try { fs.unlinkSync(s) } catch {} }
    }
  })()

  return assetId
}
