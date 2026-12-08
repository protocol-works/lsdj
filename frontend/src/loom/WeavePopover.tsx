import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type RefObject,
} from 'react'
import { useTranslation } from 'react-i18next'

import type { DeckId } from '../audio/types'
import { Sa3AdvancedControls } from '../generation/Sa3AdvancedControls'
import {
  DEFAULT_SA3_STEERING,
  parseFixedSeed,
  type Sa3SteeringDraft,
} from '../generation/songGeneration'
import { stackForKind, useLoras, useLoraStack, type LoraChoice } from '../models/useLoras'
import { AnchoredPanel } from '../ui/AnchoredPanel'
import { Button } from '../ui/Button'
import { LoraControl } from '../ui/LoraControl'
import { SegmentedControl } from '../ui/SegmentedControl'
import { Select } from '../ui/Select'
import { Slider } from '../ui/Slider'
import { Switch } from '../ui/Switch'
import { TextField } from '../ui/TextField'
import {
  effectivePlies,
  nodeById,
  type LoomEngine,
  type LoomNode,
  type PlyRole,
  type PromptChip,
} from './loomState'
import type { WeaveTarget } from './LoomView'
import {
  barSeconds,
  DEFAULT_BARS,
  DEFAULT_BPM,
  fmtClock,
  lateBy,
  nodeStartSeconds,
  RENDER,
  renderEta,
  TAIL_BARS,
} from './timing'

/** What a weave, A2A layer render, or inpaint asks for. */
export type WeaveForm = {
  prompt: string
  takes: number
  bars: number
  bpm: number
  loras: LoraChoice[]
  sa3: LoomNode['sa3']
  seed: number | null
  tieTo: DeckId | null
  engine?: LoomEngine
  prompts?: PromptChip[]
  morphPrompts?: boolean
  role?: string
  refPlyIds?: string[]
  denoise?: number
}

/** A deck on the parent: it can be tied at once, and when it plays the
 * popover says whether the render beats it to the seam. */
export type WeaveDeck = { deck: DeckId; secondsToSeam: number | null }

const TAKES = ['1', '2', '3', '4'].map((value) => ({ value, label: value }))
const BARS = ['8', '16', '32'].map((value) => ({ value, label: value }))
const TEMPO_MIN = 40
const TEMPO_MAX = 300
const MRT3_ROLES = [
  'drums',
  'bass',
  'other',
  'bass+drums',
  'bass+other',
  'drums+other',
  'bass+drums+other',
]
const SA3_ROLES: PlyRole[] = ['drums', 'bass', 'other', 'vocals']

let chipSeq = 0
const nextChipId = () => `chip-${++chipSeq}`

const freshTextChip = (text = '', weight = 1): PromptChip => ({
  id: nextChipId(),
  kind: 'text',
  text,
  weight,
  endWeight: weight,
})

function mapRoleToMrt3(role: PlyRole | undefined): string {
  if (role === 'drums' || role === 'bass' || role === 'other') return role
  return 'other'
}

/** The weave / layer / inpaint popover, anchored to the button that opened it:
 * weighted text + audio prompt stack (with optional Bar 1 → Bar N morphing on
 * MRT3), engine toggle (SA3 | MRT3), target stem role & reference-ply selection
 * for A2A layering, takes, bars, LoRA stack, and SA3 settings. */
