import { defineConfig } from 'vitest/config';

// Unit tests: fakes only (SPEC 9.1). Nothing here opens a socket beyond loopback HTTP to the
// daemon's own API server.
export default defineConfig({
  // Temporary directories: one parent per run (`globalSetup`), each file's own removed when it ends (`setupFiles`).
  test: { include: ['test/*.test.ts'], testTimeout: 60_000, hookTimeout: 60_000, globalSetup: ['test/global-setup.ts'], setupFiles: ['test/setup.ts'] },
});
