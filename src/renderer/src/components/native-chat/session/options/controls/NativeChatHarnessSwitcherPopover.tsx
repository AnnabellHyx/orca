import { useLayoutEffect, useMemo, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { structuredAgentLabel } from '@/lib/agent-session/launch/structured-agent-session-launch-label'
import { useAgentDetectionTargetForWorktree } from '@/lib/agent-session/launch/inventory/useAgentDetectionTarget'
import { useAgentMenuObservation } from '../../../../agent/launch-menu/use-new-tab-agent-menu-rows'
import { useAgentLaunchPickerInventory } from '../../../../agent/use-agent-launch-picker-inventory'
import {
  AGENT_PICKER_FOOTER_ROW_HEIGHT,
  AgentPickerAgentRail,
  returnToAgentRail,
  useAgentPickerRailPane
} from '../../../../agent/AgentPickerAgentRail'
import { useAgentPickerDraftScope } from '../../../../agent/agent-launch-picker-drafts'
import type { AgentLaunchSetupSearch } from '../../../../agent/agent-picker-search-rows'
import { agentMenuRowSupportsChat } from '../../../../../../../shared/agent-launch/picker/agent-launch-picker-rows'
import { isTuiAgent } from '../../../../../../../shared/agent-launch/catalog/tui-agent-config'
import type { TuiAgent } from '../../../../../../../shared/agent-launch/catalog/tui-agent'
import type { AgentPickerEntry } from '../../../../../../../shared/agent-launch/picker/agent-launch-picker'
import type {
  SessionOptionDescriptor,
  SessionOptionsCliUpdate,
  SessionOptionValue
} from '../../../../../../../shared/native-chat/input/native-chat-session-options'
import { nativeChatSessionOptionActionLabel } from '../../../../../../../shared/native-chat/input/session-options/native-chat-session-option-labels'
import { sayNativeChatSessionOptionTranslated as say } from './native-chat-session-option-labels-text'
import { NativeChatModelCombobox } from './NativeChatModelCombobox'
import { NativeChatHarnessAgentModelPane } from './NativeChatHarnessAgentModelPane'
import { AgentPickerLoadingFrame } from '../../../../agent/AgentPickerLoadingFrame'
import { NativeChatSessionOptionRows } from './NativeChatSessionOptionRows'
import { NativeChatSessionOptionWriteGroup } from './NativeChatSessionOptionWriteGroup'
import type { NativeChatHarnessSwitchControl } from '../structured/use-native-chat-harness-switch'
import {
  lastShownEntriesFor,
  catalogUnread,
  useHarnessSwitcherOpening,
  rememberLastShownEntries,
  withLastShownEntries
} from './native-chat-harness-switcher-opening'
import {
  buildHarnessSwitcherChatEntries,
  matchingHarnessSearchAgents,
  isInlineHarnessOptionRow,
  liveHarnessModelPane,
  commitHarnessRailPick,
  switchOptionsFromChoices
} from './native-chat-harness-switcher-options'

type NativeChatHarnessSwitcherPopoverProps = {
  harnessSwitch: NativeChatHarnessSwitchControl
  model: SessionOptionDescriptor
  modelReason: string | null
  options: readonly SessionOptionDescriptor[]
  pendingIds: ReadonlySet<string>
  cliUpdate?: SessionOptionsCliUpdate
  onSetOption: (descriptor: SessionOptionDescriptor, value: SessionOptionValue) => void
  onAction: (descriptor: SessionOptionDescriptor) => void
  onClose: () => void
  onNotePick: () => void
}

/** The 38px search row, six 36px model rows and the effort footer, each with its border. */
const SWITCHER_BODY_HEIGHT = 38 + 6 * 36 + AGENT_PICKER_FOOTER_ROW_HEIGHT

function HarnessSwitcherBody({
  entries,
  agentOrder,
  harnessSwitch,
  paneAgent,
  onSelectPane,
  model,
  modelReason,
  options,
  pendingIds,
  cliUpdate,
  onSetOption,
  onAction,
  onClose,
  onNotePick,
  pending
}: NativeChatHarnessSwitcherPopoverProps & {
  /** Agents still loading with none shown yet: the picker stays hidden rather than flash a stand-in list. */
  pending?: boolean
  entries: AgentPickerEntry[]
  paneAgent: TuiAgent | null
  onSelectPane: (agent: TuiAgent) => void
  agentOrder?: readonly string[]
}): React.JSX.Element {
  const t = useTranslate()
  const draftScope = useAgentPickerDraftScope()
  const [searchQuery, setSearchQuery] = useState('')
  const chatEntries = useMemo(
    () =>
      buildHarnessSwitcherChatEntries(
        entries,
        harnessSwitch.activeAgent,
        harnessSwitch.selectedAgent,
        agentOrder
      ),
    [entries, harnessSwitch.activeAgent, harnessSwitch.selectedAgent, agentOrder]
  )

  const activeTuiAgent = isTuiAgent(harnessSwitch.activeAgent) ? harnessSwitch.activeAgent : null
  const currentPaneAgent =
    paneAgent ??
    (isTuiAgent(harnessSwitch.selectedAgent) ? harnessSwitch.selectedAgent : activeTuiAgent)
  const paneEntry = currentPaneAgent
    ? (chatEntries.find((entry) => entry.agent === currentPaneAgent) ?? null)
    : null
  const showingLiveActive = currentPaneAgent === harnessSwitch.activeAgent
  const opening = useHarnessSwitcherOpening(Boolean(pending) || catalogUnread(paneEntry))
  const inlineOptions = options.filter(isInlineHarnessOptionRow)
  const extraOptions = options.filter((row) => !isInlineHarnessOptionRow(row))
  const orderedInlineOptions = [
    ...inlineOptions.filter((row) => row.category === 'thought_level'),
    ...inlineOptions.filter((row) => row.category !== 'thought_level')
  ]
  const activeAgentLabel = structuredAgentLabel(harnessSwitch.activeAgent)
  const liveModelPane = liveHarnessModelPane(activeTuiAgent, model, options, onSetOption)
  const matchingAgents = useMemo(
    () => matchingHarnessSearchAgents(chatEntries, searchQuery),
    [chatEntries, searchQuery]
  )
  const search: AgentLaunchSetupSearch = {
    entries: chatEntries,
    modelsOnly: true,
    current: isTuiAgent(harnessSwitch.selectedAgent)
      ? {
          agent: harnessSwitch.selectedAgent,
          model:
            harnessSwitch.pendingSwitch?.model ??
            (harnessSwitch.selectedAgent === harnessSwitch.activeAgent &&
            model.kind.type === 'select'
              ? String(model.fallbackModel ?? model.kind.currentValue ?? '')
              : undefined)
        }
      : undefined,
    onPick: (result, close) => {
      onNotePick()
      void harnessSwitch.switchTo(
        result.entry.agent,
        switchOptionsFromChoices(result.choices),
        result.model.label
      )
      onSelectPane(result.entry.agent)
      if (close) {
        onClose()
      }
    },
    onPickAgent: (entry, close) => {
      onSelectPane(entry.agent)
      commitHarnessRailPick(entry.agent, harnessSwitch, chatEntries, onNotePick)
      if (close) {
        onClose()
      }
    }
  }
  const railPane = useAgentPickerRailPane()
  const hasRail = chatEntries.length > 0
  const bodyHeight = hasRail ? SWITCHER_BODY_HEIGHT : undefined
  const frame = (pane: ReactNode): ReactNode => (hasRail ? railPane.frame(pane) : pane)
  if (opening !== 'ready') {
    return <AgentPickerLoadingFrame height={SWITCHER_BODY_HEIGHT} hidden={opening === 'hidden'} />
  }

  return (
    <div
      // The list stops on a whole row, so no row is cut off at rest, footer or not.
      className="scrollbar-sleek flex min-h-0 flex-col overflow-y-auto [&_[cmdk-list]]:min-h-18 [&_[cmdk-list]]:max-h-[round(down,100%,36px)]! [&_[cmdk-root]]:min-h-28"
      style={{ height: bodyHeight }}
      data-agent-launch-picker="true"
      onKeyDownCapture={returnToAgentRail}
    >
      {hasRail ? (
        <AgentPickerAgentRail
          entries={chatEntries}
          pane={currentPaneAgent}
          matchingAgents={matchingAgents}
          searchRef={railPane.searchRef}
          onSelect={(next) => {
            onSelectPane(next)
            commitHarnessRailPick(next, harnessSwitch, chatEntries, onNotePick)
          }}
          paneRef={railPane.paneRef}
        />
      ) : null}
      {!paneEntry ? (
        <>
          {frame(
            model.kind.type === 'select' && !model.action ? (
              <NativeChatModelCombobox
                choices={model.kind.choices}
                currentValue={model.fallbackModel ?? model.kind.currentValue}
                readOnly={!model.settable}
                readOnlyReason={modelReason}
                busy={pendingIds.has(model.id) || harnessSwitch.switching}
                onSelect={(value) => onSetOption(model, value)}
                cliUpdate={cliUpdate}
                placeholder={t('agentPicker.searchAgentModels', 'Search {{agent}} models…', {
                  agent: activeAgentLabel
                })}
              />
            ) : (
              <NativeChatSessionOptionWriteGroup
                busy={pendingIds.has(model.id)}
                className="flex flex-col p-1"
              >
                {modelReason && !model.settable ? (
                  <div className="px-2 py-1 text-xs text-muted-foreground">{modelReason}</div>
                ) : null}
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  disabled={!model.settable}
                  className="w-full justify-start"
                  onClick={() => onAction(model)}
                >
                  {nativeChatSessionOptionActionLabel(model, say)}
                </Button>
              </NativeChatSessionOptionWriteGroup>
            )
          )}
          {orderedInlineOptions.length > 0 ? (
            <div className="flex min-h-9 min-w-0 shrink-0 items-center border-t border-border px-2.5 py-1.5">
              <div className="min-w-0 flex-1">
                <NativeChatSessionOptionRows
                  options={orderedInlineOptions}
                  shownReason={model.settable ? null : modelReason}
                  pendingIds={pendingIds}
                  divided={false}
                  layout="inline"
                  onSet={onSetOption}
                  onAction={onAction}
                />
              </div>
            </div>
          ) : null}
          {extraOptions.length > 0 ? (
            <NativeChatSessionOptionRows
              options={extraOptions}
              shownReason={model.settable ? null : modelReason}
              pendingIds={pendingIds}
              onSet={onSetOption}
              onAction={onAction}
            />
          ) : null}
        </>
      ) : (
        <NativeChatHarnessAgentModelPane
          key={paneEntry.agent}
          entry={paneEntry}
          draftScope={draftScope}
          pendingSwitch={
            harnessSwitch.pendingSwitch?.agent === paneEntry.agent
              ? harnessSwitch.pendingSwitch
              : undefined
          }
          live={showingLiveActive ? liveModelPane : undefined}
          frame={frame}
          search={search}
          searchSlot={railPane.searchSlot}
          onSearchQueryChange={setSearchQuery}
          onCommit={(agent, nextOptions, modelLabel) => {
            onNotePick()
            void harnessSwitch.switchTo(agent, nextOptions, modelLabel)
          }}
          onClose={onClose}
        />
      )}
      {paneEntry && showingLiveActive && liveModelPane && extraOptions.length > 0 ? (
        <NativeChatSessionOptionRows
          options={extraOptions}
          shownReason={null}
          pendingIds={pendingIds}
          onSet={onSetOption}
          onAction={onAction}
        />
      ) : null}
      {harnessSwitch.pendingSwitch ? (
        <div
          role="status"
          className="flex items-center justify-between gap-2 border-t border-border px-2.5 py-1.5 text-xs text-muted-foreground"
        >
          <span>
            {t(
              'components.native-chat.harnessSwitch.pendingNextTurn',
              'Switches to {{agent}} for your next message',
              { agent: structuredAgentLabel(harnessSwitch.pendingSwitch.agent) }
            )}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={harnessSwitch.switching}
            onClick={() => {
              onNotePick()
              void harnessSwitch.switchTo(harnessSwitch.activeAgent)
            }}
          >
            {t('common.cancel', 'Cancel')}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function ObservedHarnessSwitcherPopover(
  props: NativeChatHarnessSwitcherPopoverProps & {
    paneAgent: TuiAgent | null
    onSelectPane: (agent: TuiAgent) => void
  }
): React.JSX.Element {
  const { harnessSwitch, paneAgent } = props
  const worktreeDetectionTarget = useAgentDetectionTargetForWorktree(
    harnessSwitch.worktreeId ?? null
  )
  const fallbackDetectionTarget = useMemo(() => {
    if (harnessSwitch.worktreeId) {
      return undefined
    }
    if (harnessSwitch.target?.kind === 'environment') {
      return { kind: 'runtime' as const, environmentId: harnessSwitch.target.environmentId }
    }
    return { kind: 'local' as const }
  }, [harnessSwitch.worktreeId, harnessSwitch.target])
  const detectionTarget = worktreeDetectionTarget ?? fallbackDetectionTarget
  const observation = useAgentMenuObservation(
    harnessSwitch.worktreeId ?? null,
    true,
    detectionTarget,
    { wakeOnOpen: true }
  )
  const chatModel = useMemo(
    () =>
      observation.model.state === 'settled'
        ? {
            ...observation.model,
            rows: observation.model.rows.filter(
              (row) =>
                agentMenuRowSupportsChat(row) ||
                row.agent === harnessSwitch.selectedAgent ||
                row.agent === harnessSwitch.activeAgent
            )
          }
        : observation.model,
    [observation.model, harnessSwitch.activeAgent, harnessSwitch.selectedAgent]
  )
  const observedEntries = useAgentLaunchPickerInventory(
    harnessSwitch.worktreeId,
    chatModel,
    true,
    paneAgent ?? undefined
  )
  const agentOrder = useMemo(
    () =>
      observation.model.state === 'settled'
        ? observation.model.rows.map((row) => row.agent)
        : undefined,
    [observation.model]
  )
  const cacheKey = harnessSwitch.worktreeId ?? JSON.stringify(detectionTarget ?? null)
  const settled = observation.model.state === 'settled'
  const entries = useMemo(
    () => withLastShownEntries(settled ? observedEntries : [], lastShownEntriesFor(cacheKey)),
    [settled, observedEntries, cacheKey]
  )
  useLayoutEffect(() => {
    if (settled) {
      rememberLastShownEntries(cacheKey, entries)
    }
  }, [settled, entries, cacheKey])
  return (
    <HarnessSwitcherBody
      {...props}
      entries={entries}
      agentOrder={agentOrder}
      pending={!settled && entries.length === 0}
    />
  )
}

export function NativeChatHarnessSwitcherPopover(
  props: NativeChatHarnessSwitcherPopoverProps
): React.JSX.Element {
  const selectedTuiAgent = isTuiAgent(props.harnessSwitch.selectedAgent)
    ? props.harnessSwitch.selectedAgent
    : null
  const [paneAgent, setPaneAgent] = useState<TuiAgent | null>(selectedTuiAgent)
  const [seenSelected, setSeenSelected] = useState(selectedTuiAgent)
  if (selectedTuiAgent !== seenSelected) {
    setSeenSelected(selectedTuiAgent)
    setPaneAgent(selectedTuiAgent)
  }
  if (props.harnessSwitch.entries) {
    return (
      <HarnessSwitcherBody
        {...props}
        entries={props.harnessSwitch.entries}
        paneAgent={paneAgent}
        onSelectPane={setPaneAgent}
      />
    )
  }
  return (
    <ObservedHarnessSwitcherPopover {...props} paneAgent={paneAgent} onSelectPane={setPaneAgent} />
  )
}
