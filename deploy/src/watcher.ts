/**
 * The optional watcher (SPEC 11.6), started on its own with `run watcher start`. It is the
 * service of `@xmrswap/watcher`, configured from the `[watcher]` table of the bundle's one
 * settings file. The bundle's start command never starts it, and nothing here publishes a port:
 * the watcher listens on loopback unless its own `allow_non_loopback` is set on purpose.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DB_FILE, Store, type WatcherConfig, WatcherKeys, loadConfig as loadWatcherConfig, startWatcher } from '@xmrswap/watcher';
import { type BundleSettings, ConfigError, DEPLOY_DIR, watcherToml } from './settings.js';

type Env = Record<string, string | undefined>;
const out = (line = ''): void => void process.stdout.write(`${line}\n`);

/** The watcher's configuration from the bundle settings. Throws `ConfigError` with the key at fault. */
export function watcherConfig(s: BundleSettings, env: Env): WatcherConfig {
  // Not configured is the normal case and gets its own plain message, before any value is looked at.
  if (s.watcherTable['solana'] === undefined && s.watcherTable['ethereum'] === undefined && env['WATCHER_SOLANA_PROGRAM_ID'] === undefined && env['WATCHER_ETHEREUM_CONTRACT'] === undefined)
    throw new ConfigError('[watcher] no chain is configured: add a [watcher.solana] or a [watcher.ethereum] table to the settings file');
  try {
    return loadWatcherConfig({ env, toml: watcherToml(s), baseDir: DEPLOY_DIR });
  } catch (e) {
    const m = (e as Error).message;
    // The watcher's own loader has its own error class; the text names the key.
    if ((e as Error).constructor?.name === 'ConfigError') throw new ConfigError(`[watcher] ${m.replace(/^watcher\.toml: /, '')}`);
    throw e;
  }
}

export async function watcherCommand(sub: string | undefined, s: BundleSettings, env: Env = process.env): Promise<number> {
  if (sub !== 'start' && sub !== 'status' && sub !== 'pubkey') {
    process.stderr.write('usage: watcher start | status | pubkey\n');
    return 2;
  }
  const config = watcherConfig(s, env);

  if (sub === 'pubkey') {
    if (!WatcherKeys.exists(config.dataDir)) {
      const passphrase = env[config.passphraseEnv];
      if (!passphrase) throw new ConfigError(`no watcher keystore yet in ${config.dataDir}; set ${config.passphraseEnv} to create one`);
      const { init } = await import('@xmrswap/sdk');
      await init();
      WatcherKeys.openOrCreate(config.dataDir, passphrase);
    }
    const k = WatcherKeys.publicKeys(config.dataDir);
    out(`solana    ${k.solana}`);
    out(`ethereum  ${k.ethereum}`);
    out('Fund each with a small fee balance and nothing else. These are the keys a swap names as its watcher.');
    return 0;
  }

  if (sub === 'status') {
    const host = config.bindHost.includes(':') ? `[${config.bindHost}]` : config.bindHost;
    let health: unknown = null;
    try {
      health = await (await fetch(`http://${host}:${config.bindPort}/watch/v1/health`, { signal: AbortSignal.timeout(20_000) })).json();
    } catch {
      health = null;
    }
    let watches: Record<string, number> | null = null;
    const db = path.join(config.dataDir, DB_FILE);
    if (existsSync(db) && WatcherKeys.exists(config.dataDir)) {
      const store = new Store(db, WatcherKeys.publicKeys(config.dataDir));
      watches = store.countsByStatus();
      store.close();
    }
    out(JSON.stringify({ running: health !== null, health, watches }, null, 2));
    return health !== null && (health as { ok?: boolean }).ok ? 0 : 1;
  }

  const passphrase = env[config.passphraseEnv];
  if (!passphrase) throw new ConfigError(`the environment variable ${config.passphraseEnv} (the watcher keystore passphrase) is not set`);
  const running = await startWatcher(config, { passphrase });
  out(`[watcher] ImmortalSwap watcher. Keys a swap names as its watcher: solana ${running.keys.solana}, ethereum ${running.keys.ethereum}`);
  out(`[watcher] serving ${[config.solana ? 'solana' : null, config.ethereum ? 'ethereum' : null].filter(Boolean).join(' and ')}; ${config.moneroNodes.length} Monero node(s); data in ${config.dataDir}`);
  out('[watcher] It pauses a swap only; it cannot move funds. It is useful only while it stays up and its two keys hold a fee balance.');
  out('[watcher] Press Ctrl-C to stop. Swaps it is watching are then unwatched until it is started again.');
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      void running.stop().then(resolve);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return 0;
}
