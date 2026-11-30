/**
 * The bundle's single settings file (SPEC 8.8, DESIGN "Self-hosting the web UI").
 *
 * `xmrswap.toml` has two tables:
 *  - `[ui]`: the static server and the defaults handed to the page (`config.json`);
 *  - `[relay]`: exactly the keys of the relay's own `relay.toml` (SPEC 6.5), passed to the
 *    relay's loader unchanged, so the relay's validation and `RELAY_*` overrides apply as is.
 *
 * `SETTINGS` below is the one list the example file, the documentation table and the loader are
 * all built from; a test holds it to the relay's real keys and the page's real settings.
 * Secrets never go in the file: RPC URLs are read from environment variables named here.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONTRACT_ADDRESS, CONTRACT_CHAIN_ID, PROGRAM_ID } from '@xmrswap/protocol';
import { ConfigError, type RelayConfig, isLoopback, loadConfig as loadRelayConfig } from '@xmrswap/relay';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

export { ConfigError };

/** `deploy/`: relative paths in the settings resolve against it. */
export const DEPLOY_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SETTINGS_FILE_ENV = 'XMRSWAP_SELFHOST_CONFIG';
export const DEFAULT_SETTINGS_FILE = 'xmrswap.toml';

export type MoneroNetwork = 'mainnet' | 'stagenet' | 'testnet' | 'regtest';
const NETWORKS: readonly MoneroNetwork[] = ['mainnet', 'stagenet', 'testnet', 'regtest'];

export type WatcherTable = 'watcher' | 'watcher.margins' | 'watcher.monero' | 'watcher.rate_limit' | 'watcher.solana' | 'watcher.ethereum';

export interface SettingDef {
  /** TOML table: `ui`, `relay` or `relay.rate_limit`. */
  table: 'ui' | 'relay' | 'relay.rate_limit' | WatcherTable;
  key: string;
  /** Environment variable that overrides the file; empty when the setting has none. */
  env: string;
  /** The default as TOML source text. */
  defaultToml: string;
  /** The default in words, when the TOML text alone would mislead. */
  defaultNote?: string;
  /** True when the example file shows the key commented out (no fixed default to print). */
  commented?: boolean;
  /** What the setting does, in plain words. One paragraph; used in the file and the docs. */
  effect: string;
}

/**
 * Per-client limits when the file sets none. The relay's own defaults (60 requests and 4 MiB a
 * minute) are sized for strangers using a public relay for messages. Here the one client is the
 * user's own page, which also reaches its Monero nodes through the relay: a lock check is three
 * or more node calls per node every few seconds, and a sweep moves megabytes.
 */
export const LOCAL_RATE_LIMIT = { requests_per_minute: 6000, bytes_per_minute: 1024 * 1024 * 1024 } as const;

/**
 * The project's site name (owner decision). It is the `SITE` of the wallet-key message; a test
 * holds it to `WALLET_KEY_SITE` of `@xmrswap/protocol`. Nothing is deployed there yet.
 */
export const OFFICIAL_SITE = 'immortalswap.io';

