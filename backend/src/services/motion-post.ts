// backend/src/services/motion-post.ts
import ffmpeg from 'fluent-ffmpeg'
import fs from 'fs'
import path from 'path'
import { execSync } from 'child_process'

// FFmpeg shared build requires fontconfig dir to locate fonts.conf
const ffmpegBinDir = (() => {
  try {
    const result = execSync('which ffmpeg 2>/dev/null || where ffmpeg 2>nul', { encoding: 'utf8' }).trim().split(/\r?\n/)[0]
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
