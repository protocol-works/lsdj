/** Pure loom state (plan §5 + Multi-Ply DJ Loom): the loom graph — a forest of
 * nodes across parallel deck-assignable timelines, each node holding a single
 * song or an expandable ply stack of separated stems and A2A layers, optional
 * weighted morphing prompts, and non-destructive chop/slice grids — plus the
 * two decks' runtime threading through it. Every gesture, render result and
 * shuttle move funnels through `loomReducer`. Deck runtime is never persisted. */

import type {
  DeckId,
  PlyLoadSpec,
  SliceScheduleDto,
  StemBusId,
  TrackSource,
} from '../audio/types'
import type { LoraChoice } from '../models/useLoras'
import {
  barSeconds,
  barStartSeconds,
  crossTimelineRateRatio,
  MIN_BARS,
  nodeStartSeconds,
  TAIL_BARS,
} from './timing'

export const MAX_PLIES = 8

export type PlyRole =
  | 'mix'
  | 'drums'
  | 'bass'
  | 'other'
  | 'vocals'
  | 'guitar'
  | 'piano'
  | 'instrumental'

export type LoomEngine = 'sa3' | 'mrt3'

/** One weighted text or audio-reference prompt chip (`endWeight` enables
 * Bar 1 → Bar N linear morphing on MRT3 weaves). */
export type PromptChip = {
  id: string
  kind: 'text' | 'audio'
  text: string
  audioSource?: {
    kind: 'song' | 'ply'
    name: string
    startSeconds?: number
    endSeconds?: number
  }
  weight: number
  endWeight?: number
}

/** One stem or A2A layer ply stacked inside a `LoomNode`. */
export type LoomPly = {
  id: string
  kind: 'song' | 'ply'
  file: string
  label: string
  role: PlyRole
  bus: StemBusId | null
  gain: number
  muted: boolean
  solo?: boolean
  /** Cross-timeline tempo scaling ratio (`targetBpm / foldedSourceBpm`). */
  rateRatio?: number
  /** Sibling ply takes from `↻ Replace Ply` or single-ply inpaint. */
  takeGroup?: string | null
  /** Separation or A2A engine that produced this ply. */
  sourceModel?: string
}

/** One step in a non-destructive chop/slice grid (`sourceStartBar: null` = rest/gate). */
export type LoomSliceStep = {
  sourceStartBar: number | null
  lenBars: number
}

/** Non-destructive chop/slice schedule over a node or a single targeted ply. */
export type NodeSliceSchedule = {
  gridBars: 0.25 | 0.5 | 1
  targetPlyId: string | null
  steps: LoomSliceStep[]
}

/** Named horizontal timeline lane on the Loom canvas. */
export type LoomTimeline = {
  id: string
  name: string
  bpm: number
}

export type LoomNode = {
  id: string
  parentId: string | null
  /** Optional explicit timeline lane id; children inherit their parent's lane. */
  timelineId?: string
  /** Effective prompt, stored unstamped (the render stamps `, {bpm} BPM`). */
  prompt: string
  /** Nominal body length in bars (excludes the kept tail). */
  bars: number
  /** The root's tempo, copied down. */
  bpm: number
  seed: number
  loras: LoraChoice[]
  sa3: { cfg?: number; apg?: number; negativePrompt?: string }
  /** Songs-library filename once rendered (primary / full-mix backing file). */
  file: string | null
  /** The clip's measured length once rendered; clamps every derived end. */
  durationSeconds: number | null
  /** Kept parent tail at the clip start (0 on a root); bar 0 sits after it. */
  tailSeconds: number
  /** Trim, in nominal bars from bar 0 (0 ≤ in < out ≤ bars). */
  in: number
  out: number
  /** Siblings woven together as takes. */
  takeGroup: string | null
  status: 'rendering' | 'ready' | 'failed' | 'missing'
  error?: string
  /** A render-ahead child. */
  auto: boolean
  /** Camelot key from the registry, when known. */
  key?: string
  createdAt: number
  /** Stacked stem / A2A plies once separated into stems or layered. */
  plies?: LoomPly[]
  /** Whether the node's Ply Stack accordion is expanded on the canvas. */
  expanded?: boolean
  /** Active stem-separation preset id while stem separation is running (transient). */
  separatingStems?: string | null
  /** Generation engine (`sa3` default, or `mrt3` continuation / A2A). */
  engine?: LoomEngine
  /** Weighted text + audio prompt stack (collapses to `prompt` when single text). */
  prompts?: PromptChip[]
  /** Whether MRT3 morphs `weight` → `endWeight` across Bar 1 → Bar N. */
  morphPrompts?: boolean
  /** Optional non-destructive chop/slice grid over the node or one ply. */
  slices?: NodeSliceSchedule
}

export type Loom = {
  version: 1
  id: string
  name: string
  nodes: LoomNode[]
  timelines?: LoomTimeline[]
  createdAt: number
  updatedAt: number
}

export type DeckRuntime = {
  nodeId: string | null
  queue: string[]
  history: string[]
  auto: boolean
  loopBars: 4 | 8 | 16 | null
  loopStartBar: number | null
  /** `fromBar` is in the node's nominal bars from bar 0 (like `in`/`out`);
   * negative reaches into the kept tail — the join is `in − TAIL_BARS`. The
   * audible start is `barStartSeconds(node, fromBar)`, which floors at 0. */
  cue: { nodeId: string; fromBar: number } | null
}

