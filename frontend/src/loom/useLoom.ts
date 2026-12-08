/** The loom's owner in the booth (plan §7): loom state, autosave, the render
 * queue (`useRenderQueue`), and the shuttle — every deck poll turns into `planDeck` and the plan
 * is applied to the engine only when it changed, so a 4 Hz poll costs a
 * comparison. Gestures fold their actions into `stateRef` at once (the next
 * gesture sees them) and React renders the copy. Deck runtime is never saved. */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useAudioEngine } from '../audio/engineContext'
import {
  invoke,
  setDeckPlyMix,
  setDeckSlices,
  subscribeLibraryChanged,
} from '../audio/nativeEngine'
import type { DeckId, PlyLoadSpec, TrackSource } from '../audio/types'
import { GENERATE_PROMPT_MAX_LENGTH, type DeckControls } from '../deck/useDeck'
import {
  postLoomA2a,
  postSa3Generate,
  postSa3GenerateWithSource,
} from '../generation/client'
import { saveGeneratedSong, type SongEntry } from '../generation/library'
import {
  APG_DEFAULT,
  buildSongGeneration,
  CFG_DEFAULT,
  mintSa3Seed,
  SA3_SEED_MAX,
  type Sa3SteeringDraft,
  type TrackGenerationRequest,
} from '../generation/songGeneration'
import type { LoopBars } from './LoomMixer'
import type { WeaveForm } from './LoomView'
import {
  auditionPlyStack,
  auditionSongClip,
  deleteLoom as deleteLoomFile,
  listLooms,
  loomSubmixClip,
  readLoom,
  saveLoom,
  saveLoomPly,
  separateClipToStems,
  type LoomSummary,
  type StemModelPresetId,
} from './loomLibrary'
import {
  busForRole,
  effectivePlies,
  effectiveTimelines,
  emptyLoom,
  hasMultiPlyOrSlices,
  initialLoomState,
  isOnAir,
  kids,
  loomReducer,
  nodeById,
  nodeHasAudio,
  nodeTrackSource,
  parseLoom,
  persistable,
  resolvedPlies,
  toPlyLoadSpecs,
  toSliceScheduleDto,
  type Loom,
  type LoomAction,
  type LoomNode,
  type LoomPly,
  type NodeSliceSchedule,
  type PlyRole,
} from './loomState'
import { renderAheadCandidate } from './renderAhead'
import { buildWirePromptsForA2a, wavDurationSeconds } from './renderQueue'
import { cutPlan, planDeck, type Region } from './schedule'
import {
  barAt,
  barSeconds,
  barStartSeconds,
  DEFAULT_BARS,
  DEFAULT_BPM,
  nextBarSeconds,
  nodeEndSeconds,
  nodeStartSeconds,
  TAIL_BARS,
} from './timing'
import { useRenderQueue } from './useRenderQueue'
import {
  concatPcm16Wavs,
  encodeFloat32StereoWav,
  sliceWavSeconds,
  spliceWavRange,
} from './wavOps'

const AUTOSAVE_MS = 700
const STATUS_MS = 6000
/** How long after placing a loop the engine snapshot may still show the old
 * one (a command rides the next frame; the poll can read just before it). */
const SETTLE_MS = 200
const DECKS: DeckId[] = ['a', 'b']
const LOOP_STEPS: LoopBars[] = [4, 8, 16]

const newId = () => crypto.randomUUID().toLowerCase()
const song = (name: string): TrackSource => ({ kind: 'song', name })
const near = (a: number, b: number) => Math.abs(a - b) < 0.01
const sameRegion = (a: Region | null, b: Region | null) =>
  a !== null && b !== null && near(a.start, b.start) && near(a.end, b.end)
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error))
/** A library prompt carries the render's tempo stamp; a node stores it bare. */
const unstamped = (prompt: string | null | undefined) => prompt?.replace(/,\s*[\d.]+\s*BPM\s*$/i, '') || null

type QueuedSwap = { nodeId: string; file: string; title: string; startSeconds: number; switchAt: number; cut: boolean }

/** What the engine was last told for one deck's current clip. */
type Applied = {
  loadId: number | null
  loop: Region | null
  armedAt: number
  queue: QueuedSwap | null
}

const fresh = (loadId: number | null): Applied => ({ loadId, loop: null, armedAt: 0, queue: null })

export type UseLoomOptions = { deckA: DeckControls; deckB: DeckControls; renderAhead: boolean }

