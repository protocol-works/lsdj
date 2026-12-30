import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { AudioEngineProvider } from '../audio/AudioEngineProvider'
import {
  listInputDevices,
  setInput,
  setInputDevice,
  type InputConfig,
} from '../audio/nativeEngine'
import type { AudioEngine } from '../audio/types'
import { LiveInput } from './LiveInput'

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
const engine = { getInputLevel: () => 0.5 } as unknown as AudioEngine

const OPEN: InputConfig = { device: 'Scarlett 2i2', gainDb: 3, monitor: false, latencyMs: 120 }

function renderInput(input?: InputConfig) {
  return render(
    <AudioEngineProvider engine={engine}>
      <LiveInput input={input} />
    </AudioEngineProvider>,
  )
}

beforeEach(() => vi.clearAllMocks())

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
})
