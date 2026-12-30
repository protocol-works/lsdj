import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useAudioEngine } from '../audio/engineContext'
import {
  isA2aModel,
  listInputDevices,
  setInput,
  setInputDevice,
  type DeckSnap,
  type InputConfig,
} from '../audio/nativeEngine'
import { AnchoredPanel } from '../ui/AnchoredPanel'
import { Button } from '../ui/Button'
import { Meter } from '../ui/Meter'
import { Select, type SelectOption } from '../ui/Select'
import { Slider } from '../ui/Slider'
import { Switch } from '../ui/Switch'
import './mixer.css'

/** The "no device" choice: the live input is off. */
const OFF = ''

/** What the reset returns to (`store.rs` `DEFAULT_INPUT_LATENCY_MS`). */
const DEFAULT_LATENCY_MS = 120

// First-paint fallback, matching `store.rs` `InputSnap::default` — it covers
// only the pre-snapshot window (the store owns the real values).
const INPUT_FALLBACK: InputConfig = {
  device: OFF,
  gainDb: 0,
  monitor: false,
  latencyMs: DEFAULT_LATENCY_MS,
}

// The ranges `store.rs` clamps to (`INPUT_GAIN_DB_RANGE`, `MAX_INPUT_LATENCY_MS`).
const GAIN_DB_MIN = -24
const GAIN_DB_MAX = 24
const LATENCY_MS_MAX = 160
const LATENCY_MS_STEP = 5

const METER_INTERVAL_MS = 100
const METER_FLOOR_DB = -60
/** Above this the master limiter starts to work on a monitored input. */
const METER_WARN_DB = -6
/** A clip is over in milliseconds; hold it long enough to be read (2 s). */
const CLIP_HOLD_TICKS = 20
/** This long (3 s) at exactly zero is a muted device or a refused microphone
 * permission, never a player pausing: a live input always carries some noise. */
const DEAD_AFTER_TICKS = 30

const NO_DECKS: DeckSnap[] = []

/** A peak level (0..~1) in dBFS, floored at the bottom of the meter. */
function levelToDb(level: number): number {
  return level > 0 ? Math.max(METER_FLOOR_DB, 20 * Math.log10(level)) : METER_FLOOR_DB
}

type Signal = { db: number; clipping: boolean; dead: boolean }

const NO_SIGNAL: Signal = { db: METER_FLOOR_DB, clipping: false, dead: false }

/** The open input's level, polled: the meter's dB, plus the two conditions a
 * player glancing up from an instrument needs held on screen. */
function useInputSignal(): Signal {
  const engine = useAudioEngine()
  const [signal, setSignal] = useState(NO_SIGNAL)

  useEffect(() => {
    let clipTicks = 0
    let deadTicks = 0
    const ticker = setInterval(() => {
      const level = engine.getInputLevel()
      const db = levelToDb(level)
      clipTicks = db >= 0 ? CLIP_HOLD_TICKS : Math.max(0, clipTicks - 1)
      deadTicks = level > 0 ? 0 : deadTicks + 1
      const clipping = clipTicks > 0
      const dead = deadTicks >= DEAD_AFTER_TICKS
      setSignal((current) =>
        current.db === db && current.clipping === clipping && current.dead === dead
          ? current
          : { db, clipping, dead },
      )
    }, METER_INTERVAL_MS)
    return () => clearInterval(ticker)
  }, [engine])

  return signal
}

/** The input's signal meter. Its own component so the poll re-renders only
 * the bar, never the device `<Select>` beside it. A clip reads in the value
 * label, not on a line of its own, so the gain slider below holds still while
 * the player reaches for it. */
function InputMeter() {
  const { t } = useTranslation()
  const { db, clipping, dead } = useInputSignal()

  return (
    <>
      <Meter
        label={t('settings.input.level')}
        valueLabel={
          clipping
            ? t('settings.input.levelClipping')
            : db <= METER_FLOOR_DB
              ? t('settings.input.levelSilent')
              : t('settings.input.levelValue', { db: Math.round(db) })
        }
        fraction={1 - db / METER_FLOOR_DB}
        tone={clipping ? 'danger' : db >= METER_WARN_DB ? 'warn' : 'ok'}
      />
      {dead && (
        <p className="settings-input__hint" role="status">
          {t('settings.input.dead')}
        </p>
      )}
    </>
  )
}

type JamStep = 'accompanying' | 'pressPlay' | 'turnOnFollow' | 'loadModel'

/** What still stands between an open input and a deck accompanying it. Those
 * steps live on the deck, not in this panel, so the panel names the next one.
 * Mirrors `can_follow` in the shell's `a2a.rs`. */
function jamStep(decks: DeckSnap[]): { step: JamStep; deck?: string } {
  const capable = (deck: DeckSnap) => isA2aModel(deck.model)
  const following = (deck: DeckSnap) => capable(deck) && (deck.a2a?.follow ?? true)
  const playing = (deck: DeckSnap) =>
    following(deck) && deck.mode === 'realtime' && deck.playing

  const steps: [JamStep, (deck: DeckSnap) => boolean][] = [
    ['accompanying', playing],
    ['pressPlay', following],
    ['turnOnFollow', capable],
  ]
  for (const [step, matches] of steps) {
    const index = decks.findIndex(matches)
    if (index >= 0) return { step, deck: 'AB'[index] }
  }
  return { step: 'loadModel' }
}

