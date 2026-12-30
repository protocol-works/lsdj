import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { useInterfaceStore } from '../audio/interfaceStore'
import {
  isA2aModel,
  resetDeckA2a,
  resetDeckGeneration,
  setDeckA2a,
  setDeckDrums,
  setDeckDrumsStrength,
  setDeckGeneration,
  setDeckPerformance,
  type A2aConfig,
  type A2aRole,
  type A2aRoleArg,
  type DeckSnap,
  type Generation,
} from '../audio/nativeEngine'
import type { DeckId } from '../audio/types'
import { Button } from '../ui/Button'
import { Select } from '../ui/Select'
import { Slider } from '../ui/Slider'
import { Switch } from '../ui/Switch'

/** Pitch-class names for the key picker and the held-note readout. */
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
const SCALES = ['major', 'minor', 'pentatonicMinor', 'chromatic'] as const
const MODES = ['chord', 'onset'] as const
// The drum-suppression strength slider (issue #50): the cfg_drums guidance
// scale. Range, step, and default all match the magenta-realtime reference
// (CFG_MIN 0, CFG_MAX 5, DEFAULT_CFG_DRUMS 4.0) — above ~5 the model drifts
// out of distribution. DEFAULT mirrors the shell's DEFAULT_DRUM_STRENGTH; it
// is only the fallback for the brief window before the store's first snapshot
// arrives (the store owns the real value).
const DEFAULT_DRUM_STRENGTH = 4
const DRUM_STRENGTH_MIN = 0
const DRUM_STRENGTH_MAX = 5
const DRUM_STRENGTH_STEP = 0.1

// The live generation params (issue #84): ranges and steps match the
// magenta-realtime reference (Settings.tsx / defaultParams.ts). The two CFG
// knobs share [0, 5] step 0.1 like the drum knob; temperature is [0, 3] step
// 0.01; top-k is an integer [1, 1024]. The visible temperature min is 0
// (reference), but the shell clamps the effective value up off zero (a
// temperature of 0 NaNs the sampler).
//
// FIRST-PAINT FALLBACK ONLY: the store owns the real per-deck values and a
// reset (↺) targets the SHELL's default (resetDeckGeneration), so this constant
// is never the reset source — it only fills the sliders for the brief window
// before the first store snapshot arrives, and is corrected the instant it does.
// Keep equal to the shell baseline (store.rs DEFAULT_*) and the engine constants.
const GENERATION_FALLBACK: Generation = {
  temperature: 1.1,
  topK: 50,
  cfgMusiccoca: 1.6,
  cfgNotes: 2.4,
}
const TEMPERATURE_MIN = 0
const TEMPERATURE_MAX = 3
const TEMPERATURE_STEP = 0.01
const TOP_K_MIN = 1
const TOP_K_MAX = 1024
const TOP_K_STEP = 1
const CFG_MIN = 0
const CFG_MAX = 5
const CFG_STEP = 0.1

// First-paint fallback for Magenta RealTime 3 (`mrt3_base`) accompaniment
// controls, matching `store.rs` `DEFAULT_A2A_*`, `backend/lsdj/engine.py`, and
// the upstream `hello_a2a` demo app (`HelloA2aProcessor.h`).
const A2A_FALLBACK: A2aConfig = {
  follow: true,
  followingLive: false,
  role: 'bass+drums+other',
  temperature: 1.0,
  topK: 30,
  coherence: 1.0,
  cfgMusiccoca: 1.4,
  cfgAudio: 0.6,
  cfgRole: 3.6,
}
const A2A_COHERENCE_MIN = 0.8
const A2A_COHERENCE_MAX = 1
const A2A_COHERENCE_STEP = 0.01
const A2A_CFG_STYLE_MIN = 0
const A2A_CFG_STYLE_MAX = 4
const A2A_CFG_STYLE_STEP = 0.2
const A2A_CFG_AUDIO_MIN = 0
const A2A_CFG_AUDIO_MAX = 2
const A2A_CFG_AUDIO_STEP = 0.1
const A2A_CFG_ROLE_MIN = 0
const A2A_CFG_ROLE_MAX = 4
const A2A_CFG_ROLE_STEP = 0.2

