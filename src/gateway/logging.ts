import { uuid } from '../util/crypto.js';
import type { AttemptRow, RequestLogRow } from '../types.js';

export function newAttempt(input: {
  requestId: string;
  providerId: string;
  providerName: string | null;
  attempt: number;
  status: number | null;
  ok: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  latencyMs: number | null;
}): AttemptRow {
  return {
    id: uuid(),
    requestId: input.requestId,
    ts: Date.now(),
    providerId: input.providerId,
    providerName: input.providerName,
    attempt: input.attempt,
    status: input.status,
    ok: input.ok,
    errorCode: input.errorCode,
    errorMessage: input.errorMessage,
    latencyMs: input.latencyMs,
  };
}