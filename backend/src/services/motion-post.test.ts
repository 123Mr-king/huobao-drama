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