export type LoomState = { loom: Loom; decks: Record<DeckId, DeckRuntime>; selected: string | null }

export type LoomAction =
  | { type: 'loom_loaded'; loom: Loom }
  | { type: 'loom_new'; id: string; now: number; name?: string }
  | { type: 'rename'; name: string }
  | { type: 'add_timeline'; id: string; name: string; bpm: number }
  | { type: 'rename_timeline'; id: string; name: string }
  | { type: 'set_timeline_bpm'; id: string; bpm: number }
  | { type: 'remove_timeline'; id: string }
  | {
      type: 'add_song'
      id: string
      parentId: string | null
      timelineId?: string
      file: string
      title: string
      bpm: number
      durationSeconds: number
      prompt: string | null
      now: number
    }
  | {
      type: 'weave'
      parentId: string | null
      timelineId?: string
      prompt: string
      prompts?: PromptChip[]
      morphPrompts?: boolean
      engine?: LoomEngine
      takes: number
      bars: number
      bpm: number
      loras: LoraChoice[]
      sa3: LoomNode['sa3']
      seeds: number[]
      ids: string[]
      takeGroup: string
      auto: boolean
      now: number
    }
  | { type: 'rendered'; id: string; file: string; durationSeconds: number; plies?: LoomPly[] }
  | { type: 'render_failed'; id: string; error: string }
  | { type: 'retry'; id: string }
  | { type: 'key_known'; file: string; key: string }
  | { type: 'file_missing'; file: string }
  | { type: 'trim'; id: string; in: number; out: number }
  | { type: 'keep'; id: string }
  | { type: 'discard'; id: string }
  | { type: 'tie'; deck: DeckId; id: string; front?: boolean }
  | { type: 'untie'; deck: DeckId; id: string }
  | { type: 'landed'; deck: DeckId; id: string }
  | { type: 'set_auto'; deck: DeckId; on: boolean }
  | { type: 'set_loop'; deck: DeckId; bars: 4 | 8 | 16 | null; startBar: number | null }
  | { type: 'cue'; deck: DeckId; id: string | null; fromBar: number | null }
  | { type: 'select'; id: string | null }
  | { type: 'toggle_expand'; id: string; expanded?: boolean }
  | { type: 'separate_stems_start'; id: string; model: string }
  | { type: 'separate_stems_done'; id: string; plies: LoomPly[] }
  | { type: 'separate_stems_failed'; id: string }
  | {
      type: 'set_ply_mix'
      id: string
      plyId: string
      gain?: number
      muted?: boolean
      solo?: boolean
    }
  | { type: 'add_ply'; id: string; ply: LoomPly }
  | { type: 'replace_ply'; id: string; targetPlyId: string; newPly: LoomPly; takeGroup: string }
  | { type: 'activate_ply_take'; id: string; plyId: string }
  | { type: 'remove_ply'; id: string; plyId: string }
  | { type: 'fork_node'; id: string; newId: string; now: number; promptSuffix?: string }
  | {
      type: 'drop_ply_on_node'
      sourceNodeId: string
      plyId: string
      targetNodeId: string
      newPlyId: string
    }
  | { type: 'split_node'; id: string; atBar: number; secondId: string; now: number }
  | { type: 'set_slices'; id: string; slices: NodeSliceSchedule | null }
  | {
      type: 'inpaint_done'
      id: string
      file?: string
      durationSeconds?: number
      plies?: LoomPly[]
    }

const DECK_IDS: DeckId[] = ['a', 'b']

const emptyDeck = (): DeckRuntime => ({
  nodeId: null,
  queue: [],
  history: [],
  auto: false,
  loopBars: null,
  loopStartBar: null,
  cue: null,
})

export const emptyLoom = (id: string, now: number, name = ''): Loom => ({
  version: 1,
  id,
  name,
  nodes: [],
  createdAt: now,
  updatedAt: now,
})

/** A loom with both decks idle — the reducer's starting point. */
export const initialLoomState = (loom: Loom): LoomState => ({
  loom,
  decks: { a: emptyDeck(), b: emptyDeck() },
  selected: null,
})

// ---- selectors & ply helpers ----

export const nodeById = (nodes: LoomNode[], id: string | null) =>
  nodes.find((n) => n.id === id) ?? null

/** Children in weave order. */
export const kids = (nodes: LoomNode[], id: string) => nodes.filter((n) => n.parentId === id)

/** Root → node, inclusive; empty when the id is gone. */
export function pathTo(nodes: LoomNode[], id: string): LoomNode[] {
  const path: LoomNode[] = []
  for (let n = nodeById(nodes, id); n; n = nodeById(nodes, n.parentId)) path.unshift(n)
  return path
}

export const rootOf = (nodes: LoomNode[], id: string) => pathTo(nodes, id)[0] ?? null

/** The other members of a node's take group. */
export function takeSiblings(nodes: LoomNode[], id: string): LoomNode[] {
  const group = nodeById(nodes, id)?.takeGroup
  return group ? nodes.filter((n) => n.takeGroup === group && n.id !== id) : []
}

