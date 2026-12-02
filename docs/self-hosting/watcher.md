# Running a watcher

An ImmortalSwap watcher is an optional helper for one risk: being offline at the wrong moment. This page says what it does, what it sees, how it can fail, and how to run one. Nothing here is needed to use the interface, and the bundle never starts a watcher unless you ask it to.

The same warnings apply as everywhere in this guide: the software is unaudited, the contracts are still upgradable by the project owner, and a watcher is not a guarantee.

## What it is for

In a swap, the side that pays SOL, ETH or USDC must be online to check the other side's Monero lock. If it is offline when a false lock is announced, the other side can take the payment after a delay of an hour or more. That is the "closing the tab can lose your funds" risk.

Some offers allow a **pause**. On such an offer, the paying side may name one watcher when it locks its funds. If the Monero lock does not check out, the watcher pauses the swap, which pushes back the moment the other side can take the payment by the offer's pause window (hours to days, chosen by the maker). That gives you time to come back and refund.

**The word "pause".** The page calls this a *pause*. The protocol, the specification and the watcher's own messages call the same thing a *freeze*, and a paused swap is *frozen*. They are one and the same. This guide says "pause" from here on.

A pause is not a refund and not a rescue. It only buys time. You still have to come back before the pause ends and refund yourself; nobody else can.

## What it sees

A watcher is given one key per swap: the key that opens that swap's lock notice. With it, for every swap handed to it, the watcher learns:

- which swap it is, its amount and its timing (these are public on-chain anyway);
- the Monero transaction that pays the swap's joint address, that address, and the amount.

So whoever runs a watcher for you sees the Monero side of your swap, which nobody else does. If you run your own, that is only you.

It stores less than it sees: the swap's reference, where the watch stands, and the pause transactions it sent. The notice key is kept encrypted and deleted when the watch ends. It never receives a spend key, a recovery seed or your wallet.

## What it can do

Exactly one thing: **pause one swap, once**, and only a swap that named its key when it was opened.

It cannot:

- move, receive or redirect anyone's funds;
- refund, confirm, claim or cancel a swap;
- stop you from refunding or confirming yourself;
- keep a swap open past its final deadline;
- recover XMR.

A dishonest or broken watcher can therefore cost time, never funds directly.

## How it can fail

**It can be down.** A watcher that is switched off, cut off from its RPC or its Monero nodes, or out of fee money does nothing. You are then exactly where you would be without a watcher: if the lock was false and you do not return in time, you lose your payment. A watcher's acknowledgement is a promise to try.

**It can pause wrongly.** It pauses when it cannot confirm the lock by the cut-off time. That includes a lock that is merely slow, and the case where the watcher's own Monero nodes are down or disagree with each other. A wrong pause costs:

- the other side a delay of at most the offer's pause window;
- you nothing, if you come back, see that the lock is good and confirm: the swap then completes normally;
- **possibly your deposit**, if you refund after a pause. A refund after a pause always leaves the deposit open to being withheld by the maker. That is how makers price the longer wait.

If you never come back after a pause, the other side takes the payment when the pause ends, and the swap completes: you get the XMR if it was really locked.

**It protects only swaps that named it.** The watcher has to be chosen at the review step, before you lock. A swap opened without one cannot be given one later.

## Where to run it

**Running a watcher on the same computer as your browser adds very little.** If that computer sleeps, loses its connection or is switched off, the tab and the watcher go down together, and that is exactly the situation a watcher is for. Its value is being somewhere that stays up when you are not: a small server, a home machine that is always on, a machine at a friend's place.

That also means the settings on this page usually live on that other machine, in its own copy of this repository and its own `deploy/xmrswap.toml`.

## Funding and running it

