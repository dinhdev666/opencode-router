/**
 * B-21: turns a model-sync result into the toast the dashboard shows. The admin API
 * answers 200 even when every provider failed or returned an unrecognized catalog, so a
 * bare "synced" toast lied to the operator. Pure so each outcome class is unit tested.
 */
import type { SyncProviderOutcome, SyncResult } from './types.js';

export type SyncToastTone = 'success' | 'warning' | 'error';

export interface SyncSummary {
  tone: SyncToastTone;
  title: string;
  message: string;
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function countsMessage(result: SyncResult): string {
  return `${result.added} added · ${result.updated} updated · ${result.removed} removed`;
}

function failedOutcomes(outcomes: ReadonlyArray<SyncProviderOutcome>): SyncProviderOutcome[] {
  return outcomes.filter((outcome) => !outcome.ok);
}

function warnedOutcomes(outcomes: ReadonlyArray<SyncProviderOutcome>): SyncProviderOutcome[] {
  return outcomes.filter((outcome) => outcome.ok && outcome.warning !== null && outcome.warning !== '');
}

/**
 * Precedence: a failed provider is louder than a warning, and an all-failed run is an
 * error rather than a warning. Single-provider syncs have no `providers` array and carry
 * `warning` on the result itself.
 */
export function summariseSyncResult(result: SyncResult): SyncSummary {
  const outcomes = result.providers ?? [];
  if (outcomes.length > 0) {
    const failed = failedOutcomes(outcomes);
    if (failed.length > 0) {
      const allFailed = failed.length === outcomes.length;
      return {
        tone: allFailed ? 'error' : 'warning',
        title: allFailed ? 'Model sync failed' : 'Model sync partially failed',
        message: `${failed.length} of ${outcomes.length} ${outcomes.length === 1 ? 'provider' : 'providers'} failed · ${countsMessage(result)}`,
      };
    }
    const warned = warnedOutcomes(outcomes);
    if (warned.length > 0) {
      return {
        tone: 'warning',
        title: 'Model sync completed with warnings',
        message: `${plural(warned.length, 'provider')} returned no recognizable model list · ${countsMessage(result)}`,
      };
    }
    return { tone: 'success', title: 'Model catalog synced', message: countsMessage(result) };
  }

  if (result.warning !== undefined && result.warning !== '') {
    return { tone: 'warning', title: 'Model sync completed with warnings', message: result.warning };
  }
  return { tone: 'success', title: 'Model catalog synced', message: countsMessage(result) };
}