/** A deck is on the node or has it queued. */
export const isOnAir = (state: LoomState, id: string) =>
  DECK_IDS.some((d) => state.decks[d].nodeId === id || state.decks[d].queue.includes(id))

export function busForRole(role: PlyRole): StemBusId | null {
  switch (role) {
    case 'drums':
      return 'drums'
    case 'bass':
      return 'bass'
    case 'vocals':
      return 'vocals'
    case 'other':
    case 'guitar':
    case 'piano':
    case 'instrumental':
      return 'other'
    case 'mix':
      return null
  }
}

/** Always returns at least 1 ply when `node` has a backing file or `node.plies`. */
export function effectivePlies(node: LoomNode): LoomPly[] {
  if (node.plies && node.plies.length > 0) return node.plies
  if (!node.file) return []
  return [
    {
      id: `${node.id}:mix`,
      kind: 'song',
      file: node.file,
      label: node.prompt,
      role: 'mix',
      bus: null,
      gain: 1,
      muted: false,
    },
  ]
}

/** Whether `node` has any renderable audio (a primary song `file` or `plies`). */
export const nodeHasAudio = (node: LoomNode): boolean =>
  Boolean(node.file || (node.plies && node.plies.length > 0))

/** Whether `node` requires the multi-ply / slice stack loader instead of plain 1-file `song`. */
export const hasMultiPlyOrSlices = (node: LoomNode): boolean =>
  Boolean((node.plies && node.plies.length > 0) || (node.slices && node.slices.steps.length > 0))

/** Resolve solo/mute across a node's ply stack (`solo` on any ply mutes non-soloed plies). */
export function resolvedPlies(node: LoomNode): (LoomPly & { effectiveMuted: boolean })[] {
  const plies = effectivePlies(node)
  const anySolo = plies.some((p) => p.solo)
  return plies.map((ply) => ({
    ...ply,
    effectiveMuted: ply.muted || (anySolo && !ply.solo),
  }))
}

/** Build IPC `PlyLoadSpec[]` for a node's ply stack. */
export function toPlyLoadSpecs(node: LoomNode): PlyLoadSpec[] {
  return resolvedPlies(node)
    .slice(0, MAX_PLIES)
    .map((ply) => ({
      source: ply.kind === 'ply' ? { kind: 'ply', name: ply.file } : { kind: 'song', name: ply.file },
      bus: ply.bus,
      gain: ply.gain,
      muted: ply.effectiveMuted,
      rateRatio: ply.rateRatio,
    }))
}

/** Convert a node's bar-domain `NodeSliceSchedule` into IPC seconds-domain `SliceScheduleDto`. */
export function toSliceScheduleDto(node: LoomNode): SliceScheduleDto | null {
  const sched = node.slices
  if (!sched || sched.steps.length === 0) return null
  const plies = effectivePlies(node)
  const targetIdx =
    sched.targetPlyId !== null ? plies.findIndex((p) => p.id === sched.targetPlyId) : -1
  const targetPly = sched.targetPlyId !== null ? (targetIdx >= 0 ? targetIdx : null) : null
  const bSec = barSeconds(node.bpm)
  return {
    targetPly,
    windowStartSeconds: nodeStartSeconds(node),
    steps: sched.steps.map((step) => ({
      sourceStartSeconds:
        step.sourceStartBar !== null ? barStartSeconds(node, step.sourceStartBar) : null,
      lenSeconds: step.lenBars * bSec,
    })),
  }
}

/** Build the `TrackSource` for loading or queueing `node` onto a deck. Plain
 * unsplit/unsliced nodes keep `{ kind: 'song', name }` for zero-overhead v1 parity. */
export function nodeTrackSource(node: LoomNode, preserveTransport = false): TrackSource | null {
  if (hasMultiPlyOrSlices(node)) {
    const plies = toPlyLoadSpecs(node)
    if (plies.length === 0) return null
    return {
      kind: 'stack',
      plies,
      preserveTransport,
      slices: toSliceScheduleDto(node),
    }
  }
  return node.file ? { kind: 'song', name: node.file } : null
}

/** Explicit timelines plus any implicit root lanes so every root belongs to a named lane. */
export function effectiveTimelines(
  loom: Loom,
  fallbackName: (index: number) => string = (i) => `Timeline ${i + 1}`,
): LoomTimeline[] {
  const explicit = loom.timelines ?? []
  const byId = new Map(explicit.map((tl) => [tl.id, tl]))
  const out = [...explicit]
  let idx = out.length
  for (const node of loom.nodes) {
    if (node.parentId !== null) continue
    const tlId = node.timelineId ?? `tl:${node.id}`
    if (!byId.has(tlId)) {
      const synthesized: LoomTimeline = { id: tlId, name: fallbackName(idx++), bpm: node.bpm }
      byId.set(tlId, synthesized)
      out.push(synthesized)
    }
  }
  return out
}

// ---- reducer ----

const withNodes = (state: LoomState, nodes: LoomNode[]): LoomState => ({
  ...state,
  loom: { ...state.loom, nodes },
})

function patchNodes(
  state: LoomState,
  match: (n: LoomNode) => boolean,
  patch: (n: LoomNode) => Partial<LoomNode>,
): LoomState {
  let changed = false
  const nodes = state.loom.nodes.map((n) => {
    if (!match(n)) return n
    changed = true
    return { ...n, ...patch(n) }
  })
  return changed ? withNodes(state, nodes) : state
}