/** Every setting of the bundle, in file order. */
export const SETTINGS: readonly SettingDef[] = [
  {
    table: 'ui',
    key: 'listen',
    env: 'XMRSWAP_UI_LISTEN',
    defaultToml: '"127.0.0.1:8780"',
    effect:
      'Address the web UI is served on. This is the address you open in the browser. The same server passes /relay/ and /monero/ on to the relay, so the page and the relay share one origin. Keep it on 127.0.0.1 unless you have read the page on exposing the relay publicly.',
  },
  {
    table: 'ui',
    key: 'dist',
    env: 'XMRSWAP_UI_DIST',
    defaultToml: '"../apps/web/dist"',
    effect: 'Directory holding the built web UI (index.html and assets). A relative path is taken from the deploy/ directory. Point it at an unpacked release after you have verified its checksums.',
  },
  {
    table: 'ui',
    key: 'releases',
    env: 'XMRSWAP_UI_RELEASES',
    defaultToml: '"../releases"',
    effect:
      'Directory of recorded builds: one sub-directory per version, each holding a release.json. At start the bundle hashes the UI it is about to serve and looks there for a record with the same tree hash. The result is served at /release.json and shown by the status command. A relative path is taken from the deploy/ directory.',
  },
  {
    table: 'ui',
    key: 'public_origin',
    env: 'XMRSWAP_UI_PUBLIC_ORIGIN',
    defaultToml: '""',
    defaultNote: 'empty: the origin is http:// followed by `listen`',
    effect:
      'The origin the browser uses to reach the UI, for example "https://swap.example.org", when that differs from `listen` (a reverse proxy or a container port mapping). The server answers only requests whose Host header matches `listen` or this origin, and the Monero proxy addresses given to the page are built from it.',
  },
  {
    table: 'ui',
    key: 'give_page_rpc_urls',
    env: 'XMRSWAP_UI_GIVE_PAGE_RPC_URLS',
    defaultToml: 'true',
    effect:
      'When true, the page is given the Solana and Ethereum RPC URLs from your environment as its starting values, so you do not have to type them. Anyone who can load the page can read them, including any API key in them. On your own machine that is only you. Set it to false if other people can load the page; each visitor then enters an RPC URL on the Settings page.',
  },
  {
    table: 'ui',
    key: 'ethereum_rpc_url_env',
    env: 'XMRSWAP_UI_ETHEREUM_RPC_URL_ENV',
    defaultToml: '"ETHEREUM_RPC_URL"',
    effect:
      'NAME of the environment variable holding the Ethereum RPC URL given to the page. If the variable is not set, the ETH and USDC-on-Ethereum markets are switched off. The URL itself never goes in this file, because provider URLs usually contain an API key.',
  },
  {
    table: 'ui',
    key: 'ethereum_chain_id',
    env: 'XMRSWAP_UI_ETHEREUM_CHAIN_ID',
    defaultToml: String(CONTRACT_CHAIN_ID ?? 1),
    defaultNote: 'pinned by the release; 1 while no contract is deployed',
    effect: 'Chain id the Ethereum RPC must report. The page refuses an RPC that reports another chain.',
  },
  {
    table: 'ui',
    key: 'contract_address',
    env: 'XMRSWAP_UI_CONTRACT_ADDRESS',
    defaultToml: JSON.stringify(CONTRACT_ADDRESS ?? ''),
    defaultNote: 'pinned by the release; empty while no contract is deployed',
    effect: 'Ethereum contract address given to the page. Leave it alone unless you are testing: it must equal the published address, and the page shows it for checking.',
  },
  {
    table: 'ui',
    key: 'monero_network',
    env: 'XMRSWAP_UI_MONERO_NETWORK',
    defaultToml: '"mainnet"',
    effect: 'Monero network the page expects its nodes to be on: "mainnet", "stagenet", "testnet" or "regtest".',
  },
  {
    table: 'ui',
    key: 'own_node',
    env: 'XMRSWAP_UI_OWN_NODE',
    defaultToml: 'false',
    effect:
      'Set to true only if `monero_nodes` lists exactly one node and you run that node yourself. With false, the page needs two or more nodes and refuses to count a lock as confirmed unless they agree.',
  },
  {
    table: 'ui',
    key: 'wallet_key_site',
    env: 'XMRSWAP_UI_WALLET_KEY_SITE',
    defaultToml: JSON.stringify(OFFICIAL_SITE),
    defaultNote: "the project's site name; the same on every copy, on purpose",
    effect:
      'The site name written into the message a wallet signs in the optional wallet-key mode (a host name only: no https://, no port, no path). Every key of that mode is derived from the signature of that message, so the name is part of the keys. It is deliberately the same on the official site and on every self-hosted copy, so that your wallet derives the same keys wherever you use it. Do not change it: a different name gives different keys, and swaps opened under one name can only be reached again under that name or with a recovery file. Set it to "" to switch the wallet-key mode off on your copy.',
  },
  {
    table: 'ui',
    key: 'hosted_watcher_url',
    env: 'XMRSWAP_UI_HOSTED_WATCHER_URL',
    defaultToml: '""',
    defaultNote: 'unset: the page offers no site watcher',
    effect:
      'Address of a watcher service that the page offers to every visitor as "this site\'s watcher", for example "https://watcher.example.org". The page asks that service for its keys and shows them before a swap names it. Whoever runs it sees each swap handed to it. Leave it unset on your own machine: a watcher you run yourself is entered on the page\'s Settings page instead.',
  },
  {
    table: 'ui',
    key: 'watcher_upstream',
    env: 'XMRSWAP_UI_WATCHER_UPSTREAM',
    defaultToml: '""',
    defaultNote: 'unset: the bundle forwards nothing to a watcher',
    effect:
      'Address of your own watcher service, for example "http://127.0.0.1:8790" or "https://watcher.example.org". When set, the UI server passes requests under /watch/ on to it and the page is told that your watcher is at the page\'s own address. This is how the page reaches your watcher by default: a browser page cannot call a watcher at another address directly unless that watcher lists the page\'s origin in its `allowed_origins`. Nothing else is forwarded there, and no watcher is started by this setting.',
  },
  {
    table: 'ui',
    key: 'poll_ms',
    env: 'XMRSWAP_UI_POLL_MS',
    defaultToml: '4000',
    effect:
      'How often the page re-reads chain state, in milliseconds (1000 to 60000). Raise it if your Solana RPC provider rate-limits you. A slower page notices the maker\'s steps later, so do not raise it far.',
  },
  {
    table: 'relay',
    key: 'bind',
    env: 'RELAY_BIND',
    defaultToml: '"127.0.0.1:8787"',
    effect: 'Address the relay itself listens on. The browser never calls it directly; the UI server passes requests on to it. Localhost only unless changed on purpose.',
  },
  {
    table: 'relay',
    key: 'tor_socks',
    env: 'RELAY_TOR_SOCKS',
    defaultToml: '"127.0.0.1:9050"',
    effect: "Address of the Tor client's SOCKS5 proxy. 9050 is Tor's standard port; Tor Browser uses 9150. The bundle does not start Tor: it only connects to this address. Onion names are resolved by Tor, never by the relay.",
  },
  {
    table: 'relay',
    key: 'solana_rpc_url_env',
    env: 'RELAY_SOLANA_RPC_URL_ENV',
    defaultToml: '"SOLANA_RPC_URL"',
    effect:
      'NAME of the environment variable holding the Solana RPC URL. The relay reads the list of makers through it and the page uses it for everything on Solana. There is no default URL: whoever runs the endpoint sees your queries and transactions. Without it the relay forwards nothing and you must type an RPC URL into the Settings page.',
  },
  {
    table: 'relay',
    key: 'program_id',
    env: 'RELAY_PROGRAM_ID',
    defaultToml: JSON.stringify(PROGRAM_ID),
    defaultNote: 'pinned by the release',
    effect: 'The Solana swap program. The relay forwards only to makers registered in it, and the page uses it for every swap. Leave it alone unless you are testing: it must equal the published program id.',
  },
  {
    table: 'relay',
    key: 'monero_nodes',
    env: 'RELAY_MONERO_NODES',
    defaultToml: '[]',
    defaultNote: 'none; must be set',
    effect:
      'Monero nodes, as http(s)://host[:port] with no path. The relay serves the n-th one at /monero/<n>/ (counting from 0) and the page is told to use those addresses, so the browser can reach plain-http and .onion nodes. Use your own node, or at least two nodes run by different people. A .onion node is reached through Tor. The environment variable takes a comma-separated list.',
  },
  {
    table: 'relay',
    key: 'monero_max_response_bytes',
    env: 'RELAY_MONERO_MAX_RESPONSE_BYTES',
    defaultToml: '16777216',
    defaultNote: '16 MiB',
    effect: 'Largest Monero node response the proxy will carry. A larger response is refused with `upstream_too_large`.',
  },
  {
    table: 'relay',
    key: 'allowed_origins',
    env: 'RELAY_ALLOWED_ORIGINS',
    defaultToml: '[]',
    defaultNote: 'none: same-origin only',
    effect:
      'Other web origins allowed to call the relay from a browser. Not needed with this bundle, because the page and the relay share one origin. Never use "*" on your own machine: any web page you visit could then use your relay and your Monero nodes.',
  },
  {
    table: 'relay',
    key: 'trust_proxy_hops',
    env: 'RELAY_TRUST_PROXY_HOPS',
    defaultToml: '0',
    effect:
      'Number of reverse proxies you have put in front of the UI server, whose X-Forwarded-For header is trusted when counting requests per client address. 0 means none. The UI server itself is counted automatically; do not add 1 for it.',
  },
  {
    table: 'relay',
    key: 'debug_log',
    env: 'RELAY_DEBUG_LOG',
    defaultToml: 'false',
    effect: 'When true the relay logs, for every forwarded request, the client address and the onion address it contacted, and prints a warning at start. Message bodies are never logged. Leave it off.',
  },
  {
    table: 'relay.rate_limit',
    key: 'requests_per_minute',
    env: 'RELAY_RATE_REQUESTS_PER_MINUTE',
    defaultToml: String(LOCAL_RATE_LIMIT.requests_per_minute),
    defaultNote: "this bundle's default for one user on localhost; the relay's own default is 60",
    effect:
      'Requests one client address may make per minute, counting messages and Monero node calls together. Beyond it the relay answers 429 `rate_limited` until the minute ends. The page checks every lock against every Monero node every few seconds through this relay, which needs far more than a public relay allows a stranger; lower it before exposing the relay publicly.',
  },
  {
    table: 'relay.rate_limit',
    key: 'bytes_per_minute',
    env: 'RELAY_RATE_BYTES_PER_MINUTE',
    defaultToml: String(LOCAL_RATE_LIMIT.bytes_per_minute),
    defaultNote: "1 GiB; this bundle's default for one user on localhost; the relay's own default is 4194304 (4 MiB)",
    effect: 'Bytes (requests and relayed responses together) one client address may move per minute. The final XMR sweep downloads several megabytes from the Monero node in one go. Lower it before exposing the relay publicly.',
  },
];


