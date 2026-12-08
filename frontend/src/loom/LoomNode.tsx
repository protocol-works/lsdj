import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type DragEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react'
import { useTranslation } from 'react-i18next'

import type { DeckId } from '../audio/types'
import { songDropTarget } from '../generation/library'
import { Button } from '../ui/Button'
import { SegmentedControl } from '../ui/SegmentedControl'
import { Select } from '../ui/Select'
import { Slider } from '../ui/Slider'
import { keyHue } from './keyHue'
import { STEM_PRESETS, type StemModelPresetId } from './loomLibrary'
import {
  effectivePlies,
  MAX_PLIES,
  resolvedPlies,
  type LoomNode as LoomNodeModel,
  type LoomPly,
  type LoomSliceStep,
  type NodeSliceSchedule,
} from './loomState'
import {
  barSeconds,
  fmtClock,
  MIN_BARS,
  nodeEndSeconds,
  nodeStartSeconds,
  RENDER,
  renderEta,
  TAIL_BARS,
} from './timing'

/** A `library_clip_peaks` envelope: per-bucket min/max over the whole clip. */
export type Peaks = { min: ArrayLike<number>; max: ArrayLike<number>; duration: number }
export type PeaksSource = (
  file: string,
  buckets: number,
  library?: 'songs' | 'plies',
) => Promise<Peaks | null>
/** A render in flight, from the render queue's progress ticks. */
export type RenderProgress = { elapsed: number; eta: number }

/** The view's gestures, one stable object for every node (so a node only
 * re-renders when its own data changes). */
export type NodeActions = {
  select: (id: string) => void
  tie: (deck: DeckId, id: string, cut: boolean) => void
  untie: (deck: DeckId, id: string) => void
  cue: (id: string) => void
  wave: (id: string, bar: number) => void
  keep: (id: string) => void
  discard: (id: string) => void
  retry: (id: string) => void
  weave: (id: string, anchor: HTMLElement) => void
  bounce: (id: string) => void
  trimPreview: (id: string, inBar: number, outBar: number) => void
  trimCommit: (id: string) => void
  /** A library song dropped on the node: it becomes the node's next thread. */
  dropSong: (file: string, parentId: string) => void
  /** Multi-ply, slicing & inpainting gestures. */
  toggleExpand?: (id: string) => void
  separateStems?: (id: string, model: StemModelPresetId) => void
  fork?: (id: string) => void
  setPlyMix?: (
    id: string,
    plyId: string,
    patch: { gain?: number; muted?: boolean; solo?: boolean },
  ) => void
  activatePlyTake?: (id: string, plyId: string) => void
  removePly?: (id: string, plyId: string) => void
  dropPly?: (sourceNodeId: string, plyId: string, targetNodeId: string) => void
  openAddLayer?: (id: string, anchor: HTMLElement) => void
  openReplaceLayer?: (id: string, plyId: string, anchor: HTMLElement) => void
  openInpaint?: (
    id: string,
    startBar: number,
    endBar: number,
    plyId: string | null,
    anchor: HTMLElement,
  ) => void
  split?: (id: string, atBar?: number) => void
  setSlices?: (id: string, slices: NodeSliceSchedule | null) => void
}

type LoomNodeProps = {
  node: LoomNodeModel
  /** The layout box, as primitives so an unchanged node skips re-rendering. */
  x: number
  y: number
  width: number
  pxPerBar: number
  onA: boolean
  onB: boolean
  queuedA: boolean
  queuedB: boolean
  cued: boolean
  /** The bar a cue starts from when it is inside the body; null = the join. */
  cueFromBar: number | null
  selected: boolean
  weaving: boolean
  hasChildren: boolean
  /** 1-based position in an open take group, or null. */
  take: number | null
  progress: RenderProgress | undefined
  peaks: PeaksSource
  actions: NodeActions
}

const MIN_BUCKETS = 64
const MAX_BUCKETS = 2048
const TIGHT_PX = 130
const TINY_PX = 64
const MAX_CHOP_STEPS = 16
const PLY_MIME = 'text/lsdj-ply'

/** One bucket per pixel of the whole clip, rounded up to a power of two so
 * a zoom gesture re-fetches a handful of sizes, not one per step. */
const bucketsFor = (clipPx: number) =>
  Math.min(MAX_BUCKETS, Math.max(MIN_BUCKETS, 2 ** Math.ceil(Math.log2(Math.max(1, clipPx)))))

/** The min/max envelope as one closed path in a `buckets × [-1, 1]` box,
 * square-root compressed like the deck overview. */
