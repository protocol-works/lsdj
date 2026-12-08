/**
 * Shell-side loom files, ply WAV storage, submix clips, node cue, and MLX stem
 * separation client helpers (architecture §4 + Multi-Ply DJ Loom).
 */
import { getApiBaseUrl, invoke } from '../audio/nativeEngine'
import type { PlyLoadSpec, StemBusId } from '../audio/types'
import type { LoomPly, PlyRole } from './loomState'

/** One loom as the shell lists it (`LoomSummary`, camelCase over IPC). */
export type LoomSummary = { id: string; name: string; updatedAt: number; nodes: number }

export type StemModelPresetId = 'htdemucs' | 'htdemucs_ft' | 'htdemucs_6s' | 'mel_roformer'

export const STEM_PRESETS: { id: StemModelPresetId; labelKey: string }[] = [
  { id: 'htdemucs', labelKey: 'loom.stems.models.htdemucs' },
  { id: 'htdemucs_ft', labelKey: 'loom.stems.models.htdemucs_ft' },
  { id: 'htdemucs_6s', labelKey: 'loom.stems.models.htdemucs_6s' },
  { id: 'mel_roformer', labelKey: 'loom.stems.models.mel_roformer' },
]

/** Every loom, newest first. */
export function listLooms(): Promise<LoomSummary[]> {
  return invoke<LoomSummary[]>('list_looms')
}

/** One loom's stored document, unvalidated. */
export function readLoom(id: string): Promise<unknown> {
  return invoke<unknown>('read_loom', { id })
}

/** Create or replace a loom. The shell validates the id and name, caps the size
 * at 2 MiB, stamps `name` (and `updatedAt` when absent), and writes atomically. */
export function saveLoom(id: string, name: string, loom: unknown): Promise<LoomSummary> {
  return invoke<LoomSummary>('save_loom', { id, name, loom })
}

/** Move a loom to the OS Trash; the songs it names stay. */
export function deleteLoom(id: string): Promise<void> {
  return invoke('delete_loom', { id })
}

/** Cue `start..end` seconds (`end` omitted = to the end) of a library song in
 * the phones, looping; `audition_stop` stops it. Never touches the master. */
export function auditionSongClip(name: string, start: number, end?: number): Promise<void> {
  return invoke('audition_song_clip', { name, startSeconds: start, endSeconds: end ?? null })
}

/** Cue `start..end` seconds of a multi-ply stack (or single soloed ply) in the phones. */
export function auditionPlyStack(
  plies: PlyLoadSpec[],
  start: number,
  end?: number,
): Promise<void> {
  return invoke('audition_ply_stack', {
    plies,
    startSeconds: start,
    endSeconds: end ?? null,
  })
}

/** Persist a separated stem or A2A layer WAV into `generated_songs/plies/`
 * over binary IPC (`[u32 LE stem-hint len][stem-hint utf-8][WAV bytes]`),
 * returning its plain scoped filename. */
export function saveLoomPly(stemHint: string, wav: ArrayBuffer | Uint8Array): Promise<string> {
  const hintBytes = new TextEncoder().encode(stemHint)
  const wavBytes = wav instanceof Uint8Array ? wav : new Uint8Array(wav)
  const frame = new Uint8Array(4 + hintBytes.byteLength + wavBytes.byteLength)
  new DataView(frame.buffer).setUint32(0, hintBytes.byteLength, true)
  frame.set(hintBytes, 4)
  frame.set(wavBytes, 4 + hintBytes.byteLength)
  return invoke<string>('save_loom_ply', frame)
}

/** Read one ply WAV from `generated_songs/plies/` as raw bytes. */
export function readLoomPly(name: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>('read_loom_ply', { name })
}

/** Move a ply WAV in `generated_songs/plies/` to the OS Trash. */
export function deleteLoomPly(name: string): Promise<void> {
  return invoke('delete_loom_ply', { name })
}

/** Render `startSeconds..endSeconds` of an audible multi-ply submix to a
 * 16-bit stereo WAV (`48_000` default for MRT3 / stem separation, `44_100` for SA3). */
export function loomSubmixClip(
  plies: PlyLoadSpec[],
  startSeconds: number,
  endSeconds?: number,
  sampleRate: 44100 | 48000 = 48000,
): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>('loom_submix_clip', {
    plies,
    startSeconds,
    endSeconds: endSeconds ?? null,
    sampleRate,
  })
}

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

type SeparateApiResponse = {
  model: string
  sampleRate: number
  stems: { name: string; bus: StemBusId; wavBase64: string }[]
}

/** Separate `wavBytes` via `/api/stems/separate?model=<preset>`, persist each
 * stem into `generated_songs/plies/`, and return ready-to-attach `LoomPly[]`. */
export async function separateClipToStems(
  wavBytes: ArrayBuffer,
  nodeId: string,
  titleHint: string,
  model: StemModelPresetId = 'htdemucs',
): Promise<LoomPly[]> {
  const apiBase = await getApiBaseUrl()
  const response = await fetch(
    `${apiBase}/api/stems/separate?model=${encodeURIComponent(model)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: wavBytes,
    },
  )
  if (!response.ok) {
    let detail = `${response.status}`
    try {
      const err = (await response.json()) as { detail?: string }
      if (err.detail) detail = err.detail
    } catch {
      // keep status string
    }
    throw new Error(detail)
  }
  const payload = (await response.json()) as SeparateApiResponse
  const plies: LoomPly[] = []
  for (let i = 0; i < payload.stems.length; i++) {
    const stem = payload.stems[i]
    const bytes = decodeBase64(stem.wavBase64)
    const file = await saveLoomPly(`${titleHint}-${stem.name}`, bytes)
    plies.push({
      id: `${nodeId}:stem:${stem.name}:${i}`,
      kind: 'ply',
      file,
      label: stem.name,
      role: stem.name as PlyRole,
      bus: stem.bus,
      gain: 1,
      muted: false,
      sourceModel: model,
    })
  }
  return plies
}
