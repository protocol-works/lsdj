/** Pure client-side WAV framing, decoding, concatenation, and crossfaded bar
 * splicing for Loom ply inpainting, Bridge Seam context assembly, and Live
 * MRT3 Print capture. */

export type DecodedStereoWav = {
  sampleRate: number
  /** Interleaved stereo float32 `[L0, R0, L1, R1, ...]`. */
  interleaved: Float32Array
  frames: number
}

/** Encode interleaved stereo float32 PCM (`[L0, R0, ...]`) as an IEEE-float WAV. */
export function encodeFloat32StereoWav(
  interleaved: Float32Array,
  sampleRate = 48_000,
): ArrayBuffer {
  const pcmBytes = interleaved.byteLength
  const buffer = new ArrayBuffer(44 + pcmBytes)
  const view = new DataView(buffer)
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i))
  }
  const channels = 2
  const blockAlign = channels * 4
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + pcmBytes, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 3, true) // WAVE_FORMAT_IEEE_FLOAT
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 32, true)
  ascii(36, 'data')
  view.setUint32(40, pcmBytes, true)
  new Uint8Array(buffer, 44).set(
    new Uint8Array(interleaved.buffer, interleaved.byteOffset, pcmBytes),
  )
  return buffer
}

/** Encode interleaved stereo float32 PCM as a 16-bit signed PCM WAV (used for
 * Stable Audio 3 `init_audio`, which requires 44.1 kHz 16-bit PCM WAV). */
export function encodePcm16StereoWav(
  interleaved: Float32Array,
  sampleRate = 44_100,
): ArrayBuffer {
  const samples = interleaved.length
  const pcmBytes = samples * 2
  const buffer = new ArrayBuffer(44 + pcmBytes)
  const view = new DataView(buffer)
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i))
  }
  const channels = 2
  const blockAlign = channels * 2
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + pcmBytes, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, channels, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * blockAlign, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, pcmBytes, true)
  for (let i = 0; i < samples; i++) {
    const clamped = Math.max(-1, Math.min(1, interleaved[i]))
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true)
  }
  return buffer
}

/** Decode a 16-bit PCM or 32-bit IEEE-float WAV (mono or stereo) into
 * interleaved stereo float32. */
export function decodeWavToStereoF32(wav: ArrayBuffer): DecodedStereoWav {
  const view = new DataView(wav)
  const tag = (at: number) => String.fromCharCode(...new Uint8Array(wav, at, 4))
  if (wav.byteLength < 44 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') {
    throw new Error('Invalid WAV header')
  }
  let audioFormat = 1
  let channels = 2
  let sampleRate = 48_000
  let bitsPerSample = 16
  let dataOffset = -1
  let dataBytes = 0

  for (let at = 12; at + 8 <= wav.byteLength; ) {
    const id = tag(at)
    const size = view.getUint32(at + 4, true)
    if (id === 'fmt ' && size >= 16) {
      audioFormat = view.getUint16(at + 8, true)
      channels = view.getUint16(at + 10, true)
      sampleRate = view.getUint32(at + 12, true)
      bitsPerSample = view.getUint16(at + 22, true)
    } else if (id === 'data') {
      dataOffset = at + 8
      dataBytes = Math.min(size, wav.byteLength - dataOffset)
      break
    }
    at += 8 + size + (size % 2)
  }
  if (dataOffset < 0 || channels < 1) {
    throw new Error('Missing WAV data chunk')
  }
  const bytesPerSample = bitsPerSample / 8
  const frameStride = channels * bytesPerSample
  const frames = Math.floor(dataBytes / frameStride)
  const out = new Float32Array(frames * 2)

  for (let f = 0; f < frames; f++) {
    const base = dataOffset + f * frameStride
    const readSample = (ch: number) => {
      const off = base + ch * bytesPerSample
      if (audioFormat === 3 && bitsPerSample === 32) {
        return view.getFloat32(off, true)
      }
      if (bitsPerSample === 16) {
        return view.getInt16(off, true) / 32768
      }
      if (bitsPerSample === 24) {
        const b0 = view.getUint8(off)
        const b1 = view.getUint8(off + 1)
        const b2 = view.getInt8(off + 2)
        return ((b2 << 16) | (b1 << 8) | b0) / 8388608
      }
      return 0
    }
    const l = readSample(0)
    const r = channels > 1 ? readSample(1) : l
    out[f * 2] = l
    out[f * 2 + 1] = r
  }
  return { sampleRate, interleaved: out, frames }
}