const withDeck = (state: LoomState, deck: DeckId, patch: Partial<DeckRuntime>): LoomState => ({
  ...state,
  decks: { ...state.decks, [deck]: { ...state.decks[deck], ...patch } },
})

function removeNodes(state: LoomState, ids: string[]): LoomState {
  const gone = new Set(ids)
  const decks = { ...state.decks }
  for (const d of DECK_IDS) {
    if (decks[d].cue && gone.has(decks[d].cue.nodeId)) decks[d] = { ...decks[d], cue: null }
  }
  return {
    ...withNodes(state, state.loom.nodes.filter((n) => !gone.has(n.id))),
    decks,
    selected: state.selected && gone.has(state.selected) ? null : state.selected,
  }
}

const removable = (state: LoomState, id: string) =>
  !isOnAir(state, id) && kids(state.loom.nodes, id).length === 0

function weave(state: LoomState, a: Extract<LoomAction, { type: 'weave' }>): LoomState {
  const parent = a.parentId === null ? null : nodeById(state.loom.nodes, a.parentId)
  if (a.parentId !== null && !parent) return state
  const timeline =
    a.parentId === null && a.timelineId
      ? state.loom.timelines?.find((tl) => tl.id === a.timelineId)
      : undefined
  const timelineId = parent ? parent.timelineId : a.timelineId
  const bpm = parent ? parent.bpm : (timeline?.bpm ?? a.bpm)
  const takes = a.ids.slice(0, a.takes).map((id, i): LoomNode => {
    const node: LoomNode = {
      id,
      parentId: a.parentId,
      prompt: a.prompt,
      bars: a.bars,
      bpm,
      seed: a.seeds[i] ?? 0,
      loras: a.loras,
      sa3: a.sa3,
      file: null,
      durationSeconds: null,
      tailSeconds: 0,
      in: 0,
      out: a.bars,
      takeGroup: a.takes > 1 ? a.takeGroup : null,
      status: 'rendering',
      auto: a.auto,
      createdAt: a.now,
    }
    if (timelineId) node.timelineId = timelineId
    if (a.engine && a.engine !== 'sa3') node.engine = a.engine
    if (a.prompts && a.prompts.length > 0) node.prompts = a.prompts
    if (a.morphPrompts) node.morphPrompts = true
    return node
  })
  return withNodes(state, [...state.loom.nodes, ...takes])
}

function trim(node: LoomNode, inBar: number, outBar: number): Pick<LoomNode, 'in' | 'out'> {
  const minBody = Math.min(MIN_BARS, node.bars)
  const nextIn = Math.round(inBar)
  const nextOut = Math.round(outBar)
  if (nextIn !== node.in) {
    const out = Math.min(Math.max(nextOut, minBody), node.bars)
    return { in: Math.min(Math.max(nextIn, 0), out - minBody), out }
  }
  const start = Math.min(Math.max(nextIn, 0), node.bars - minBody)
  return { in: start, out: Math.min(Math.max(nextOut, start + minBody), node.bars) }
}

function tie(state: LoomState, deck: DeckId, id: string, front: boolean): LoomState {
  const { queue, nodeId } = state.decks[deck]
  const path = pathTo(state.loom.nodes, id).map((n) => n.id)
  if (path.length === 0) return state
  if (front) return withDeck(state, deck, { queue: [id, ...queue.filter((q) => q !== id)] })
  if (queue.includes(id)) return state
  const from = path.indexOf(queue.at(-1) ?? nodeId ?? '')
  const added = from >= 0 ? path.slice(from + 1).filter((q) => !queue.includes(q)) : [id]
  return added.length ? withDeck(state, deck, { queue: [...queue, ...added] }) : state
}

const clampGain = (gain: number) =>
  Number.isFinite(gain) ? Math.min(1.5, Math.max(0, gain)) : 1