/** The live audio input: pick a microphone or line-in for a musician to play
 * into. An MRT3 deck with Follow on accompanies it; Monitor also plays it
 * through the master. A projection of the store's `input` — every control
 * writes through a shell command and renders what the snapshot says. */
export function LiveInput({
  input = INPUT_FALLBACK,
  decks = NO_DECKS,
}: {
  input?: InputConfig
  /** The store's decks, for the next-step line under an open input. */
  decks?: DeckSnap[]
}) {
  const { t } = useTranslation()
  // null until the first listing lands, so "no devices" never flashes at open.
  const [devices, setDevices] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Mirror of `devices` for `refresh` to compare against without re-subscribing.
  const devicesRef = useRef<string[] | null>(null)

  const refresh = useCallback(() => {
    void listInputDevices()
      .catch(() => [] as string[])
      .then((next) => {
        // Only touch state when the list changed: a re-render re-commits the
        // controlled <select>, and WKWebView dismisses an open one (see Select).
        if (next.join('\n') !== devicesRef.current?.join('\n')) {
          devicesRef.current = next
          setDevices(next)
        }
      })
  }, [])

  useEffect(refresh, [refresh])

  const pick = useCallback((name: string) => {
    setInputDevice(name).then(
      () => setError(null),
      (cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)),
    )
  }, [])

  const options: SelectOption[] = useMemo(
    () => [
      { value: OFF, label: t('settings.input.off') },
      ...(devices ?? []),
      // Keep an open-but-now-unlisted device (unplugged mid-session) visible.
      ...(input.device && !devices?.includes(input.device) ? [input.device] : []),
    ],
    [devices, input.device, t],
  )

  const live = input.device !== OFF
  const jam = jamStep(decks)

  return (
    <div className="settings-audio">
      <p className="settings-input__hint" role="status">
        {live
          ? t(`settings.input.jam.${jam.step}`, { deck: jam.deck })
          : devices?.length === 0
            ? t('settings.input.noDevices')
            : t('settings.input.hint')}
      </p>
      <div className="mixer__phones-device">
        <Select
          label={t('settings.input.device')}
          value={input.device}
          options={options}
          onChange={pick}
          onReopen={refresh}
        />
        {error && (
          <span className="mixer__error" role="alert">
            {t('settings.input.error', { message: error })}
          </span>
        )}
      </div>
      {live && (
        <>
          <InputMeter />
          <Slider
            label={t('settings.input.gain', {
              value: `${input.gainDb > 0 ? '+' : ''}${Math.round(input.gainDb)}`,
            })}
            min={GAIN_DB_MIN}
            max={GAIN_DB_MAX}
            step={1}
            value={Math.round(input.gainDb)}
            onChange={(gainDb) => setInput({ gainDb })}
            onReset={() => setInput({ gainDb: 0 })}
            resetLabel={t('settings.input.gainReset')}
          />
          <Switch
            label={t('settings.input.monitor')}
            on={input.monitor}
            onClick={() => setInput({ monitor: !input.monitor })}
          />
          <p className="settings-input__hint">{t('settings.input.monitorHint')}</p>
          <Slider
            label={t('settings.input.latency', { value: Math.round(input.latencyMs) })}
            help={{
              label: t('settings.input.latencyHelpLabel'),
              text: t('settings.input.latencyHelp'),
            }}
            min={0}
            max={LATENCY_MS_MAX}
            step={LATENCY_MS_STEP}
            value={Math.round(input.latencyMs)}
            onChange={(latencyMs) => setInput({ latencyMs })}
            onReset={() => setInput({ latencyMs: DEFAULT_LATENCY_MS })}
            resetLabel={t('settings.input.latencyReset')}
          />
        </>
      )}
    </div>
  )
}

/** The signal LED on the top-bar button: dim while the device is open, lit
 * while sound arrives, red while a clip is held. Its own component so the
 * poll re-renders only the dot. */
function InputLed() {
  const { db, clipping } = useInputSignal()
  const state = clipping ? 'clip' : db > METER_FLOOR_DB ? 'signal' : 'open'
  return (
    <span className={`input-control__led input-control__led--${state}`} aria-hidden="true" />
  )
}

/** The live input in the top bar, beside Record: the whole panel one click
 * from the decks, and a signal LED that answers "is it hearing me?" without
 * opening anything. The button goes amber while the input is monitored — a
 * hot microphone in the master is worth seeing from across the room. */
export function InputControl({
  input = INPUT_FALLBACK,
  decks,
}: {
  input?: InputConfig
  decks?: DeckSnap[]
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLButtonElement>(null)
  const close = useCallback(() => setOpen(false), [])
  const live = input.device !== OFF

  return (
    <div className="input-control">
      <Button
        ref={anchorRef}
        lit={input.monitor}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          live ? t('mixer.input.buttonOn', { device: input.device }) : t('mixer.input.buttonOff')
        }
        onClick={() => setOpen((was) => !was)}
      >
        {live ? <InputLed /> : <span className="input-control__led" aria-hidden="true" />}
        {input.monitor ? t('mixer.input.labelMonitoring') : t('mixer.input.label')}
      </Button>
      <AnchoredPanel
        open={open}
        anchorRef={anchorRef}
        onClose={close}
        label={t('settings.input.title')}
        className="input-control__panel"
      >
        <LiveInput input={input} decks={decks} />
      </AnchoredPanel>
    </div>
  )
}
