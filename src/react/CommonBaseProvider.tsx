"use client";
import { createContext, useEffect, useState, type ReactNode } from "react";
import { CommonBaseClient, createCommonBase, type CommonBaseConfig } from "../core/CommonBaseClient.js";

export const CommonBaseContext = createContext<CommonBaseClient | null>(null);

export type CommonBaseProviderProps =
  | { client: CommonBaseClient; config?: never; children?: ReactNode }
  | { config: CommonBaseConfig; client?: never; children?: ReactNode };

/**
 * Exposes a CommonBase client to the React tree. Browser storage is only read
 * after mount (in an effect), so server rendering and hydration always see the
 * same initial state (`ready: false`, mode "LOCAL") — no hydration mismatch.
 */
export function CommonBaseProvider(props: CommonBaseProviderProps) {
  const [client] = useState<CommonBaseClient>(() => props.client ?? createCommonBase(props.config!));
  useEffect(() => {
    client.init().catch(() => {
      /* surfaced through state.lastError */
    });
  }, [client]);
  return <CommonBaseContext.Provider value={client}>{props.children}</CommonBaseContext.Provider>;
}
