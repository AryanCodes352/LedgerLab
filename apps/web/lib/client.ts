'use client';
import { useEffect, useRef, useState } from 'react';
import { type Account, type Page, withQuery } from './ledger';

export async function responseError(response: Response) {
  const payload: unknown = await response.json().catch(() => null);
  if (payload && typeof payload === 'object' && 'error' in payload) {
    const details = payload.error;
    if (
      details &&
      typeof details === 'object' &&
      'message' in details &&
      typeof details.message === 'string'
    ) {
      return new Error(details.message);
    }
  }
  return new Error(`Request failed (${response.status}).`);
}

export async function ledgerResponse(path: string, init?: RequestInit) {
  const response = await fetch(`/api/ledger${path}`, {
    ...init,
    cache: 'no-store',
  });
  if (!response.ok) {
    if (response.status === 401 || response.status === 410)
      window.location.assign('/sign-in');
    throw await responseError(response);
  }
  return response;
}

export async function ledgerJson<T>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  return (await ledgerResponse(path, init)).json() as Promise<T>;
}

async function loadJson<T>(path: string, signal: AbortSignal) {
  return ledgerJson<T>(path, { signal });
}

export function useResource<T>(
  path: string | null,
  revision = 0,
  load: (path: string, signal: AbortSignal) => Promise<T> = loadJson<T>,
) {
  const key = path === null ? null : `${revision}:${path}`;
  const [result, setResult] = useState<{
    key: string;
    data: T | null;
    error: string;
  } | null>(null);

  useEffect(() => {
    if (path === null || key === null) return;
    const controller = new AbortController();
    void load(path, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setResult({ key, data, error: '' });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setResult({ key, data: null, error: messageOf(error) });
      });
    return () => controller.abort();
  }, [key, load, path]);

  const current = result?.key === key ? result : null;
  return {
    data: current?.data ?? null,
    error: current?.error ?? '',
    loading: key !== null && !current,
  };
}

async function loadAccounts(_path: string, signal: AbortSignal) {
  const accounts: Account[] = [];
  let cursor: string | null = null;
  do {
    const page: Page<Account> = await ledgerJson<Page<Account>>(
      withQuery('/accounts', { limit: '100', cursor }),
      { signal },
    );
    accounts.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return accounts.sort((a, b) => a.code.localeCompare(b.code));
}

export function useAccounts(revision = 0) {
  return useResource<Account[]>('/accounts', revision, loadAccounts);
}

export function messageOf(error: unknown) {
  return error instanceof Error
    ? error.message
    : 'The request failed. Try again.';
}

export function useCommand() {
  const active = useRef(false);
  const [state, setState] = useState({ pending: false, error: '', notice: '' });

  async function run(action: () => Promise<string>) {
    if (active.current) return;
    active.current = true;
    setState({ pending: true, error: '', notice: '' });
    try {
      const notice = await action();
      setState({ pending: false, error: '', notice });
    } catch (error) {
      setState({ pending: false, error: messageOf(error), notice: '' });
    } finally {
      active.current = false;
    }
  }
  return { ...state, run };
}

export function useRetryKey() {
  const known = useRef<{ value: string; key: string } | null>(null);
  return {
    forValue(value: string) {
      if (known.current?.value !== value)
        known.current = { value, key: crypto.randomUUID() };
      return known.current.key;
    },
    clear() {
      known.current = null;
    },
  };
}

export function usePagination() {
  const [trail, setTrail] = useState<string[]>([]);
  return {
    cursor: trail.at(-1) ?? null,
    page: trail.length + 1,
    reset: () => setTrail([]),
    next: (cursor: string) => setTrail((previous) => [...previous, cursor]),
    previous: () => setTrail((previous) => previous.slice(0, -1)),
  };
}
