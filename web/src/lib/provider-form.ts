/**
 * The provider create/edit form shape and its pure helpers. Dependency-free so the draft
 * rules are testable in the node vitest environment and shared by the create and edit paths.
 */

import type { Provider } from './types.js';

export interface ProviderForm {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  priority: string;
  enabled: boolean;
  headersText: string;
  modelAliasesText: string;
  maxConcurrency: string;
  weight: string;
}

export const EMPTY_FORM: ProviderForm = {
  id: '',
  name: '',
  baseUrl: '',
  apiKey: '',
  priority: '0',
  enabled: true,
  headersText: '',
  modelAliasesText: '{}',
  maxConcurrency: '0',
  weight: '1',
};

/** Mirrors `MAX_PROVIDER_PRIORITY` in `src/admin/util.ts`; the admin API rejects outliers. */
export const PROVIDER_PRIORITY_MIN = 0;
export const PROVIDER_PRIORITY_MAX = 10_000;

export function toForm(provider: Provider): ProviderForm {
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: '',
    priority: String(provider.priority),
    enabled: provider.enabled,
    headersText: '',
    modelAliasesText: JSON.stringify(provider.modelAliases ?? {}, null, 2),
    maxConcurrency: String(provider.maxConcurrency ?? 0),
    weight: String(provider.weight ?? 1),
  };
}

/**
 * Validates a draft and returns the per-field messages. An empty map means the draft is
 * submittable. `editing` mirrors the page's `editingId !== null`: an existing provider keeps
 * its stored API key, so the field is only required while creating one.
 */
export function validate(draft: ProviderForm, editing: boolean): Record<string, string> {
  const next: Record<string, string> = {};
  if (!draft.name.trim()) next.name = 'Name is required.';
  if (!draft.baseUrl.trim()) next.baseUrl = 'Base URL is required.';
  else if (!/^https?:\/\//i.test(draft.baseUrl.trim())) next.baseUrl = 'Base URL must start with http:// or https://';
  if (!editing && !draft.apiKey.trim()) next.apiKey = 'API key is required.';
  if (draft.priority.trim() !== '') {
    const priority = Number(draft.priority);
    if (
      !Number.isFinite(priority) ||
      !Number.isInteger(priority) ||
      priority < PROVIDER_PRIORITY_MIN ||
      priority > PROVIDER_PRIORITY_MAX
    ) {
      next.priority = `Priority must be a whole number between ${PROVIDER_PRIORITY_MIN} and ${PROVIDER_PRIORITY_MAX}.`;
    }
  }
  const parseObject = (value: string): boolean => {
    if (!value.trim()) return true;
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    } catch {
      return false;
    }
  };
  if (!parseObject(draft.headersText)) next.headersText = 'Enter a JSON object of header names to values.';
  if (!parseObject(draft.modelAliasesText)) next.modelAliasesText = 'Enter a JSON object of model aliases.';
  const concurrency = Number(draft.maxConcurrency || '0');
  if (!Number.isInteger(concurrency) || concurrency < 0 || concurrency > 1000) {
    next.maxConcurrency = 'Concurrency must be a whole number between 0 and 1000.';
  }
  const weight = Number(draft.weight || '1');
  if (!Number.isInteger(weight) || weight < 1 || weight > 100) {
    next.weight = 'Weight must be a whole number between 1 and 100.';
  }
  return next;
}