export function loomReducer(state: LoomState, action: LoomAction): LoomState {
  switch (action.type) {
    case 'loom_loaded':
      return initialLoomState(action.loom)
    case 'loom_new':
      return initialLoomState(emptyLoom(action.id, action.now, action.name))
    case 'rename': {
      const name = action.name.trim()
      return name ? { ...state, loom: { ...state.loom, name } } : state
    }
    case 'add_timeline': {
      const name = action.name.trim()
      if (!name || !Number.isFinite(action.bpm) || action.bpm <= 0) return state
      const current = state.loom.timelines ?? effectiveTimelines(state.loom)
      if (current.some((tl) => tl.id === action.id)) return state
      const nodes = state.loom.timelines
        ? state.loom.nodes
        : state.loom.nodes.map((n) =>
            n.parentId === null && !n.timelineId ? { ...n, timelineId: `tl:${n.id}` } : n,
          )
      return {
        ...state,
        loom: {
          ...state.loom,
          nodes,
          timelines: [...current, { id: action.id, name, bpm: action.bpm }],
        },
      }
    }
    case 'rename_timeline': {
      const name = action.name.trim()
      if (!name) return state
      const base = state.loom.timelines ?? effectiveTimelines(state.loom)
      if (!base.some((tl) => tl.id === action.id)) return state
      return {
        ...state,
        loom: {
          ...state.loom,
          timelines: base.map((tl) => (tl.id === action.id ? { ...tl, name } : tl)),
        },
      }
    }
    case 'set_timeline_bpm': {
      if (!Number.isFinite(action.bpm) || action.bpm < 40 || action.bpm > 300) return state
      const base = state.loom.timelines ?? effectiveTimelines(state.loom)
      if (!base.some((tl) => tl.id === action.id)) return state
      return {
        ...state,
        loom: {
          ...state.loom,
          timelines: base.map((tl) => (tl.id === action.id ? { ...tl, bpm: action.bpm } : tl)),
        },
      }
    }
    case 'remove_timeline': {
      if (!state.loom.timelines) return state
      const hasNodes = state.loom.nodes.some(
        (n) => (n.timelineId ?? (n.parentId === null ? `tl:${n.id}` : undefined)) === action.id,
      )
      if (hasNodes) return state
      const next = state.loom.timelines.filter((tl) => tl.id !== action.id)
      return {
        ...state,
        loom: { ...state.loom, timelines: next.length > 0 ? next : undefined },
      }
    }
    case 'add_song': {
      const parent = action.parentId === null ? null : nodeById(state.loom.nodes, action.parentId)
      if (action.parentId !== null && !parent) return state
      const bars = Math.max(MIN_BARS, Math.floor(action.durationSeconds / barSeconds(action.bpm)))
      const node: LoomNode = {
        id: action.id,
        parentId: action.parentId,
        prompt: action.prompt ?? action.title,
        bars,
        bpm: action.bpm,
        seed: 0,
        loras: [],
        sa3: {},
        file: action.file,
        durationSeconds: action.durationSeconds,
        tailSeconds: 0,
        in: 0,
        out: bars,
        takeGroup: null,
        status: 'ready',
        auto: false,
        createdAt: action.now,
      }
      const tlId = parent ? parent.timelineId : action.timelineId
      if (tlId) node.timelineId = tlId
      return withNodes(state, [...state.loom.nodes, node])
    }
    case 'weave':
      return weave(state, action)
    case 'rendered':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        (n) => ({
          file: action.file,
          durationSeconds: action.durationSeconds,
          status: 'ready',
          error: undefined,
          ...(action.plies ? { plies: action.plies } : {}),
          tailSeconds:
            n.parentId === null
              ? 0
              : Math.max(0, action.durationSeconds - n.bars * barSeconds(n.bpm)),
        }),
      )
    case 'render_failed':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        () => ({ status: 'failed', error: action.error }),
      )
    case 'retry':
      return patchNodes(
        state,
        (n) => n.id === action.id && n.status === 'failed',
        () => ({ status: 'rendering', error: undefined }),
      )
    case 'key_known':
      return patchNodes(
        state,
        (n) => n.file === action.file && n.key !== action.key,
        () => ({ key: action.key }),
      )
    case 'file_missing':
      return patchNodes(
        state,
        (n) => n.file === action.file && n.status !== 'missing',
        () => ({ status: 'missing' }),
      )
    case 'trim': {
      if (!Number.isFinite(action.in) || !Number.isFinite(action.out)) return state
      const target = nodeById(state.loom.nodes, action.id)
      const movesOut = target !== null && Math.round(action.out) !== target.out
      if (movesOut && kids(state.loom.nodes, action.id).length > 0) return state
      return patchNodes(
        state,
        (n) => n.id === action.id,
        (n) => trim(n, action.in, action.out),
      )
    }
    case 'keep': {
      const group = nodeById(state.loom.nodes, action.id)?.takeGroup
      if (!group) return state
      const others = takeSiblings(state.loom.nodes, action.id)
      const gone = others.filter((n) => removable(state, n.id)).map((n) => n.id)
      return patchNodes(
        removeNodes(state, gone),
        (n) => n.takeGroup === group,
        () => ({ takeGroup: null }),
      )
    }
    case 'discard':
      if (!nodeById(state.loom.nodes, action.id) || !removable(state, action.id)) return state
      return removeNodes(state, [action.id])
    case 'tie':
      return tie(state, action.deck, action.id, action.front === true)
    case 'untie':
      return withDeck(state, action.deck, {
        queue: state.decks[action.deck].queue.filter((q) => q !== action.id),
      })
    case 'landed': {
      const deck = state.decks[action.deck]
      return withDeck(state, action.deck, {
        history: deck.nodeId ? [...deck.history, deck.nodeId] : deck.history,
        nodeId: action.id,
        queue: deck.queue[0] === action.id ? deck.queue.slice(1) : deck.queue,
        loopBars: null,
        loopStartBar: null,
      })
    }
    case 'set_auto':
      return withDeck(state, action.deck, { auto: action.on })
    case 'set_loop':
      return withDeck(state, action.deck, { loopBars: action.bars, loopStartBar: action.startBar })
    case 'cue': {
      const node = nodeById(state.loom.nodes, action.id)
      if (action.id !== null && !node) return state
      const cue = node ? { nodeId: node.id, fromBar: action.fromBar ?? node.in - TAIL_BARS } : null
      const decks = { ...state.decks }
      for (const d of DECK_IDS) decks[d] = { ...decks[d], cue: d === action.deck ? cue : null }
      return { ...state, decks }
    }
    case 'select':
      return { ...state, selected: action.id }
    case 'toggle_expand':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        (n) => ({ expanded: action.expanded ?? !n.expanded }),
      )
    case 'separate_stems_start':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        () => ({ separatingStems: action.model, expanded: true }),
      )
    case 'separate_stems_done':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        () => ({
          plies: action.plies.slice(0, MAX_PLIES),
          separatingStems: undefined,
          expanded: true,
        }),
      )
    case 'separate_stems_failed':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        () => ({ separatingStems: undefined }),
      )
    case 'set_ply_mix':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        (n) => {
          const plies = effectivePlies(n).map((ply) =>
            ply.id === action.plyId
              ? {
                  ...ply,
                  gain: action.gain !== undefined ? clampGain(action.gain) : ply.gain,
                  muted: action.muted !== undefined ? action.muted : ply.muted,
                  solo: action.solo !== undefined ? action.solo : ply.solo,
                }
              : ply,
          )
          return { plies }
        },
      )
    case 'add_ply':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        (n) => {
          const existing = effectivePlies(n)
          if (existing.length >= MAX_PLIES) return {}
          return { plies: [...existing, action.ply], expanded: true }
        },
      )
    case 'replace_ply':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        (n) => {
          const existing = effectivePlies(n)
          const idx = existing.findIndex((p) => p.id === action.targetPlyId)
          if (idx < 0) return {}
          const target = existing[idx]
          const group = target.takeGroup ?? action.takeGroup
          const parked: LoomPly = { ...target, muted: true, solo: false, takeGroup: group }
          const replacement: LoomPly = {
            ...action.newPly,
            gain: target.gain,
            muted: false,
            takeGroup: group,
          }
          const next = [...existing]
          next.splice(idx, 1, parked)
          if (next.length < MAX_PLIES) next.splice(idx + 1, 0, replacement)
          else next[idx] = replacement
          return { plies: next, expanded: true }
        },
      )
    case 'activate_ply_take':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        (n) => {
          const existing = effectivePlies(n)
          const chosen = existing.find((p) => p.id === action.plyId)
          if (!chosen?.takeGroup) return {}
          return {
            plies: existing.map((p) =>
              p.takeGroup === chosen.takeGroup
                ? { ...p, muted: p.id !== chosen.id, solo: false }
                : p,
            ),
          }
        },
      )
    case 'remove_ply':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        (n) => {
          const existing = effectivePlies(n)
          if (existing.length <= 1) return {}
          return { plies: existing.filter((p) => p.id !== action.plyId) }
        },
      )
    case 'fork_node': {
      const source = nodeById(state.loom.nodes, action.id)
      if (!source) return state
      const clone: LoomNode = {
        ...source,
        id: action.newId,
        prompt: action.promptSuffix ? `${source.prompt} ${action.promptSuffix}` : source.prompt,
        takeGroup: null,
        auto: false,
        createdAt: action.now,
        plies: source.plies?.map((ply, i) => ({
          ...ply,
          id: `${action.newId}:ply:${i}`,
        })),
        slices: source.slices
          ? {
              ...source.slices,
              targetPlyId:
                source.slices.targetPlyId && source.plies
                  ? (() => {
                      const idx = source.plies.findIndex((p) => p.id === source.slices?.targetPlyId)
                      return idx >= 0 ? `${action.newId}:ply:${idx}` : null
                    })()
                  : null,
              steps: source.slices.steps.map((s) => ({ ...s })),
            }
          : undefined,
      }
      return {
        ...withNodes(state, [...state.loom.nodes, clone]),
        selected: action.newId,
      }
    }
    case 'drop_ply_on_node': {
      const srcNode = nodeById(state.loom.nodes, action.sourceNodeId)
      const dstNode = nodeById(state.loom.nodes, action.targetNodeId)
      if (!srcNode || !dstNode) return state
      const srcPly = effectivePlies(srcNode).find((p) => p.id === action.plyId)
      if (!srcPly) return state
      const existing = effectivePlies(dstNode)
      if (existing.length >= MAX_PLIES) return state
      const ratio = (srcPly.rateRatio ?? 1) * crossTimelineRateRatio(srcNode.bpm, dstNode.bpm)
      const dropped: LoomPly = {
        ...srcPly,
        id: action.newPlyId,
        muted: false,
        solo: false,
        takeGroup: null,
        rateRatio: Math.abs(ratio - 1) > 1e-3 ? ratio : undefined,
      }
      return patchNodes(
        state,
        (n) => n.id === dstNode.id,
        () => ({ plies: [...existing, dropped], expanded: true }),
      )
    }
    case 'split_node': {
      const target = nodeById(state.loom.nodes, action.id)
      if (!target || target.status !== 'ready') return state
      const splitBar = Math.round(action.atBar)
      if (splitBar <= target.in || splitBar >= target.out) return state
      if (state.loom.nodes.some((n) => n.id === action.secondId)) return state
      const firstHalf: LoomNode = {
        ...target,
        out: splitBar,
        slices: undefined,
      }
      const secondHalf: LoomNode = {
        ...target,
        id: action.secondId,
        parentId: target.id,
        in: splitBar,
        out: target.out,
        takeGroup: null,
        auto: false,
        createdAt: action.now,
        plies: target.plies?.map((ply, i) => ({ ...ply, id: `${action.secondId}:ply:${i}` })),
        slices: undefined,
      }
      // Insert `secondHalf` immediately after `firstHalf` so every re-parented
      // child still appears strictly after its parent in `loom.nodes`.
      const nextNodes: LoomNode[] = []
      for (const n of state.loom.nodes) {
        if (n.id === target.id) {
          nextNodes.push(firstHalf, secondHalf)
        } else if (n.parentId === target.id) {
          nextNodes.push({ ...n, parentId: action.secondId })
        } else {
          nextNodes.push(n)
        }
      }
      return {
        ...withNodes(state, nextNodes),
        selected: action.secondId,
      }
    }
    case 'set_slices':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        () => ({ slices: action.slices ?? undefined }),
      )
    case 'inpaint_done':
      return patchNodes(
        state,
        (n) => n.id === action.id,
        () => ({
          ...(action.file !== undefined ? { file: action.file } : {}),
          ...(action.durationSeconds !== undefined ? { durationSeconds: action.durationSeconds } : {}),
          ...(action.plies !== undefined ? { plies: action.plies } : {}),
          status: 'ready',
          error: undefined,
          separatingStems: undefined,
        }),
      )
  }
}