/** The watcher's own settings (`packages/watcher`), under `[watcher]`. A test holds this list to the watcher's real keys. */
const WATCHER_SETTINGS: readonly SettingDef[] = [
  { table: 'watcher', key: 'bind', env: 'WATCHER_BIND', defaultToml: '"127.0.0.1:8790"', effect: 'Address the watcher listens on. Localhost only. The watcher refuses any other address unless `allow_non_loopback` is set. Never publish this port: people who use your watcher reach it through a TLS reverse proxy or an onion service that you put in front.' },
  { table: 'watcher', key: 'allow_non_loopback', env: 'WATCHER_ALLOW_NON_LOOPBACK', defaultToml: 'false', effect: 'Allow `bind` to be an address other than localhost, on purpose (for example inside a container whose port goes only to a reverse proxy).' },
  { table: 'watcher', key: 'trust_proxy_hops', env: 'WATCHER_TRUST_PROXY_HOPS', defaultToml: '0', effect: 'Number of reverse proxies in front of the watcher whose X-Forwarded-For header is trusted for the per-address limits. 0 uses the address that connected.' },
  { table: 'watcher', key: 'allowed_origins', env: 'WATCHER_ALLOWED_ORIGINS', defaultToml: '[]', defaultNote: 'none: no page on another address can call the watcher', effect: 'Web origins whose pages may call the watcher directly from a browser, for example ["https://swap.example.org"]. Exact origins only; "*" and wildcards are refused. Not needed when the page reaches the watcher through the UI server\'s /watch/ forward, which is what this bundle does. A watcher run for other people lists the origins of the sites it serves. This is not authentication: it only lets those pages read the watcher\'s answers. Who may hand a swap to the watcher is still decided by the watch request itself, which only that swap\'s paying side can make. The environment variable takes a comma-separated list.' },
  { table: 'watcher', key: 'data_dir', env: 'WATCHER_DATA_DIR', defaultToml: '"./watcher-data"', effect: 'Directory holding the watcher\'s keystore (its two fee keys, sealed under the passphrase) and its database of open watches. A relative path is taken from the deploy/ directory. Back it up and keep it private.' },
  { table: 'watcher', key: 'passphrase_env', env: 'WATCHER_PASSPHRASE_ENV', defaultToml: '"WATCHER_PASSPHRASE"', effect: 'NAME of the environment variable holding the keystore passphrase. The passphrase itself never goes in this file.' },
  { table: 'watcher', key: 'network', env: 'WATCHER_NETWORK', defaultToml: '"mainnet"', effect: 'Monero network of the swaps it watches: "mainnet", "stagenet", "testnet" or "regtest".' },
  { table: 'watcher', key: 'poll_secs', env: 'WATCHER_POLL_SECS', defaultToml: '15', effect: 'Seconds between passes over the watched swaps.' },
  { table: 'watcher', key: 'max_swaps', env: 'WATCHER_MAX_SWAPS', defaultToml: '200', effect: 'Most swaps watched at once. Further requests are refused with `full`.' },
  { table: 'watcher', key: 'retention_days', env: 'WATCHER_RETENTION_DAYS', defaultToml: '30', effect: 'Days the record of a finished watch is kept. The key that opens the swap\'s lock notice is deleted the moment the watch ends, whatever this says.' },
  { table: 'watcher', key: 'stop_confirmations', env: '', defaultToml: '3', effect: 'A swap must be seen finished this many passes in a row before its watch is closed, so one wrong answer from an endpoint ends nothing.' },
  { table: 'watcher', key: 'debug_log', env: 'WATCHER_DEBUG_LOG', defaultToml: 'false', effect: 'When true the watcher logs swap references and client addresses, and prints a warning that it does. Request bodies and keys are never logged. Leave it off.' },
  { table: 'watcher.margins', key: 'min_lead_secs', env: '', defaultToml: '120', effect: 'A watch is refused when fewer than this many seconds remain before the last moment a pause can still be sent: the watcher would be promising what it cannot do.' },
  { table: 'watcher.margins', key: 'attempt_timeout_secs', env: '', defaultToml: '150', effect: 'Seconds a sent pause may stay unseen on-chain before it is sent again or replaced.' },
  { table: 'watcher.margins', key: 'request_max_age_secs', env: '', defaultToml: '3600', effect: 'A watch request older than this is refused.' },
  { table: 'watcher.margins', key: 'request_clock_skew_secs', env: '', defaultToml: '1800', effect: 'How far the time in a watch request may lie ahead of the chain clock the watcher reads, or behind the swap\'s own lock time. It has to cover how far the finalized clock runs behind real time (about 15 minutes on Ethereum).' },
  { table: 'watcher.monero', key: 'nodes', env: 'WATCHER_MONERO_NODES', commented: true, defaultToml: '[]', defaultNote: 'the nodes of `[relay] monero_nodes`', effect: 'Monero nodes the watcher checks locks against: two or more run by different people, or exactly one of your own with `own_node = true`. Every node must answer and agree before a lock counts as confirmed, so broken nodes cause wrong pauses. The environment variable takes a comma-separated list.' },
  { table: 'watcher.monero', key: 'own_node', env: 'WATCHER_MONERO_OWN_NODE', commented: true, defaultToml: 'false', defaultNote: 'the value of `[ui] own_node` when `nodes` is not set here', effect: 'Declare the single node above to be your own.' },
  { table: 'watcher.rate_limit', key: 'requests_per_minute', env: '', defaultToml: '60', effect: 'Requests one client address may make per minute.' },
  { table: 'watcher.rate_limit', key: 'registrations_per_minute', env: '', defaultToml: '10', effect: 'Watch requests one client address may make per minute.' },
  { table: 'watcher.rate_limit', key: 'max_body_bytes', env: '', defaultToml: '1024', effect: 'Largest request body accepted, in bytes. A watch request is about 250.' },
  { table: 'watcher.solana', key: 'rpc_url_env', env: '', commented: true, defaultToml: '"SOLANA_RPC_URL"', effect: 'NAME of the environment variable holding the Solana RPC URL the watcher uses. The table `[watcher.solana]` must be present for the watcher to serve Solana swaps; at least one of `[watcher.solana]` and `[watcher.ethereum]` is required to start it.' },
  { table: 'watcher.solana', key: 'program_id', env: 'WATCHER_SOLANA_PROGRAM_ID', commented: true, defaultToml: JSON.stringify(PROGRAM_ID), defaultNote: 'pinned by the release', effect: 'The swap program. The watcher signs a pause only for this program.' },
  { table: 'watcher.solana', key: 'genesis_hash', env: '', commented: true, defaultToml: '""', defaultNote: 'not checked', effect: 'Genesis hash of the cluster. When set, an endpoint of another cluster is refused at start.' },
  { table: 'watcher.solana', key: 'commitment', env: '', commented: true, defaultToml: '"finalized"', effect: 'Level swaps and the clock are read at: "finalized" or "confirmed".' },
  { table: 'watcher.solana', key: 'priority_fee_micro_lamports', env: '', commented: true, defaultToml: '0', effect: 'Priority fee of a pause, in micro-lamports per compute unit.' },
  { table: 'watcher.solana', key: 'max_compute_units', env: '', commented: true, defaultToml: '200000', effect: 'Upper bound of the compute-unit limit of a pause.' },
  { table: 'watcher.solana', key: 'per_swap_limit_lamports', env: '', commented: true, defaultToml: '100000', effect: 'Most the watcher will spend on one swap, in lamports. A pause that would exceed it is not sent.' },
  { table: 'watcher.solana', key: 'per_day_limit_lamports', env: '', commented: true, defaultToml: '5000000', effect: 'Most the watcher will spend in one UTC day, in lamports.' },
  { table: 'watcher.ethereum', key: 'rpc_url_env', env: '', commented: true, defaultToml: '"ETHEREUM_RPC_URL"', effect: 'NAME of the environment variable holding the Ethereum RPC URL the watcher uses. The table `[watcher.ethereum]` must be present for the watcher to serve Ethereum swaps.' },
  { table: 'watcher.ethereum', key: 'contract', env: 'WATCHER_ETHEREUM_CONTRACT', commented: true, defaultToml: JSON.stringify(CONTRACT_ADDRESS ?? '<contract address>'), defaultNote: 'none while no contract is deployed; must be set', effect: 'The swap contract. The watcher signs a pause only for this contract.' },
  { table: 'watcher.ethereum', key: 'chain_id', env: 'WATCHER_ETHEREUM_CHAIN_ID', commented: true, defaultToml: String(CONTRACT_CHAIN_ID ?? 1), defaultNote: 'required; 1 is mainnet', effect: 'Chain id the watcher signs for.' },
  { table: 'watcher.ethereum', key: 'read_tag', env: '', commented: true, defaultToml: '"finalized"', effect: 'Block tag swaps and the clock are read at: "finalized", "safe" or "latest".' },
  { table: 'watcher.ethereum', key: 'max_fee_per_gas_gwei', env: '', commented: true, defaultToml: '100', effect: 'The watcher never signs a pause priced above this, in gwei per gas.' },
  { table: 'watcher.ethereum', key: 'priority_fee_gwei', env: '', commented: true, defaultToml: '1', effect: 'Tip added to a pause, in gwei per gas.' },
  { table: 'watcher.ethereum', key: 'per_swap_limit_wei', env: '', commented: true, defaultToml: '"30000000000000000"', effect: 'Most the watcher will spend on one swap, in wei (a string: the number is too large for a plain integer).' },
  { table: 'watcher.ethereum', key: 'per_day_limit_wei', env: '', commented: true, defaultToml: '"300000000000000000"', effect: 'Most the watcher will spend in one UTC day, in wei.' },
];

