"use client";
import { useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { CommonBaseClient, CommonBaseRepository, CommonBaseState } from "../core/CommonBaseClient.js";
import { CommonBaseError } from "../core/ErrorHandler.js";
import type { MigrationOptions, MigrationResult, MigrationStatus } from "../types/migration.js";
import type { ListOptions, StorageMode } from "../types/storage.js";
import type { Stored } from "../types/entity.js";
import { CommonBaseContext } from "./CommonBaseProvider.js";

export function useCommonBaseClient(): CommonBaseClient {
  const client = useContext(CommonBaseContext);
  if (!client) throw new CommonBaseError("CONFIG_INVALID", { message: "useCommonBase must be used inside <CommonBaseProvider>" });
  return client;
}

export function useCommonBaseState(): CommonBaseState {
  const client = useCommonBaseClient();
  const subscribe = useCallback((cb: () => void) => client.subscribe(cb), [client]);
  return useSyncExternalStore(subscribe, () => client.getState(), () => client.getInitialState());
}

export interface UseCommonBaseResult {
  client: CommonBaseClient;
  state: CommonBaseState;
  ready: boolean;
  storageMode: StorageMode;
  setStorageMode: (mode: StorageMode, options?: { acknowledgeUnmigratedLocalData?: boolean }) => Promise<void>;
  migrationStatus: MigrationStatus | null;
  isMigrating: boolean;
  migrateToCloud: (options?: MigrationOptions) => Promise<MigrationResult>;
  cancelMigration: () => void;
}

export function useCommonBase(): UseCommonBaseResult {
  const client = useCommonBaseClient();
  const state = useCommonBaseState();
  return useMemo(
    () => ({
      client,
      state,
      ready: state.ready,
      storageMode: state.mode,
      setStorageMode: (mode, options) => client.setStorageMode(mode, options),
      migrationStatus: state.migration,
      isMigrating: state.isMigrating,
      migrateToCloud: (options) => client.migrateToCloud(options),
      cancelMigration: () => client.cancelMigration(),
    }),
    [client, state],
  );
}

export function useRepository<T extends object>(collection: string): CommonBaseRepository<T> {
  const client = useCommonBaseClient();
  return useMemo(() => client.collection<T>(collection), [client, collection]);
}

/**
 * Live, bounded list of a collection (re-subscribes when the storage mode or
 * account changes). Exposes pending/cached flags for CLOUD mode.
 */
export function useCollection<T extends object>(collection: string, options: ListOptions = {}) {
  const repo = useRepository<T>(collection);
  const state = useCommonBaseState();
  const [result, setResult] = useState<{ items: Array<Stored<T>>; loading: boolean; error: CommonBaseError | null; hasPendingWrites: boolean; fromCache: boolean }>({
    items: [],
    loading: true,
    error: null,
    hasPendingWrites: false,
    fromCache: false,
  });
  const key = JSON.stringify(options);
  const uid = state.auth.user?.uid ?? null;
  useEffect(() => {
    if (!state.ready) return;
    setResult((r) => ({ ...r, loading: true, error: null }));
    return repo.subscribe(
      JSON.parse(key) as ListOptions,
      (ev) => setResult({ items: ev.items, loading: false, error: null, hasPendingWrites: ev.hasPendingWrites, fromCache: ev.fromCache }),
      (error) => setResult((r) => ({ ...r, loading: false, error })),
    );
  }, [repo, key, state.ready, state.mode, uid]);
  return result;
}