const ROLE_PARTS = ['drums', 'bass', 'other'] as const
type RolePart = (typeof ROLE_PARTS)[number]
const CANONICAL_ROLE_ORDER: readonly RolePart[] = ['bass', 'drums', 'other']

function parseRoleParts(role: A2aRole | null): Set<RolePart> {
  if (!role) return new Set()
  return new Set(role.split('+') as RolePart[])
}

function encodeRoleParts(parts: Set<RolePart>): A2aRoleArg {
  if (parts.size === 0) return 'auto'
  const ordered = CANONICAL_ROLE_ORDER.filter((part) => parts.has(part))
  return ordered.join('+') as A2aRole
}

type Performance = DeckSnap['performance']

function pitchName(pitch: number): string {
  // MIDI 60 = C4, the octave convention the FLX4 pads land in.
  return `${NOTE_NAMES[pitch % 12]}${Math.floor(pitch / 12) - 1}`
}

/** The issue-48 performance surface as a sliding door over the 2D prompt pad
 * (ADR-0031): deck A's slides in from the left, deck B's from the right, in
 * the deck's accent. The door is the CONFIG surface (view state, local per
 * ADR-0020's narrowing); the MIDI STEER toggle inside it is the semantic arm
 * (`performance.armed` in the store): while on, FLX4 KEYBOARD pads and MIDI
 * keys steer the deck at ~200 ms chunks — door open or closed. Hardware arms
 * it too (the KEYBOARD pad-mode selector), so a steering rising edge slides
 * the door open to surface the config, and the handle burns in the deck
 * accent while steering so the state reads with the door shut. */