/** Every setting of the single settings file: the bundle's own, then the optional watcher's. */
export const ALL_SETTINGS: readonly SettingDef[] = [...SETTINGS, ...WATCHER_SETTINGS];
export { WATCHER_SETTINGS };

export interface UiSettings {
  listenHost: string;
  listenPort: number;
  /** Absolute path of the built UI. */
  dist: string;
  /** Absolute path of the directory of recorded builds. */
  releases: string;
  /** Empty = derived from the request's Host. */
  publicOrigin: string;
  /** Whether `config.json` carries the RPC URLs. */
  givePageRpcUrls: boolean;
  /** Read from the environment variable named by `ethereum_rpc_url_env`; `null` = not set. */
  ethereumRpcUrl: string | null;
  ethereumChainId: number;
  contractAddress: string;
  moneroNetwork: MoneroNetwork;
  ownNode: boolean;
  pollMs: number;
  /** Where `/watch/` is forwarded to; empty = nowhere. */
  watcherUpstream: string;
  /** Empty = unset. */
  walletKeySite: string;
  /** Empty = unset. */
  hostedWatcherUrl: string;
}

export interface BundleSettings {
  ui: UiSettings;
  /** What the relay is started with. `trustProxyHops` already counts the UI server. */
  relay: RelayConfig;
  /** The `[watcher]` table as written (keys checked, values not): the watcher command validates it when it is used. */
  watcherTable: Record<string, unknown>;
  /** The file the settings were read from, or `null` when only defaults and the environment were used. */
  file: string | null;
}