function wavePath(peaks: Peaks): string {
  const count = Math.min(peaks.min.length, peaks.max.length)
  const top: string[] = []
  const bottom: string[] = []
  for (let i = 0; i < count; i++) {
    const high = Math.sqrt(Math.min(1, Math.max(0, peaks.max[i])))
    const low = Math.sqrt(Math.min(1, Math.max(0, -peaks.min[i])))
    top.push(`${i ? 'L' : 'M'}${i},${(-high).toFixed(3)}`)
    bottom.push(`L${i},${low.toFixed(3)}`)
  }
  return count ? `${top.join('')}${bottom.reverse().join('')}Z` : ''
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function buildLinearSlices(
  node: LoomNodeModel,
  gridBars: 0.25 | 0.5 | 1,
  targetPlyId: string | null = null,
): NodeSliceSchedule {
  const body = Math.max(1, node.out - node.in)
  const totalSteps = Math.min(MAX_CHOP_STEPS, Math.max(1, Math.floor(body / gridBars)))
  const steps: LoomSliceStep[] = Array.from({ length: totalSteps }, (_, i) => ({
    sourceStartBar: node.in + i * gridBars,
    lenBars: gridBars,
  }))
  return { gridBars, targetPlyId, steps }
}

type PlyGroupRow = {
  key: string
  active: LoomPly & { effectiveMuted: boolean }
  takes: (LoomPly & { effectiveMuted: boolean })[]
}

function groupPlyRows(node: LoomNodeModel): PlyGroupRow[] {
  const resolved = resolvedPlies(node)
  const byGroup = new Map<string, (LoomPly & { effectiveMuted: boolean })[]>()
  const rows: PlyGroupRow[] = []
  for (const ply of resolved) {
    if (ply.takeGroup) {
      let list = byGroup.get(ply.takeGroup)
      if (!list) {
        list = []
        byGroup.set(ply.takeGroup, list)
        rows.push({ key: `tg:${ply.takeGroup}`, active: ply, takes: list })
      }
      list.push(ply)
    } else {
      rows.push({ key: ply.id, active: ply, takes: [ply] })
    }
  }
  for (const row of rows) {
    if (row.takes.length > 1) {
      row.active = row.takes.find((p) => !p.muted) ?? row.takes[row.takes.length - 1]
    }
  }
  return rows
}

/** Mini waveform inside a ply row. */
const PlyWave = memo(function PlyWave({
  ply,
  node,
  buckets,
  peaks,
  onShiftSelectBar,
}: {
  ply: LoomPly
  node: LoomNodeModel
  buckets: number
  peaks: PeaksSource
  onShiftSelectBar: (plyId: string, bar: number) => void
}) {
  const [wave, setWave] = useState<{
    file: string
    path: string
    buckets: number
    duration: number
  } | null>(null)

  useEffect(() => {
    let live = true
    const req =
      ply.kind === 'ply' ? peaks(ply.file, buckets, 'plies') : peaks(ply.file, buckets)
    void req.then((fetched) => {
      if (!live || !fetched) return
      setWave({
        file: ply.file,
        path: wavePath(fetched),
        buckets: Math.min(fetched.min.length, fetched.max.length),
        duration: fetched.duration,
      })
    })
    return () => {
      live = false
    }
  }, [ply.file, ply.kind, buckets, peaks])

  const body = Math.max(1, node.out - node.in)
  const shown = wave && wave.file === ply.file && wave.duration > 0 ? wave : null
  const rate = ply.rateRatio && ply.rateRatio > 0 ? ply.rateRatio : 1
  const scaledDuration = shown ? shown.duration / rate : 1
  const viewBox = shown
    ? `${(nodeStartSeconds(node) / scaledDuration) * shown.buckets} -1 ${
        (Math.max(0.001, nodeEndSeconds(node) - nodeStartSeconds(node)) / scaledDuration) *
        shown.buckets
      } 2`
    : '0 -1 1 2'

  const handleClick = (event: MouseEvent<SVGSVGElement>) => {
    if (!event.shiftKey) return
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    if (!(rect.width > 0)) return
    const bar =
      node.in + clamp(Math.floor(((event.clientX - rect.left) / rect.width) * body), 0, body - 1)
    onShiftSelectBar(ply.id, bar)
  }

  return (
    <svg
      className="loom-ply__wave"
      viewBox={viewBox}
      preserveAspectRatio="none"
      aria-hidden="true"
      onClick={handleClick}
    >
      {shown ? <path className="loom-ply__peaks" d={shown.path} /> : null}
    </svg>
  )
})

/** One thread on the loom: its waveform (trimmed to `[in, out]`), head,
 * trim handles, cue marker, tools, expandable Ply Stack drawer, and optional
 * non-destructive Chop Grid. */
export const LoomNode = memo(function LoomNode({
  node,
  x,
  y,
  width,
  pxPerBar,
  onA,
  onB,
  queuedA,
  queuedB,
  cued,
  cueFromBar,
  selected,
  weaving,
  hasChildren,
  take,
  progress,
  peaks,
  actions,
}: LoomNodeProps) {
  const { t } = useTranslation()
  const trim = useRef<{ side: 'in' | 'out'; x: number; in0: number; out0: number } | null>(null)
  const rangeDrag = useRef<{ anchorBar: number; plyId: string | null } | null>(null)
  const [wave, setWave] = useState<{
    file: string
    path: string
    buckets: number
    duration: number
  } | null>(null)
  const [songOver, setSongOver] = useState(false)
  const [plyOver, setPlyOver] = useState(false)
  const [stemModel, setStemModel] = useState<StemModelPresetId>('htdemucs')
  const [barRange, setBarRange] = useState<{
    startBar: number
    endBar: number
    plyId: string | null
  } | null>(null)

  const tied = onA || onB || queuedA || queuedB
  const [ripple, setRipple] = useState({ tied, take, count: 0 })
  if (ripple.tied !== tied || ripple.take !== take) {
    const fire = (tied && !ripple.tied) || (take === null && ripple.take !== null)
    setRipple({ tied, take, count: ripple.count + (fire ? 1 : 0) })
  }

  const ready = node.status === 'ready'
  const ghost = node.status === 'rendering'
  const body = node.out - node.in
  const clipSeconds = node.durationSeconds ?? node.tailSeconds + node.bars * barSeconds(node.bpm)
  const buckets = bucketsFor((clipSeconds / barSeconds(node.bpm)) * pxPerBar)
  const primaryPly = !node.file && node.plies?.length ? node.plies[0] : null
  const file = node.file ?? primaryPly?.file ?? null
  const primaryIsPly = !node.file && primaryPly?.kind === 'ply'

  useEffect(() => {
    if (!file) return
    let live = true
    const req = primaryIsPly ? peaks(file, buckets, 'plies') : peaks(file, buckets)
    void req.then((fetched) => {
      if (!live || !fetched) return
      setWave({
        file,
        path: wavePath(fetched),
        buckets: Math.min(fetched.min.length, fetched.max.length),
        duration: fetched.duration,
      })
    })
    return () => {
      live = false
    }
  }, [file, primaryIsPly, buckets, peaks])

  const plyRows = useMemo(() => groupPlyRows(node), [node])
  const allPlies = useMemo(() => effectivePlies(node), [node])

  const stemOptions = useMemo(
    () => STEM_PRESETS.map((preset) => ({ value: preset.id, label: t(preset.labelKey) })),
    [t],
  )
  const handleStemModel = useCallback((value: string) => {
    const hit = STEM_PRESETS.find((p) => p.id === value)
    if (hit) setStemModel(hit.id)
  }, [])

  const gridOptions = useMemo(
    () => [
      { value: '1', label: t('loom.slicing.grid1') },
      { value: '0.5', label: t('loom.slicing.gridHalf') },
      { value: '0.25', label: t('loom.slicing.gridBeat') },
    ],
    [t],
  )
  const sliceTargetOptions = useMemo(
    () => [
      { value: '', label: t('loom.slicing.targetAll') },
      ...allPlies.map((ply) => ({
        value: ply.id,
        label: t(`loom.plies.roles.${ply.role}`, { defaultValue: ply.label }),
      })),
    ],
    [allPlies, t],
  )
  const handleSliceTarget = useCallback(
    (value: string) => {
      if (!node.slices) return
      actions.setSlices?.(node.id, { ...node.slices, targetPlyId: value || null })
    },
    [actions, node.id, node.slices],
  )

  const handleShiftPlyBar = useCallback((plyId: string, bar: number) => {
    setBarRange((prev) => {
      if (prev && prev.plyId === plyId) {
        const startBar = Math.min(prev.startBar, bar)
        const endBar = Math.max(prev.endBar, bar + 1)
        return { startBar, endBar, plyId }
      }
      return { startBar: bar, endBar: Math.min(node.out, bar + 2), plyId }
    })
  }, [node.out])

  // The visible window is the trimmed body: nominal seconds → a fraction of
  // the clip the envelope spans.
  const shown = wave && wave.file === file && wave.duration > 0 ? wave : null
  const viewBox = shown
    ? `${(nodeStartSeconds(node) / shown.duration) * shown.buckets} -1 ${
        (Math.max(0.001, nodeEndSeconds(node) - nodeStartSeconds(node)) / shown.duration) *
        shown.buckets
      } 2`
    : '0 -1 1 2'

  const startTrim = (side: 'in' | 'out') => (event: PointerEvent<HTMLSpanElement>) => {
    event.stopPropagation()
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    trim.current = { side, x: event.clientX, in0: node.in, out0: node.out }
  }
  const moveTrim = (event: PointerEvent<HTMLSpanElement>) => {
    const drag = trim.current
    if (!drag) return
    const delta = Math.round((event.clientX - drag.x) / pxPerBar)
    const minBody = Math.min(MIN_BARS, node.bars)
    if (drag.side === 'in') {
      actions.trimPreview(node.id, clamp(drag.in0 + delta, 0, drag.out0 - minBody), drag.out0)
    } else {
      actions.trimPreview(node.id, drag.in0, clamp(drag.out0 + delta, drag.in0 + minBody, node.bars))
    }
  }
  const endTrim = () => {
    if (!trim.current) return
    trim.current = null
    actions.trimCommit(node.id)
  }

  const onDragStart = (event: DragEvent<HTMLDivElement>) => {
    if (trim.current) {
      event.preventDefault()
      return
    }
    event.dataTransfer.setData('text/plain', `loom:${node.id}`)
    event.dataTransfer.setData('text/lsdj-node', node.id)
    event.dataTransfer.effectAllowed = 'link'
  }

  const barFromWaveEvent = (
    event: { clientX: number; currentTarget: SVGSVGElement },
  ): number | null => {
    const rect = event.currentTarget.getBoundingClientRect()
    if (!(rect.width > 0)) return null
    return node.in + clamp(Math.floor(((event.clientX - rect.left) / rect.width) * body), 0, body - 1)
  }

  const onWavePointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (!ready || !event.shiftKey) return
    const bar = barFromWaveEvent(event)
    if (bar === null) return
    event.stopPropagation()
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    rangeDrag.current = { anchorBar: bar, plyId: null }
    setBarRange({ startBar: bar, endBar: Math.min(node.out, bar + 1), plyId: null })
  }

  const onWavePointerMove = (event: PointerEvent<SVGSVGElement>) => {
    if (!rangeDrag.current) return
    const bar = barFromWaveEvent(event)
    if (bar === null) return
    const startBar = Math.min(rangeDrag.current.anchorBar, bar)
    const endBar = Math.min(node.out, Math.max(rangeDrag.current.anchorBar, bar) + 1)
    setBarRange({ startBar, endBar, plyId: rangeDrag.current.plyId })
  }

  const onWavePointerUp = () => {
    rangeDrag.current = null
  }

  const onWaveClick = (event: MouseEvent<SVGSVGElement>) => {
    if (!ready) return
    event.stopPropagation()
    if (event.shiftKey) {
      const bar = barFromWaveEvent(event)
      if (bar !== null) {
        setBarRange((prev) =>
          prev && prev.plyId === null
            ? {
                startBar: Math.min(prev.startBar, bar),
                endBar: Math.min(node.out, Math.max(prev.endBar, bar + 1)),
                plyId: null,
              }
            : { startBar: bar, endBar: Math.min(node.out, bar + 2), plyId: null },
        )
      }
      return
    }
    const bar = barFromWaveEvent(event)
    if (bar !== null) actions.wave(node.id, bar)
  }

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (
      (event.target as Element).closest(
        'button, input, select, label, .loom-node__handle, .loom-node__drawer, .loom-node__chop, .loom-node__inpaint-pill',
      )
    ) {
      return
    }
    actions.select(node.id)
  }

  const songDrop = songDropTarget(setSongOver, (song) => actions.dropSong(song, node.id))

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (actions.dropPly && Array.from(event.dataTransfer.types).includes(PLY_MIME)) {
      event.preventDefault()
      event.stopPropagation()
      setPlyOver(true)
      return
    }
    songDrop.onDragOver(event)
  }

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (plyOver && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setPlyOver(false)
    }
    songDrop.onDragLeave(event)
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    const rawPly = actions.dropPly ? event.dataTransfer.getData(PLY_MIME) : ''
    if (rawPly && actions.dropPly) {
      event.preventDefault()
      event.stopPropagation()
      setPlyOver(false)
      try {
        const parsed = JSON.parse(rawPly) as { nodeId?: string; plyId?: string }
        if (parsed.nodeId && parsed.plyId) {
          actions.dropPly(parsed.nodeId, parsed.plyId, node.id)
        }
      } catch {
        // ignore malformed drag payload
      }
      return
    }
    songDrop.onDrop(event)
  }

  const meta = (() => {
    if (ghost) {
      const eta =
        progress?.eta ??
        renderEta({
          bars: node.bars,
          tailBars: node.parentId ? TAIL_BARS : 0,
          bpm: node.bpm,
          loras: node.loras,
        })
      const time = fmtClock(eta - (progress?.elapsed ?? 0))
      const merging =
        progress && node.loras.length > 0 && progress.elapsed < RENDER.mergePerLora * node.loras.length
      const label = t(
        !progress ? 'loom.node.queued' : merging ? 'loom.node.merging' : 'loom.node.rendering',
        { time },
      )
      return node.auto ? t('loom.node.autoLabel', { label }) : label
    }
    if (node.status === 'failed') return t('loom.node.failed', { error: node.error ?? '' })
    if (node.status === 'missing') return t('loom.node.missing')
    const parts = [
      node.engine === 'mrt3' ? t('loom.weave.engineMrt3') : null,
      node.auto ? t('loom.node.auto') : null,
      node.loras.length > 0 ? t('loom.node.lora') : null,
      node.key ?? null,
      body < node.bars
        ? t('loom.node.trimmedBars', { length: body, bars: node.bars })
        : t('loom.node.bars', { bars: node.bars }),
      plyRows.length > 1 ? `${plyRows.length}p` : null,
      take ? t('loom.node.take', { index: take }) : null,
    ]
    return parts.filter(Boolean).join(' · ')
  })()
  const metaTitle = [
    t('loom.node.seed', { seed: node.seed }),
    ...node.loras.map((lora) =>
      t('loom.node.loraTitle', { name: lora.name, strength: lora.strength }),
    ),
  ].join(' · ')

  const hue = keyHue(node.key)
  const classes = [
    'loom-node',
    onA && 'loom-node--on-a',
    onB && 'loom-node--on-b',
    queuedA && 'loom-node--q-a',
    queuedB && 'loom-node--q-b',
    cued && 'loom-node--cued',
    cued && cueFromBar !== null && 'loom-node--from',
    (selected || weaving) && 'loom-node--selected',
    (songOver || plyOver) && 'loom-node--drop',
    node.expanded && 'loom-node--expanded',
    ghost && 'loom-node--ghost',
    node.status === 'failed' && 'loom-node--failed',
    node.status === 'missing' && 'loom-node--missing',
    take !== null && 'loom-node--take',
    width < TIGHT_PX && 'loom-node--tight',
    width < TINY_PX && 'loom-node--tiny',
  ]
    .filter(Boolean)
    .join(' ')
  const style = { left: x, top: y, width, '--loom-node-hue': hue ?? undefined } as CSSProperties

  const cueLabel =
    cueFromBar !== null
      ? t('loom.node.cueFrom', { bar: cueFromBar - node.in + 1 })
      : t(node.parentId || node.in > 0 ? 'loom.node.cueJoin' : 'loom.node.cueTop')
  const tieButton = (deck: DeckId, queued: boolean) => (
    <Button
      title={t(queued ? 'loom.tools.untieHint' : 'loom.tools.tieHint', {
        deck: t(deck === 'a' ? 'mixer.deckA' : 'mixer.deckB'),
      })}
      onClick={(event) =>
        queued ? actions.untie(deck, node.id) : actions.tie(deck, node.id, event.shiftKey)
      }
    >
      {t(
        queued
          ? deck === 'a'
            ? 'loom.tools.untieA'
            : 'loom.tools.untieB'
          : deck === 'a'
            ? 'loom.tools.tieA'
            : 'loom.tools.tieB',
      )}
    </Button>
  )
  const discardButton = (
    <Button
      aria-label={t('loom.tools.discard')}
      title={t('loom.tools.discard')}
      onClick={() => actions.discard(node.id)}
    >
      {t('loom.tools.discardMark')}
    </Button>
  )

  const selectedPlyRole =
    barRange?.plyId
      ? allPlies.find((p) => p.id === barRange.plyId)?.role ?? null
      : null

  return (
    <div
      className={classes}
      style={style}
      role="group"
      aria-label={node.prompt}
      tabIndex={0}
      draggable
      onDragStart={onDragStart}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      onClick={onClick}
    >
      <svg
        className="loom-node__wave"
        viewBox={viewBox}
        preserveAspectRatio="none"
        aria-hidden="true"
        onPointerDown={onWavePointerDown}
        onPointerMove={onWavePointerMove}
        onPointerUp={onWavePointerUp}
        onPointerCancel={onWavePointerUp}
        onClick={onWaveClick}
      >
        {shown ? (
          <>
            <path className="loom-node__peaks" d={shown.path} />
            <path className="loom-node__body" d={shown.path} transform="scale(1 .55)" />
          </>
        ) : null}
      </svg>
      {ready && barRange ? (
        <div
          className="loom-node__range"
          style={{
            left: `${((barRange.startBar - node.in) / Math.max(1, body)) * 100}%`,
            width: `${((barRange.endBar - barRange.startBar) / Math.max(1, body)) * 100}%`,
          }}
        />
      ) : null}
      {ready && barRange && actions.openInpaint ? (
        <div className="loom-node__inpaint-pill">
          <Button
            variant="primary"
            onClick={(event) =>
              actions.openInpaint?.(
                node.id,
                barRange.startBar,
                barRange.endBar,
                barRange.plyId,
                event.currentTarget,
              )
            }
          >
            {selectedPlyRole
              ? t('loom.inpaint.plyButton', {
                  role: t(`loom.plies.roles.${selectedPlyRole}`),
                  start: barRange.startBar - node.in + 1,
                  end: barRange.endBar - node.in,
                })
              : t('loom.inpaint.button', {
                  start: barRange.startBar - node.in + 1,
                  end: barRange.endBar - node.in,
                })}
          </Button>
          <Button
            aria-label={t('loom.inpaint.clearSelection')}
            title={t('loom.inpaint.clearSelection')}
            onClick={() => setBarRange(null)}
          >
            {t('loom.tools.discardMark')}
          </Button>
        </div>
      ) : null}
      <div className="loom-node__head">
        <span className="loom-node__prompt" title={node.prompt}>
          {node.prompt}
        </span>
        <span className="loom-node__meta" title={ready ? metaTitle : node.error}>
          {meta}
        </span>
      </div>
      {ready ? (
        <>
          <span
            className={`loom-node__handle loom-node__handle--in${node.in > 0 ? ' loom-node__handle--set' : ''}`}
            title={t('loom.node.trimIn')}
            onPointerDown={startTrim('in')}
            onPointerMove={moveTrim}
            onPointerUp={endTrim}
            onPointerCancel={endTrim}
          />
          {/* A parent's out-point is where its children start: not trimmable. */}
          {hasChildren ? null : (
            <span
              className={`loom-node__handle loom-node__handle--out${node.out < node.bars ? ' loom-node__handle--set' : ''}`}
              title={t('loom.node.trimOut')}
              onPointerDown={startTrim('out')}
              onPointerMove={moveTrim}
              onPointerUp={endTrim}
              onPointerCancel={endTrim}
            />
          )}
        </>
      ) : null}
      {cued && cueFromBar !== null ? (
        <i
          className="loom-node__cue-point"
          style={{ left: `${((cueFromBar - node.in) / body) * 100}%` }}
        />
      ) : null}
      {cued ? <span className="loom-node__cue-label">{cueLabel}</span> : null}
      {ripple.count > 0 ? (
        <i key={ripple.count} className="loom-node__ripple" aria-hidden="true" />
      ) : null}
      {ghost ? (
        <div className="loom-node__progress">
          <i
            style={{
              width: `${progress ? clamp(progress.elapsed / progress.eta, 0, 1) * 100 : 0}%`,
            }}
          />
        </div>
      ) : null}
      <div className="loom-node__tools">
        {ready ? (
          <>
            {take !== null ? (
              <>
                <Button title={t('loom.tools.keepHint')} onClick={() => actions.keep(node.id)}>
                  {t('loom.tools.keep')}
                </Button>
                {discardButton}
              </>
            ) : null}
            {actions.toggleExpand ? (
              <Button
                lit={Boolean(node.expanded)}
                aria-expanded={Boolean(node.expanded)}
                title={t('loom.plies.toggleHint')}
                onClick={() => actions.toggleExpand?.(node.id)}
              >
                {t('loom.plies.toggle', {
                  count: plyRows.length,
                  mark: t(
                    node.expanded ? 'loom.plies.expandedMark' : 'loom.plies.collapsedMark',
                  ),
                })}
              </Button>
            ) : null}
            {actions.separateStems && !node.expanded && plyRows.length <= 1 ? (
              <Button
                disabled={Boolean(node.separatingStems)}
                title={t('loom.plies.separateStemsHint', { model: stemModel })}
                onClick={() => actions.separateStems?.(node.id, stemModel)}
              >
                {t(
                  node.separatingStems
                    ? 'loom.plies.separatingStems'
                    : 'loom.plies.separateStems',
                )}
              </Button>
            ) : null}
            <Button
              lit={cued}
              aria-pressed={cued}
              title={t('loom.tools.cueHint')}
              onClick={() => actions.cue(node.id)}
            >
              {t('loom.tools.cue')}
            </Button>
            {tieButton('a', queuedA)}
            {tieButton('b', queuedB)}
            {actions.split && body >= MIN_BARS * 2 ? (
              <Button
                title={t('loom.slicing.splitHint')}
                onClick={() =>
                  actions.split?.(
                    node.id,
                    cueFromBar !== null &&
                      cueFromBar >= node.in + MIN_BARS &&
                      cueFromBar <= node.out - MIN_BARS
                      ? cueFromBar
                      : undefined,
                  )
                }
              >
                {t('loom.slicing.split')}
              </Button>
            ) : null}
            {actions.setSlices ? (
              <Button
                lit={Boolean(node.slices)}
                aria-pressed={Boolean(node.slices)}
                title={t('loom.slicing.chopHint')}
                onClick={() =>
                  actions.setSlices?.(
                    node.id,
                    node.slices ? null : buildLinearSlices(node, 1, null),
                  )
                }
              >
                {t('loom.slicing.chop')}
              </Button>
            ) : null}
            {actions.fork ? (
              <Button
                aria-label={t('loom.plies.fork')}
                title={t('loom.plies.fork')}
                onClick={() => actions.fork?.(node.id)}
              >
                {t('loom.plies.forkMark')}
              </Button>
            ) : null}
            <Button
              aria-label={t('loom.tools.weave')}
              title={t('loom.tools.weave')}
              onClick={(event) => actions.weave(node.id, event.currentTarget)}
            >
              {t('loom.tools.weaveMark')}
            </Button>
            <Button
              aria-label={t('loom.bounce.path')}
              title={t('loom.bounce.path')}
              onClick={() => actions.bounce(node.id)}
            >
              {t('loom.bounce.pathMark')}
            </Button>
          </>
        ) : node.status === 'failed' ? (
          <>
            <Button onClick={() => actions.retry(node.id)}>{t('loom.tools.retry')}</Button>
            {discardButton}
          </>
        ) : (
          discardButton
        )}
      </div>

      {ready && node.slices && actions.setSlices ? (
        <div className="loom-node__chop" role="group" aria-label={t('loom.slicing.gridLabel')}>
          <SegmentedControl
            label={t('loom.slicing.gridLabel')}
            value={String(node.slices.gridBars)}
            options={gridOptions}
            onChange={(val) => {
              const grid = val === '0.25' ? 0.25 : val === '0.5' ? 0.5 : 1
              actions.setSlices?.(
                node.id,
                buildLinearSlices(node, grid, node.slices?.targetPlyId ?? null),
              )
            }}
          />
          {allPlies.length > 1 ? (
            <Select
              label={t('loom.slicing.targetAll')}
              value={node.slices.targetPlyId ?? ''}
              options={sliceTargetOptions}
              onChange={handleSliceTarget}
            />
          ) : null}
          <div className="loom-node__chop-steps">
            {node.slices.steps.slice(0, MAX_CHOP_STEPS).map((step, idx) => {
              const sched = node.slices!
              const sliceNum =
                step.sourceStartBar === null
                  ? null
                  : Math.round((step.sourceStartBar - node.in) / sched.gridBars) + 1
              return (
                <Button
                  key={idx}
                  lit={step.sourceStartBar !== null}
                  title={t('loom.slicing.stepHint', { index: idx + 1 })}
                  onClick={(event) => {
                    const steps = [...sched.steps]
                    if (event.shiftKey) {
                      steps[idx] = {
                        ...step,
                        sourceStartBar:
                          step.sourceStartBar === null
                            ? node.in + (idx % Math.max(1, steps.length)) * sched.gridBars
                            : null,
                      }
                    } else {
                      const total = Math.max(1, Math.floor(body / sched.gridBars))
                      const curIdx =
                        step.sourceStartBar === null
                          ? -1
                          : Math.round((step.sourceStartBar - node.in) / sched.gridBars)
                      const nextIdx = (curIdx + 1) % total
                      steps[idx] = {
                        ...step,
                        sourceStartBar: node.in + nextIdx * sched.gridBars,
                      }
                    }
                    actions.setSlices?.(node.id, { ...sched, steps })
                  }}
                >
                  {sliceNum === null ? t('loom.slicing.restMark') : String(sliceNum)}
                </Button>
              )
            })}
          </div>
          <div className="loom-node__chop-actions">
            <Button
              onClick={() => {
                const sched = node.slices!
                const first = sched.steps[0]?.sourceStartBar ?? node.in
                const steps = sched.steps.map((s, i) =>
                  i < Math.min(4, sched.steps.length) ? { ...s, sourceStartBar: first } : s,
                )
                actions.setSlices?.(node.id, { ...sched, steps })
              }}
            >
              {t('loom.slicing.stutter')}
            </Button>
            <Button
              onClick={() => {
                const sched = node.slices!
                actions.setSlices?.(node.id, { ...sched, steps: [...sched.steps].reverse() })
              }}
            >
              {t('loom.slicing.reverse')}
            </Button>
            <Button
              onClick={() => {
                const sched = node.slices!
                actions.setSlices?.(
                  node.id,
                  buildLinearSlices(node, sched.gridBars, sched.targetPlyId),
                )
              }}
            >
              {t('loom.slicing.reset')}
            </Button>
            <Button
              aria-label={t('loom.slicing.clear')}
              title={t('loom.slicing.clear')}
              onClick={() => actions.setSlices?.(node.id, null)}
            >
              {t('loom.tools.discardMark')}
            </Button>
          </div>
        </div>
      ) : null}

      {ready && node.expanded ? (
        <div
          className="loom-node__drawer"
          style={{ top: node.slices ? 'calc(100% + 48px)' : 'calc(100% + 6px)' }}
        >
          <div className="loom-node__plies">
            {plyRows.map(({ key, active, takes }) => {
              const roleLabel = t(`loom.plies.roles.${active.role}`, {
                defaultValue: active.label,
              })
              return (
                <div
                  key={key}
                  className={`loom-ply${active.effectiveMuted ? ' loom-ply--muted' : ''}`}
                >
                  <span
                    className={`loom-ply__role loom-ply__role--${active.role}`}
                    draggable
                    title={t('loom.plies.dragHint', { role: roleLabel })}
                    onDragStart={(event) => {
                      event.stopPropagation()
                      event.dataTransfer.setData(
                        PLY_MIME,
                        JSON.stringify({ nodeId: node.id, plyId: active.id }),
                      )
                      event.dataTransfer.setData('text/plain', `ply:${node.id}:${active.id}`)
                      event.dataTransfer.effectAllowed = 'copyLink'
                    }}
                  >
                    {roleLabel}
                  </span>
                  {takes.length > 1 ? (
                    <span className="loom-ply__takes">
                      {takes.map((tp, idx) => (
                        <Button
                          key={tp.id}
                          lit={tp.id === active.id}
                          title={t('loom.plies.takeHint', { index: idx + 1 })}
                          onClick={() => actions.activatePlyTake?.(node.id, tp.id)}
                        >
                          {t('loom.plies.take', { index: idx + 1 })}
                        </Button>
                      ))}
                    </span>
                  ) : null}
                  <PlyWave
                    ply={active}
                    node={node}
                    buckets={buckets}
                    peaks={peaks}
                    onShiftSelectBar={handleShiftPlyBar}
                  />
                  <Button
                    lit={active.muted}
                    aria-pressed={active.muted}
                    aria-label={t('loom.plies.muteHint', { role: roleLabel })}
                    title={t('loom.plies.muteHint', { role: roleLabel })}
                    onClick={() =>
                      actions.setPlyMix?.(node.id, active.id, { muted: !active.muted })
                    }
                  >
                    {t('loom.plies.mute')}
                  </Button>
                  <Button
                    lit={Boolean(active.solo)}
                    aria-pressed={Boolean(active.solo)}
                    aria-label={t('loom.plies.soloHint', { role: roleLabel })}
                    title={t('loom.plies.soloHint', { role: roleLabel })}
                    onClick={() =>
                      actions.setPlyMix?.(node.id, active.id, { solo: !active.solo })
                    }
                  >
                    {t('loom.plies.solo')}
                  </Button>
                  <div className="loom-ply__gain">
                    <Slider
                      label={t('loom.plies.gainLabel', { role: roleLabel })}
                      min={0}
                      max={1.5}
                      step={0.05}
                      value={active.gain}
                      onChange={(gain) => actions.setPlyMix?.(node.id, active.id, { gain })}
                    />
                  </div>
                  {actions.openReplaceLayer ? (
                    <Button
                      aria-label={t('loom.plies.replaceLayerHint', { role: roleLabel })}
                      title={t('loom.plies.replaceLayerHint', { role: roleLabel })}
                      onClick={(event) =>
                        actions.openReplaceLayer?.(node.id, active.id, event.currentTarget)
                      }
                    >
                      {t('loom.plies.replaceLayer')}
                    </Button>
                  ) : null}
                  {allPlies.length > 1 && actions.removePly ? (
                    <Button
                      aria-label={t('loom.plies.removePly', { role: roleLabel })}
                      title={t('loom.plies.removePly', { role: roleLabel })}
                      onClick={() => actions.removePly?.(node.id, active.id)}
                    >
                      {t('loom.tools.discardMark')}
                    </Button>
                  ) : null}
                </div>
              )
            })}
          </div>
          <div className="loom-node__drawer-bar">
            {actions.separateStems ? (
              <div className="loom-node__stems-bar">
                <Select
                  label={t('loom.plies.modelLabel')}
                  value={stemModel}
                  options={stemOptions}
                  disabled={Boolean(node.separatingStems)}
                  onChange={handleStemModel}
                />
                <Button
                  disabled={Boolean(node.separatingStems)}
                  title={t('loom.plies.separateStemsHint', { model: stemModel })}
                  onClick={() => actions.separateStems?.(node.id, stemModel)}
                >
                  {t(
                    node.separatingStems
                      ? 'loom.plies.separatingStems'
                      : 'loom.plies.separateStems',
                  )}
                </Button>
              </div>
            ) : null}
            {actions.openAddLayer && allPlies.length < MAX_PLIES ? (
              <Button
                title={t('loom.plies.addLayerHint')}
                onClick={(event) => actions.openAddLayer?.(node.id, event.currentTarget)}
              >
                {t('loom.plies.addLayer')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
})
