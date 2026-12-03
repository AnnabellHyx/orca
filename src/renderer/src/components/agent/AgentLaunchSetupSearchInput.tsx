import type { Ref } from 'react'
import { X } from 'lucide-react'
import { CommandInput } from '@/components/ui/command'
import { AgentPickerRefreshModelsButton } from './AgentPickerRefreshModelsButton'
import type { AgentPickerEntry } from '../../../../shared/agent-launch/picker/agent-launch-picker'

export function AgentLaunchSetupSearchInput({
  entry,
  inputRef,
  autoFocus,
  disabled,
  catalogPending,
  value,
  onValueChange,
  ariaLabel,
  placeholder,
  global,
  searching
}: {
  entry: AgentPickerEntry
  inputRef?: Ref<HTMLInputElement>
  autoFocus: boolean
  disabled: boolean
  catalogPending: boolean
  value: string
  onValueChange: (value: string) => void
  ariaLabel: string
  placeholder: string
  global: boolean
  searching: boolean
}): React.JSX.Element {
  return (
    <CommandInput
      ref={inputRef}
      autoFocus={autoFocus}
      disabled={disabled}
      aria-busy={catalogPending}
      value={value}
      onValueChange={onValueChange}
      aria-label={ariaLabel}
      placeholder={placeholder}
      // The picker-wide search bar: one 38px row with a single bottom border.
      wrapperClassName={global ? 'h-[38px] gap-2 bg-transparent px-[11px] py-0' : undefined}
      iconClassName={global ? 'mr-0 size-3.5' : undefined}
      className={global ? 'h-9 py-0 text-[13px] leading-[18.57px]' : undefined}
      trailing={
        global && value ? (
          <button
            type="button"
            aria-label="Clear search"
            className="grid size-5 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
            onClick={() => onValueChange('')}
          >
            <X className="size-3" />
          </button>
        ) : searching ? null : (
          <AgentPickerRefreshModelsButton entry={entry} disabled={disabled} />
        )
      }
    />
  )
}