type Env = Record<string, string | undefined>;

const UI_KEYS = SETTINGS.filter((s) => s.table === 'ui').map((s) => s.key);

function hostPort(value: unknown, what: string): { host: string; port: number } {
  const m = typeof value === 'string' ? /^(\[[0-9a-fA-F:]+\]|[^:\s]+):(\d{1,5})$/.exec(value) : null;
  const port = m ? Number(m[2]) : NaN;
  if (!m || port > 65535) throw new ConfigError(`${what}: expected host:port, got ${JSON.stringify(value)}`);
  return { host: m[1]!.replace(/^\[|\]$/g, ''), port };
}

function bool(value: unknown, what: string): boolean {
  if (value === true || value === 'true' || value === '1') return true;
  if (value === false || value === 'false' || value === '0') return false;
  throw new ConfigError(`${what}: expected true or false`);
}

function str(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new ConfigError(`${what}: expected a string`);
  return value;
}

function httpUrlFromEnv(env: Env, name: string, what: string): string | null {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new ConfigError(`${what}: expected the NAME of an environment variable, not a URL (secrets stay out of the file)`);
  const raw = env[name];
  if (raw === undefined || raw === '') return null;
  let u: URL | null = null;
  try {
    u = new URL(raw);
  } catch {
    /* reported below */
  }
  // The value is never echoed: a provider URL usually embeds an API key.
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) throw new ConfigError(`${name}: expected an http or https URL`);
  return raw;
}

export interface LoadOptions {
  env?: Env;
  /** Contents of the settings file, if any. */
  toml?: string;
  /** Path the contents came from (for messages only). */
  file?: string | null;
}

