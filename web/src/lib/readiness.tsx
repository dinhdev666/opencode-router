import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react';
import { api } from './api';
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
  realtime: RealtimeState;
}

const ReadinessContext = createContext<ReadinessValue | null>(null);

/**
 * Single source of truth for gateway readiness (`/admin/api/bootstrap`), the shared SSE
 * connection and the live request feed. Mounted once inside the authenticated shell.
 */
export function ReadinessProvider({ children }: { children: ReactNode }): ReactNode {
  const { status } = useAuth();
  const authenticated = status === 'authenticated';

  const resource = useResource<Bootstrap>((signal) => api.bootstrap(signal), [], {
    enabled: authenticated,
    pollMs: 10_000,
  });

  const realtime = useRealtime({ enabled: authenticated, pollMs: 5000 });

  const refresh = useCallback(() => resource.refresh(), [resource]);

  const value = useMemo<ReadinessValue>(
    () => ({
      bootstrap: resource.data,
      loading: resource.loading,
      error: resource.error,
      refresh,
      resource,
      realtime,
    }),
    [resource, refresh, realtime],
  );

  return <ReadinessContext.Provider value={value}>{children}</ReadinessContext.Provider>;
}

export function useReadiness(): ReadinessValue {
  const value = useContext(ReadinessContext);
  if (!value) throw new Error('useReadiness must be used inside <ReadinessProvider>');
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