export function WeavePopover({
  open,
  anchorRef,
  parent,
  target,
  nodes = [],
  decks,
  onWeave,
  onClose,
}: {
  open: boolean
  anchorRef: RefObject<HTMLElement | null>
  parent: LoomNode | null
  target?: WeaveTarget | null
  nodes?: LoomNode[]
  decks: WeaveDeck[]
  onWeave: (form: WeaveForm) => void
  onClose: () => void
}) {
  const { t } = useTranslation()
  const loras = useLoras()
  const stack = useLoraStack()

  const mode = target?.mode ?? 'weave'
  const isLayer = mode === 'add_ply' || mode === 'replace_ply'
  const isInpaint = mode === 'inpaint' || mode === 'bridge_seam'

  const [chips, setChips] = useState<PromptChip[]>(() => [freshTextChip('', 1)])
  const [morphPrompts, setMorphPrompts] = useState(false)
  const [engine, setEngine] = useState<LoomEngine>('sa3')
  const [role, setRole] = useState<string>('drums')
  const [refPlyIds, setRefPlyIds] = useState<string[]>([])
  const [denoise, setDenoise] = useState(0.75)
  const [takes, setTakes] = useState(3)
  const [bars, setBars] = useState(DEFAULT_BARS)
  const [tempo, setTempo] = useState(String(DEFAULT_BPM))
  const [steering, setSteering] = useState<Sa3SteeringDraft>(DEFAULT_SA3_STEERING)
  const bodyRef = useRef<HTMLDivElement>(null)

  const parentPlies = useMemo(() => (parent ? effectivePlies(parent) : []), [parent])

  // Re-initialize context-sensitive defaults (engine, target role, reference
  // plies) each time the popover opens onto a new target.
  const [prevTargetKey, setPrevTargetKey] = useState('')
  const targetKey = open ? JSON.stringify(target ?? { mode: 'weave' }) : ''
  if (targetKey !== prevTargetKey) {
    setPrevTargetKey(targetKey)
    if (open) {
      if (mode === 'add_ply') {
        setEngine('mrt3')
        setRole('drums')
        setRefPlyIds(parentPlies.filter((p) => !p.muted).map((p) => p.id))
      } else if (mode === 'replace_ply' && target?.mode === 'replace_ply') {
        const replaced = parentPlies.find((p) => p.id === target.targetPlyId)
        setEngine('mrt3')
        setRole(mapRoleToMrt3(replaced?.role))
        setRefPlyIds(
          parentPlies
            .filter((p) => !p.muted && p.id !== target.targetPlyId)
            .map((p) => p.id),
        )
      } else if (mode === 'inpaint' && target?.mode === 'inpaint') {
        setEngine(target.targetPlyId ? 'mrt3' : 'sa3')
      } else if (mode === 'bridge_seam') {
        setEngine('sa3')
      } else {
        setEngine('sa3')
      }
    }
  }

  useEffect(() => {
    if (open) bodyRef.current?.querySelector('input')?.focus()
  }, [open])

  const engineOptions = useMemo(
    () => [
      { value: 'sa3', label: t('loom.weave.engineSa3') },
      { value: 'mrt3', label: t('loom.weave.engineMrt3') },
    ],
    [t],
  )

  const roleOptions = useMemo(
    () =>
      engine === 'mrt3'
        ? MRT3_ROLES.map((r) => ({ value: r, label: r }))
        : SA3_ROLES.map((r) => ({ value: r, label: t(`loom.plies.roles.${r}`) })),
    [engine, t],
  )
  const handleRoleChange = useCallback((value: string) => setRole(value), [])

  const bpm = parent ? parent.bpm : Number(tempo)
  const tempoValid = Number.isFinite(bpm) && bpm >= TEMPO_MIN && bpm <= TEMPO_MAX

  const activeChips = chips.filter(
    (c) => (c.kind === 'audio' && c.audioSource) || c.text.trim() !== '',
  )
  const joinedPrompt =
    activeChips
      .map((c) => c.text.trim())
      .filter(Boolean)
      .join(', ') ||
    parent?.prompt ||
    (isLayer ? role : '')
  const resolvedPrompt =
    chips.length === 1 && chips[0].kind === 'text'
      ? chips[0].text.trim() || parent?.prompt || (isLayer ? role : '')
      : joinedPrompt

  const seedValid =
    steering.seed.mode === 'random' || parseFixedSeed(steering.seed.value) !== null
  const valid =
    (resolvedPrompt !== '' || activeChips.some((c) => c.kind === 'audio')) &&
    tempoValid &&
    seedValid
  const requestLoras = engine === 'sa3' ? stackForKind(stack.stack, loras, 'track') : []

  const effectiveBars =
    mode === 'bridge_seam'
      ? TAIL_BARS
      : mode === 'inpaint' && target?.mode === 'inpaint'
        ? Math.max(1, target.endBar - target.startBar)
        : isLayer && parent
          ? parent.out - parent.in
          : bars

  const eta = renderEta({
    bars: effectiveBars,
    tailBars: mode === 'weave' && parent ? TAIL_BARS : 0,
    bpm: tempoValid ? bpm : DEFAULT_BPM,
    loras: requestLoras,
  })
  const seconds = Math.round(
    effectiveBars * barSeconds(tempoValid ? bpm : DEFAULT_BPM),
  )
  const etaLine = [
    mode === 'weave' && takes > 1
      ? t('loom.weave.etaTakes', {
          seconds,
          bpm: tempoValid ? bpm : DEFAULT_BPM,
          time: fmtClock(eta),
          total: fmtClock(eta * takes),
          takes,
        })
      : t('loom.weave.eta', {
          seconds,
          bpm: tempoValid ? bpm : DEFAULT_BPM,
          time: fmtClock(eta),
        }),
    ...decks.flatMap(({ deck, secondsToSeam }) => {
      if (secondsToSeam === null) return []
      const letter = t(deck === 'a' ? 'mixer.deckA' : 'mixer.deckB')
      const late = lateBy(eta, secondsToSeam)
      return [
        late > 0
          ? t('loom.weave.late', {
              deck: letter,
              time: fmtClock(secondsToSeam),
              late: fmtClock(late),
            })
          : t('loom.weave.inTime', { deck: letter, time: fmtClock(secondsToSeam) }),
      ]
    }),
  ].join(' · ')
  const late = decks.some(
    ({ secondsToSeam }) => secondsToSeam !== null && lateBy(eta, secondsToSeam) > 0,
  )

  const handleDropAudioChip = (event: DragEvent<HTMLDivElement>) => {
    const rawPly = event.dataTransfer.getData('text/lsdj-ply')
    if (rawPly) {
      event.preventDefault()
      event.stopPropagation()
      try {
        const parsed = JSON.parse(rawPly) as { nodeId?: string; plyId?: string }
        const srcNode = parsed.nodeId ? nodeById(nodes, parsed.nodeId) : null
        const ply =
          srcNode && parsed.plyId
            ? effectivePlies(srcNode).find((p) => p.id === parsed.plyId)
            : null
        if (srcNode && ply) {
          const start = nodeStartSeconds(srcNode)
          setChips((prev) => [
            ...prev,
            {
              id: nextChipId(),
              kind: 'audio',
              text: `${srcNode.prompt} (${ply.label})`,
              audioSource: {
                kind: ply.kind,
                name: ply.file,
                startSeconds: start,
                endSeconds: start + 8,
              },
              weight: 0.6,
              endWeight: 0.6,
            },
          ])
        }
      } catch {
        // ignore malformed payload
      }
      return
    }
    const rawNodeId = event.dataTransfer.getData('text/lsdj-node')
    if (rawNodeId) {
      event.preventDefault()
      event.stopPropagation()
      const srcNode = nodeById(nodes, rawNodeId)
      const primary = srcNode ? effectivePlies(srcNode)[0] : null
      if (srcNode && primary) {
        const start = nodeStartSeconds(srcNode)
        setChips((prev) => [
          ...prev,
          {
            id: nextChipId(),
            kind: 'audio',
            text: srcNode.prompt,
            audioSource: {
              kind: primary.kind,
              name: primary.file,
              startSeconds: start,
              endSeconds: start + 8,
            },
            weight: 0.6,
            endWeight: 0.6,
          },
        ])
      }
    }
  }

  const submit = (tieTo: DeckId | null) => {
    if (!valid) return
    const guided = steering.guidance === 'on'
    const hasCustomPromptStack =
      chips.length > 1 || (chips.length === 1 && chips[0].kind === 'audio')
    const form: WeaveForm = {
      prompt: resolvedPrompt || 'audio blend',
      takes: mode === 'weave' ? takes : 1,
      bars: effectiveBars,
      bpm,
      loras: requestLoras,
      sa3: guided
        ? {
            cfg: steering.cfg,
            apg: steering.apg,
            negativePrompt: steering.negativePrompt.trim() || undefined,
          }
        : {},
      seed: steering.seed.mode === 'fixed' ? parseFixedSeed(steering.seed.value) : null,
      tieTo,
    }
    if (engine !== 'sa3') form.engine = engine
    if (hasCustomPromptStack) {
      form.prompts = chips.filter(
        (c) => (c.kind === 'audio' && c.audioSource) || c.text.trim() !== '',
      )
    }
    if (morphPrompts && engine === 'mrt3' && hasCustomPromptStack) {
      form.morphPrompts = true
    }
    if (isLayer) {
      form.role = role
      form.refPlyIds = refPlyIds
      if (engine === 'sa3') form.denoise = denoise
    } else if (isInpaint) {
      if (engine === 'mrt3') form.role = role
    }
    onWeave(form)
    setChips([freshTextChip('', 1)])
    setMorphPrompts(false)
    onClose()
  }

  const title = (() => {
    if (mode === 'add_ply' && parent) {
      return t('loom.weave.addLayerTitle', { prompt: parent.prompt })
    }
    if (mode === 'replace_ply' && target?.mode === 'replace_ply' && parent) {
      const replaced = parentPlies.find((p) => p.id === target.targetPlyId)
      return t('loom.weave.replaceLayerTitle', {
        role: replaced ? t(`loom.plies.roles.${replaced.role}`) : role,
        prompt: parent.prompt,
      })
    }
    if (mode === 'inpaint' && target?.mode === 'inpaint' && parent) {
      return t('loom.inpaint.inpaintTitle', {
        start: target.startBar - parent.in + 1,
        end: target.endBar - parent.in,
      })
    }
    if (mode === 'bridge_seam') {
      return t('loom.inpaint.bridgeTitle', { bars: TAIL_BARS })
    }
    return parent ? t('loom.weave.after', { prompt: parent.prompt }) : t('loom.weave.root')
  })()

  return (
    <AnchoredPanel
      open={open}
      anchorRef={anchorRef}
      onClose={onClose}
      label={t('loom.weave.label')}
      className="loom-weave"
    >
      <div
        ref={bodyRef}
        className="loom-weave__body"
        onDragOver={(event) => {
          const types = Array.from(event.dataTransfer.types)
          if (types.includes('text/lsdj-ply') || types.includes('text/lsdj-node')) {
            event.preventDefault()
          }
        }}
        onDrop={handleDropAudioChip}
      >
        <div className="loom-weave__header">
          <h4 className="loom-weave__title">{title}</h4>
          {mode !== 'bridge_seam' ? (
            <SegmentedControl
              label={t('loom.weave.engine')}
              value={engine}
              options={engineOptions}
              onChange={(val) => setEngine(val === 'mrt3' ? 'mrt3' : 'sa3')}
            />
          ) : null}
        </div>

        {chips.length === 1 && chips[0].kind === 'text' ? (
          <div className="loom-weave__single-prompt">
            <TextField
              label={t('loom.weave.prompt')}
              placeholder={t(
                parent ? 'loom.weave.continuePlaceholder' : 'loom.weave.rootPlaceholder',
              )}
              value={chips[0].text}
              onChange={(event) =>
                setChips([{ ...chips[0], text: event.target.value }])
              }
              onKeyDown={(event) => {
                if (event.key === 'Enter') submit(null)
              }}
            />
            <Button
              onClick={() =>
                setChips((prev) => [
                  { ...prev[0], weight: 0.7, endWeight: 0.3 },
                  freshTextChip('', 0.3),
                ])
              }
            >
              {t('loom.weave.addBlend')}
            </Button>
          </div>
        ) : (
          <div className="loom-weave__stack">
            {chips.map((chip, idx) => (
              <div key={chip.id} className="loom-weave__chip">
                <div className="loom-weave__chip-top">
                  {chip.kind === 'audio' ? (
                    <span className="loom-weave__audio-chip">
                      {t('loom.weave.audioChip', { label: chip.text })}
                    </span>
                  ) : (
                    <TextField
                      label={
                        idx === 0
                          ? t('loom.weave.prompt')
                          : `${t('loom.weave.prompt')} ${idx + 1}`
                      }
                      placeholder={t('loom.weave.rootPlaceholder')}
                      value={chip.text}
                      onChange={(event) =>
                        setChips((prev) =>
                          prev.map((c) =>
                            c.id === chip.id ? { ...c, text: event.target.value } : c,
                          ),
                        )
                      }
                    />
                  )}
                  {chips.length > 1 ? (
                    <Button
                      aria-label={t('loom.weave.removeChip', { index: idx + 1 })}
                      title={t('loom.weave.removeChip', { index: idx + 1 })}
                      onClick={() =>
                        setChips((prev) => prev.filter((c) => c.id !== chip.id))
                      }
                    >
                      {t('loom.tools.discardMark')}
                    </Button>
                  ) : null}
                </div>
                <div className="loom-weave__chip-sliders">
                  <Slider
                    label={t('loom.weave.chipWeight', { index: idx + 1 })}
                    min={0}
                    max={1}
                    step={0.05}
                    value={chip.weight}
                    onChange={(weight) =>
                      setChips((prev) =>
                        prev.map((c) => (c.id === chip.id ? { ...c, weight } : c)),
                      )
                    }
                  />
                  {morphPrompts && engine === 'mrt3' ? (
                    <Slider
                      label={t('loom.weave.chipEndWeight', { index: idx + 1 })}
                      min={0}
                      max={1}
                      step={0.05}
                      value={chip.endWeight ?? chip.weight}
                      onChange={(endWeight) =>
                        setChips((prev) =>
                          prev.map((c) => (c.id === chip.id ? { ...c, endWeight } : c)),
                        )
                      }
                    />
                  ) : null}
                </div>
              </div>
            ))}
            <div className="loom-weave__stack-foot">
              {chips.length < 6 ? (
                <Button
                  onClick={() =>
                    setChips((prev) => [...prev, freshTextChip('', 0.5)])
                  }
                >
                  {t('loom.weave.addBlend')}
                </Button>
              ) : null}
              {engine === 'mrt3' && chips.length > 1 ? (
                <Switch
                  label={t('loom.weave.morph')}
                  on={morphPrompts}
                  onClick={() => setMorphPrompts((prev) => !prev)}
                />
              ) : null}
            </div>
          </div>
        )}

        {isLayer ? (
          <div className="loom-weave__layer-controls">
            <Select
              label={t('loom.weave.role')}
              value={role}
              options={roleOptions}
              onChange={handleRoleChange}
            />
            {engine === 'sa3' ? (
              <Slider
                label={t('loom.weave.denoise')}
                min={0.1}
                max={1.5}
                step={0.05}
                value={denoise}
                onChange={setDenoise}
              />
            ) : null}
            {parentPlies.length > 0 ? (
              <div className="loom-weave__refs">
                <span className="loom-weave__refs-label">{t('loom.weave.refPlies')}</span>
                <div className="loom-weave__refs-list">
                  {parentPlies.map((ply) => {
                    const active = refPlyIds.includes(ply.id)
                    return (
                      <Button
                        key={ply.id}
                        lit={active}
                        aria-pressed={active}
                        onClick={() =>
                          setRefPlyIds((prev) =>
                            active ? prev.filter((id) => id !== ply.id) : [...prev, ply.id],
                          )
                        }
                      >
                        {t(`loom.plies.roles.${ply.role}`, { defaultValue: ply.label })}
                      </Button>
                    )
                  })}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {mode === 'weave' ? (
          <div className="loom-weave__row">
            <SegmentedControl
              label={t('loom.weave.takes')}
              value={String(takes)}
              options={TAKES}
              onChange={(value) => setTakes(Number(value))}
            />
            <SegmentedControl
              label={t('loom.weave.bars')}
              value={String(bars)}
              options={BARS}
              onChange={(value) => setBars(Number(value))}
            />
            {parent ? null : (
              <TextField
                label={t('loom.weave.tempo')}
                type="number"
                inputMode="decimal"
                min={TEMPO_MIN}
                max={TEMPO_MAX}
                aria-invalid={!tempoValid}
                value={tempo}
                onChange={(event) => setTempo(event.target.value)}
              />
            )}
          </div>
        ) : null}

        {engine === 'sa3' ? (
          <LoraControl
            adapters={loras}
            kind="track"
            value={stack.stack}
            onToggle={stack.toggle}
            onStrength={stack.setStrength}
            onToggleBypass={stack.toggleBypass}
          />
        ) : null}

        <p className={`loom-weave__eta${late ? ' loom-weave__eta--warn' : ''}`}>{etaLine}</p>
        {requestLoras.length > 0 ? (
          <p className="loom-weave__eta loom-weave__eta--warn">
            {t('loom.weave.loraWarning', {
              time: fmtClock(RENDER.mergePerLora * requestLoras.length),
            })}
          </p>
        ) : null}

        {engine === 'sa3' ? (
          <details
            className="loom-weave__advanced"
            onToggle={() => window.dispatchEvent(new Event('resize'))}
          >
            <summary>{t('loom.weave.advanced')}</summary>
            <Sa3AdvancedControls
              value={steering}
              onChange={setSteering}
              onSubmit={() => submit(null)}
            />
          </details>
        ) : null}

        <div className="loom-weave__go">
          <Button variant="primary" disabled={!valid} onClick={() => submit(null)}>
            {isLayer
              ? t('loom.weave.goLayer')
              : mode === 'bridge_seam'
                ? t('loom.weave.goBridge')
                : mode === 'inpaint'
                  ? t('loom.weave.goInpaint')
                  : t('loom.weave.go', { takes })}
          </Button>
          {mode === 'weave'
            ? decks.map(({ deck }) => (
                <Button key={deck} disabled={!valid} onClick={() => submit(deck)}>
                  {t('loom.weave.goAndTie', {
                    deck: t(deck === 'a' ? 'mixer.deckA' : 'mixer.deckB'),
                  })}
                </Button>
              ))
            : null}
        </div>
      </div>
    </AnchoredPanel>
  )
}
