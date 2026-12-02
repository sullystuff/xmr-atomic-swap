# Running ImmortalSwap on your own machine

ImmortalSwap is the name of this software: atomic swaps between XMR and SOL, ETH or USDC, with a page for takers, a daemon and console for makers, and the contracts they use. Its site is immortalswap.io; nothing is deployed there yet. In the code, the identifiers keep the older prefix `xmrswap`: package names such as `@xmrswap/deploy`, environment variables such as `XMRSWAP_UI_LISTEN`, and file names such as `xmrswap.toml`. They are the same product.

This guide shows how to run the complete ImmortalSwap taker web interface yourself: the page, the relay that connects it to Tor, and the checks that tell you it works. Running it yourself is a fully supported way to use the software, not a fallback.

## Read this first

- **The software is unaudited.** Nobody independent has reviewed the contracts, the cryptography or this bundle. Use amounts you can afford to lose.
- **The contracts can still be changed by the project owner, and will not be frozen for now.** For the first deployment, one person, the project owner, holds both the upgrade key and the administrator key. The Solana program and the Ethereum contract are upgradable. Until they are frozen you are trusting that one person; a malicious upgrade could take funds held in a swap. See [What you are trusting](#what-you-are-trusting). The Status page shows the current state.
- **Closing the tab at the wrong moment can lose your funds.** Every step that moves money runs in your browser. No server can finish or refund a swap for you. If the tab is closed, the computer sleeps, or the connection drops while the page says "Do not close this tab", a dishonest maker can end up with your payment. Putting a laptop to sleep, shutting the lid, or a phone switching apps all count as closing the tab.
- **Nothing is deployed to a live network yet.** This version pins a development program id and no Ethereum contract address. The pages below describe how the bundle behaves; they do not tell you where a live deployment is.

## Why run it yourself

When you use somebody else's site (the project's own will be immortalswap.io; nothing is deployed there yet), that site's operator sees your IP address, sees which maker you contact and when, and controls the code your browser runs. When you run the bundle on your own machine, the page comes from your own disk and the relay and the Tor client are yours, so nobody on the relay side learns your IP address or your message timing.

Running it yourself does **not** hide you from your Solana RPC provider or from the Monero nodes you use, unless those are also yours. [Who sees what](who-sees-what.md) lists this for each way of running the interface.

## What you are trusting

Stated as plainly as possible, for the first deployment (nothing is deployed yet):

- **One person holds the keys.** The project owner alone holds the upgrade key and the administrator key of both the Solana program and the Ethereum contract. There is no second signer, no committee and no delay.
- **The contracts will not be frozen for now.** Freezing (giving those keys up so that nobody can change anything) is planned for later and has no date.
- **Until then, that one person can:**
  - **upgrade the program and the contract**, that is, replace their code. This is the large power: new code could do anything, including taking funds held in open swaps;
  - **set the beta limits** (the largest swap, and the total value open at once);
  - **set the protocol fee**, up to 0.05% and no higher.
- **What the administrator's switches cannot do.** No limit, fee change, pause or other administrator setting can block, delay or change a claim, a refund or any other way out of a swap that is already open. They only decide whether **new** swaps can be opened, and on what terms. This is built into the contracts and tested on both chains. It protects you from the settings. It does not protect you from an upgrade, which replaces the contract itself.
- **If you do not want to trust one person with that, wait for the freeze.** There is no way to use the software today without that trust. Small amounts and short swaps limit what is exposed.

The beta limits intended for launch are **1,000 USD per swap and 10,000 USD open at once, per asset**, set on-chain at deployment. These are the intended launch values, not live facts: the page shows the limits actually in force, read from the chain.

## Fees, and what can still change

**The protocol fee.** The contracts can take a fee from each completed swap for the protocol's treasury. It is a setting of the protocol's administrator (the project owner), read from the chain, not a fixed number in the software:

- On a fresh deployment it is **zero**: there is no protocol fee during the beta. The page says "Protocol fee: none during the beta".
- The contracts refuse any value above **0.05%**. That ceiling is in the code and cannot be raised by a setting.
- The fee in force when a swap is opened is written into that swap. A later change never touches a swap that is already open.
- **Whoever claims the escrowed asset pays it**, out of what they receive: the maker when you buy XMR (it changes neither what you pay nor what you get), and you when you sell XMR.
- **The payer names the highest fee it accepts, and a swap cannot be opened at a higher one.** When you sell XMR, the fee shown on the review screen is your limit; if the fee was raised while you were reviewing, the swap is refused, nothing is sent, and the page asks you to look again. When you buy XMR, the maker's offer carries the maker's limit, and an offer whose limit is below the fee in force shows as not available.

Where you see it: on the review screen before every swap, on the page's Status page, on each swap (the fee it was opened with), and for makers in the console.

**The deposit split is something else.** A deposit that a maker withheld and has not released after 60 days is split: half returns to the taker and half goes to the treasury. That is a rule about withheld deposits. It is not the protocol fee, does not depend on it, and applies at a fee of zero too.

**Other costs** are not the protocol's: network fees on Solana, Ethereum and Monero, and the maker's price.

**What freezing will fix.** The contracts will not be frozen for now. Until they are, the project owner alone can upgrade the contracts and change the fee and the beta limits. When the contracts are frozen, those powers end, and the fee and the limits in force at that moment stay for good: on Ethereum the fee is fixed forever at its last value once ownership is given up, and on Solana the fee can no longer be set once the configuration is frozen. A fee meant for the long term therefore has to be set **before** freezing; afterwards nobody can raise or lower it. Until then, the fee you agree to on the review screen is the one that binds your swap.

## What you run

| Part | What it does | Needed |
| --- | --- | --- |
| Web UI (static files) | The interface. All cryptography runs in your browser. | Yes |
| Relay | Passes encrypted messages between the page and makers' onion services, and gives the page a way to reach your Monero nodes. | Only for the Tor channel and for Monero nodes the browser cannot call directly |
| Tor client | The proxy the relay sends through. **You start it; the bundle never starts or changes Tor.** | Only for the Tor channel |
| Solana RPC endpoint | Reads the list of makers and your swaps; submits your transactions. | Yes: your own node, or a provider |
| Monero nodes | Used to check that the maker really locked the XMR. | Yes: your own node, or at least two nodes run by different people |
| Watcher | Can pause a swap for you while you are offline. Never started unless you start it, and best run on another machine. | No |

One command starts the web UI and the relay together, both on `127.0.0.1`.

## Pages

| Page | What it covers |
| --- | --- |
| [Quick start](quick-start.md) | What to install, the one command, the address to open |
| [Configuration reference](configuration.md) | Every setting, its default and its effect |
| [Safe defaults](safe-defaults.md) | What the bundle does out of the box to keep you safe, and what it cannot protect |
| [Exposing the relay publicly](exposing-the-relay.md) | Requirements if you let other people use your relay |
| [Who sees what](who-sees-what.md) | What each party learns, for each way of running the interface |
| [Verifying the download](verifying-the-download.md) | Checksums, and checking the program id and contract address |
| [Checking it works](checking-it-works.md) | The status command and the Status page |
| [Troubleshooting](troubleshooting.md) | Tor unreachable, RPC rate limits, Monero nodes out of sync or disagreeing |
| [Backups and upgrades](backups-and-upgrades.md) | Where your swap state lives; upgrading without losing a swap in progress |
| [Running a watcher](watcher.md) | Optional: a service that can pause a swap while you are offline; what it sees, how it fails, how to run one |
| [For makers](makers.md) | Running the daemon and the console on your own machine; beta limits, pause windows, a watcher for the daemon |

## How to read the commands

Commands are run from the top directory of the repository unless a page says otherwise. A block marked "Not run on the machine where this was written" is a command the authors could not run there (for example, anything that needs Docker, a real Tor network connection or a real node); treat it as a starting point and check it against that tool's own documentation.