/** Splice `patchWav` into `[startSeconds..endSeconds]` of `originalWav` with a
 * ~10 ms linear crossfade at both boundaries, returning an IEEE-float stereo WAV. */
export function spliceWavRange(
  originalWav: ArrayBuffer,
  patchWav: ArrayBuffer,
  startSeconds: number,
  endSeconds: number,
): ArrayBuffer {
  const orig = decodeWavToStereoF32(originalWav)
  const patch = decodeWavToStereoF32(patchWav)
  const sr = orig.sampleRate
  const startFrame = Math.max(0, Math.min(orig.frames, Math.round(startSeconds * sr)))
  const endFrame = Math.max(startFrame, Math.min(orig.frames, Math.round(endSeconds * sr)))
  const spanFrames = endFrame - startFrame
  const out = new Float32Array(orig.interleaved)
  const fadeFrames = Math.min(Math.round(sr * 0.01), Math.floor(spanFrames / 4))

  for (let i = 0; i < spanFrames; i++) {
    const dstIdx = (startFrame + i) * 2
    const srcFrame = Math.min(patch.frames - 1, i)
    const pL = srcFrame >= 0 ? patch.interleaved[srcFrame * 2] : 0
    const pR = srcFrame >= 0 ? patch.interleaved[srcFrame * 2 + 1] : 0
    let alpha = 1
    if (fadeFrames > 0 && i < fadeFrames) {
      alpha = i / fadeFrames
    } else if (fadeFrames > 0 && i >= spanFrames - fadeFrames) {
      alpha = (spanFrames - 1 - i) / fadeFrames
    }
    out[dstIdx] = out[dstIdx] * (1 - alpha) + pL * alpha
    out[dstIdx + 1] = out[dstIdx + 1] * (1 - alpha) + pR * alpha
  }
  return encodeFloat32StereoWav(out, sr)
}

/** Concatenate two WAVs into one 16-bit PCM stereo WAV (at `firstWav`'s sample rate). */
export function concatPcm16Wavs(firstWav: ArrayBuffer, secondWav: ArrayBuffer): ArrayBuffer {
  const a = decodeWavToStereoF32(firstWav)
  const b = decodeWavToStereoF32(secondWav)
  const combined = new Float32Array(a.interleaved.length + b.interleaved.length)
  combined.set(a.interleaved, 0)
  combined.set(b.interleaved, a.interleaved.length)
  return encodePcm16StereoWav(combined, a.sampleRate)
}

/** Slice `[startSeconds..endSeconds]` of a WAV into an IEEE-float stereo WAV. */
export function sliceWavSeconds(
  wav: ArrayBuffer,
  startSeconds: number,
  endSeconds?: number,
): ArrayBuffer {
  const decoded = decodeWavToStereoF32(wav)
  const startFrame = Math.max(
    0,
    Math.min(decoded.frames, Math.round(startSeconds * decoded.sampleRate)),
  )
  const endFrame =
    endSeconds === undefined
      ? decoded.frames
      : Math.max(
          startFrame,
          Math.min(decoded.frames, Math.round(endSeconds * decoded.sampleRate)),
        )
  return encodeFloat32StereoWav(
    decoded.interleaved.subarray(startFrame * 2, endFrame * 2),
    decoded.sampleRate,
  )
}
