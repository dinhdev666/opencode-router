import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { api, isUnauthorizedRedirectsSuspended, subscribeUnauthorizedRedirects } from './api';
import { useAuth } from './auth';
import { useResource, type Resource } from './hooks';
import { useRealtime, type RealtimeState } from './realtime';
import type { Bootstrap } from './types';

export interface ReadinessValue {
  bootstrap: Bootstrap | null;
  loading: boolean;
  error: Error | null;
  refresh: () => void;
  resource: Resource<Bootstrap>;
}

/**
 * Readiness and realtime live in two contexts on purpose: the `/stats` heartbeat
 * replaces the realtime value every 5 s, and a single context would re-render every
 * consumer (Sidebar, SetupBanner, all pages) at that cadence.
 */
const ReadinessContext = createContext<ReadinessValue | null>(null);
const RealtimeContext = createContext<RealtimeState | null>(null);

/**
 * Single source of truth for gateway readiness (`/admin/api/bootstrap`), the shared SSE
 * connection and the live request feed. Mounted once inside the authenticated shell.
 */
export function ReadinessProvider({ children }: { children: ReactNode }): ReactNode {
  const { status } = useAuth();
  const authenticated = status === 'authenticated';
  // While a freshly rotated signing secret is unacknowledged every poll answers 401;
  // suspending both the poll and the redirect keeps the one-time-secret modal mounted.
  const redirectsSuspended = useSyncExternalStore(
    subscribeUnauthorizedRedirects,
    isUnauthorizedRedirectsSuspended,
    () => false,
  );

  const resource = useResource<Bootstrap>((signal) => api.bootstrap(signal), [], {
    enabled: authenticated,
    pollMs: redirectsSuspended ? 0 : 10_000,
  });

  const realtime = useRealtime({ enabled: authenticated && !redirectsSuspended, pollMs: 5000 });

  const refresh = resource.refresh;

  const value = useMemo<ReadinessValue>(
    () => ({
      // A 401 clears the session; the cached bootstrap must not outlive it either, or
      // the shell keeps rendering the previous operator's readiness counters.
      bootstrap: authenticated ? resource.data : null,
      loading: authenticated ? resource.loading : false,
      error: authenticated ? resource.error : null,
      refresh,
      resource,
    }),
    [authenticated, resource, refresh],
  );

  return (
    <ReadinessContext.Provider value={value}>
      <RealtimeContext.Provider value={realtime}>{children}</RealtimeContext.Provider>
    </ReadinessContext.Provider>
  );
}

export function useReadiness(): ReadinessValue {
  const value = useContext(ReadinessContext);
  if (!value) throw new Error('useReadiness must be used inside <ReadinessProvider>');
  return value;
}

/** Live SSE/poll state. Separate from readiness so heartbeats do not re-render everything. */
export function useRealtimeState(): RealtimeState {
  const value = useContext(RealtimeContext);
  if (!value) throw new Error('useRealtimeState must be used inside <ReadinessProvider>');
  return value;
}

/** The three setup steps required before the gateway can serve traffic. */
export interface SetupStep {
  key: 'providers' | 'models' | 'keys';
  label: string;
  description: string;
  to: string;
  done: boolean;
  count: number;
}

export function setupSteps(bootstrap: Bootstrap | null): SetupStep[] {
  return [
    {
      key: 'providers',
      label: 'Connect a provider',
      description: 'Add an upstream OpenAI/Anthropic compatible endpoint and API key.',
      to: '/dashboard/providers',
      done: Boolean(bootstrap?.hasProviders),
      count: bootstrap?.providerCount ?? 0,
    },
    {
      key: 'models',
      label: 'Enable models',
      description: 'Sync the model catalog from a provider, or add a model manually.',
      to: '/dashboard/models',
      done: Boolean(bootstrap?.hasModels),
      count: bootstrap?.modelCount ?? 0,
    },
    {
      key: 'keys',
      label: 'Create a gateway key',
      description: 'Clients authenticate to /v1 with a key created in the dashboard.',
      to: '/dashboard/keys',
      done: Boolean(bootstrap?.hasApiKeys),
      count: bootstrap?.keyCount ?? 0,
    },
  ];
}
