// @vitest-environment happy-dom

import { Profiler, useState } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { AgentPickerEntry } from '../../../../../../../shared/agent-launch/picker/agent-launch-picker'
import type {
  SessionOptionDescriptor,
  SessionOptionsSurface
} from '../../../../../../../shared/native-chat/input/native-chat-session-options'
import { NativeChatSessionOptionPickers } from './NativeChatSessionOptionPickers'
import { TooltipProvider } from '../../../../ui/tooltip'
import type { NativeChatHarnessSwitchControl } from '../structured/use-native-chat-harness-switch'

// The switcher renders only while agent switching is released.
vi.mock(
  '../../../../../../../shared/agent-session/lifecycle/provider-switch/agent-session-provider-switch-release',
  () => ({ isAgentSessionProviderSwitchReleased: () => true })
)

afterEach(cleanup)

const MODELS = {
  claude: ['Opus 5.5', 'Sonnet 5.5'],
  codex: ['GPT-6.2-Sol', 'GPT-6.1 Terra'],
  grok: ['Grok 4.7', 'Grok 4.6']
} as const
// Each agent's checked model is not its first row; Grok has none.
const CHECKED = { claude: 'Sonnet 5.5', codex: 'GPT-6.1 Terra', grok: undefined }
const noop = () => {}

function entry(agent: keyof typeof MODELS, label: string): AgentPickerEntry {
  return {
    agent,
    label,
    rows: [],
    surfaces: ['chat'],
    defaultSurface: 'chat',
    terminal: {},
    structured: CHECKED[agent] ? { model: CHECKED[agent] } : {},
    catalog: {
      origin: 'probe',
      fetchedAt: 1,
      models: MODELS[agent].map((id) => ({
        id,
        label: id,
        isDefault: id === CHECKED[agent],
        efforts: []
      }))
    },
    catalogRead: 'settled'
  }
}

function modelOption(current: string, choices: readonly string[]): SessionOptionDescriptor {
  return {
    id: 'model',
    category: 'model',
    label: 'Model',
    transport: 'agent-session',
    // A switched-to session reports nothing until it starts.
    settable: choices.length > 0,
    valueSource: 'reported',
    kind: {
      type: 'select',
      currentValue: current,
      choices: choices.map((value) => ({ value, label: value }))
    }
  }
}

const ENTRIES = [entry('claude', 'Claude'), entry('codex', 'Codex'), entry('grok', 'Grok')]

function Harness({
  onCommitRows,
  onSwitch = noop,
  entries = ENTRIES
}: {
  onCommitRows: (rows: string) => void
  onSwitch?: (agent: string) => void
  entries?: AgentPickerEntry[]
}) {
  const [state, setState] = useState({
    agent: 'claude',
    snapshot: [modelOption('Sonnet 5.5', MODELS.claude)]
  })
  const surface: SessionOptionsSurface = {
    getSnapshot: () => state.snapshot,
    subscribe: () => () => {},
    setOption: async () => ({ ok: true, snapshot: state.snapshot }),
    invokeAction: async () => ({ ok: true, snapshot: state.snapshot })
  }
  const harnessSwitch: NativeChatHarnessSwitchControl = {
    activeAgent: state.agent,
    selectedAgent: state.agent,
    pendingSwitch: null,
    switching: false,
    entries,
    // An idle chat switches at once, before the new session reports its options.
    switchTo: async (agent) => {
      onSwitch(agent)
      setState({ agent, snapshot: [modelOption('', [])] })
      return true
    }
  }
  return (
    <TooltipProvider>
      <Profiler
        id="switcher"
        onRender={() =>
          onCommitRows(
            [...document.querySelectorAll('[data-agent-launch-picker] [cmdk-item]')]
              .map(
                (row) =>
                  (row.getAttribute('data-selected') === 'true' ? '*' : '') +
                  row.textContent?.trim()
              )
              .join('|')
          )
        }
      >
        <NativeChatSessionOptionPickers
          surface={surface}
          snapshot={state.snapshot}
          isWorking={false}
          harnessSwitch={harnessSwitch}
          defaultOpen
        />
      </Profiler>
    </TooltipProvider>
  )
}

// Each commit as its rows and highlighted row. cmdk registers a row's value just before paint, so a
// fresh row can be unhighlighted for one commit; it must never highlight any row but the checked one.
const commitOf = (rows: string) => ({
  rows: rows.replaceAll('*', ''),
  highlighted: rows
    .split('|')
    .find((row) => row.startsWith('*'))
    ?.slice(1)
})

function expectOnlyList(commits: string[], agent: keyof typeof MODELS) {
  expect(commits.length).toBeGreaterThan(0)
  for (const commit of commits.map(commitOf)) {
    expect(commit.rows).toBe(MODELS[agent].join('|'))
    expect([undefined, CHECKED[agent]]).toContain(commit.highlighted)
  }
  expect(commitOf(commits.at(-1)!).highlighted).toBe(CHECKED[agent])
}

it('opens and switches agents with only the target list and its checked row highlighted', async () => {
  const commits: string[] = []
  render(<Harness onCommitRows={(rows) => commits.push(rows)} />)
  expectOnlyList(
    commits.filter((rows) => rows),
    'claude'
  )

  for (const [tab, agent] of [
    ['Codex', 'codex'],
    ['Grok', 'grok'],
    ['Claude', 'claude']
  ] as const) {
    const before = commits.length
    await act(async () => {
      fireEvent.click(screen.getByRole('tab', { name: tab }))
    })
    expectOnlyList(commits.slice(before), agent)
  }
  expect(document.body.textContent).not.toMatch(/No models|Available after|Loading models/)
})

it('picks the highlighted cross-agent search result with Enter', async () => {
  const onSwitch = vi.fn()
  render(<Harness onCommitRows={() => {}} onSwitch={onSwitch} />)

  const search = screen.getByPlaceholderText('Search all models and agents…')
  await act(async () => {
    fireEvent.change(search, { target: { value: 'GPT-6.1 Terra' } })
  })
  expect(screen.getByRole('option', { name: /GPT-6\.1 Terra.*Codex/ })).toBeTruthy()

  await act(async () => {
    fireEvent.keyDown(search, { key: 'Enter' })
  })
  expect(onSwitch).toHaveBeenCalledWith('codex')
})

it('opens on a fixed-size loading frame, never a stand-in list, until the models load', () => {
  const commits: string[] = []
  const loading = { ...entry('claude', 'Claude'), catalogRead: 'pending' as const }
  const view = render(<Harness onCommitRows={(rows) => commits.push(rows)} entries={[loading]} />)
  const frame = document.querySelector<HTMLElement>('[data-agent-launch-picker]')
  expect(frame?.hasAttribute('data-picker-loading')).toBe(true)
  expect(commits.every((rows) => rows === '')).toBe(true)

  view.rerender(<Harness onCommitRows={(rows) => commits.push(rows)} />)
  const picker = document.querySelector<HTMLElement>('[data-agent-launch-picker]')
  expect(picker?.hasAttribute('data-picker-loading')).toBe(false)
  expect(picker?.style.height).toBe(frame?.style.height)
  expect(commitOf(commits.at(-1) ?? '').rows).toBe(MODELS.claude.join('|'))
})
