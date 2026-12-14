import { defineConfig } from 'tsup';

const common = { format: ['esm' as const], splitting: true, target: 'node22' as const };

export default defineConfig([
  {
    ...common,
    entry: ['src/cli.ts'],
    clean: true,
    banner: { js: '#!/usr/bin/env node' },
    external: ['@modelcontextprotocol/sdk'],
  },
  // OpenCode plugin: a separate entry so the hot-path CLI bundle never pulls in @opencode/plugin
  // (an optional peerDependency, external by default). It spawns dist/cli.js; it imports nothing from src/core.
  { ...common, entry: ['src/opencode/plugin.ts'], clean: false },
]);
