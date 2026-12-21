/**
 * Pure Model create/edit form rules. Extracted from `pages/Models.tsx` so the payload
 * construction (default-effort pruning, empty modalities coerced to `text`) is unit
 * tested in the node vitest environment.
 */

// Explicit `.js` extension: this module is also type-checked by the NodeNext test
// config, where extensionless relative imports are rejected.
import {
  DEFAULT_MODEL_CAPABILITIES,
  DEFAULT_MODEL_REASONING,
  type ModelPatch,
  type ModelRow,
} from './types.js';

export interface ModelForm {
  id: string;
  name: string;
  contextLength: string;
  maxOutputTokens: string;
  tools: boolean;
  temperature: boolean;
  input: string[];
  output: string[];
  reasoningSupported: boolean;
  efforts: string[];
  defaultEffort: string;
  enabled: boolean;
}

export const EMPTY_FORM: ModelForm = {
  id: '',
  name: '',
  contextLength: '',
  maxOutputTokens: '',
  tools: DEFAULT_MODEL_CAPABILITIES.tools,
  temperature: DEFAULT_MODEL_CAPABILITIES.temperature,
  input: [...DEFAULT_MODEL_CAPABILITIES.input],
  output: [...DEFAULT_MODEL_CAPABILITIES.output],
  reasoningSupported: DEFAULT_MODEL_REASONING.supported,
  efforts: [],
  defaultEffort: '',
  enabled: true,
};

export function formFromModel(model: ModelRow): ModelForm {
  return {
    id: model.id,
    name: model.name,
    contextLength: model.contextLength === null ? '' : String(model.contextLength),
    maxOutputTokens: model.maxOutputTokens === null ? '' : String(model.maxOutputTokens),
    tools: model.capabilities.tools,
    temperature: model.capabilities.temperature,
    input: [...model.capabilities.input],
    output: [...model.capabilities.output],
    reasoningSupported: model.reasoning.supported,
    efforts: [...model.reasoning.efforts],
    defaultEffort: model.reasoning.defaultEffort ?? '',
    enabled: model.enabled,
  };
}

export function toggleValue(list: string[], value: string): string[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

/** Keep stored values visible as selectable pills even when they are outside the new preset list. */
export function optionsIncludingStored(base: readonly string[], stored: readonly string[]): string[] {
  return [...base, ...stored.filter((value) => !base.includes(value))];
}

/**
 * Keeps the form consistent: the default effort must always be one of the supported
 * efforts, otherwise the `<select>` shows "Provider default" while a stale value is sent.
 */
export function withEfforts(form: ModelForm, efforts: string[]): ModelForm {
  const defaultEffort = form.defaultEffort && !efforts.includes(form.defaultEffort) ? '' : form.defaultEffort;
  return { ...form, efforts, defaultEffort };
}

/** Mirrors the admin API's `optionalInt` model bounds: empty/null or a non-negative integer. */
function numericFieldError(raw: string): string | undefined {
  const value = raw.trim();
  if (value === '') return undefined;
  if (!/^\d+$/.test(value)) return 'Must be a non-negative whole number.';
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return 'Must be a non-negative whole number.';
  return undefined;
}

/**
 * B-22: shared create/edit validation so the modal rejects the same negative, fractional
 * and junk numeric values the admin API refuses instead of letting a save fail as a toast.
 */
export function validateModelDraft(draft: ModelForm, editing: boolean): Record<string, string> {
  const next: Record<string, string> = {};
  if (!editing && !draft.id.trim()) next.id = 'Model id is required, e.g. opencode/flint-40b-free';
  const contextError = numericFieldError(draft.contextLength);
  if (contextError) next.contextLength = contextError;
  const outputError = numericFieldError(draft.maxOutputTokens);
  if (outputError) next.maxOutputTokens = outputError;
  if (draft.reasoningSupported && draft.efforts.length === 0) {
    next.efforts = 'Pick at least one reasoning effort or disable reasoning.';
  }
  if (draft.reasoningSupported && draft.defaultEffort && !draft.efforts.includes(draft.defaultEffort)) {
    next.defaultEffort = 'Pick a default effort from the supported list, or leave it on the provider default.';
  }
  return next;
}

/** Builds the create/PATCH body from the form; empty numeric fields become `null`, not 0. */
export function buildPayload(draft: ModelForm): ModelPatch {
  const capabilities = {
    tools: draft.tools,
    temperature: draft.temperature,
    input: draft.input.length > 0 ? draft.input : ['text'],
    output: draft.output.length > 0 ? draft.output : ['text'],
  };
  const reasoning = {
    supported: draft.reasoningSupported,
    efforts: draft.reasoningSupported ? draft.efforts : [],
    defaultEffort:
      draft.reasoningSupported && draft.defaultEffort && draft.efforts.includes(draft.defaultEffort)
        ? draft.defaultEffort
        : null,
  };
  return {
    name: draft.name.trim() || draft.id.trim(),
    contextLength: draft.contextLength.trim() ? Number(draft.contextLength) : null,
    maxOutputTokens: draft.maxOutputTokens.trim() ? Number(draft.maxOutputTokens) : null,
    capabilities,
    reasoning,
    enabled: draft.enabled,
  };
}