/** The loom as saved: transient runtime (`separatingStems`) stripped, `updatedAt` bumped to `now`. */
export const persistable = (state: LoomState, now: number): Loom => ({
  ...state.loom,
  nodes: state.loom.nodes.map((n) => {
    if (n.separatingStems === undefined) return n
    const rest = { ...n }
    delete rest.separatingStems
    return rest
  }),
  updatedAt: now,
})

// ---- parse (a `read_loom` payload is untrusted JSON) ----

const STATUSES = ['queued', 'rendering', 'ready', 'failed', 'missing']
const ROLES: PlyRole[] = [
  'mix',
  'drums',
  'bass',
  'other',
  'vocals',
  'guitar',
  'piano',
  'instrumental',
]
const BUSES: StemBusId[] = ['drums', 'bass', 'other', 'vocals']

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const optional = <T>(v: unknown, is: (v: unknown) => v is T): v is T | undefined =>
  v === undefined || is(v)

function parsePly(v: unknown): LoomPly | null {
  if (!isRecord(v)) return null
  const { id, kind, file, label, role, bus, gain, muted, solo, rateRatio, takeGroup, sourceModel } = v
  if (!isStr(id) || id === '' || (kind !== 'song' && kind !== 'ply')) return null
  if (!isStr(file) || file === '' || !isStr(label)) return null
  if (!isStr(role) || !ROLES.includes(role as PlyRole)) return null
  if (!(bus === null || (isStr(bus) && BUSES.includes(bus as StemBusId)))) return null
  if (!isNum(gain) || gain < 0 || gain > 1.5 || typeof muted !== 'boolean') return null
  if (!optional(solo, (x): x is boolean => typeof x === 'boolean')) return null
  if (!optional(rateRatio, isNum) || (rateRatio !== undefined && (rateRatio <= 0 || rateRatio > 4))) return null
  if (!(takeGroup === undefined || takeGroup === null || isStr(takeGroup))) return null
  if (!optional(sourceModel, isStr)) return null
  const out: LoomPly = {
    id,
    kind,
    file,
    label,
    role: role as PlyRole,
    bus: bus as StemBusId | null,
    gain,
    muted,
  }
  if (solo !== undefined) out.solo = solo
  if (rateRatio !== undefined) out.rateRatio = rateRatio
  if (takeGroup !== undefined) out.takeGroup = takeGroup
  if (sourceModel !== undefined) out.sourceModel = sourceModel
  return out
}

