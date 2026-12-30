import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useAudioEngine } from '../audio/engineContext'
import {
  listInputDevices,
  setInput,
  setInputDevice,
  type InputConfig,
} from '../audio/nativeEngine'
import { Meter } from '../ui/Meter'
import { Select, type SelectOption } from '../ui/Select'
import { Slider } from '../ui/Slider'
import { Switch } from '../ui/Switch'

/** The "no device" choice: the live input is off. */
const OFF = ''

// First-paint fallback, matching `store.rs` `InputSnap::default` — it covers
// only the pre-snapshot window (the store owns the real values).
const INPUT_FALLBACK: InputConfig = { device: OFF, gainDb: 0, monitor: false, latencyMs: 120 }

// The ranges `store.rs` clamps to (`INPUT_GAIN_DB_RANGE`, `MAX_INPUT_LATENCY_MS`).
const GAIN_DB_MIN = -24
const GAIN_DB_MAX = 24
const LATENCY_MS_MAX = 160
const LATENCY_MS_STEP = 5

const METER_INTERVAL_MS = 100
const METER_FLOOR_DB = -60
/** Above this the master limiter starts to work on a monitored input. */
const METER_WARN_DB = -6

/** A peak level (0..~1) in dBFS, floored at the bottom of the meter. */
function levelToDb(level: number): number {
  return level > 0 ? Math.max(METER_FLOOR_DB, 20 * Math.log10(level)) : METER_FLOOR_DB
}

/** The input's signal meter. Its own component so the poll re-renders only
 * the bar, never the device `<Select>` beside it. */
function InputMeter() {
  const { t } = useTranslation()
  const engine = useAudioEngine()
  const [db, setDb] = useState(METER_FLOOR_DB)

  useEffect(() => {
    const ticker = setInterval(
      () => setDb(levelToDb(engine.getInputLevel())),
      METER_INTERVAL_MS,
    )
    return () => clearInterval(ticker)
  }, [engine])

  return (
    <Meter
      label={t('settings.input.level')}
      valueLabel={
        db <= METER_FLOOR_DB
          ? t('settings.input.levelSilent')
          : t('settings.input.levelValue', { db: Math.round(db) })
      }
      fraction={1 - db / METER_FLOOR_DB}
      tone={db >= 0 ? 'danger' : db >= METER_WARN_DB ? 'warn' : 'ok'}
    />
  )
}

/** The live audio input: pick a microphone or line-in for a musician to play
 * into. An MRT3 deck with Follow on accompanies it; Monitor also plays it
 * through the master. A projection of the store's `input` — every control
 * writes through a shell command and renders what the snapshot says. */
export function LiveInput({ input = INPUT_FALLBACK }: { input?: InputConfig }) {
  const { t } = useTranslation()
  const [devices, setDevices] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  // Mirror of `devices` for `refresh` to compare against without re-subscribing.
  const devicesRef = useRef<string[]>([])

  const refresh = useCallback(() => {
    void listInputDevices()
      .catch(() => [] as string[])
      .then((next) => {
        // Only touch state when the list changed: a re-render re-commits the
        // controlled <select>, and WKWebView dismisses an open one (see Select).
        if (next.join('\n') !== devicesRef.current.join('\n')) {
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
      ...devices,
      // Keep an open-but-now-unlisted device (unplugged mid-session) visible.
      ...(input.device && !devices.includes(input.device) ? [input.device] : []),
    ],
    [devices, input.device, t],
  )

  return (
    <div className="settings-audio">
      <p className="settings-input__hint">{t('settings.input.hint')}</p>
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
      {input.device !== OFF && (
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
          />
        </>
      )}
    </div>
  )
}