/** Build the settings from TOML text and environment variables. Throws `ConfigError`. */
export function loadSettings(opts: LoadOptions = {}): BundleSettings {
  const env = opts.env ?? {};
  let doc: Record<string, unknown> = {};
  if (opts.toml !== undefined) {
    try {
      doc = parseToml(opts.toml) as Record<string, unknown>;
    } catch (e) {
      throw new ConfigError(`settings file: ${(e as Error).message}`);
    }
  }
  for (const k of Object.keys(doc)) if (k !== 'ui' && k !== 'relay' && k !== 'watcher') throw new ConfigError(`settings file: unknown table or key "${k}" (expected [ui], [relay] and [watcher])`);
  const table = (name: string): Record<string, unknown> => {
    const t = doc[name] ?? {};
    if (typeof t !== 'object' || t === null || Array.isArray(t)) throw new ConfigError(`[${name}]: expected a table`);
    return t as Record<string, unknown>;
  };
  const ui = table('ui');
  for (const k of Object.keys(ui)) if (!UI_KEYS.includes(k)) throw new ConfigError(`settings file: unknown key "ui.${k}"`);
  const defaults = Object.fromEntries(SETTINGS.filter((s) => s.table === 'ui').map((s) => [s.key, parseToml(`v = ${s.defaultToml}`)['v']]));
  const pick = (key: string): unknown => {
    const def = SETTINGS.find((s) => s.table === 'ui' && s.key === key)!;
    const fromEnv = env[def.env];
    return fromEnv !== undefined ? fromEnv : (ui[key] ?? defaults[key]);
  };

  const listen = hostPort(pick('listen'), 'ui.listen');
  const distRaw = str(pick('dist'), 'ui.dist');
  if (distRaw === '') throw new ConfigError('ui.dist: expected a directory');
  const releasesRaw = str(pick('releases'), 'ui.releases');
  if (releasesRaw === '') throw new ConfigError('ui.releases: expected a directory');
  let publicOrigin = str(pick('public_origin'), 'ui.public_origin');
  if (publicOrigin !== '') {
    let u: URL | null = null;
    try {
      u = new URL(publicOrigin);
    } catch {
      /* reported below */
    }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin !== publicOrigin)
      throw new ConfigError(`ui.public_origin: expected a bare origin such as "https://swap.example.org", got "${publicOrigin}"`);
    publicOrigin = u.origin;
  }
  const chainRaw = pick('ethereum_chain_id');
  const chainId = typeof chainRaw === 'string' && /^\d+$/.test(chainRaw) ? Number(chainRaw) : chainRaw;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId < 1) throw new ConfigError('ui.ethereum_chain_id: expected a positive integer');
  const contract = str(pick('contract_address'), 'ui.contract_address');
  if (contract !== '' && !/^0x[0-9a-fA-F]{40}$/.test(contract)) throw new ConfigError('ui.contract_address: expected 0x followed by 40 hex digits, or empty');
  const network = str(pick('monero_network'), 'ui.monero_network') as MoneroNetwork;
  if (!NETWORKS.includes(network)) throw new ConfigError(`ui.monero_network: expected one of ${NETWORKS.join(', ')}`);
  const ownNode = bool(pick('own_node'), 'ui.own_node');
  const givePageRpcUrls = bool(pick('give_page_rpc_urls'), 'ui.give_page_rpc_urls');
  const pollRaw = pick('poll_ms');
  const pollMs = typeof pollRaw === 'string' && /^\d+$/.test(pollRaw) ? Number(pollRaw) : pollRaw;
  if (typeof pollMs !== 'number' || !Number.isSafeInteger(pollMs) || pollMs < 1000 || pollMs > 60_000) throw new ConfigError('ui.poll_ms: expected a whole number of milliseconds from 1000 to 60000');
  const watcherUpstream = str(pick('watcher_upstream'), 'ui.watcher_upstream').replace(/\/+$/, '');
  if (watcherUpstream !== '') {
    let u: URL | null = null;
    try {
      u = new URL(watcherUpstream);
    } catch {
      /* reported below */
    }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== ''))
      throw new ConfigError('ui.watcher_upstream: expected http(s)://host[:port] with no path, credentials or query, or empty');
  }
  const walletKeySite = str(pick('wallet_key_site'), 'ui.wallet_key_site');
  if (walletKeySite !== '' && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(walletKeySite))
    throw new ConfigError('ui.wallet_key_site: expected a lower-case host name such as "swap.example.org" (no scheme, port or path), or empty');
  const hostedWatcherUrl = str(pick('hosted_watcher_url'), 'ui.hosted_watcher_url').replace(/\/+$/, '');
  if (hostedWatcherUrl !== '') {
    let u: URL | null = null;
    try {
      u = new URL(hostedWatcherUrl);
    } catch {
      /* reported below */
    }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password || u.search || u.hash) throw new ConfigError('ui.hosted_watcher_url: expected an http or https URL without credentials or query, or empty');
  }
  const ethereumRpcUrl = httpUrlFromEnv(env, str(pick('ethereum_rpc_url_env'), 'ui.ethereum_rpc_url_env'), 'ui.ethereum_rpc_url_env');

  // The [relay] table is a relay.toml: the relay's own loader validates it and applies RELAY_*.
  const relayTable = { ...table('relay') };
  if (relayTable['program_id'] === undefined) relayTable['program_id'] = PROGRAM_ID;
  const rate = relayTable['rate_limit'];
  if (rate === undefined || (typeof rate === 'object' && rate !== null && !Array.isArray(rate))) relayTable['rate_limit'] = { ...LOCAL_RATE_LIMIT, ...(rate as Record<string, unknown> | undefined) };
  let relay: RelayConfig;
  try {
    relay = loadRelayConfig({ env, toml: stringifyToml(relayTable) });
  } catch (e) {
    if (e instanceof ConfigError) throw new ConfigError(`[relay] ${e.message.replace(/^relay\.toml: /, '')}`);
    throw e;
  }
  if (relay.programId === null) relay.programId = PROGRAM_ID;
  // The UI server is one proxy hop in front of the relay and always adds the caller's address.
  relay.trustProxyHops += 1;

  if (ownNode && relay.moneroNodes.length !== 1) throw new ConfigError('ui.own_node: true only makes sense with exactly one entry in relay.monero_nodes');
  if (relay.bindHost === listen.host && relay.bindPort === listen.port && listen.port !== 0) throw new ConfigError('ui.listen and relay.bind must be different addresses');

  return {
    ui: {
      listenHost: listen.host,
      listenPort: listen.port,
      dist: path.resolve(DEPLOY_DIR, distRaw),
      releases: path.resolve(DEPLOY_DIR, releasesRaw),
      publicOrigin,
      givePageRpcUrls,
      ethereumRpcUrl,
      ethereumChainId: chainId,
      contractAddress: contract,
      moneroNetwork: network,
      ownNode,
      pollMs,
      watcherUpstream,
      walletKeySite,
      hostedWatcherUrl,
    },
    relay,
    watcherTable: checkWatcherKeys(table('watcher')),
    file: opts.file ?? null,
  };
}

/** Unknown keys under `[watcher]` are errors at every start, like everywhere else in the file. Values are checked by the watcher itself. */
function checkWatcherKeys(t: Record<string, unknown>): Record<string, unknown> {
  const known = (tableName: string): string[] => WATCHER_SETTINGS.filter((d) => d.table === tableName).map((d) => d.key);
  const subs = ['margins', 'monero', 'rate_limit', 'solana', 'ethereum'];
  for (const [k, v] of Object.entries(t)) {
    if (subs.includes(k)) {
      if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new ConfigError(`[watcher.${k}]: expected a table`);
      for (const kk of Object.keys(v)) if (!known(`watcher.${k}`).includes(kk)) throw new ConfigError(`settings file: unknown key "watcher.${k}.${kk}"`);
    } else if (!known('watcher').includes(k)) throw new ConfigError(`settings file: unknown key "watcher.${k}"`);
  }
  return t;
}

/**
 * The `[watcher]` table as a watcher.toml, with what the bundle fills in when the file leaves it
 * out: the release's program id, and the Monero nodes of `[relay]`. The watcher's own loader
 * validates the result and applies the `WATCHER_*` variables.
 */
