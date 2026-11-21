import { defineWorkspace } from "vitest/config";

export default defineWorkspace([
  {
    test: {
      name: "unit",
      include: ["tests/unit/**/*.test.ts", "tests/unit/**/*.test.tsx"],
      environment: "node",
    },
  },
  {
    test: {
      name: "emulator",
      include: ["tests/integration/**/*.test.ts", "tests/security/**/*.test.ts"],
      environment: "node",
      testTimeout: 30000,
      hookTimeout: 30000,
      pool: "forks",
      poolOptions: { forks: { singleFork: true } },
    },
  },
]);
