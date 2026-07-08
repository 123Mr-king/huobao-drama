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