function parsePromptChip(v: unknown): PromptChip | null {
  if (!isRecord(v)) return null
  const { id, kind, text, audioSource, weight, endWeight } = v
  if (!isStr(id) || (kind !== 'text' && kind !== 'audio') || !isStr(text)) return null
  if (!isNum(weight) || weight < 0 || !optional(endWeight, isNum)) return null
  const chip: PromptChip = { id, kind, text, weight }
  if (endWeight !== undefined) chip.endWeight = endWeight
  if (audioSource !== undefined) {
    if (
      !isRecord(audioSource) ||
      (audioSource.kind !== 'song' && audioSource.kind !== 'ply') ||
      !isStr(audioSource.name) ||
      !optional(audioSource.startSeconds, isNum) ||
      !optional(audioSource.endSeconds, isNum)
    ) {
      return null
    }
    chip.audioSource = {
      kind: audioSource.kind,
      name: audioSource.name,
      ...(audioSource.startSeconds !== undefined ? { startSeconds: audioSource.startSeconds } : {}),
      ...(audioSource.endSeconds !== undefined ? { endSeconds: audioSource.endSeconds } : {}),
    }
  }
  return chip
}

function parseSlices(v: unknown): NodeSliceSchedule | null {
  if (!isRecord(v)) return null
  const { gridBars, targetPlyId, steps } = v
  if (gridBars !== 0.25 && gridBars !== 0.5 && gridBars !== 1) return null
  if (!(targetPlyId === null || isStr(targetPlyId)) || !Array.isArray(steps)) return null
  const parsedSteps: LoomSliceStep[] = []
  for (const s of steps) {
    if (!isRecord(s) || !isNum(s.lenBars) || s.lenBars <= 0) return null
    if (!(s.sourceStartBar === null || isNum(s.sourceStartBar))) return null
    parsedSteps.push({ sourceStartBar: s.sourceStartBar, lenBars: s.lenBars })
  }
  return { gridBars, targetPlyId, steps: parsedSteps }
}

