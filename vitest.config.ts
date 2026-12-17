import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const source = (name: string) => fileURLToPath(new URL(`./packages/${name}/src/index.ts`, import.meta.url));

export default defineConfig({
  resolve: {
    // Test the sources, not dist/: no build needed, and no risk of testing a stale one.
    alias: Object.fromEntries(["core", "server", "client", "settler"].map((name) => [`@l402-el2/${name}`, source(name)])),
  },
  test: {
    include: ["packages/*/src/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
