import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  authReducer,
  initialAuthState,
  isGatewayUnavailable,
  type AuthState,
} from '../web/src/lib/auth-state.js';

/**
 * Windows checkouts can materialize CRLF even though the blobs are LF; the source patterns
 * below are anchored on `\n`, so normalize before matching.
 */
function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}

const authSource = readSource('../web/src/lib/auth.tsx');
const appSource = readSource('../web/src/App.tsx');

interface Session {
  authenticated: boolean;
  version: string;
}

function session(authenticated: boolean, version = '1.0.0'): Session {
  return { authenticated, version };
}

describe('P08 gateway-unavailable classification', () => {
  it('P08: a network failure, timeout or 5xx means the answer is unknown', () => {
    // `ApiError.status === 0` is what the API layer reports for a network error and for the
    // `AbortSignal.timeout` abort; `null` is a throw with no HTTP status at all.
    for (const status of [null, 0, 500, 502, 503, 504]) {
      expect(isGatewayUnavailable(status), String(status)).toBe(true);
    }
  });

  it('P08: an authoritative HTTP answer such as 401 is not an outage', () => {
    for (const status of [400, 401, 403, 404, 429]) {
      expect(isGatewayUnavailable(status), String(status)).toBe(false);
    }
  });
});

describe('P08 auth reducer retryable state', () => {
  it('P08: an unavailable probe keeps a retryable status and assumes no session', () => {
    const state = authReducer<Session>({ status: 'authenticated', session: session(true) }, { type: 'unavailable' });
    expect(state.status).toBe('unavailable');
    expect(state.session).toBeNull();
    // The boot screen must not be reachable from `unavailable` without a fresh probe result.
    expect(state.status).not.toBe('loading');
  });

  it('P08: a retry after an outage resolves back to authenticated or anonymous', () => {
    let state = authReducer<Session>(initialAuthState<Session>(), { type: 'unavailable' });
    expect(state.status).toBe('unavailable');
    state = authReducer(state, { type: 'resolved', session: session(true), authenticated: true });
    expect(state.status).toBe('authenticated');
    expect(state.session).toEqual(session(true));

    state = authReducer<Session>({ status: 'unavailable', session: null }, {
      type: 'resolved',
      session: null,
      authenticated: false,
    });
    expect(state.status).toBe('anonymous');
    expect(state.session).toBeNull();
  });

  it('P08: touch cannot promote an unavailable state to authenticated', () => {
    const state = authReducer<Session>({ status: 'unavailable', session: null }, { type: 'touch' });
    expect(state.status).toBe('unavailable');
  });

  it('P08: a resolved answer without a session is anonymous even when the flag claims otherwise', () => {
    const state = authReducer<Session>(initialAuthState<Session>(), {
      type: 'resolved',
      session: null,
      authenticated: true,
    });
    expect(state.status).toBe('anonymous');
    expect(state.session).toBeNull();
  });
});

describe('P08 session probe wiring', () => {
  it('P08: the boot probe carries an ~8s deadline', () => {
    expect(authSource).toContain('const SESSION_PROBE_TIMEOUT_MS = 8_000;');
    expect(authSource).toContain('api.session(AbortSignal.timeout(SESSION_PROBE_TIMEOUT_MS))');
  });

  it('P08: only an HTTP answer signs the operator out; unknown failures dispatch `unavailable`', () => {
    expect(authSource).toContain('isGatewayUnavailable(probeStatus(cause))');
    expect(authSource).toMatch(/\{ type: 'unavailable' \}/);
    expect(authSource).toContain(": { type: 'resolved', session: null, authenticated: false }");
  });

  it('P08: login dispatches the server answer and errors when no session was stored', () => {
    expect(authSource).toContain('dispatch(resolvedSession(next));');
    expect(authSource).toContain('if (!next.authenticated) {');
    expect(authSource).toContain('no session cookie was stored');
    expect(authSource).not.toContain('authenticated: true }');
  });

  it('P08: the router guards render a retry screen instead of the login redirect', () => {
    expect(appSource.match(/if \(status === 'unavailable'\) return <GatewayUnavailable \/>;/g)?.length).toBe(2);
    expect(appSource).toContain('const { refresh } = useAuth();');
    expect(appSource).toContain('onClick={() => void retry()}');
    expect(appSource).toContain('loading={retrying}');
  });
});