function parseNode(v: unknown, seen: Set<string>): LoomNode | null {
  if (!isRecord(v)) return null
  const { id, parentId, prompt, bars, bpm, seed, loras, sa3, file, durationSeconds } = v
  const { tailSeconds, takeGroup, status, error, auto, key, createdAt } = v
  const inBar = v.in
  const outBar = v.out
  if (!isStr(id) || id === '' || seen.has(id)) return null
  if (parentId !== null && !(isStr(parentId) && seen.has(parentId))) return null
  if (!isStr(prompt) || !isNum(bars) || !isNum(bpm) || bpm <= 0 || !isNum(seed)) return null
  if (!Array.isArray(loras) || !loras.every((l) => isRecord(l) && isStr(l.name) && isNum(l.strength))) return null
  if (!isRecord(sa3) || !optional(sa3.cfg, isNum) || !optional(sa3.apg, isNum)) return null
  if (!optional(sa3.negativePrompt, isStr)) return null
  if (!(file === null || isStr(file)) || !(durationSeconds === null || isNum(durationSeconds))) return null
  if (!isNum(tailSeconds) || tailSeconds < 0) return null
  if (!isNum(inBar) || !isNum(outBar) || inBar < 0 || inBar >= outBar || outBar > bars) return null
  if (!(takeGroup === null || isStr(takeGroup)) || !isStr(status) || !STATUSES.includes(status)) return null
  if (!optional(error, isStr) || typeof auto !== 'boolean' || !optional(key, isStr) || !isNum(createdAt)) return null

  const node: LoomNode = {
    id,
    parentId,
    prompt,
    bars,
    bpm,
    seed,
    loras: loras.map((l) => ({ name: l.name, strength: l.strength })),
    sa3: { cfg: sa3.cfg, apg: sa3.apg, negativePrompt: sa3.negativePrompt },
    file,
    durationSeconds,
    tailSeconds,
    in: inBar,
    out: outBar,
    takeGroup,
    status: status === 'queued' || status === 'rendering' ? 'failed' : (status as LoomNode['status']),
    error,
    auto,
    key,
    createdAt,
  }
  if (v.timelineId !== undefined) {
    if (!isStr(v.timelineId) || v.timelineId === '') return null
    node.timelineId = v.timelineId
  }
  if (v.expanded !== undefined) {
    if (typeof v.expanded !== 'boolean') return null
    node.expanded = v.expanded
  }
  if (v.engine !== undefined) {
    if (v.engine !== 'sa3' && v.engine !== 'mrt3') return null
    node.engine = v.engine
  }
  if (v.morphPrompts !== undefined) {
    if (typeof v.morphPrompts !== 'boolean') return null
    node.morphPrompts = v.morphPrompts
  }
  if (v.plies !== undefined) {
    if (!Array.isArray(v.plies)) return null
    const parsedPlies: LoomPly[] = []
    for (const rawPly of v.plies) {
      const ply = parsePly(rawPly)
      if (!ply) return null
      parsedPlies.push(ply)
    }
    node.plies = parsedPlies
  }
  if (v.prompts !== undefined) {
    if (!Array.isArray(v.prompts)) return null
    const parsedPrompts: PromptChip[] = []
    for (const rawChip of v.prompts) {
      const chip = parsePromptChip(rawChip)
      if (!chip) return null
      parsedPrompts.push(chip)
    }
    node.prompts = parsedPrompts
  }
  if (v.slices !== undefined) {
    const parsedSlices = parseSlices(v.slices)
    if (!parsedSlices) return null
    node.slices = parsedSlices
  }
  return node
}

/** Validate a `read_loom` payload; `null` on any violation. Unknown fields are
 * dropped. */
export function parseLoom(value: unknown): Loom | null {
  if (!isRecord(value) || value.version !== 1) return null
  const { id, name, nodes, createdAt, updatedAt } = value
  if (!isStr(id) || !isStr(name) || !isNum(createdAt) || !isNum(updatedAt) || !Array.isArray(nodes)) return null
  const seen = new Set<string>()
  const parsed: LoomNode[] = []
  for (const raw of nodes) {
    const node = parseNode(raw, seen)
    if (!node) return null
    seen.add(node.id)
    parsed.push(node)
  }
  const loom: Loom = { version: 1, id, name, nodes: parsed, createdAt, updatedAt }
  if (value.timelines !== undefined) {
    if (!Array.isArray(value.timelines)) return null
    const seenTl = new Set<string>()
    const parsedTls: LoomTimeline[] = []
    for (const rawTl of value.timelines) {
      if (
        !isRecord(rawTl) ||
        !isStr(rawTl.id) ||
        rawTl.id === '' ||
        seenTl.has(rawTl.id) ||
        !isStr(rawTl.name) ||
        !isNum(rawTl.bpm) ||
        rawTl.bpm <= 0
      ) {
        return null
      }
      seenTl.add(rawTl.id)
      parsedTls.push({ id: rawTl.id, name: rawTl.name, bpm: rawTl.bpm })
    }
    loom.timelines = parsedTls
  }
  return loom
}
