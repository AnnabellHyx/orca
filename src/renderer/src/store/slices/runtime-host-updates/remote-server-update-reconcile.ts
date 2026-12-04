import { hasReachedAppVersion } from '../../../../../shared/app-lifecycle/identity/app-version'
import type {
  RemoteServerUpdateEntry,
  RemoteServerUpdateRetainedExplicitResult
} from '../../../../../shared/remote-runtime/host-updates/remote-server-update-entry'
import type { UpdateCheckOptions } from '../../../../../shared/updater/update-status-types'

function withObservedHostFields(
  existing: RemoteServerUpdateEntry,
  observed: RemoteServerUpdateEntry
): RemoteServerUpdateEntry {
  return {
    ...existing,
    name: observed.name,
    currentVersion: observed.currentVersion,
    clientVersion: observed.clientVersion,
    runtimeId: observed.runtimeId,
    liveTabCount: observed.liveTabCount,
    liveLeafCount: observed.liveLeafCount,
    support: observed.support,
    managedOverSsh: observed.managedOverSsh
  }
}

/** The failed attempt's target is met: at or past it, or the same unparseable build string. */
function hasReachedFailedTarget(
  observedVersion: string | null,
  targetVersion: string | null
): boolean {
  if (!observedVersion || !targetVersion) {
    return false
  }
  return observedVersion === targetVersion || hasReachedAppVersion(observedVersion, targetVersion)
}

function explicitResultOf(
  entry: RemoteServerUpdateEntry
): RemoteServerUpdateRetainedExplicitResult | null {
  if (entry.checkOptions) {
    return {
      phase: entry.phase,
      currentVersion: entry.currentVersion,
      targetVersion: entry.targetVersion,
      runtimeId: entry.runtimeId,
      checkOptions: entry.checkOptions
    }
  }
  return entry.retainedExplicitResult ?? null
}

/**
 * Reconciles a check result with the entry currently in store so routine status observations
 * preserve Updated outcomes and, when requested via preserveFailureDetails, keep failure details
 * and active explicit channel results on the same build.
 */
export function reconcileObservedRemoteServerUpdate(
  existing: RemoteServerUpdateEntry | undefined,
  observed: RemoteServerUpdateEntry,
  checkOptions: UpdateCheckOptions | undefined,
  preserveFailureDetails = false,
  preserveExplicitChannel = false
): RemoteServerUpdateEntry {
  if (checkOptions || !existing || existing.phase === 'checking') {
    return observed
  }
  if (existing.phase === 'failed') {
    if (!preserveFailureDetails) {
      return observed
    }
    if (observed.phase === 'offline') {
      return existing.name === observed.name ? existing : { ...existing, name: observed.name }
    }
    // Retry is an automatic update: a host that now needs a manual install withdraws it.
    if (observed.phase === 'manual' || observed.support?.automatic === false) {
      return observed
    }
    // Reaching the failed attempt's target settles the failure.
    if (hasReachedFailedTarget(observed.currentVersion, existing.targetVersion)) {
      return observed
    }
    // A default-track offer of another build replaces a default-track failure. An explicit
    // attempt's target stays the goal while unmet, even when the host is current for this app or
    // the default track offers a different build, so its error stays.
    if (
      !existing.checkOptions &&
      observed.phase === 'available' &&
      existing.targetVersion !== observed.targetVersion
    ) {
      return observed
    }
    return withObservedHostFields(existing, observed)
  }
  if (existing.phase === 'updated') {
    if (observed.phase === 'offline') {
      return existing.name === observed.name ? existing : { ...existing, name: observed.name }
    }
    const sameCompletedBuild =
      observed.currentVersion !== null &&
      existing.currentVersion !== null &&
      observed.currentVersion === existing.currentVersion
    return observed.phase === 'current' && sameCompletedBuild
      ? withObservedHostFields(existing, observed)
      : observed
  }
  if (!preserveFailureDetails || !preserveExplicitChannel) {
    return observed
  }
  const explicit = explicitResultOf(existing)
  if (!explicit) {
    return observed
  }
  if (observed.phase === 'offline') {
    return { ...observed, retainedExplicitResult: explicit }
  }
  if (
    observed.phase !== 'manual' &&
    observed.support?.automatic === true &&
    observed.currentVersion === explicit.currentVersion &&
    (explicit.runtimeId === null || observed.runtimeId === explicit.runtimeId)
  ) {
    return existing.checkOptions
      ? withObservedHostFields(existing, observed)
      : {
          ...observed,
          phase: explicit.phase,
          targetVersion: explicit.targetVersion,
          checkOptions: explicit.checkOptions,
          error: null
        }
  }
  return observed
}
