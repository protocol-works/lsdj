import { describe, expect, it } from 'vitest'

import {
  concatPcm16Wavs,
  decodeWavToStereoF32,
  encodeFloat32StereoWav,
  sliceWavSeconds,
  spliceWavRange,
} from './wavOps'

describe('wavOps', () => {
  it('round-trips IEEE-float stereo WAV and slices exact seconds', () => {
    const sr = 1000
    const pcm = new Float32Array(sr * 2 * 2) // 2 seconds stereo
    for (let f = 0; f < sr * 2; f++) {
      pcm[f * 2] = f < sr ? 0.25 : 0.75
      pcm[f * 2 + 1] = f < sr ? -0.25 : -0.75
    }
    const wav = encodeFloat32StereoWav(pcm, sr)
    const decoded = decodeWavToStereoF32(wav)
    expect(decoded.sampleRate).toBe(sr)
    expect(decoded.frames).toBe(2000)

    const tail = decodeWavToStereoF32(sliceWavSeconds(wav, 1.0, 2.0))
    expect(tail.frames).toBe(1000)
    expect(tail.interleaved[0]).toBeCloseTo(0.75, 5)
    expect(tail.interleaved[1]).toBeCloseTo(-0.75, 5)
  })

  it('splices an inpainted bar patch with boundary crossfades while preserving outside regions', () => {
    const sr = 1000
    const orig = new Float32Array(3000 * 2).fill(0.2) // 3s of 0.2
    const patch = new Float32Array(1000 * 2).fill(0.8) // 1s patch of 0.8
    const spliced = decodeWavToStereoF32(
      spliceWavRange(
        encodeFloat32StereoWav(orig, sr),
        encodeFloat32StereoWav(patch, sr),
        1.0,
        2.0,
      ),
    )
    expect(spliced.frames).toBe(3000)
    // Outside [1s..2s] stays untouched at 0.2
    expect(spliced.interleaved[500 * 2]).toBeCloseTo(0.2, 5)
    expect(spliced.interleaved[2500 * 2]).toBeCloseTo(0.2, 5)
    // Mid-patch reaches 0.8
    expect(spliced.interleaved[1500 * 2]).toBeCloseTo(0.8, 5)
    // Crossfade midpoint (~5 ms into splice) sits strictly between 0.2 and 0.8
    const edgeVal = spliced.interleaved[1005 * 2]
    expect(edgeVal).toBeGreaterThan(0.2)
    expect(edgeVal).toBeLessThan(0.8)
  })

  it('concatenates two WAVs into a 16-bit PCM stereo WAV for SA3 Bridge Seam context', () => {
    const sr = 1000
    const a = encodeFloat32StereoWav(new Float32Array(500 * 2).fill(0.5), sr)
    const b = encodeFloat32StereoWav(new Float32Array(500 * 2).fill(-0.5), sr)
    const joined = decodeWavToStereoF32(concatPcm16Wavs(a, b))
    expect(joined.frames).toBe(1000)
    expect(joined.interleaved[0]).toBeCloseTo(0.5, 2)
    expect(joined.interleaved[750 * 2]).toBeCloseTo(-0.5, 2)
  })
})