export function watcherToml(s: BundleSettings): string {
  const t = structuredClone(s.watcherTable) as Record<string, Record<string, unknown> | unknown>;
  const sol = t['solana'] as Record<string, unknown> | undefined;
  if (sol && sol['program_id'] === undefined) sol['program_id'] = s.relay.programId ?? PROGRAM_ID;
  const eth = t['ethereum'] as Record<string, unknown> | undefined;
  if (eth) {
    if (eth['contract'] === undefined && s.ui.contractAddress) eth['contract'] = s.ui.contractAddress;
    if (eth['chain_id'] === undefined) eth['chain_id'] = s.ui.ethereumChainId;
  }
  const monero = { ...((t['monero'] as Record<string, unknown> | undefined) ?? {}) };
  if (monero['nodes'] === undefined && s.relay.moneroNodes.length > 0) {
    monero['nodes'] = s.relay.moneroNodes;
    if (monero['own_node'] === undefined) monero['own_node'] = s.ui.ownNode;
  }
  t['monero'] = monero;
  return stringifyToml(t as Record<string, unknown>);
}

/**
 * Settings for the running process: `XMRSWAP_SELFHOST_CONFIG` names the file; otherwise
 * `./xmrswap.toml` in the working directory is used if it exists. `RELAY_CONFIG` is not read.
 */