export function PerformanceDrawer({
  deckId,
  deckIndex,
}: {
  deckId: DeckId
  deckIndex: number
}) {
  const { t } = useTranslation()
  const storeState = useInterfaceStore()
  const snap = storeState?.decks[deckIndex]
  const snapPerf = snap?.performance
  const perf: Performance = useMemo(
    () => snapPerf ?? { armed: false, key: 0, scale: 'major', mode: 'chord' },
    [snapPerf],
  )
  const held = snap?.notes?.pitches ?? []
  // The drum-sit toggle (issue #50), projected from the store mirror: the deck
  // suppresses its drums ("sit beside") when `drums === false`, else the model
  // decides. Binary, like the magenta-realtime `drumless` toggle.
  const drumsOff = snap?.drums === false
  // The drum-adherence strength (cfg_drums) — always shown and always guiding
  // (like the reference), independent of the No-drums toggle. Rounded to the
  // 0.1 step to shed f32 mirror noise.
  const drumStrength =
    Math.round((snap?.drumsStrength ?? DEFAULT_DRUM_STRENGTH) * 10) / 10
  // The live generation params (issue #84), projected from the store mirror.
  // The value is the deck's tuning; the fallback covers only the pre-snapshot
  // window (the store owns the real value).
  const generation = snap?.generation ?? GENERATION_FALLBACK
  const a2aModel = isA2aModel(snap?.model)
  const a2a = snap?.a2a ?? A2A_FALLBACK
  const inputLive = Boolean(storeState?.input?.device)
  const otherDeckLabel = deckId === 'a' ? 'B' : 'A'
  const roleParts = useMemo(() => parseRoleParts(a2a.role), [a2a.role])

  // Door visibility is ephemeral view state (ADR-0020 narrowing): closing it
  // does NOT stop steering. It auto-opens on a steering rising edge so an arm
  // from the hardware selector (or a first pad press) surfaces the config.
  const [open, setOpen] = useState(false)
  const wasArmedRef = useRef(perf.armed)
  useEffect(() => {
    if (!a2aModel && perf.armed && !wasArmedRef.current) setOpen(true)
    wasArmedRef.current = perf.armed
  }, [a2aModel, perf.armed])

  const write = useCallback(
    (next: Performance) => setDeckPerformance(deckIndex, next),
    [deckIndex],
  )
  const toggleSteer = useCallback(
    () => write({ ...perf, armed: !perf.armed }),
    [write, perf],
  )
  const onKey = useCallback(
    (value: string) => write({ ...perf, key: NOTE_NAMES.indexOf(value) }),
    [write, perf],
  )
  const onScale = useCallback(
    (value: string) => write({ ...perf, scale: value as Performance['scale'] }),
    [write, perf],
  )
  const onMode = useCallback(
    (value: string) => write({ ...perf, mode: value as Performance['mode'] }),
    [write, perf],
  )
  // Drums write through the shell steering service directly — conditioning,
  // not performance config, so it needs no arming and never touches the
  // chunk knob.
  const toggleDrums = useCallback(
    () => setDeckDrums(deckIndex, drumsOff ? 'auto' : 'suppress'),
    [deckIndex, drumsOff],
  )
  const onDrumStrength = useCallback(
    (value: number) => setDeckDrumsStrength(deckIndex, value),
    [deckIndex],
  )
  const toggleA2aFollow = useCallback(
    () => setDeckA2a(deckIndex, { follow: !a2a.follow }),
    [deckIndex, a2a.follow],
  )
  const toggleRolePart = useCallback(
    (part: RolePart) => {
      const next = parseRoleParts(a2a.role)
      if (next.has(part)) {
        next.delete(part)
      } else {
        next.add(part)
      }
      setDeckA2a(deckIndex, { role: encodeRoleParts(next) })
    },
    [deckIndex, a2a.role],
  )
  // Generation edits send only the changed field as a partial patch — the shell
  // merges it onto its authoritative value under one lock, so a rapid second
  // edit can't rebuild from a stale snapshot and revert the first. A reset (↺)
  // names the field; the shell resets it to its own baseline.

  const scaleOptions = useMemo(
    () => SCALES.map((scale) => ({ value: scale, label: t(`deck.perform.scales.${scale}`) })),
    [t],
  )
  const modeOptions = useMemo(
    () => MODES.map((mode) => ({ value: mode, label: t(`deck.perform.modes.${mode}`) })),
    [t],
  )

  return (
    // One rigid assembly, like a real sliding door: the rail is PART of the
    // door, so the tab you grab travels with it — closed, only the rail
    // peeks out at the pad edge as the CTA; open, the same rail sits at the
    // opposite edge as the push-back chevron. Its LED is the steering tell.
    <section
      className={`deck__perform-door deck__perform-door--${deckId}${
        open ? ' deck__perform-door--open' : ''
      }`}
      role="group"
      aria-label={t('deck.perform.title')}
    >
      <div className="deck__perform-content" aria-hidden={!open}>
        {a2aModel ? (
          <>
            <header className="deck__perform-head">
              <Switch
                label={t(
                  inputLive ? 'deck.perform.a2a.followDeckAndInput' : 'deck.perform.a2a.followDeck',
                  { deck: otherDeckLabel },
                )}
                on={a2a.follow}
                accent={deckId}
                onClick={toggleA2aFollow}
              />
            </header>
            <p className="deck__perform-hint">
              {t(inputLive ? 'deck.perform.a2a.followHintInput' : 'deck.perform.a2a.followHint', {
                deck: otherDeckLabel,
              })}
            </p>
            <p className="deck__perform-live" role="status">
              {!a2a.follow
                ? t('deck.perform.a2a.statusStandalone')
                : a2a.followingLive
                  ? t(
                      inputLive
                        ? 'deck.perform.a2a.statusFollowingInput'
                        : 'deck.perform.a2a.statusFollowing',
                      { deck: otherDeckLabel },
                    )
                  : t('deck.perform.a2a.statusWaiting', { deck: otherDeckLabel })}
            </p>
            <div className="deck__perform-divider" />
            <div className="ui-field">
              <span className="ui-field__label">{t('deck.perform.a2a.role')}</span>
              <div className="deck__perform-row">
                <Button
                  type="button"
                  lit={a2a.role === null}
                  aria-pressed={a2a.role === null}
                  onClick={() => setDeckA2a(deckIndex, { role: 'auto' })}
                >
                  {t('deck.perform.a2a.roleAuto')}
                </Button>
                {ROLE_PARTS.map((part) => {
                  const selected = roleParts.has(part)
                  return (
                    <Button
                      key={part}
                      type="button"
                      lit={selected}
                      aria-pressed={selected}
                      onClick={() => toggleRolePart(part)}
                    >
                      {t(`deck.perform.a2a.roles.${part}`)}
                    </Button>
                  )
                })}
              </div>
            </div>
            <p className="deck__perform-hint">{t('deck.perform.a2a.roleHint')}</p>
            <Slider
              label={t('deck.perform.a2a.inputAdherence', {
                value: Math.round(a2a.cfgAudio * 10) / 10,
              })}
              min={A2A_CFG_AUDIO_MIN}
              max={A2A_CFG_AUDIO_MAX}
              step={A2A_CFG_AUDIO_STEP}
              value={Math.round(a2a.cfgAudio * 10) / 10}
              onChange={(value) => setDeckA2a(deckIndex, { cfgAudio: value })}
              onReset={() => resetDeckA2a(deckIndex, 'cfgAudio')}
              resetLabel={t('deck.perform.resetParam', {
                param: t('deck.perform.names.inputAdherence'),
              })}
            />
            <p className="deck__perform-hint">
              {t('deck.perform.a2a.inputAdherenceHint', { deck: otherDeckLabel })}
            </p>
            <Slider
              label={t('deck.perform.a2a.roleAdherence', {
                value: Math.round(a2a.cfgRole * 10) / 10,
              })}
              min={A2A_CFG_ROLE_MIN}
              max={A2A_CFG_ROLE_MAX}
              step={A2A_CFG_ROLE_STEP}
              value={Math.round(a2a.cfgRole * 10) / 10}
              onChange={(value) => setDeckA2a(deckIndex, { cfgRole: value })}
              onReset={() => resetDeckA2a(deckIndex, 'cfgRole')}
              resetLabel={t('deck.perform.resetParam', {
                param: t('deck.perform.names.roleAdherence'),
              })}
            />
            <p className="deck__perform-hint">{t('deck.perform.a2a.roleAdherenceHint')}</p>
            <Slider
              label={t('deck.perform.a2a.coherence', {
                value: (Math.round(a2a.coherence * 100) / 100).toFixed(2),
              })}
              min={A2A_COHERENCE_MIN}
              max={A2A_COHERENCE_MAX}
              step={A2A_COHERENCE_STEP}
              value={Math.round(a2a.coherence * 100) / 100}
              onChange={(value) => setDeckA2a(deckIndex, { coherence: value })}
              onReset={() => resetDeckA2a(deckIndex, 'coherence')}
              resetLabel={t('deck.perform.resetParam', {
                param: t('deck.perform.names.coherence'),
              })}
            />
            <p className="deck__perform-hint">
              {t('deck.perform.a2a.coherenceHint', { deck: otherDeckLabel })}
            </p>
            <div className="deck__perform-divider" />
            <Slider
              label={t('deck.perform.temperature', {
                value: Math.round(a2a.temperature * 100) / 100,
              })}
              min={TEMPERATURE_MIN}
              max={TEMPERATURE_MAX}
              step={TEMPERATURE_STEP}
              value={Math.round(a2a.temperature * 100) / 100}
              onChange={(value) => setDeckA2a(deckIndex, { temperature: value })}
              onReset={() => resetDeckA2a(deckIndex, 'temperature')}
              resetLabel={t('deck.perform.resetParam', {
                param: t('deck.perform.names.temperature'),
              })}
            />
            <p className="deck__perform-hint">{t('deck.perform.a2a.temperatureHint')}</p>
            <Slider
              label={t('deck.perform.topK', { value: Math.round(a2a.topK) })}
              min={TOP_K_MIN}
              max={TOP_K_MAX}
              step={TOP_K_STEP}
              value={Math.round(a2a.topK)}
              onChange={(value) => setDeckA2a(deckIndex, { topK: Math.round(value) })}
              onReset={() => resetDeckA2a(deckIndex, 'topK')}
              resetLabel={t('deck.perform.resetParam', { param: t('deck.perform.names.topK') })}
            />
            <p className="deck__perform-hint">{t('deck.perform.a2a.topKHint')}</p>
            <Slider
              label={t('deck.perform.promptAdherence', {
                value: Math.round(a2a.cfgMusiccoca * 10) / 10,
              })}
              min={A2A_CFG_STYLE_MIN}
              max={A2A_CFG_STYLE_MAX}
              step={A2A_CFG_STYLE_STEP}
              value={Math.round(a2a.cfgMusiccoca * 10) / 10}
              onChange={(value) => setDeckA2a(deckIndex, { cfgMusiccoca: value })}
              onReset={() => resetDeckA2a(deckIndex, 'cfgMusiccoca')}
              resetLabel={t('deck.perform.resetParam', {
                param: t('deck.perform.names.promptAdherence'),
              })}
            />
            <p className="deck__perform-hint">{t('deck.perform.a2a.promptAdherenceHint')}</p>
          </>
        ) : (
          <>
            {/* No printed title — the group keeps its accessible name from the
                section's aria-label; the switch alone heads the door. */}
            <header className="deck__perform-head">
              <Switch
                label={t('deck.perform.steer')}
                on={perf.armed}
                accent={deckId}
                onClick={toggleSteer}
              />
            </header>
            <p className="deck__perform-hint">{t('deck.perform.hint')}</p>
            <div className="deck__perform-row">
              <Select
                label={t('deck.perform.key')}
                value={NOTE_NAMES[perf.key] ?? 'C'}
                options={NOTE_NAMES}
                onChange={onKey}
              />
              <Select
                label={t('deck.perform.scale')}
                value={perf.scale}
                options={scaleOptions}
                onChange={onScale}
              />
            </div>
            <div className="deck__perform-row">
              <Select
                label={t('deck.perform.mode')}
                value={perf.mode}
                options={modeOptions}
                onChange={onMode}
              />
            </div>
            {/* Note adherence (cfg_notes, issue #84) lives with the steering
                controls: it only guides generation while this deck is note-steering,
                so it belongs beside key/scale/mode rather than in the always-on
                Sampling & guidance block. Reference range 0–5, step 0.1, with a
                reset (↺) to the tuned baseline. */}
            <Slider
              label={t('deck.perform.noteAdherence', {
                value: Math.round(generation.cfgNotes * 10) / 10,
              })}
              min={CFG_MIN}
              max={CFG_MAX}
              step={CFG_STEP}
              value={Math.round(generation.cfgNotes * 10) / 10}
              onChange={(value) => setDeckGeneration(deckIndex, { cfgNotes: value })}
              onReset={() => resetDeckGeneration(deckIndex, 'cfgNotes')}
              resetLabel={t('deck.perform.resetParam', {
                param: t('deck.perform.names.noteAdherence'),
              })}
            />
            <p className="deck__perform-hint">{t('deck.perform.noteAdherenceHint')}</p>
            <p className="deck__perform-live" role="status">
              {!perf.armed
                ? t('deck.perform.off')
                : held.length
                  ? t('deck.perform.held', { notes: held.map(pitchName).join(' ') })
                  : t('deck.perform.live')}
            </p>
            {/* Drum conditioning (issue #50) — independent of the MIDI-steering
                arm; a rule fences it off from the steering block above, and a
                second splits its own two controls. Both carry the magenta-realtime
                reference's exact labels: a "No drums" toggle and an always-shown
                "Drums adherence" knob (its value always guides generation, so it is
                never hidden). Each carries a hint. */}
            <div className="deck__perform-divider" />
            <div className="deck__perform-row">
              <Switch
                label={t('deck.perform.noDrums')}
                on={drumsOff}
                accent={deckId}
                onClick={toggleDrums}
              />
            </div>
            <p className="deck__perform-hint">{t('deck.perform.noDrumsHint')}</p>
            <div className="deck__perform-divider" />
            <Slider
              label={t('deck.perform.drumsAdherence', { value: drumStrength })}
              min={DRUM_STRENGTH_MIN}
              max={DRUM_STRENGTH_MAX}
              step={DRUM_STRENGTH_STEP}
              value={drumStrength}
              onChange={onDrumStrength}
            />
            <p className="deck__perform-hint">{t('deck.perform.drumsAdherenceHint')}</p>
            {/* Sampling & guidance (issue #84): the always-on MRT2 operating-point
                knobs — temperature, top-k, prompt adherence — matching the
                magenta-realtime reference's ranges/defaults. (Note adherence is the
                fourth param, but it only bites while steering, so it lives in the
                steering block above.) Each carries a hint and its own reset (↺) to
                the tuned baseline; values are rounded to their step to shed f32
                mirror noise, like Drums adherence. */}
            <div className="deck__perform-divider" />
            <Slider
              label={t('deck.perform.temperature', {
                value: Math.round(generation.temperature * 100) / 100,
              })}
              min={TEMPERATURE_MIN}
              max={TEMPERATURE_MAX}
              step={TEMPERATURE_STEP}
              value={Math.round(generation.temperature * 100) / 100}
              onChange={(value) => setDeckGeneration(deckIndex, { temperature: value })}
              onReset={() => resetDeckGeneration(deckIndex, 'temperature')}
              resetLabel={t('deck.perform.resetParam', {
                param: t('deck.perform.names.temperature'),
              })}
            />
            <p className="deck__perform-hint">{t('deck.perform.temperatureHint')}</p>
            <Slider
              label={t('deck.perform.topK', { value: Math.round(generation.topK) })}
              min={TOP_K_MIN}
              max={TOP_K_MAX}
              step={TOP_K_STEP}
              value={Math.round(generation.topK)}
              onChange={(value) => setDeckGeneration(deckIndex, { topK: Math.round(value) })}
              onReset={() => resetDeckGeneration(deckIndex, 'topK')}
              resetLabel={t('deck.perform.resetParam', { param: t('deck.perform.names.topK') })}
            />
            <p className="deck__perform-hint">{t('deck.perform.topKHint')}</p>
            <Slider
              label={t('deck.perform.promptAdherence', {
                value: Math.round(generation.cfgMusiccoca * 10) / 10,
              })}
              min={CFG_MIN}
              max={CFG_MAX}
              step={CFG_STEP}
              value={Math.round(generation.cfgMusiccoca * 10) / 10}
              onChange={(value) => setDeckGeneration(deckIndex, { cfgMusiccoca: value })}
              onReset={() => resetDeckGeneration(deckIndex, 'cfgMusiccoca')}
              resetLabel={t('deck.perform.resetParam', {
                param: t('deck.perform.names.promptAdherence'),
              })}
            />
            <p className="deck__perform-hint">{t('deck.perform.promptAdherenceHint')}</p>
          </>
        )}
      </div>
      <button
        type="button"
        className="deck__perform-rail"
        onClick={() => setOpen((previous) => !previous)}
        aria-expanded={open}
        aria-label={open ? t('deck.perform.close') : t('deck.perform.open')}
      >
        <span
          className={`deck__perform-rail-led${
            (a2aModel ? a2a.followingLive : perf.armed) ? ' deck__perform-rail-led--on' : ''
          }`}
          aria-hidden="true"
        />
        <span className="deck__perform-rail-label" aria-hidden="true">
          {t('deck.perform.open')}
        </span>
        <span className="deck__perform-rail-chevron" aria-hidden="true">
          {deckId === 'a' ? '<' : '>'}
        </span>
      </button>
    </section>
  )
}
