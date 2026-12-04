// @vitest-environment happy-dom

import { useEffect, useSyncExternalStore } from 'react'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentPickerEntry } from '../../../../../../../shared/agent-launch/picker/agent-launch-picker'
import {
  NativeChatHarnessSwitcherWarmup,
  resetHarnessSwitcherWarmupForTests
} from './NativeChatHarnessSwitcherWarmup'

const reads = vi.hoisted(() => ({
  started: 0,
  ready: false,
  listeners: new Set<() => void>()
}))
const settleReads = () => {
  reads.ready = true
  reads.listeners.forEach((listener) => listener())
}
vi.mock('./use-harness-switcher-entries', () => ({
  useHarnessSwitcherEntries: () => {
    // Each mount of the reads is one round of agent and catalog requests.
    useEffect(() => {
      reads.started++
    }, [])
    const ready = useSyncExternalStore(
      (listener) => {
        reads.listeners.add(listener)
        return () => reads.listeners.delete(listener)
      },
      () => reads.ready
    )
    const entry: AgentPickerEntry = {
      agent: 'claude',
      label: 'Claude',
      rows: [],
      surfaces: ['chat'],
      defaultSurface: 'chat',
      terminal: {},
      structured: {},
      catalog: { origin: 'probe', fetchedAt: 1, models: [] },
      catalogRead: 'settled'
    }
    return ready
      ? { entries: [entry], agentOrder: ['claude'], settled: true }
      : { entries: [], agentOrder: undefined, settled: false }
  }
}))

const harnessSwitch = { activeAgent: 'claude', selectedAgent: 'claude', worktreeId: 'wt' }
const composers = (count: number) => (
  <>
    {Array.from({ length: count }, (_, index) => (
      <NativeChatHarnessSwitcherWarmup key={index} harnessSwitch={harnessSwitch} />
    ))}
  </>
)

beforeEach(() => {
  // Idle comes at once, so each render's warm-up decision shows without waiting.
  vi.stubGlobal('requestIdleCallback', (start: () => void) => {
    start()
    return 1
  })
  vi.stubGlobal('cancelIdleCallback', () => {})
  reads.started = 0
  reads.ready = false
  reads.listeners.clear()
  resetHarnessSwitcherWarmupForTests()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('warms the picker once per session however many composers mount and render', () => {
  const view = render(composers(3))
  for (let pass = 0; pass < 5; pass++) {
    view.rerender(composers(3))
  }
  expect(reads.started).toBe(1)

  act(settleReads)
  view.rerender(composers(6))
  view.unmount()
  render(composers(2))
  expect(reads.started).toBe(1)
})