export function useLoom({ deckA, deckB, renderAhead }: UseLoomOptions) {
  const { t } = useTranslation()
  const engine = useAudioEngine()
  const [state, setState] = useState(() => initialLoomState(emptyLoom('', 0)))
  const [savedLoom, setSavedLoom] = useState<Loom | null>(null)
  const [status, setStatus] = useState<string | null>(null)
  const [looms, setLooms] = useState<LoomSummary[]>([])
  const [booted, setBooted] = useState(false)

  const stateRef = useRef(state)
  const latest = useRef({ decks: { a: deckA, b: deckB }, t, engine })
  useEffect(() => {
    latest.current = { decks: { a: deckA, b: deckB }, t, engine }
  })
  const applied = useRef<Record<DeckId, Applied>>({ a: fresh(null), b: fresh(null) })
  // Monotonic per deck; `done` once the newest queue request reached the engine.
  const queueRequest = useRef<Record<DeckId, { seq: number; done: boolean }>>({
    a: { seq: 0, done: true },
    b: { seq: 0, done: true },
  })
  // A node a gesture is loading onto the deck: the next `loadId` lands there.
  const landing = useRef<Record<DeckId, string | null>>({ a: null, b: null })
  // The node each deck last ran the render-ahead check on.
  const aheadFor = useRef<Record<DeckId, string | null>>({ a: null, b: null })
  // The loom as last sent to the shell; anything else is unsaved.
  const sentLoom = useRef<Loom | null>(null)
  const saveFailed = useRef(false)
  const bootedRef = useRef(false)

  const act = useCallback((action: LoomAction) => {
    const next = loomReducer(stateRef.current, action)
    if (next === stateRef.current) return
    stateRef.current = next
    setState(next)
  }, [])

  const say = useCallback((key: string, options?: Record<string, unknown>) => {
    setStatus(latest.current.t(key, options))
  }, [])

  const { progress, pending } = useRenderQueue(state.loom, act)

  // Registry facts the loom shows: keys as the analysis lands, and files gone
  // from the songs folder (greyed, the rest plays).
  const refreshSongs = useCallback(() => {
    // Only files the loom had when asking: a render saved after the list was
    // read is not missing.
    const files = new Set(stateRef.current.loom.nodes.flatMap((n) => (n.file ? [n.file] : [])))
    invoke<SongEntry[]>('list_generated_songs').then(
      (rows) => {
        const byFile = new Map(rows.map((row) => [row.file, row]))
        for (const file of files) {
          const row = byFile.get(file)
          if (!row) act({ type: 'file_missing', file })
          else if (row.key) act({ type: 'key_known', file, key: row.key })
        }
      },
      () => {},
    )
  }, [act])

  const save = useCallback(() => {
    const current = stateRef.current
    if (!bootedRef.current || current.loom === sentLoom.current) return
    sentLoom.current = current.loom
    const loom = persistable(current, Date.now())
    saveLoom(loom.id, loom.name, loom).then(
      () => {
        saveFailed.current = false
        setSavedLoom(current.loom)
        listLooms().then(setLooms, () => {})
      },
      (error) => {
        // Unsent again, so the next change or flush retries; said once per run of failures.
        if (sentLoom.current === current.loom) sentLoom.current = null
        if (!saveFailed.current) say('loom.status.saveFailed', { message: errorText(error) })
        saveFailed.current = true
      },
    )
  }, [say])

  const gestures = useMemo(() => {
    const deckOf = (deck: DeckId) => latest.current.decks[deck]
    const nodeOf = (id: string | null) => nodeById(stateRef.current.loom.nodes, id)
    const letter = (deck: DeckId) => deck.toUpperCase()

    /** Bring the engine's queue in line with `applied[deck].queue`. Requests
     * resolve out of order (each decodes its clip first), so a request that
     * lands after a newer one has finished is re-sent from the current state. */
    const sendQueue = (deck: DeckId) => {
      const controls = deckOf(deck)
      const want = applied.current[deck].queue
      const request = queueRequest.current[deck]
      const seq = ++request.seq
      if (!want) {
        request.done = true
        controls.clearQueuedTrack()
        return
      }
      request.done = false
      const targetNode = nodeOf(want.nodeId)
      const source = (targetNode && nodeTrackSource(targetNode)) ?? song(want.file)
      controls.queueTrack(source, want.title, want.startSeconds, want.switchAt).then(
        () => {
          if (seq === request.seq) request.done = true
          else if (request.done) sendQueue(deck)
        },
        () => {
          if (seq === request.seq) say('loom.status.queueFailed', { deck: letter(deck), title: want.title })
        },
      )
    }

    /** Load a node onto the deck now, at its in-point; the poll lands it. */
    const load = async (deck: DeckId, node: LoomNode) => {
      const source = nodeTrackSource(node)
      if (!source) return false
      const controls = deckOf(deck)
      landing.current[deck] = node.id
      const loaded = await controls.loadTrack(source, node.prompt).catch(() => false)
      if (!loaded) {
        landing.current[deck] = null
        say('loom.status.loadFailed', { deck: letter(deck), title: node.prompt })
        return false
      }
      controls.seekTrack(nodeStartSeconds(node))
      return true
    }

    /** Hot-swap an edited ply stack on any deck currently playing or parked on `nodeId`. */
    const hotSwapNodeOnDecks = (nodeId: string, quantizeIfPlaying = false) => {
      const updated = nodeOf(nodeId)
      if (!updated || updated.status !== 'ready' || !nodeHasAudio(updated)) return
      for (const deck of DECKS) {
        if (stateRef.current.decks[deck].nodeId !== nodeId) continue
        const controls = deckOf(deck)
        if (quantizeIfPlaying && controls.track?.playing) {
          const switchAt = Math.min(
            nextBarSeconds(updated, controls.track.position + 0.5),
            nodeEndSeconds(updated),
          )
          const src = nodeTrackSource(updated, false)
          if (src) void controls.queueTrack(src, updated.prompt, switchAt, switchAt)
        } else {
          const src = nodeTrackSource(updated, true)
          if (src) {
            landing.current[deck] = updated.id
            void controls.loadTrack(src, updated.prompt)
          }
        }
      }
    }

    /** →A is next, never now — except on a deck that is stopped or has no
     * node yet, where the node loads at its in-point. */
    const tieNode = async (deck: DeckId, node: LoomNode) => {
      const runtime = stateRef.current.decks[deck]
      if (runtime.nodeId && deckOf(deck).track?.playing) {
        act({ type: 'tie', deck, id: node.id })
        return true
      }
      if (node.status === 'ready' && nodeHasAudio(node)) return load(deck, node)
      if (runtime.nodeId) act({ type: 'tie', deck, id: node.id })
      else say('loom.status.notReady', { title: node.prompt })
      return runtime.nodeId !== null
    }

    const tie = (deck: DeckId, id: string) => {
      const node = nodeOf(id)
      if (node) void tieNode(deck, node)
    }

    /** A loop the engine holds that the plan did not place (the FLX4's in/out). */
    const userLoopOf = (deck: DeckId): Region | null => {
      const track = deckOf(deck).track
      const was = applied.current[deck]
      const settled = Date.now() - was.armedAt >= SETTLE_MS
      return settled && track?.loop && !sameRegion(track.loop, was.loop) ? track.loop : null
    }

    const setLoop = (deck: DeckId, bars: LoopBars | null) => {
      const runtime = stateRef.current.decks[deck]
      const node = nodeOf(runtime.nodeId)
      if (!node) return
      if (bars === null) {
        act({ type: 'set_loop', deck, bars: null, startBar: null })
        return
      }
      // A running loop changes length in place; a new one starts on this bar.
      const position = deckOf(deck).track?.position ?? nodeStartSeconds(node)
      const startBar = runtime.loopBars ? runtime.loopStartBar : Math.floor(barAt(node, position) + 1e-6)
      act({ type: 'set_loop', deck, bars, startBar })
    }

    /** One deck's poll: adopt a landing, then apply the plan where it differs
     * from what the engine was last told. */
    const step = (deck: DeckId) => {
      const controls = deckOf(deck)
      const track = controls.track
      if (!track) return
      let was = applied.current[deck]
      if (track.loadId !== was.loadId) {
        const landedOn = landing.current[deck] ?? was.queue?.nodeId ?? null
        landing.current[deck] = null
        was = applied.current[deck] = fresh(track.loadId)
        // A load replaced the engine source and its queue: a request still in
        // flight is stale now, so its resolution clears what it armed.
        const request = queueRequest.current[deck]
        request.seq += 1
        request.done = true
        if (landedOn) act({ type: 'landed', deck, id: landedOn })
      }
      const userLoop = userLoopOf(deck)
      const plan = planDeck(stateRef.current, deck, userLoop)
      if (plan.kind === 'idle') return
      if (plan.kind === 'queue') {
        const q = was.queue
        const same =
          q?.nodeId === plan.nodeId &&
          (q.cut || (near(q.switchAt, plan.switchAt) && near(q.startSeconds, plan.startSeconds)))
        if (!same) {
          const title = nodeOf(plan.nodeId)?.prompt ?? plan.file
          was.queue = { nodeId: plan.nodeId, file: plan.file, title, startSeconds: plan.startSeconds, switchAt: plan.switchAt, cut: false }
          sendQueue(deck)
        }
      } else if (was.queue) {
        // A loop wins over a tie until it is released; an untie drops it.
        was.queue = null
        sendQueue(deck)
      }
      if (userLoop) return
      // The loop vanished (a seek exits it): put the floor back. Not while a
      // swap is armed — the engine hands over at the seam either way, and
      // mid-swap the old node's region would land on the new clip.
      const settled = Date.now() - was.armedAt >= SETTLE_MS
      const lost = settled && was.loop !== null && track.loop === null && track.queued === null
      if (lost || !sameRegion(plan.loop, was.loop)) {
        was.loop = plan.loop
        was.armedAt = Date.now()
        controls.setTrackLoopRegion(plan.loop.start, plan.loop.end)
      }
    }

    /** Render ahead: behind the node a playing deck is on, once per visit. */
    const growAhead = () => {
      const inFlight = new Set(pending())
      for (const deck of DECKS) {
        const nodeId = stateRef.current.decks[deck].nodeId
        if (!nodeId || !deckOf(deck).track?.playing || aheadFor.current[deck] === nodeId) continue
        aheadFor.current[deck] = nodeId
        const node = renderAheadCandidate(stateRef.current, deck, inFlight)
        if (!node) continue
        inFlight.add(node.id)
        act({
          type: 'weave',
          parentId: node.id,
          prompt: node.prompt,
          takes: 1,
          bars: DEFAULT_BARS,
          bpm: node.bpm,
          loras: [],
          sa3: node.sa3,
          seeds: [mintSa3Seed()],
          ids: [newId()],
          takeGroup: newId(),
          auto: true,
          now: Date.now(),
        })
      }
    }

    /** Leaving a loom: drop armed swaps so each deck holds its current clip
     * (the hold loop stays in the engine) instead of crossing into a node the
     * next loom does not have. */
    const detach = () => {
      for (const deck of DECKS) {
        landing.current[deck] = null
        if (!applied.current[deck].queue) continue
        applied.current[deck].queue = null
        sendQueue(deck)
      }
    }

    const addSong = async (
      file: string,
      title: string,
      parentId: string | null = null,
      timelineId?: string,
    ) => {
      const existing = stateRef.current.loom.nodes.find(
        (n) =>
          n.parentId === parentId &&
          n.file === file &&
          (parentId !== null || (n.timelineId ?? null) === (timelineId ?? null)),
      )
      if (existing) return existing.id
      const [row, peaks] = await Promise.all([
        invoke<SongEntry[]>('list_generated_songs').then(
          (rows) => rows.find((entry) => entry.file === file) ?? null,
          () => null,
        ),
        invoke<{ duration: number }>('library_clip_peaks', { library: 'songs', name: file, buckets: 64 }),
      ])
      const id = newId()
      act({
        type: 'add_song',
        id,
        parentId,
        timelineId,
        file,
        title: row?.title ?? title,
        bpm: row?.bpm ?? DEFAULT_BPM,
        durationSeconds: peaks.duration,
        prompt: unstamped(row?.prompt),
        now: Date.now(),
      })
      if (row?.key) act({ type: 'key_known', file, key: row.key })
      return id
    }

    const openLoom = async (id: string) => {
      save()
      const loom = parseLoom(await readLoom(id).catch(() => null))
      if (!loom) {
        say('loom.status.openFailed')
        return
      }
      detach()
      sentLoom.current = loom
      setSavedLoom(loom)
      act({ type: 'loom_loaded', loom })
      refreshSongs()
    }

    const newLoom = () => {
      save()
      detach()
      act({ type: 'loom_new', id: newId(), now: Date.now(), name: latest.current.t('loom.bar.defaultName') })
    }

    return {
      step,
      growAhead,
      detach,
      tie,
      untie: (deck: DeckId, id: string) => act({ type: 'untie', deck, id }),
      /** Shift-click or a drop on the shuttle: hand over on the next bar. */
      cut: (deck: DeckId, id: string) => {
        const node = nodeOf(id)
        const current = nodeOf(stateRef.current.decks[deck].nodeId)
        const track = deckOf(deck).track
        if (!node) return
        if (!current || !track?.playing) {
          void tieNode(deck, node)
          return
        }
        act({ type: 'tie', deck, id, front: true })
        // A cut is its own gesture: it releases whatever loop holds the deck.
        if (stateRef.current.decks[deck].loopBars) setLoop(deck, null)
        if (userLoopOf(deck)) deckOf(deck).loopExit()
        if (node.status !== 'ready' || !nodeHasAudio(node)) return
        const { startSeconds, switchAt } = cutPlan(current, track.position, node)
        applied.current[deck].queue = {
          nodeId: id,
          file: node.file ?? node.plies?.[0]?.file ?? '',
          title: node.prompt,
          startSeconds,
          switchAt,
          cut: true,
        }
        sendQueue(deck)
      },
      /** `id` null stops the cue; `fromBar` null = from the join. */
      cue: (id: string | null, fromBar: number | null) => {
        latest.current.engine.auditionStop()
        const node = nodeOf(id)
        if (!node || !nodeHasAudio(node)) {
          act({ type: 'cue', deck: 'a', id: null, fromBar: null })
          return
        }
        act({ type: 'cue', deck: 'a', id: node.id, fromBar })
        const start = barStartSeconds(node, stateRef.current.decks.a.cue?.fromBar ?? node.in)
        const runCue = hasMultiPlyOrSlices(node)
          ? auditionPlyStack(toPlyLoadSpecs(node), start)
          : node.file
            ? auditionSongClip(node.file, start)
            : Promise.resolve()
        runCue.catch(() => say('loom.status.cueFailed', { title: node.prompt }))
      },
      scrub: (deck: DeckId, seconds: number) => deckOf(deck).seekTrack(seconds),
      trim: (id: string, inBar: number, outBar: number) => {
        const node = nodeOf(id)
        if (node && Math.round(outBar) !== node.out && kids(stateRef.current.loom.nodes, id).length > 0) {
          say('loom.status.trimRefused')
        }
        act({ type: 'trim', id, in: inBar, out: outBar })
      },
      keep: (id: string) => act({ type: 'keep', id }),
      discard: (id: string) => {
        if (isOnAir(stateRef.current, id) || kids(stateRef.current.loom.nodes, id).length > 0) {
          say('loom.status.discardRefused')
          return
        }
        act({ type: 'discard', id })
      },
      retry: (id: string) => act({ type: 'retry', id }),
      select: (id: string | null) => act({ type: 'select', id }),
      setAuto: (deck: DeckId, on: boolean) => act({ type: 'set_auto', deck, on }),
      setLoop,
      /** The FLX4 4 BEAT/EXIT in Loom theme: release whatever loop runs, else
       * a four-bar loom loop. */
      beatLoop: (deck: DeckId) => {
        if (stateRef.current.decks[deck].loopBars) setLoop(deck, null)
        else if (userLoopOf(deck)) deckOf(deck).loopExit()
        else setLoop(deck, 4)
      },
      /** CUE/LOOP CALL ◄/►: step a running loom loop 4 → 8 → 16, clamped. */
      stepLoop: (deck: DeckId, direction: -1 | 1) => {
        const bars = stateRef.current.decks[deck].loopBars
        if (!bars) return
        const at = Math.min(LOOP_STEPS.length - 1, Math.max(0, LOOP_STEPS.indexOf(bars) + direction))
        setLoop(deck, LOOP_STEPS[at])
      },
      weave: (
        parentId: string | null,
        form: WeaveForm & {
          prompts?: LoomNode['prompts']
          morphPrompts?: boolean
          engine?: LoomNode['engine']
        },
        timelineId?: string,
      ) => {
        const ids = Array.from({ length: form.takes }, newId)
        const seeds = ids.map((_, i) => (form.seed === null ? mintSa3Seed() : (form.seed + i) % (SA3_SEED_MAX + 1)))
        act({
          type: 'weave',
          parentId,
          timelineId,
          prompt: form.prompt,
          prompts: form.prompts,
          morphPrompts: form.morphPrompts,
          engine: form.engine,
          takes: form.takes,
          bars: form.bars,
          bpm: form.bpm,
          loras: form.loras,
          sa3: form.sa3,
          seeds,
          ids,
          takeGroup: newId(),
          auto: false,
          now: Date.now(),
        })
        if (form.tieTo) tie(form.tieTo, ids[0])
      },
      /** A song dropped on the canvas (or seeded from the explorer) becomes a
       * root; dropped on a node, its next thread. Either way it is selected —
       * or found, when that node already has it. */
      dropSong: (file: string, parentId: string | null = null, timelineId?: string) => {
        addSong(file, file, parentId, timelineId).then(
          (id) => {
            const node = nodeOf(id)
            if (!node) return
            act({ type: 'select', id })
            const parent = nodeOf(parentId)
            if (parent) say('loom.status.songJoined', { title: node.prompt, parent: parent.prompt })
            else say('loom.status.songSeeded', { title: node.prompt })
          },
          (error) => say('loom.status.dropFailed', { file, message: errorText(error) }),
        )
      },
      /** The explorer's →A/→B and an MCP load in Loom theme: the song becomes a
       * root and is tied like any node. */
      loadSong: async (deck: DeckId, source: TrackSource, title: string) => {
        if (source.kind !== 'song') throw new Error(latest.current.t('loom.status.songsOnly'))
        const id = await addSong(source.name, title)
        const node = nodeOf(id)
        return node ? tieNode(deck, node) : false
      },
      addTimeline: (bpm = DEFAULT_BPM) => {
        const count = effectiveTimelines(stateRef.current.loom).length
        const id = newId()
        act({
          type: 'add_timeline',
          id,
          name: latest.current.t('loom.timeline.defaultName', { index: count + 1 }),
          bpm,
        })
        return id
      },
      renameTimeline: (id: string, name: string) => act({ type: 'rename_timeline', id, name }),
      setTimelineBpm: (id: string, bpm: number) => act({ type: 'set_timeline_bpm', id, bpm }),
      removeTimeline: (id: string) => act({ type: 'remove_timeline', id }),
      toggleExpand: (id: string, expanded?: boolean) =>
        act({ type: 'toggle_expand', id, expanded }),
      separateStems: async (id: string, model: StemModelPresetId = 'htdemucs') => {
        const node = nodeOf(id)
        if (!node || node.status !== 'ready' || !nodeHasAudio(node) || node.separatingStems) {
          return
        }
        act({ type: 'separate_stems_start', id, model })
        say('loom.status.separatingStems', { title: node.prompt, model })
        try {
          const wav = await loomSubmixClip(toPlyLoadSpecs(node), 0)
          const plies = await separateClipToStems(wav, id, node.prompt, model)
          act({ type: 'separate_stems_done', id, plies })
          hotSwapNodeOnDecks(id)
          say('loom.status.stemsSeparated', { title: node.prompt, count: plies.length })
        } catch (error) {
          act({ type: 'separate_stems_failed', id })
          say('loom.status.stemSeparationFailed', { message: errorText(error) })
        }
      },
      setPlyMix: (
        id: string,
        plyId: string,
        patch: { gain?: number; muted?: boolean; solo?: boolean },
      ) => {
        const prev = nodeOf(id)
        const wasStack = prev ? hasMultiPlyOrSlices(prev) : false
        act({ type: 'set_ply_mix', id, plyId, ...patch })
        const updated = nodeOf(id)
        if (!updated) return
        for (const deck of DECKS) {
          if (stateRef.current.decks[deck].nodeId !== id) continue
          if (wasStack) {
            resolvedPlies(updated).forEach((p, idx) =>
              setDeckPlyMix(deck, idx, p.gain, p.effectiveMuted),
            )
          } else {
            hotSwapNodeOnDecks(id)
          }
        }
      },
      addPly: (id: string, ply: LoomPly) => {
        act({ type: 'add_ply', id, ply })
        hotSwapNodeOnDecks(id)
      },
      replacePly: (id: string, targetPlyId: string, newPly: LoomPly) => {
        act({ type: 'replace_ply', id, targetPlyId, newPly, takeGroup: newId() })
        hotSwapNodeOnDecks(id)
      },
      activatePlyTake: (id: string, plyId: string) => {
        act({ type: 'activate_ply_take', id, plyId })
        hotSwapNodeOnDecks(id, true)
      },
      removePly: (id: string, plyId: string) => {
        act({ type: 'remove_ply', id, plyId })
        hotSwapNodeOnDecks(id)
      },
      forkNode: (id: string) => {
        const node = nodeOf(id)
        if (!node) return null
        const forkId = newId()
        act({
          type: 'fork_node',
          id,
          newId: forkId,
          now: Date.now(),
          promptSuffix: latest.current.t('loom.plies.forkSuffix'),
        })
        act({ type: 'select', id: forkId })
        say('loom.status.forked', { title: node.prompt })
        return forkId
      },
      dropPlyOnNode: (sourceNodeId: string, plyId: string, targetNodeId: string) => {
        const src = nodeOf(sourceNodeId)
        const tgt = nodeOf(targetNodeId)
        const ply = src && resolvedPlies(src).find((p) => p.id === plyId)
        if (!src || !tgt || !ply) return
        act({
          type: 'drop_ply_on_node',
          sourceNodeId,
          plyId,
          targetNodeId,
          newPlyId: newId(),
        })
        hotSwapNodeOnDecks(targetNodeId)
        say('loom.status.plyDropped', { role: ply.label, title: tgt.prompt })
      },
      splitNode: (id: string, atBar?: number) => {
        const node = nodeOf(id)
        if (!node) return null
        const bar = atBar ?? Math.floor((node.in + node.out) / 2)
        const secondId = newId()
        act({ type: 'split_node', id, atBar: bar, secondId, now: Date.now() })
        if (nodeById(stateRef.current.loom.nodes, secondId)) {
          say('loom.status.splitDone', { title: node.prompt, bar: bar - node.in + 1 })
          return secondId
        }
        return null
      },
      setSlices: (id: string, slices: NodeSliceSchedule | null) => {
        const prev = nodeOf(id)
        const wasStack = prev ? hasMultiPlyOrSlices(prev) : false
        act({ type: 'set_slices', id, slices })
        const updated = nodeOf(id)
        if (!updated) return
        for (const deck of DECKS) {
          if (stateRef.current.decks[deck].nodeId !== id) continue
          if (wasStack && hasMultiPlyOrSlices(updated)) {
            setDeckSlices(deck, toSliceScheduleDto(updated))
          } else {
            hotSwapNodeOnDecks(id)
          }
        }
      },
      inpaintDone: (
        id: string,
        result: { file?: string; durationSeconds?: number; plies?: LoomPly[] },
      ) => {
        act({ type: 'inpaint_done', id, ...result })
        hotSwapNodeOnDecks(id)
      },
      renderLayer: async (
        target:
          | { mode: 'add_ply'; nodeId: string }
          | { mode: 'replace_ply'; nodeId: string; targetPlyId: string },
        form: WeaveForm,
      ) => {
        const node = nodeOf(target.nodeId)
        if (!node || node.status !== 'ready' || !nodeHasAudio(node)) return
        const chosenEngine = form.engine ?? 'mrt3'
        const targetRoleStr = form.role ?? 'drums'
        const plyRole: PlyRole =
          targetRoleStr === 'drums'
            ? 'drums'
            : targetRoleStr === 'bass'
              ? 'bass'
              : targetRoleStr === 'vocals'
                ? 'vocals'
                : 'other'
        say('loom.status.layerWorking', { title: node.prompt })
        try {
          const plies = effectivePlies(node)
          const refSet = new Set(
            form.refPlyIds && form.refPlyIds.length > 0
              ? form.refPlyIds
              : plies
                  .filter(
                    (p) =>
                      !p.muted &&
                      (target.mode !== 'replace_ply' || p.id !== target.targetPlyId),
                  )
                  .map((p) => p.id),
          )
          const refSpecs: PlyLoadSpec[] = plies
            .filter((p) => refSet.has(p.id))
            .map((p) => ({
              source:
                p.kind === 'ply'
                  ? { kind: 'ply', name: p.file }
                  : { kind: 'song', name: p.file },
              bus: p.bus,
              gain: p.gain,
              muted: false,
              rateRatio: p.rateRatio,
            }))
          const fullEndSec = Math.max(0.5, nodeEndSeconds(node))
          let wav: ArrayBuffer
          if (chosenEngine === 'mrt3') {
            const inputAudio =
              refSpecs.length > 0
                ? await loomSubmixClip(refSpecs, 0, fullEndSec, 48000)
                : undefined
            const { prompts, promptAudio } = await buildWirePromptsForA2a(
              form.prompts,
              form.prompt,
              node.bpm,
              form.morphPrompts,
              loomSubmixClip,
            )
            wav = await postLoomA2a(
              { seconds: fullEndSec, prompts, role: targetRoleStr },
              { inputAudio, promptAudio },
            )
          } else {
            const stamped = `${form.prompt.trim().slice(0, GENERATE_PROMPT_MAX_LENGTH)}, ${Math.round(node.bpm)} BPM`
            const steering: Sa3SteeringDraft = {
              negativePrompt: form.sa3.negativePrompt ?? '',
              guidance:
                form.sa3.cfg !== undefined ||
                form.sa3.apg !== undefined ||
                form.sa3.negativePrompt?.trim()
                  ? 'on'
                  : 'off',
              cfg: form.sa3.cfg ?? CFG_DEFAULT,
              apg: form.sa3.apg ?? APG_DEFAULT,
              seed: { mode: 'fixed', value: String(form.seed ?? mintSa3Seed()) },
            }
            const built = buildSongGeneration(
              'advanced',
              'track',
              stamped,
              fullEndSec,
              form.loras,
              steering,
            )
            const req = built.request as TrackGenerationRequest
            req.init_noise_level = form.denoise ?? 0.75
            if (form.prompts && form.prompts.filter((c) => c.kind === 'text').length > 1) {
              req.prompts = form.prompts
                .filter((c) => c.kind === 'text' && c.text.trim())
                .map((c) => ({
                  text: `${c.text.trim()}, ${Math.round(node.bpm)} BPM`,
                  weight: c.weight,
                }))
            }
            if (refSpecs.length > 0) {
              const initAudio = await loomSubmixClip(refSpecs, 0, fullEndSec, 44100)
              wav = await postSa3GenerateWithSource(req, initAudio)
            } else {
              delete req.init_noise_level
              wav = await postSa3Generate(req)
            }
          }
          const plyFile = await saveLoomPly(`${node.prompt}-${targetRoleStr}`, wav)
          const newPly: LoomPly = {
            id: newId(),
            kind: 'ply',
            file: plyFile,
            label: targetRoleStr,
            role: plyRole,
            bus: busForRole(plyRole),
            gain: 1,
            muted: false,
            sourceModel: chosenEngine,
          }
          if (target.mode === 'replace_ply') {
            act({
              type: 'replace_ply',
              id: node.id,
              targetPlyId: target.targetPlyId,
              newPly,
              takeGroup: newId(),
            })
          } else {
            act({ type: 'add_ply', id: node.id, ply: newPly })
            act({ type: 'toggle_expand', id: node.id, expanded: true })
          }
          hotSwapNodeOnDecks(node.id)
          say('loom.status.layerDone', { role: newPly.label, title: node.prompt })
        } catch (error) {
          say('loom.status.layerFailed', { message: errorText(error) })
        }
      },
      inpaint: async (
        target:
          | {
              mode: 'inpaint'
              nodeId: string
              startBar: number
              endBar: number
              targetPlyId: string | null
            }
          | { mode: 'bridge_seam'; parentId: string; childId: string },
        form: WeaveForm,
      ) => {
        const buildSa3Req = (bpm: number, seconds: number, range: [number, number]) => {
          const stamped = `${form.prompt.trim().slice(0, GENERATE_PROMPT_MAX_LENGTH)}, ${Math.round(bpm)} BPM`
          const steering: Sa3SteeringDraft = {
            negativePrompt: form.sa3.negativePrompt ?? '',
            guidance:
              form.sa3.cfg !== undefined ||
              form.sa3.apg !== undefined ||
              form.sa3.negativePrompt?.trim()
                ? 'on'
                : 'off',
            cfg: form.sa3.cfg ?? CFG_DEFAULT,
            apg: form.sa3.apg ?? APG_DEFAULT,
            seed: { mode: 'fixed', value: String(form.seed ?? mintSa3Seed()) },
          }
          const built = buildSongGeneration(
            'advanced',
            'track',
            stamped,
            seconds,
            form.loras,
            steering,
          )
          const req = built.request as TrackGenerationRequest
          req.inpaint_range = range
          return { req, stamped, recipe: built.recipe }
        }

        if (target.mode === 'bridge_seam') {
          const parent = nodeOf(target.parentId)
          const child = nodeOf(target.childId)
          if (
            !parent ||
            !child ||
            parent.status !== 'ready' ||
            child.status !== 'ready' ||
            !nodeHasAudio(parent) ||
            !nodeHasAudio(child)
          ) {
            return
          }
          say('loom.status.inpaintWorking', { title: child.prompt })
          try {
            const bar = barSeconds(child.bpm)
            const pEnd = nodeEndSeconds(parent)
            const pStart = Math.max(0, pEnd - TAIL_BARS * bar)
            const tailSec = Math.max(0.5, pEnd - pStart)
            const cStart = nodeStartSeconds(child)
            const cEnd = nodeEndSeconds(child)
            const bodySec = Math.max(0.5, cEnd - cStart)
            const [tailWav, bodyWav] = await Promise.all([
              loomSubmixClip(toPlyLoadSpecs(parent), pStart, pEnd, 44100),
              loomSubmixClip(toPlyLoadSpecs(child), cStart, cEnd, 44100),
            ])
            const combined44k = concatPcm16Wavs(tailWav, bodyWav)
            const totalSec = tailSec + bodySec
            const seamStart = Math.max(0, tailSec - 2 * bar)
            const seamEnd = Math.min(totalSec, tailSec + 2 * bar)
            const { req, stamped, recipe } = buildSa3Req(child.bpm, totalSec, [
              seamStart,
              seamEnd,
            ])
            const bridgedFull = await postSa3GenerateWithSource(req, combined44k)
            const keepOffset = Math.max(0, tailSec - child.tailSeconds - child.in * bar)
            const finalChildWav =
              keepOffset > 0.01 ? sliceWavSeconds(bridgedFull, keepOffset) : bridgedFull
            const durationSeconds = wavDurationSeconds(finalChildWav) ?? cEnd
            const entry = await saveGeneratedSong(
              { title: child.prompt, prompt: stamped, model: 'track', recipe },
              finalChildWav,
            )
            let plies: LoomPly[] | undefined
            if (child.plies && child.plies.length > 1) {
              plies = await separateClipToStems(
                finalChildWav,
                child.id,
                child.prompt,
                'htdemucs',
              )
            }
            act({
              type: 'inpaint_done',
              id: child.id,
              file: entry.file,
              durationSeconds,
              ...(plies ? { plies } : {}),
            })
            hotSwapNodeOnDecks(child.id)
            say('loom.status.inpaintDone', { title: child.prompt })
          } catch (error) {
            say('loom.status.inpaintFailed', { message: errorText(error) })
          }
          return
        }

        const node = nodeOf(target.nodeId)
        if (!node || node.status !== 'ready' || !nodeHasAudio(node)) return
        say('loom.status.inpaintWorking', { title: node.prompt })
        try {
          const rangeStartSec = barStartSeconds(node, target.startBar)
          const rangeEndSec = Math.min(
            nodeEndSeconds(node),
            barStartSeconds(node, target.endBar),
          )
          const fullEndSec = Math.max(rangeEndSec, nodeEndSeconds(node))
          if (rangeEndSec <= rangeStartSec) return

          if (target.targetPlyId) {
            const plies = effectivePlies(node)
            const targetPly = plies.find((p) => p.id === target.targetPlyId)
            if (!targetPly) return
            const targetSpec: PlyLoadSpec = {
              source:
                targetPly.kind === 'ply'
                  ? { kind: 'ply', name: targetPly.file }
                  : { kind: 'song', name: targetPly.file },
              bus: targetPly.bus,
              gain: 1,
              muted: false,
              rateRatio: targetPly.rateRatio,
            }
            let patchedPlyWav: ArrayBuffer
            if ((form.engine ?? 'mrt3') === 'mrt3') {
              const origWav48k = await loomSubmixClip([targetSpec], 0, fullEndSec, 48000)
              const prefixAudio =
                rangeStartSec >= 0.08
                  ? await loomSubmixClip([targetSpec], 0, rangeStartSec, 48000)
                  : undefined
              const siblingSpecs = toPlyLoadSpecs(node).filter(
                (_, idx) => plies[idx]?.id !== targetPly.id,
              )
              const inputAudio =
                siblingSpecs.length > 0
                  ? await loomSubmixClip(siblingSpecs, 0, rangeEndSec, 48000)
                  : undefined
              const { prompts, promptAudio } = await buildWirePromptsForA2a(
                form.prompts,
                form.prompt,
                node.bpm,
                form.morphPrompts,
                loomSubmixClip,
              )
              const mrt3Role =
                targetPly.role === 'drums' || targetPly.role === 'bass'
                  ? targetPly.role
                  : 'other'
              const patchWav = await postLoomA2a(
                {
                  seconds: rangeEndSec - rangeStartSec,
                  prompts,
                  role: form.role ?? mrt3Role,
                  includePrefix: false,
                },
                { inputAudio, prefixAudio, promptAudio },
              )
              patchedPlyWav = spliceWavRange(
                origWav48k,
                patchWav,
                rangeStartSec,
                rangeEndSec,
              )
            } else {
              const origWav44k = await loomSubmixClip([targetSpec], 0, fullEndSec, 44100)
              const { req } = buildSa3Req(node.bpm, fullEndSec, [
                rangeStartSec,
                rangeEndSec,
              ])
              patchedPlyWav = await postSa3GenerateWithSource(req, origWav44k)
            }
            const plyFile = await saveLoomPly(
              `${node.prompt}-${targetPly.label}-inpaint`,
              patchedPlyWav,
            )
            const newPly: LoomPly = {
              ...targetPly,
              id: newId(),
              kind: 'ply',
              file: plyFile,
              muted: false,
              sourceModel: form.engine ?? 'mrt3',
            }
            act({
              type: 'replace_ply',
              id: node.id,
              targetPlyId: targetPly.id,
              newPly,
              takeGroup: targetPly.takeGroup ?? newId(),
            })
            hotSwapNodeOnDecks(node.id)
            say('loom.status.inpaintDone', { title: node.prompt })
            return
          }

          // Full-node bar inpaint (SA3 --inpaint-range + automatic HTDemucs re-split if multi-ply)
          const fullWav44k = await loomSubmixClip(
            toPlyLoadSpecs(node),
            0,
            fullEndSec,
            44100,
          )
          const { req, stamped, recipe } = buildSa3Req(node.bpm, fullEndSec, [
            rangeStartSec,
            rangeEndSec,
          ])
          const inpaintedWav = await postSa3GenerateWithSource(req, fullWav44k)
          const durationSeconds = wavDurationSeconds(inpaintedWav) ?? fullEndSec
          const entry = await saveGeneratedSong(
            { title: node.prompt, prompt: stamped, model: 'track', recipe },
            inpaintedWav,
          )
          let plies: LoomPly[] | undefined
          if (node.plies && node.plies.length > 1) {
            plies = await separateClipToStems(inpaintedWav, node.id, node.prompt, 'htdemucs')
          }
          act({
            type: 'inpaint_done',
            id: node.id,
            file: entry.file,
            durationSeconds,
            ...(plies ? { plies } : {}),
          })
          hotSwapNodeOnDecks(node.id)
          say('loom.status.inpaintDone', { title: node.prompt })
        } catch (error) {
          say('loom.status.inpaintFailed', { message: errorText(error) })
        }
      },
      printLiveMrt3: async (sourceDeck: DeckId, bars: 8 | 16, bpm: number) => {
        const deckIdx = sourceDeck === 'a' ? 0 : 1
        const seconds = bars * barSeconds(bpm)
        const raw = await invoke<number[] | null>('capture_sample', {
          deck: deckIdx,
          seconds,
        }).catch(() => null)
        if (!raw || raw.length < 2) return
        const captured = Float32Array.from(raw)
        const partner: DeckId = sourceDeck === 'a' ? 'b' : 'a'
        const partnerNode = nodeOf(stateRef.current.decks[partner].nodeId)
        if (partnerNode && partnerNode.status === 'ready') {
          const totalFrames = Math.max(1, Math.round(nodeEndSeconds(partnerNode) * 48_000))
          const startFrame = Math.max(
            0,
            Math.round(nodeStartSeconds(partnerNode) * 48_000),
          )
          const aligned = new Float32Array(totalFrames * 2)
          const capFrames = Math.floor(captured.length / 2)
          if (capFrames > 0) {
            for (let f = startFrame; f < totalFrames; f++) {
              const srcF = (f - startFrame) % capFrames
              aligned[f * 2] = captured[srcF * 2]
              aligned[f * 2 + 1] = captured[srcF * 2 + 1]
            }
          }
          const wav = encodeFloat32StereoWav(aligned, 48_000)
          const plyFile = await saveLoomPly(`${partnerNode.prompt}-live-mrt3`, wav)
          const newPly: LoomPly = {
            id: newId(),
            kind: 'ply',
            file: plyFile,
            label: `live ${bars}b`,
            role: 'other',
            bus: 'other',
            gain: 1,
            muted: false,
            sourceModel: 'mrt3_live',
          }
          act({ type: 'add_ply', id: partnerNode.id, ply: newPly })
          act({ type: 'toggle_expand', id: partnerNode.id, expanded: true })
          hotSwapNodeOnDecks(partnerNode.id)
          say('loom.status.printedLive', { bars })
        } else {
          const wav = encodeFloat32StereoWav(captured, 48_000)
          const durationSeconds = captured.length / 2 / 48_000
          const title = `Live MRT3 (${bars}b)`
          const entry = await saveGeneratedSong(
            {
              title,
              prompt: `${title}, ${Math.round(bpm)} BPM`,
              model: 'magenta',
              recipe: {
                version: 1,
                engine: 'magenta',
                prompt: title,
                seconds: durationSeconds,
                loras: [],
              },
            },
            wav,
          )
          const id = newId()
          act({
            type: 'add_song',
            id,
            parentId: null,
            file: entry.file,
            title: entry.title,
            bpm: Math.round(bpm),
            durationSeconds,
            prompt: title,
            now: Date.now(),
          })
          act({ type: 'select', id })
          say('loom.status.printedLive', { bars })
        }
      },
      rename: (name: string) => act({ type: 'rename', name }),
      newLoom,
      openLoom,
      duplicateLoom: () => {
        save()
        detach()
        const now = Date.now()
        const { loom } = stateRef.current
        const name = latest.current.t('loom.bar.copyName', { name: loom.name })
        act({ type: 'loom_loaded', loom: { ...loom, id: newId(), name, createdAt: now, updatedAt: now } })
      },
      /** The file goes to the Trash; its songs stay. The newest other loom opens. */
      deleteLoom: async () => {
        const { loom } = stateRef.current
        sentLoom.current = loom
        try {
          await deleteLoomFile(loom.id)
        } catch (error) {
          sentLoom.current = null
          say('loom.status.deleteFailed', { message: errorText(error) })
          return
        }
        const list = await listLooms().catch(() => [])
        setLooms(list)
        const next = list.find((summary) => summary.id !== loom.id)
        if (next) await openLoom(next.id)
        else newLoom()
      },
    }
  }, [act, pending, refreshSongs, save, say])

  // Boot: the newest loom, or a fresh one.
  useEffect(() => {
    let live = true
    listLooms()
      .then(async (list) => {
        if (live) setLooms(list)
        return list.length > 0 ? parseLoom(await readLoom(list[0].id)) : null
      })
      .catch(() => null)
      .then((loom) => {
        if (!live) return
        if (loom) {
          sentLoom.current = loom
          setSavedLoom(loom)
          act({ type: 'loom_loaded', loom })
          refreshSongs()
        } else {
          act({ type: 'loom_new', id: newId(), now: Date.now(), name: latest.current.t('loom.bar.defaultName') })
        }
        bootedRef.current = true
        setBooted(true)
      })
    return () => {
      live = false
    }
  }, [act, refreshSongs])

  // Once, with the latest refresh read through the closure's stable callback.
  useEffect(
    () =>
      subscribeLibraryChanged((library) => {
        if (library === 'songs') refreshSongs()
      }),
    [refreshSongs],
  )

  // Autosave, debounced; the unmount flush keeps the last change of a set.
  useEffect(() => {
    if (!booted) return
    const timer = setTimeout(save, AUTOSAVE_MS)
    return () => clearTimeout(timer)
  }, [state.loom, booted, save])
  useEffect(() => () => save(), [save])
  // Theme → DJ unmounts the booth: no swap stays armed on a deck the loom no
  // longer drives.
  useEffect(() => () => gestures.detach(), [gestures])

  useEffect(() => {
    if (!status) return
    const timer = setTimeout(() => setStatus(null), STATUS_MS)
    return () => clearTimeout(timer)
  }, [status])

  // The shuttle: every deck poll (and every loom change) re-plans both decks.
  const trackA = deckA.track
  const trackB = deckB.track
  useEffect(() => {
    for (const deck of DECKS) gestures.step(deck)
    if (renderAhead) gestures.growAhead()
  }, [state, trackA, trackB, renderAhead, gestures])

  return {
    state,
    progress,
    status,
    looms,
    saved: !booted || state.loom === savedLoom ? ('saved' as const) : ('saving' as const),
    /** A line in the loom bar for 6 s; the newest line replaces the last. */
    say,
    ...gestures,
  }
}

export type LoomControls = ReturnType<typeof useLoom>
