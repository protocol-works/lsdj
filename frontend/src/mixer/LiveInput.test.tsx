import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AudioEngineProvider } from '../audio/AudioEngineProvider'
import {
  listInputDevices,
  setInput,
  setInputDevice,
  type DeckSnap,
  type InputConfig,
} from '../audio/nativeEngine'
import type { AudioEngine } from '../audio/types'
import { InputControl, LiveInput } from './LiveInput'

vi.mock('../audio/nativeEngine', async (importOriginal) => {
  const original = await importOriginal<typeof import('../audio/nativeEngine')>()
  return {
    ...original,
    listInputDevices: vi.fn(async () => ['MacBook Pro Microphone', 'Scarlett 2i2']),
    setInputDevice: vi.fn(async () => {}),
    setInput: vi.fn(),
  }
})

// Only the input meter reads the engine here.
let level = 0.5
const engine = { getInputLevel: () => level } as unknown as AudioEngine

const OPEN: InputConfig = { device: 'Scarlett 2i2', gainDb: 3, monitor: false, latencyMs: 120 }

/** A stopped MRT3 deck unless overridden — only the fields the panel reads. */
function deck(overrides: { model?: string | null; playing?: boolean; follow?: boolean }) {
  const { follow = true, ...rest } = overrides
  return {
    model: 'mrt3_base',
    mode: 'realtime',
    playing: false,
    a2a: { follow },
    ...rest,
  } as unknown as DeckSnap
}

function renderInput(input?: InputConfig, decks?: DeckSnap[]) {
  return render(
    <AudioEngineProvider engine={engine}>
      <LiveInput input={input} decks={decks} />
    </AudioEngineProvider>,
  )
}

function renderControl(input?: InputConfig) {
  return render(
    <AudioEngineProvider engine={engine}>
      <InputControl input={input} />
    </AudioEngineProvider>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  level = 0.5
})

describe('LiveInput', () => {
  it('lists the capture devices under Off and opens the one picked', async () => {
    renderInput()
    const select = screen.getByLabelText('Input device')
    await waitFor(() => expect(listInputDevices).toHaveBeenCalled())
    await screen.findByRole('option', { name: 'Scarlett 2i2' })
    expect(screen.getByRole('option', { name: 'Off' })).toBeTruthy()
    // Off: nothing to tune yet.
    expect(screen.queryByRole('switch', { name: 'Monitor in master' })).toBeNull()

    fireEvent.change(select, { target: { value: 'Scarlett 2i2' } })
    expect(setInputDevice).toHaveBeenCalledWith('Scarlett 2i2')
  })

  it('surfaces a device that would not open', async () => {
    vi.mocked(setInputDevice).mockRejectedValueOnce('input device not found')
    renderInput()
    await screen.findByRole('option', { name: 'Scarlett 2i2' })
    fireEvent.change(screen.getByLabelText('Input device'), {
      target: { value: 'Scarlett 2i2' },
    })
    expect((await screen.findByRole('alert')).textContent).toContain('input device not found')
  })

  it('projects an open input and writes each control through set_input', () => {
    renderInput(OPEN)
    expect(screen.getByLabelText('Gain — +3 dB')).toBeTruthy()

    fireEvent.click(screen.getByRole('switch', { name: 'Monitor in master' }))
    expect(setInput).toHaveBeenCalledWith({ monitor: true })

    fireEvent.change(screen.getByLabelText('Latency compensation — 120 ms'), {
      target: { value: '95' },
    })
    expect(setInput).toHaveBeenCalledWith({ latencyMs: 95 })
  })

  it('says so when no capture device is connected', async () => {
    vi.mocked(listInputDevices).mockResolvedValueOnce([])
    renderInput()
    expect(await screen.findByText(/No input devices found/)).toBeTruthy()
  })

  it('puts the latency back to its default from the reset button', () => {
    renderInput({ ...OPEN, latencyMs: 40 })
    fireEvent.click(screen.getByRole('button', { name: 'Reset latency compensation' }))
    expect(setInput).toHaveBeenCalledWith({ latencyMs: 120 })
  })

  it.each([
    [
      'no deck has an MRT3 model',
      [deck({ model: 'mrt2_small' }), deck({ model: null })],
      'Load an MRT3 model on a deck and it will accompany you.',
    ],
    [
      'the MRT3 deck has Follow off',
      [deck({ model: null }), deck({ follow: false, playing: true })],
      "Turn on Follow in deck B's Config and it will accompany you.",
    ],
    [
      'the following deck is stopped',
      [deck({}), deck({ model: null })],
      'Start deck A and it will accompany you.',
    ],
    [
      'a following deck is playing',
      [deck({ follow: false }), deck({ playing: true })],
      'Deck B is accompanying you.',
    ],
  ])('names the next step toward a jam when %s', (_scenario, decks, step) => {
    renderInput(OPEN, decks)
    expect(screen.getByRole('status').textContent).toBe(step)
  })
})

describe('LiveInput signal', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('holds a clip on the meter after the level has dropped', () => {
    level = 1.2
    renderInput(OPEN)
    act(() => void vi.advanceTimersByTime(100))
    expect(screen.getByText('Clipping')).toBeTruthy()

    level = 0.5
    act(() => void vi.advanceTimersByTime(1_000))
    expect(screen.getByText('Clipping')).toBeTruthy()

    act(() => void vi.advanceTimersByTime(1_500))
    expect(screen.getByText('-6 dB')).toBeTruthy()
  })

  it('explains a device that delivers nothing, but not a player pausing', () => {
    level = 0.0001
    renderInput(OPEN)
    act(() => void vi.advanceTimersByTime(5_000))
    expect(screen.queryByText(/Nothing is arriving/)).toBeNull()

    level = 0
    act(() => void vi.advanceTimersByTime(3_000))
    expect(screen.getByText(/Nothing is arriving/)).toBeTruthy()
  })
})

describe('InputControl', () => {
  it('opens the whole panel from the top bar', () => {
    renderControl()
    fireEvent.click(screen.getByRole('button', { name: 'Live input: off' }))
    const panel = within(screen.getByRole('dialog', { name: 'Live input' }))
    expect(panel.getByLabelText('Input device')).toBeTruthy()
  })

  it('shows on its face that a monitored input is going to the master', () => {
    renderControl({ ...OPEN, monitor: true })
    const button = screen.getByRole('button', { name: 'Live input: Scarlett 2i2' })
    expect(button.textContent).toBe('Input → Master')
  })
})
