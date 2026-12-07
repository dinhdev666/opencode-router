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

/**
 * Keeps the form consistent: the default effort must always be one of the supported
 * efforts, otherwise the `<select>` shows "Provider default" while a stale value is sent.
 */
export function withEfforts(form: ModelForm, efforts: string[]): ModelForm {
  const defaultEffort = form.defaultEffort && !efforts.includes(form.defaultEffort) ? '' : form.defaultEffort;
  return { ...form, efforts, defaultEffort };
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
