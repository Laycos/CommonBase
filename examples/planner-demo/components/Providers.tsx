"use client";
import type { ReactNode } from "react";
import { CommonBaseProvider } from "@n4a/commonbase/react";
import { commonBaseConfig } from "@/lib/commonbase";

export function Providers({ children }: { children: ReactNode }) {
  return <CommonBaseProvider config={commonBaseConfig}>{children}</CommonBaseProvider>;
}
