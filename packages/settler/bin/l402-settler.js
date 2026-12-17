#!/usr/bin/env node
// Committed, unlike dist/: npm links a command only if its file exists at install time.
// Otherwise `npx l402-settler` would look for a package with that name on the registry.
import { existsSync } from "node:fs";

const cli = new URL("../dist/cli.js", import.meta.url);
if (!existsSync(cli)) {
  console.error("l402-settler is not built yet: run `npm run build` first.");
  process.exit(1);
}
await import(cli.href);
