# Configuration reference

Every setting of the self-hosting bundle, its default and what it does.

## Where settings come from

There is one settings file: `deploy/xmrswap.toml`. It does not exist until you create it; copy `deploy/xmrswap.example.toml`, which lists every setting with its default.

```sh
cp deploy/xmrswap.example.toml deploy/xmrswap.toml
```

For each setting the bundle uses, in this order:

1. the environment variable named in the table, if it is set;
2. the value in the settings file, if the key is there;
3. the default.

Rules that apply to all settings:

- **RPC URLs never go in the file.** They usually contain an API key. The file holds only the *name* of the environment variable to read them from. No command prints an RPC URL.
- **An unknown key is an error**, not ignored: a mistyped name stops the bundle at start with a message naming the key.
- The file has two tables. `[ui]` is the web server and the starting values given to the page. `[relay]` holds exactly the relay's own settings; `[relay.rate_limit]` is a sub-table of it.
- The relay's own `relay.toml` and the `RELAY_CONFIG` variable are not used by the bundle. The `RELAY_*` variables in the table are.

To see what the bundle will actually use, without starting it:

```sh
pnpm --filter @xmrswap/deploy run settings
```

Expected output with no settings file and no variables set (the two directory paths are shown shortened here):

```text
settings file      (none: defaults and environment only)
ui.listen          127.0.0.1:8780
ui.dist            <repository>/apps/web/dist
ui.public_origin   (same as listen)
RPC URLs to page   yes (anyone who can load the page can read them)
Solana RPC URL     NOT SET
Ethereum RPC URL   NOT SET
ethereum chain id  1
contract address   (none)
program id         5SDDBJfrRbEehBjzKwZKRLdRNyqHi6sNynGwmmUW947u (pinned by this release)
monero network     mainnet
monero nodes       (none)
relay.bind         127.0.0.1:8787
relay.tor_socks    127.0.0.1:9050
allowed origins    (none: same origin only)
proxies in front   0
rate limit         6000 requests and 1073741824 bytes per minute per client address
monero max reply   16777216 bytes
debug log          off
```

The three tables below are generated from the code and checked by the bundle's tests against the relay's and the page's real settings: a setting that exists in the code cannot be missing here, and nothing listed here can be missing from the code.

<!-- BEGIN GENERATED SETTINGS (pnpm --filter @xmrswap/deploy run docs) -->

## Settings file