export function loadSettingsFromProcess(env: Env = process.env, cwd: string = process.cwd()): BundleSettings {
  const explicit = env[SETTINGS_FILE_ENV];
  const file = explicit !== undefined && explicit !== '' ? path.resolve(cwd, explicit) : path.join(cwd, DEFAULT_SETTINGS_FILE);
  if (!existsSync(file)) {
    if (explicit !== undefined && explicit !== '') throw new ConfigError(`${SETTINGS_FILE_ENV}: cannot read "${explicit}"`);
    return loadSettings({ env });
  }
  let toml: string;
  try {
    toml = readFileSync(file, 'utf8');
  } catch (e) {
    throw new ConfigError(`cannot read "${file}": ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
  }
  return loadSettings({ env, toml, file });
}

export { isLoopback };

// ------------------------------------------------------------------ generated text

function wrap(text: string, width = 96): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
}

/** The example settings file: every setting with its default, as shipped in `xmrswap.example.toml`. */
export function exampleToml(): string {
  const lines: string[] = [
    '# Settings for the self-hosting bundle (@xmrswap/deploy). Copy this file to xmrswap.toml in the',
    '# same directory and edit the copy. Every key is optional; the values shown are the defaults.',
    '# Each key can also be set by the environment variable named beside it, which wins over the file.',
    '# The file is found as ./xmrswap.toml in deploy/, or through XMRSWAP_SELFHOST_CONFIG.',
    '#',
    '# RPC URLs are secrets (they usually contain an API key) and never go in this file: they are',
    '# read from environment variables. The full reference is docs/self-hosting/configuration.md.',
    '# This file is generated: `pnpm --filter @xmrswap/deploy run docs` rewrites it.',
  ];
  let current = '';
  for (const s of ALL_SETTINGS) {
    // Opt-in tables (a chain the watcher serves) are shown commented out: uncommenting the header switches them on.
    const c = s.commented ? '# ' : '';
    if (s.table !== current) {
      current = s.table;
      if (current === 'watcher')
        lines.push(
          '',
          '# ---------------------------------------------------------------------------------------------',
          '# The optional watcher (docs/self-hosting/watcher.md). Nothing below is used by the start',
          '# command: a watcher runs only when you start it with `pnpm --filter @xmrswap/deploy run watcher start`.',
          '# ---------------------------------------------------------------------------------------------',
        );
      lines.push('', `${c}[${current}]`);
    }
    lines.push('');
    for (const l of wrap(s.effect)) lines.push(`# ${l}`);
    lines.push(`# Environment: ${s.env || 'none'}${s.defaultNote ? `. Default: ${s.defaultNote}.` : ''}`);
    lines.push(`${c}${s.key} = ${s.defaultToml}`);
  }
  return `${lines.join('\n')}\n`;
}

const cell = (s: string): string => s.replace(/\|/g, '\\|');

/** The Markdown table of the bundle's settings for the configuration reference. */
export function settingsTable(list: readonly SettingDef[] = SETTINGS): string {
  const rows = ['| Setting | Environment variable | Default | What it does |', '| --- | --- | --- | --- |'];
  for (const s of list) {
    const def = `\`${s.defaultToml}\`${s.defaultNote ? ` (${s.defaultNote})` : ''}`;
    rows.push(`| \`[${s.table}] ${s.key}\` | ${s.env ? `\`${s.env}\`` : 'none'} | ${cell(def)} | ${cell(s.effect)} |`);
  }
  return rows.join('\n');
}

export interface PageSettingDef {
  /** Key in the page's settings (and in `config.json`). */
  key: string;
  /** The page's own default, as JSON text. */
  defaultJson: string;
  /** What this bundle sets it to, or `null` when the bundle leaves the page's default. */
  bundle: string | null;
  effect: string;
}

/**
 * Every setting of the page (`apps/web/src/lib/settings.ts`). They are stored in the browser;
 * the bundle supplies starting values through `config.json`. A test holds this list and its
 * defaults to the page's real `DEFAULT_SETTINGS`.
 */
export const PAGE_SETTINGS: readonly PageSettingDef[] = [
  { key: 'solanaRpc', defaultJson: '""', bundle: 'the URL in the variable named by `[relay] solana_rpc_url_env`, if set and `[ui] give_page_rpc_urls` is true', effect: 'Solana RPC URL. Reads the registry and swaps, submits transactions. No default: nothing works until it is set.' },
  { key: 'ethereumRpc', defaultJson: '""', bundle: 'the URL in the variable named by `[ui] ethereum_rpc_url_env`, if set and `[ui] give_page_rpc_urls` is true', effect: 'Ethereum RPC URL. Empty switches the ETH and USDC-on-Ethereum markets off.' },
  { key: 'ethereumChainId', defaultJson: String(CONTRACT_CHAIN_ID ?? 1), bundle: '`[ui] ethereum_chain_id`', effect: 'Chain id the Ethereum RPC must report.' },
  { key: 'moneroNodes', defaultJson: '[]', bundle: 'one proxy address per entry of `[relay] monero_nodes`: `<origin>/monero/0`, `<origin>/monero/1`, ...', effect: 'Monero nodes the page checks every XMR lock against. The first one is used for the final sweep. No default: locking is disabled until set.' },
  { key: 'ownNode', defaultJson: 'false', bundle: '`[ui] own_node`', effect: 'Declares a single configured node to be your own, so one node is accepted.' },
  { key: 'moneroNetwork', defaultJson: '"mainnet"', bundle: '`[ui] monero_network`', effect: 'Monero network.' },
  { key: 'relayUrl', defaultJson: '""', bundle: '`"/"` (the same origin as the page)', effect: 'Where the relay is: a URL, or a path on the same site.' },
  { key: 'mode', defaultJson: '"hosted"', bundle: '`"self-hosted"`', effect: 'Connection mode: `hosted`, `self-hosted`, `tor-direct` or `onchain`. See "Who sees what".' },
  { key: 'programId', defaultJson: JSON.stringify(PROGRAM_ID), bundle: '`[relay] program_id`', effect: 'Solana program id. Pinned by the release and shown for checking.' },
  { key: 'contract', defaultJson: JSON.stringify(CONTRACT_ADDRESS ?? ''), bundle: '`[ui] contract_address`', effect: 'Ethereum contract address. Pinned by the release and shown for checking.' },
  { key: 'minDepth', defaultJson: '0', bundle: null, effect: 'Your own minimum number of Monero confirmations. 0 uses the protocol tiers only.' },
  { key: 'refXmrUsd', defaultJson: '""', bundle: null, effect: 'Your reference XMR price in USD, used to compare offers. The page fetches no price feed.' },
  { key: 'refSolUsd', defaultJson: '""', bundle: null, effect: 'Your reference SOL price in USD.' },
  { key: 'refEthUsd', defaultJson: '""', bundle: null, effect: 'Your reference ETH price in USD.' },
  { key: 'theme', defaultJson: '"system"', bundle: null, effect: 'Appearance: `system`, `light` or `dark`.' },
  { key: 'pollMs', defaultJson: '4000', bundle: '`[ui] poll_ms`', effect: 'How often the page re-reads chain state, in milliseconds. Raise it if your RPC provider rate-limits you.' },
  { key: 'sweepMaxFee', defaultJson: '""', bundle: null, effect: 'Override of the Monero sweep fee cap, in piconero. Empty uses the protocol cap. For test networks only.' },
  { key: 'walletKeySite', defaultJson: '""', bundle: '`[ui] wallet_key_site` (default `"immortalswap.io"`); left out when that is set to ""', effect: 'The site name in the wallet-key message. Empty switches the wallet-key mode off: the page shows it as unavailable.' },
  { key: 'hostedWatcherUrl', defaultJson: '""', bundle: '`[ui] hosted_watcher_url`, when it is set', effect: "The watcher this site offers to its visitors. Empty means none." },
  { key: 'watcherUrl', defaultJson: '""', bundle: "the page's own address, when `[ui] watcher_upstream` is set", effect: 'A watcher you run yourself. You enter it on the Settings page; it is offered when you open a swap whose offer allows a pause.' },
  { key: 'watcherKey', defaultJson: '""', bundle: null, effect: "The Solana key your own watcher must answer with. If set, a watcher at that address answering with another key is refused." },
];

export function pageSettingsTable(): string {
  const rows = ['| Page setting | Page default | Set by this bundle to | What it does |', '| --- | --- | --- | --- |'];
  for (const s of PAGE_SETTINGS) rows.push(`| \`${s.key}\` | \`${s.defaultJson}\` | ${cell(s.bundle ?? 'not set (page default)')} | ${cell(s.effect)} |`);
  return rows.join('\n');
}

/** Other environment variables the bundle reads. */
export const OTHER_ENV: readonly { env: string; effect: string }[] = [
  { env: SETTINGS_FILE_ENV, effect: 'Path of the settings file. Without it, `xmrswap.toml` in `deploy/` is used if it exists; otherwise defaults and environment variables only.' },
  { env: 'SOLANA_RPC_URL', effect: 'The Solana RPC URL (the name can be changed with `[relay] solana_rpc_url_env`). No default.' },
  { env: 'ETHEREUM_RPC_URL', effect: 'The Ethereum RPC URL (the name can be changed with `[ui] ethereum_rpc_url_env`). Optional.' },
  { env: 'WATCHER_PASSPHRASE', effect: 'Only for the optional watcher: the passphrase that seals its keystore (the name can be changed with `[watcher] passphrase_env`).' },
];

export function otherEnvTable(): string {
  const rows = ['| Environment variable | What it does |', '| --- | --- |'];
  for (const e of OTHER_ENV) rows.push(`| \`${e.env}\` | ${cell(e.effect)} |`);
  return rows.join('\n');
}

/** The generated part of `docs/self-hosting/configuration.md`, between the two marker lines. */
export const DOCS_BEGIN = '<!-- BEGIN GENERATED SETTINGS (pnpm --filter @xmrswap/deploy run docs) -->';
export const DOCS_END = '<!-- END GENERATED SETTINGS -->';

export function generatedDocs(): string {
  return [
    DOCS_BEGIN,
    '',
    '## Settings file',
    '',
    settingsTable(),
    '',
    '## Other environment variables',
    '',
    otherEnvTable(),
    '',
    '## Watcher settings',
    '',
    'Used only by the optional watcher (`run watcher start`); see [Running a watcher](watcher.md). The tables `[watcher.solana]` and `[watcher.ethereum]` are shown commented out in the example file: a chain is served only when its table is present.',
    '',
    settingsTable(WATCHER_SETTINGS),
    '',
    '## Settings in the browser',
    '',
    pageSettingsTable(),
    '',
    DOCS_END,
  ].join('\n');
}