The watcher is the service in `packages/watcher`. The bundle starts it from the `[watcher]` part of the one settings file; every setting is in the [configuration reference](configuration.md#watcher-settings).

**1. Configure it.** In `deploy/xmrswap.toml`, a watcher needs at least one chain table and Monero nodes. The smallest useful form:

```toml
[relay]
monero_nodes = ["http://127.0.0.1:18081", "https://node.example.org:18089"]

[watcher.solana]
```

`[watcher.solana]` with nothing under it means "serve Solana swaps with the defaults": the release's pinned program id, and the RPC URL from `SOLANA_RPC_URL`. The watcher uses the Monero nodes of `[relay]` unless you give it its own under `[watcher.monero]`. Use two or more nodes run by different people, or one of your own with `own_node = true`: broken nodes cause wrong pauses. `[watcher.ethereum]` is the same for Ethereum and additionally needs the contract address, which this version does not have.

**2. Give it its secrets through the environment**, never in the file:

```sh
export SOLANA_RPC_URL='<your Solana RPC URL>'
export WATCHER_PASSPHRASE='<a long passphrase>'
```

The passphrase seals the watcher's keystore. If you lose it, the watcher's keys are gone.

**3. Create its keys and read them:**

```sh
pnpm --filter @xmrswap/deploy run watcher pubkey
```

```text
solana    66oaFFsyaYwWBTtMWSgFJrJ2z28B6rGrm9ez5xZT24gk
ethereum  0xab629a5687e3777b11f844777abef68dac97089a
Fund each with a small fee balance and nothing else. These are the keys a swap names as its watcher.
```

(Your keys will differ; these are from a test run.) The keys are created on first use and stored in `deploy/watcher-data/`, readable by you only.

**4. Fund the keys** with a small fee balance and nothing else: SOL on the Solana key, ETH on the Ethereum address. A pause costs about 5,000 lamports on Solana, or about 80,000 gas on Ethereum. The watcher refuses new swaps when its balance cannot cover a pause for every swap it already watches plus one. Never keep more on these keys than you are willing to lose with the machine. Sending funds was not done on the machine where this was written.

**5. Start it:**

```sh
pnpm --filter @xmrswap/deploy run watcher start
```

Output from a run against a stand-in RPC on the machine where this was written:

```text
[watcher] generated a new watcher keystore; fund its two addresses (see `pubkey`) before accepting swaps
[watcher] listening on 127.0.0.1:8790
[watcher] keys a swap names as its watcher: solana 66oaFFsyaYwWBTtMWSgFJrJ2z28B6rGrm9ez5xZT24gk, ethereum 0xab629a5687e3777b11f844777abef68dac97089a
[watcher] serving solana; 2 Monero node(s); data in <repository>/deploy/watcher-data
[watcher] It pauses a swap only; it cannot move funds. It is useful only while it stays up and its two keys hold a fee balance.
[watcher] Press Ctrl-C to stop. Swaps it is watching are then unwatched until it is started again.
```

It listens on `127.0.0.1` only and refuses any other address unless you set `allow_non_loopback` on purpose. **Do not publish its port.** See the next section for how a page reaches it.

**6. Check it:**

```sh
pnpm --filter @xmrswap/deploy run watcher status
```

It prints the watcher's health as JSON and exits with status 0 only when the watcher is running and healthy. The parts to read:

```text
  "running": true,
  "health": {
    "ok": false,
    ...
    "monero": { "nodes": 2, "reachable": 2, "agreeing": true },
```

`ok` must be `true`: it means the chain endpoint answers, the fee balance covers at least one pause, and the Monero nodes answer and agree. In the test run above it was `false` because the stand-in RPC holds no balance. `"agreeing": false` is serious: a watcher whose Monero nodes disagree pauses every swap that reaches its cut-off.

**7. Back up `deploy/watcher-data/`** and keep it private. The keystore in it is the identity your swaps named; the database holds the open watches. Losing either while swaps are open leaves those swaps unwatched.

Keep it running. When a watch ends in the state `window_missed`, a pause was due and did not land: find out why (the reason is in the watch's status) before relying on the watcher again.

## Pointing the taker page at it

A page in a browser may only call a service at a different address if that service allows the page's origin. There are two ways for a page to reach a watcher:

| Way | What you configure | When to use it |
| --- | --- | --- |
| **Through the UI server** (what this bundle does by default) | `[ui] watcher_upstream` on the machine running the bundle. Nothing on the watcher. | Your own page and your own watcher. The page calls its own address under `/watch/`, and the UI server passes the request on to the one watcher you named. |
| **Directly** | `[watcher] allowed_origins` on the watcher, listing the page's exact origin, and a TLS reverse proxy or onion service in front of the watcher. On the page, enter the watcher's public address under "My own watcher's URL". | A watcher that serves pages it does not sit behind, for example a watcher run for the visitors of a site. |

`allowed_origins` is empty by default, which means no page on another address can call the watcher. It takes exact origins such as `"https://swap.example.org"`; `"*"` is refused. **It is not authentication.** It only lets pages from those origins read the watcher's answers. Who may hand a swap to the watcher is decided by the watch request itself, which only the paying side of that swap can make; a request from anyone else is refused whatever its origin.

The first way, in `deploy/xmrswap.toml` on the machine that runs the bundle:

```toml
[ui]
watcher_upstream = "http://127.0.0.1:8790"
```

The address is as the machine running the bundle reaches the watcher: `http://127.0.0.1:8790` if the watcher is on the same machine or behind an SSH tunnel to it, or the `https://` address of your watcher's reverse proxy. Restart the bundle. The start command then prints:

```text
Watcher:      /watch/ is forwarded to http://127.0.0.1:8790 (this command does not start a watcher)
```

and the page's Settings page shows your own watcher's address already filled in, as the page's own address. You can check the path with:

```sh
curl -s http://127.0.0.1:8780/watch/v1/info
```

```text
{"solana":"66oaFFsyaYwWBTtMWSgFJrJ2z28B6rGrm9ez5xZT24gk","ethereum":"0xab629a5687e3777b11f844777abef68dac97089a","max_swaps":200,"monero_nodes":2,"chains":["solana"]}
```

On the Settings page, under "Watcher (optional)", also enter the watcher's Solana key under "Its public key". With the key pinned, a service at that address answering with any other key is refused.

Using it in a swap:

- The watcher is **off by default**. "This tab is my watcher" stays the default choice.
- At the review step of a swap, the choice to use your watcher appears only when the offer allows a pause **and** a pause would add time on that offer. The page shows how much.
- After you lock, the page hands the swap to the watcher and waits for its signed acknowledgement. Only then does the page show "Safe to close, with a watcher", together with the time by which you must be back. Until the acknowledgement arrives, the red "Do not close this tab" banner stays.
- If the watcher does not acknowledge, the page says so and the swap is treated as unwatched. Keep the tab open.
- When you come back to a paused swap, the page checks the lock itself and then confirms (lock good) or refunds (lock bad), and tells you which and why.

A site can also offer its own watcher to its visitors (`[ui] hosted_watcher_url`). The page then offers it as "this site's watcher" and says what its operator will see. On your own machine leave that unset.

## Pointing the maker daemon at it

Makers have the mirror-image risk on buy-XMR offers: the maker pays into escrow, and a daemon that is down when a taker announces a false XMR lock can lose that escrow. A maker can name a watcher of its own, on a second machine, for those swaps. In the maker's file:

```toml
[watcher]
url = "https://watcher.example.org"
solana_key = "<the watcher's Solana key, from its pubkey command>"
ethereum_key = "<the watcher's Ethereum address>"
```

`solana_key` is required with `url`. The daemon names the watcher when it funds a swap whose offer has a pause window, hands it the swap, and retries while the watcher does not answer. A swap whose watcher never acknowledged is shown as unwatched in the console. See [For makers](makers.md#a-watcher-for-the-daemon) for what this costs and what it does not cover.

The watcher and the daemon must not share a machine, for the same reason as above.

## Letting other people use your watcher

Then you are a service operator: you see the Monero side of every swap handed to you, and people rely on you staying up. Put a TLS reverse proxy or an onion service in front of the watcher (it must stay on localhost itself), set `[watcher] trust_proxy_hops` so its per-address limits see real addresses, and tell your users plainly what you see and that the watcher can fail. List the origins of the sites whose pages may call it in `[watcher] allowed_origins` (exact origins only), or have those sites forward `/watch/` to you as described above. Allowing an origin does not decide who may register a swap; the watch request does. A watcher behind a public reverse proxy was not set up on the machine where this was written.
