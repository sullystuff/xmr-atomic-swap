import { defineConfig } from 'vitest/config';

// Integration: the real service against svm-rpc + the built program, anvil + the contract, and
// real XMR on the Monero regtest. Loopback only. The `test:integration` script takes
// `flock /tmp/xmrswap-integration.lock` itself, once: other packages share the regtest's ports.
export default defineConfig({
  test: {
    include: ['test/integration/*.test.ts'],
    // Ours first: its teardown runs last, after the regtest has been stopped, and checks nothing of the run is left.
    globalSetup: ['test/global-setup.ts', '../sdk/test/integration/global-setup.ts'],
    testTimeout: 900_000,
    hookTimeout: 900_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