| Setting | Environment variable | Default | What it does |
| --- | --- | --- | --- |
| `[ui] listen` | `XMRSWAP_UI_LISTEN` | `"127.0.0.1:8780"` | Address the web UI is served on. This is the address you open in the browser. The same server passes /relay/ and /monero/ on to the relay, so the page and the relay share one origin. Keep it on 127.0.0.1 unless you have read the page on exposing the relay publicly. |
| `[ui] dist` | `XMRSWAP_UI_DIST` | `"../apps/web/dist"` | Directory holding the built web UI (index.html and assets). A relative path is taken from the deploy/ directory. Point it at an unpacked release after you have verified its checksums. |
| `[ui] releases` | `XMRSWAP_UI_RELEASES` | `"../releases"` | Directory of recorded builds: one sub-directory per version, each holding a release.json. At start the bundle hashes the UI it is about to serve and looks there for a record with the same tree hash. The result is served at /release.json and shown by the status command. A relative path is taken from the deploy/ directory. |
| `[ui] public_origin` | `XMRSWAP_UI_PUBLIC_ORIGIN` | `""` (empty: the origin is http:// followed by `listen`) | The origin the browser uses to reach the UI, for example "https://swap.example.org", when that differs from `listen` (a reverse proxy or a container port mapping). The server answers only requests whose Host header matches `listen` or this origin, and the Monero proxy addresses given to the page are built from it. |
| `[ui] give_page_rpc_urls` | `XMRSWAP_UI_GIVE_PAGE_RPC_URLS` | `true` | When true, the page is given the Solana and Ethereum RPC URLs from your environment as its starting values, so you do not have to type them. Anyone who can load the page can read them, including any API key in them. On your own machine that is only you. Set it to false if other people can load the page; each visitor then enters an RPC URL on the Settings page. |
| `[ui] ethereum_rpc_url_env` | `XMRSWAP_UI_ETHEREUM_RPC_URL_ENV` | `"ETHEREUM_RPC_URL"` | NAME of the environment variable holding the Ethereum RPC URL given to the page. If the variable is not set, the ETH and USDC-on-Ethereum markets are switched off. The URL itself never goes in this file, because provider URLs usually contain an API key. |
| `[ui] ethereum_chain_id` | `XMRSWAP_UI_ETHEREUM_CHAIN_ID` | `1` (pinned by the release; 1 while no contract is deployed) | Chain id the Ethereum RPC must report. The page refuses an RPC that reports another chain. |
| `[ui] contract_address` | `XMRSWAP_UI_CONTRACT_ADDRESS` | `""` (pinned by the release; empty while no contract is deployed) | Ethereum contract address given to the page. Leave it alone unless you are testing: it must equal the published address, and the page shows it for checking. |
| `[ui] monero_network` | `XMRSWAP_UI_MONERO_NETWORK` | `"mainnet"` | Monero network the page expects its nodes to be on: "mainnet", "stagenet", "testnet" or "regtest". |
| `[ui] own_node` | `XMRSWAP_UI_OWN_NODE` | `false` | Set to true only if `monero_nodes` lists exactly one node and you run that node yourself. With false, the page needs two or more nodes and refuses to count a lock as confirmed unless they agree. |
| `[ui] wallet_key_site` | `XMRSWAP_UI_WALLET_KEY_SITE` | `"immortalswap.io"` (the project's site name; the same on every copy, on purpose) | The site name written into the message a wallet signs in the optional wallet-key mode (a host name only: no https://, no port, no path). Every key of that mode is derived from the signature of that message, so the name is part of the keys. It is deliberately the same on the official site and on every self-hosted copy, so that your wallet derives the same keys wherever you use it. Do not change it: a different name gives different keys, and swaps opened under one name can only be reached again under that name or with a recovery file. Set it to "" to switch the wallet-key mode off on your copy. |
| `[ui] hosted_watcher_url` | `XMRSWAP_UI_HOSTED_WATCHER_URL` | `""` (unset: the page offers no site watcher) | Address of a watcher service that the page offers to every visitor as "this site's watcher", for example "https://watcher.example.org". The page asks that service for its keys and shows them before a swap names it. Whoever runs it sees each swap handed to it. Leave it unset on your own machine: a watcher you run yourself is entered on the page's Settings page instead. |
| `[ui] watcher_upstream` | `XMRSWAP_UI_WATCHER_UPSTREAM` | `""` (unset: the bundle forwards nothing to a watcher) | Address of your own watcher service, for example "http://127.0.0.1:8790" or "https://watcher.example.org". When set, the UI server passes requests under /watch/ on to it and the page is told that your watcher is at the page's own address. This is how the page reaches your watcher by default: a browser page cannot call a watcher at another address directly unless that watcher lists the page's origin in its `allowed_origins`. Nothing else is forwarded there, and no watcher is started by this setting. |
| `[ui] poll_ms` | `XMRSWAP_UI_POLL_MS` | `4000` | How often the page re-reads chain state, in milliseconds (1000 to 60000). Raise it if your Solana RPC provider rate-limits you. A slower page notices the maker's steps later, so do not raise it far. |
| `[relay] bind` | `RELAY_BIND` | `"127.0.0.1:8787"` | Address the relay itself listens on. The browser never calls it directly; the UI server passes requests on to it. Localhost only unless changed on purpose. |
| `[relay] tor_socks` | `RELAY_TOR_SOCKS` | `"127.0.0.1:9050"` | Address of the Tor client's SOCKS5 proxy. 9050 is Tor's standard port; Tor Browser uses 9150. The bundle does not start Tor: it only connects to this address. Onion names are resolved by Tor, never by the relay. |
| `[relay] solana_rpc_url_env` | `RELAY_SOLANA_RPC_URL_ENV` | `"SOLANA_RPC_URL"` | NAME of the environment variable holding the Solana RPC URL. The relay reads the list of makers through it and the page uses it for everything on Solana. There is no default URL: whoever runs the endpoint sees your queries and transactions. Without it the relay forwards nothing and you must type an RPC URL into the Settings page. |
| `[relay] program_id` | `RELAY_PROGRAM_ID` | `"5SDDBJfrRbEehBjzKwZKRLdRNyqHi6sNynGwmmUW947u"` (pinned by the release) | The Solana swap program. The relay forwards only to makers registered in it, and the page uses it for every swap. Leave it alone unless you are testing: it must equal the published program id. |
| `[relay] monero_nodes` | `RELAY_MONERO_NODES` | `[]` (none; must be set) | Monero nodes, as http(s)://host[:port] with no path. The relay serves the n-th one at /monero/<n>/ (counting from 0) and the page is told to use those addresses, so the browser can reach plain-http and .onion nodes. Use your own node, or at least two nodes run by different people. A .onion node is reached through Tor. The environment variable takes a comma-separated list. |
| `[relay] monero_max_response_bytes` | `RELAY_MONERO_MAX_RESPONSE_BYTES` | `16777216` (16 MiB) | Largest Monero node response the proxy will carry. A larger response is refused with `upstream_too_large`. |
| `[relay] allowed_origins` | `RELAY_ALLOWED_ORIGINS` | `[]` (none: same-origin only) | Other web origins allowed to call the relay from a browser. Not needed with this bundle, because the page and the relay share one origin. Never use "*" on your own machine: any web page you visit could then use your relay and your Monero nodes. |
| `[relay] trust_proxy_hops` | `RELAY_TRUST_PROXY_HOPS` | `0` | Number of reverse proxies you have put in front of the UI server, whose X-Forwarded-For header is trusted when counting requests per client address. 0 means none. The UI server itself is counted automatically; do not add 1 for it. |
| `[relay] debug_log` | `RELAY_DEBUG_LOG` | `false` | When true the relay logs, for every forwarded request, the client address and the onion address it contacted, and prints a warning at start. Message bodies are never logged. Leave it off. |
| `[relay.rate_limit] requests_per_minute` | `RELAY_RATE_REQUESTS_PER_MINUTE` | `6000` (this bundle's default for one user on localhost; the relay's own default is 60) | Requests one client address may make per minute, counting messages and Monero node calls together. Beyond it the relay answers 429 `rate_limited` until the minute ends. The page checks every lock against every Monero node every few seconds through this relay, which needs far more than a public relay allows a stranger; lower it before exposing the relay publicly. |
| `[relay.rate_limit] bytes_per_minute` | `RELAY_RATE_BYTES_PER_MINUTE` | `1073741824` (1 GiB; this bundle's default for one user on localhost; the relay's own default is 4194304 (4 MiB)) | Bytes (requests and relayed responses together) one client address may move per minute. The final XMR sweep downloads several megabytes from the Monero node in one go. Lower it before exposing the relay publicly. |

## Other environment variables

| Environment variable | What it does |
| --- | --- |
| `XMRSWAP_SELFHOST_CONFIG` | Path of the settings file. Without it, `xmrswap.toml` in `deploy/` is used if it exists; otherwise defaults and environment variables only. |
| `SOLANA_RPC_URL` | The Solana RPC URL (the name can be changed with `[relay] solana_rpc_url_env`). No default. |
| `ETHEREUM_RPC_URL` | The Ethereum RPC URL (the name can be changed with `[ui] ethereum_rpc_url_env`). Optional. |
| `WATCHER_PASSPHRASE` | Only for the optional watcher: the passphrase that seals its keystore (the name can be changed with `[watcher] passphrase_env`). |

## Watcher settings

Used only by the optional watcher (`run watcher start`); see [Running a watcher](watcher.md). The tables `[watcher.solana]` and `[watcher.ethereum]` are shown commented out in the example file: a chain is served only when its table is present.

| Setting | Environment variable | Default | What it does |
| --- | --- | --- | --- |
| `[watcher] bind` | `WATCHER_BIND` | `"127.0.0.1:8790"` | Address the watcher listens on. Localhost only. The watcher refuses any other address unless `allow_non_loopback` is set. Never publish this port: people who use your watcher reach it through a TLS reverse proxy or an onion service that you put in front. |
| `[watcher] allow_non_loopback` | `WATCHER_ALLOW_NON_LOOPBACK` | `false` | Allow `bind` to be an address other than localhost, on purpose (for example inside a container whose port goes only to a reverse proxy). |
| `[watcher] trust_proxy_hops` | `WATCHER_TRUST_PROXY_HOPS` | `0` | Number of reverse proxies in front of the watcher whose X-Forwarded-For header is trusted for the per-address limits. 0 uses the address that connected. |
| `[watcher] allowed_origins` | `WATCHER_ALLOWED_ORIGINS` | `[]` (none: no page on another address can call the watcher) | Web origins whose pages may call the watcher directly from a browser, for example ["https://swap.example.org"]. Exact origins only; "*" and wildcards are refused. Not needed when the page reaches the watcher through the UI server's /watch/ forward, which is what this bundle does. A watcher run for other people lists the origins of the sites it serves. This is not authentication: it only lets those pages read the watcher's answers. Who may hand a swap to the watcher is still decided by the watch request itself, which only that swap's paying side can make. The environment variable takes a comma-separated list. |
| `[watcher] data_dir` | `WATCHER_DATA_DIR` | `"./watcher-data"` | Directory holding the watcher's keystore (its two fee keys, sealed under the passphrase) and its database of open watches. A relative path is taken from the deploy/ directory. Back it up and keep it private. |
| `[watcher] passphrase_env` | `WATCHER_PASSPHRASE_ENV` | `"WATCHER_PASSPHRASE"` | NAME of the environment variable holding the keystore passphrase. The passphrase itself never goes in this file. |
| `[watcher] network` | `WATCHER_NETWORK` | `"mainnet"` | Monero network of the swaps it watches: "mainnet", "stagenet", "testnet" or "regtest". |
| `[watcher] poll_secs` | `WATCHER_POLL_SECS` | `15` | Seconds between passes over the watched swaps. |
| `[watcher] max_swaps` | `WATCHER_MAX_SWAPS` | `200` | Most swaps watched at once. Further requests are refused with `full`. |
| `[watcher] retention_days` | `WATCHER_RETENTION_DAYS` | `30` | Days the record of a finished watch is kept. The key that opens the swap's lock notice is deleted the moment the watch ends, whatever this says. |
| `[watcher] stop_confirmations` | none | `3` | A swap must be seen finished this many passes in a row before its watch is closed, so one wrong answer from an endpoint ends nothing. |
| `[watcher] debug_log` | `WATCHER_DEBUG_LOG` | `false` | When true the watcher logs swap references and client addresses, and prints a warning that it does. Request bodies and keys are never logged. Leave it off. |
| `[watcher.margins] min_lead_secs` | none | `120` | A watch is refused when fewer than this many seconds remain before the last moment a pause can still be sent: the watcher would be promising what it cannot do. |
| `[watcher.margins] attempt_timeout_secs` | none | `150` | Seconds a sent pause may stay unseen on-chain before it is sent again or replaced. |
| `[watcher.margins] request_max_age_secs` | none | `3600` | A watch request older than this is refused. |
| `[watcher.margins] request_clock_skew_secs` | none | `1800` | How far the time in a watch request may lie ahead of the chain clock the watcher reads, or behind the swap's own lock time. It has to cover how far the finalized clock runs behind real time (about 15 minutes on Ethereum). |
| `[watcher.monero] nodes` | `WATCHER_MONERO_NODES` | `[]` (the nodes of `[relay] monero_nodes`) | Monero nodes the watcher checks locks against: two or more run by different people, or exactly one of your own with `own_node = true`. Every node must answer and agree before a lock counts as confirmed, so broken nodes cause wrong pauses. The environment variable takes a comma-separated list. |
| `[watcher.monero] own_node` | `WATCHER_MONERO_OWN_NODE` | `false` (the value of `[ui] own_node` when `nodes` is not set here) | Declare the single node above to be your own. |
| `[watcher.rate_limit] requests_per_minute` | none | `60` | Requests one client address may make per minute. |
| `[watcher.rate_limit] registrations_per_minute` | none | `10` | Watch requests one client address may make per minute. |
| `[watcher.rate_limit] max_body_bytes` | none | `1024` | Largest request body accepted, in bytes. A watch request is about 250. |
| `[watcher.solana] rpc_url_env` | none | `"SOLANA_RPC_URL"` | NAME of the environment variable holding the Solana RPC URL the watcher uses. The table `[watcher.solana]` must be present for the watcher to serve Solana swaps; at least one of `[watcher.solana]` and `[watcher.ethereum]` is required to start it. |
| `[watcher.solana] program_id` | `WATCHER_SOLANA_PROGRAM_ID` | `"5SDDBJfrRbEehBjzKwZKRLdRNyqHi6sNynGwmmUW947u"` (pinned by the release) | The swap program. The watcher signs a pause only for this program. |
| `[watcher.solana] genesis_hash` | none | `""` (not checked) | Genesis hash of the cluster. When set, an endpoint of another cluster is refused at start. |
| `[watcher.solana] commitment` | none | `"finalized"` | Level swaps and the clock are read at: "finalized" or "confirmed". |
| `[watcher.solana] priority_fee_micro_lamports` | none | `0` | Priority fee of a pause, in micro-lamports per compute unit. |
| `[watcher.solana] max_compute_units` | none | `200000` | Upper bound of the compute-unit limit of a pause. |
| `[watcher.solana] per_swap_limit_lamports` | none | `100000` | Most the watcher will spend on one swap, in lamports. A pause that would exceed it is not sent. |
| `[watcher.solana] per_day_limit_lamports` | none | `5000000` | Most the watcher will spend in one UTC day, in lamports. |
| `[watcher.ethereum] rpc_url_env` | none | `"ETHEREUM_RPC_URL"` | NAME of the environment variable holding the Ethereum RPC URL the watcher uses. The table `[watcher.ethereum]` must be present for the watcher to serve Ethereum swaps. |
| `[watcher.ethereum] contract` | `WATCHER_ETHEREUM_CONTRACT` | `"<contract address>"` (none while no contract is deployed; must be set) | The swap contract. The watcher signs a pause only for this contract. |
| `[watcher.ethereum] chain_id` | `WATCHER_ETHEREUM_CHAIN_ID` | `1` (required; 1 is mainnet) | Chain id the watcher signs for. |
| `[watcher.ethereum] read_tag` | none | `"finalized"` | Block tag swaps and the clock are read at: "finalized", "safe" or "latest". |
| `[watcher.ethereum] max_fee_per_gas_gwei` | none | `100` | The watcher never signs a pause priced above this, in gwei per gas. |
| `[watcher.ethereum] priority_fee_gwei` | none | `1` | Tip added to a pause, in gwei per gas. |
| `[watcher.ethereum] per_swap_limit_wei` | none | `"30000000000000000"` | Most the watcher will spend on one swap, in wei (a string: the number is too large for a plain integer). |
| `[watcher.ethereum] per_day_limit_wei` | none | `"300000000000000000"` | Most the watcher will spend in one UTC day, in wei. |

## Settings in the browser

| Page setting | Page default | Set by this bundle to | What it does |
| --- | --- | --- | --- |
| `solanaRpc` | `""` | the URL in the variable named by `[relay] solana_rpc_url_env`, if set and `[ui] give_page_rpc_urls` is true | Solana RPC URL. Reads the registry and swaps, submits transactions. No default: nothing works until it is set. |
| `ethereumRpc` | `""` | the URL in the variable named by `[ui] ethereum_rpc_url_env`, if set and `[ui] give_page_rpc_urls` is true | Ethereum RPC URL. Empty switches the ETH and USDC-on-Ethereum markets off. |
| `ethereumChainId` | `1` | `[ui] ethereum_chain_id` | Chain id the Ethereum RPC must report. |
| `moneroNodes` | `[]` | one proxy address per entry of `[relay] monero_nodes`: `<origin>/monero/0`, `<origin>/monero/1`, ... | Monero nodes the page checks every XMR lock against. The first one is used for the final sweep. No default: locking is disabled until set. |
| `ownNode` | `false` | `[ui] own_node` | Declares a single configured node to be your own, so one node is accepted. |
| `moneroNetwork` | `"mainnet"` | `[ui] monero_network` | Monero network. |
| `relayUrl` | `""` | `"/"` (the same origin as the page) | Where the relay is: a URL, or a path on the same site. |
| `mode` | `"hosted"` | `"self-hosted"` | Connection mode: `hosted`, `self-hosted`, `tor-direct` or `onchain`. See "Who sees what". |
| `programId` | `"5SDDBJfrRbEehBjzKwZKRLdRNyqHi6sNynGwmmUW947u"` | `[relay] program_id` | Solana program id. Pinned by the release and shown for checking. |
| `contract` | `""` | `[ui] contract_address` | Ethereum contract address. Pinned by the release and shown for checking. |
| `minDepth` | `0` | not set (page default) | Your own minimum number of Monero confirmations. 0 uses the protocol tiers only. |
| `refXmrUsd` | `""` | not set (page default) | Your reference XMR price in USD, used to compare offers. The page fetches no price feed. |
| `refSolUsd` | `""` | not set (page default) | Your reference SOL price in USD. |
| `refEthUsd` | `""` | not set (page default) | Your reference ETH price in USD. |
| `theme` | `"system"` | not set (page default) | Appearance: `system`, `light` or `dark`. |
| `pollMs` | `4000` | `[ui] poll_ms` | How often the page re-reads chain state, in milliseconds. Raise it if your RPC provider rate-limits you. |
| `sweepMaxFee` | `""` | not set (page default) | Override of the Monero sweep fee cap, in piconero. Empty uses the protocol cap. For test networks only. |
| `walletKeySite` | `""` | `[ui] wallet_key_site` (default `"immortalswap.io"`); left out when that is set to "" | The site name in the wallet-key message. Empty switches the wallet-key mode off: the page shows it as unavailable. |
| `hostedWatcherUrl` | `""` | `[ui] hosted_watcher_url`, when it is set | The watcher this site offers to its visitors. Empty means none. |
| `watcherUrl` | `""` | the page's own address, when `[ui] watcher_upstream` is set | A watcher you run yourself. You enter it on the Settings page; it is offered when you open a swap whose offer allows a pause. |
| `watcherKey` | `""` | not set (page default) | The Solana key your own watcher must answer with. If set, a watcher at that address answering with another key is refused. |

<!-- END GENERATED SETTINGS -->

## How the file and the browser settings fit together

The page keeps its settings in your browser. The bundle supplies the **site's values** through a small file the page reads every time it loads (`/config.json`, served by the bundle and never written to disk).

The browser stores only the settings **you changed** on the page's Settings page. Every other setting follows the bundle, so a change in `deploy/xmrswap.toml` reaches the page at the next reload. A setting you changed in the browser keeps your value; the Settings page marks it "Changed in this browser", shows the site's value beside it, and offers "Use the site's value" and "Reset to this site's defaults". The Status page always shows what the page is really using.

The Monero node addresses the page is given look like `http://127.0.0.1:8780/monero/0`. They point at the bundle, which passes the calls on to the nodes you listed in `monero_nodes`, in the same order. The page never learns the real node addresses and they are not shown in the browser.

Besides `/config.json` the page reads `/release.json` from the bundle: which recorded build the served files are. See [Checking it works](checking-it-works.md#the-release-panel).

## The wallet-key site name, and two settings that are unset on purpose

**`[ui] wallet_key_site`: the site name of the wallet-key mode. Default `immortalswap.io`.** The optional wallet-key mode derives your swap keys from a wallet signature over a message that names one site. The project's site is immortalswap.io, and that name is the default **on every copy, including one you run yourself**. This is deliberate: the name is part of the keys, so only the same name gives the same keys. With it, a wallet that used the mode on one copy can resume its swaps on any other.

(Nothing is deployed yet. The name is fixed now so that keys do not change later; it does not mean a site is live at that address.)

What you see on a self-hosted copy:

| How you open your copy | The wallet-key mode |
| --- | --- |
| `http://127.0.0.1:8780/` or `http://localhost:8780/` (the bundle's default) | **Available, with no extra warning.** The page treats a copy on your own machine as yours. The message your wallet shows still says "Sign this only on immortalswap.io"; that is the fixed name, not a mistake. |
| Any other host name or address: your own domain, or the machine's network address | **Available, with a warning** before the signature is requested: "This page is served from (your host), not from immortalswap.io. The message you are about to sign names immortalswap.io; only continue if you run this copy yourself." Continue only if the copy really is yours. |
| With a wallet that cannot sign messages, or on Ethereum | Unavailable. The mode needs a Solana wallet that supports message signing. |
| With `wallet_key_site = ""` | Unavailable: you switched it off on your copy. The recovery file works as always. |

Do not change the name to anything else:

- **changing it changes every derived key.** Swaps opened under one name can only be reached again under that name, or with a recovery file;
- a name that is not the project's makes your wallet sign a message that no other copy of the software uses.

The mode is optional and off until you choose it; the recovery file remains the default. See [Who sees what](who-sees-what.md#the-wallet-key-mode-and-phishing) for its risk.

**`[ui] hosted_watcher_url`: a watcher offered to every visitor.** Unset: the page offers no site watcher. It is meant for someone who runs the page for other people and also runs a watcher for them. On your own machine leave it unset.

**`[ui] watcher_upstream`: your own watcher.** Unset: nothing is forwarded. Set it to reach a watcher that you run; see [Running a watcher](watcher.md#pointing-the-taker-page-at-it).

The Ethereum chain id (`[ui] ethereum_chain_id`) is the opposite case: it is always served, pinned by the release. The page signs and sends Ethereum transactions only for that chain and refuses an RPC or a wallet on another one.

## Checking that this page is current

```sh
pnpm --filter @xmrswap/deploy run docs --check
```

Expected output:

```text
The settings reference and the example file match the code.
```

Without `--check` the command rewrites the generated tables on this page and `deploy/xmrswap.example.toml`.
