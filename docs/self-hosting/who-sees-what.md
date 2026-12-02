# Who sees what

What each party can learn about you, for each way of running the interface. Nothing here depends on trusting a promise: it follows from where each program runs and what passes through it.

## The short version

- Messages between you and a maker are always encrypted in your browser. **No relay, server or RPC provider can read them**, whichever way you run the interface.
- What differs between the ways of running it is **who learns your IP address and when you were active**.
- **Your Solana RPC provider sees your on-chain queries and transactions in every mode, unless you run your own Solana node.** Running the bundle yourself does not change that.
- The swap itself is public on-chain: amounts, the wallet address you pay from, and timing are visible to everyone, as with any Solana or Ethereum transaction. The Monero side is private in the usual Monero way.

## What a relay operator can and cannot do

"Relay operator" means whoever runs the relay you use. If you run the bundle, that is you.

| | A relay operator |
| --- | --- |
| Can see | Your IP address, which maker you contact, and the size and timing of your messages |
| Cannot see | What the messages say: inbox messages, approvals, key shares, view keys |
| Can do | Drop or delay your messages |
| Cannot do | Read, change or forge messages; move funds; block a refund. A refund goes from your wallet straight to the chain and never passes through the relay |

If the relay drops your messages or is down, the page notices and sends them on-chain instead (Solana swaps).

## The four ways to connect

You choose one on the page's Settings page, under "Connection mode". The bundle starts the page in the second one.

| Mode | Who runs the relay | Who learns your IP address through the message channel | Use it when |
| --- | --- | --- | --- |
| Hosted | The operator of the site you are using (for the project's own site, immortalswap.io, the project) | That operator | Convenience matters most to you |
| Self-hosted | You, on your own machine | Nobody on the relay side | You want no third party in the path. This is what the bundle sets up |
| Tor Browser, direct | Nobody: no relay | Nobody | You already use Tor Browser. It needs makers to accept requests from the page directly, and it is **untested** |
| On-chain only | Nobody: no relay | Your Solana RPC provider, which sees each message being posted | You have no Tor, or the maker lists no onion address. Solana swaps only. Each message costs a transaction fee, and who messaged whom, and when, is public on-chain (the content stays encrypted) |

## Each way of running the interface, party by party

"Sees" means the party can observe it if it chooses to; it does not mean it keeps a record.

### Using someone else's site (hosted page, hosted relay)

This is what using the project's site, immortalswap.io, will be once it exists; nothing is deployed there yet. It is the same for any other site that runs this software for you.

| Party | What it sees |
| --- | --- |
| The site operator, as web server | Your IP address and when you load the page. It also chooses the code your browser runs |
| The site operator, as relay | Your IP address, which maker you contact, message sizes and timing. Not the contents |
| The site operator, if you use its Monero proxy | Which Monero transactions and blocks your page asks about, which can reveal the lock transaction of your swap |
| Your Solana RPC provider | Your IP address, the wallet addresses and swaps you look up, the transactions you send, and when |
| Your Ethereum RPC provider, if you set one | The same, for Ethereum |
| The Monero nodes you named | Your IP address (or the site's, through its proxy) and which transactions you ask about |
| The maker | Your encrypted messages, arriving over Tor. Not your IP address |
| Everyone | The on-chain swap: amounts, your paying address, timing |

### Running the bundle yourself (self-hosted page, self-hosted relay)

| Party | What it sees |
| --- | --- |
| Web server and relay | They are yours. Nobody else sees page loads, which maker you contact, or message timing |
| The Tor network | That your machine uses Tor, as for any Tor user. Not which maker you reach or what you send |
| Your Solana RPC provider | Your IP address, the wallet addresses and swaps you look up, the transactions you send, and when. Also the relay's regular reading of the maker list. **Nothing changes here unless you run your own Solana node** |
| Your Ethereum RPC provider, if you set one | The same, for Ethereum |
| Remote Monero nodes | Your IP address and which transactions and blocks you ask about, which can reveal the lock transaction of your swap. To avoid this, run your own node, or use nodes with a `.onion` address: the relay reaches those through Tor |
| The maker | Your encrypted messages, arriving over Tor. Not your IP address |
| Everyone | The on-chain swap: amounts, your paying address, timing |

### Running the bundle yourself without Tor (self-hosted page, on-chain messages)

As above, except:

| Party | What it sees |
| --- | --- |
| Your Solana RPC provider | Additionally, each message you post, as a transaction from your address |
| Everyone | Additionally, that your address messaged that maker, and when. The message content stays encrypted |

Ethereum swaps are not possible this way: they need a relay or a maker's HTTPS endpoint to fetch a key proof.

### Tor Browser, direct (untested)

| Party | What it sees |
| --- | --- |
| The server you loaded the page from | A Tor exit address, not yours |
| Relay | None is used |
| Your Solana RPC provider | Your queries and transactions, from a Tor address rather than your own, if Tor Browser carries them |
| The maker | Your encrypted messages, over Tor |

This mode has not been tested. Do not rely on it for a swap that matters.

## A watcher

A watcher is an optional service that can pause a swap for you while you are offline ([Running a watcher](watcher.md) explains what a pause is). It is off by default; you choose it per swap.

| Party | What it sees | What it can do |
| --- | --- | --- |
| The operator of the watcher you choose | Which swap you are in, its amount and timing, and **the Monero transaction that pays the swap, its address and its amount**. Nobody else sees that link. It also sees the IP address the request to it came from: yours, or the UI server's when the request is forwarded | Pause that one swap once. It cannot move funds, refund, confirm or claim, and it can fail to act |
| Everyone, on-chain | That your swap named a watcher (the watcher's public key is in the swap), and, if it happens, that the swap was paused and when | |
| The maker | The same as everyone: that a watcher is named, and which key | Refuse swaps that name a watcher, or a particular watcher key |

If the watcher is your own, the first row is you. If it is "this site's watcher", it is the site operator, on top of what that operator already sees.

## A separate payout address when selling XMR

When you sell XMR you may name a payout address other than the wallet you connect. The proceeds are then paid to that address, which needs no balance of its own, while the connected wallet posts the small deposit and pays the fees.

Be clear about what this does and does not hide:

| An observer of the chain | Can it tell? |
| --- | --- |
| That the connected wallet opened the swap | Yes |
| The payout address, the amount and the time | Yes |
| That the connected wallet and the payout address belong to the same swap | **Yes. The payout address is written in the swap that the connected wallet opened.** |
| Which Monero address or transaction is on the other side | No. Nothing on Solana or Ethereum links either address to the Monero side |

So a fresh payout address keeps the proceeds out of the wallet you connected. It does not hide that the two are related. Everything other than the proceeds (the returned deposit, a refund) goes back to the connected wallet.

## The wallet-key mode and phishing

By default your swap keys come from a recovery file. The optional wallet-key mode derives them instead from one signature made by your wallet over a fixed message, so that the wallet alone can resume your swaps on any device. It is off until you choose it.

The message names the project's site, **immortalswap.io**, and it names that site on every copy of the software, including one you run yourself, so that the same wallet gives the same keys everywhere. (Nothing is deployed at that address yet.)

Know the mode's one large risk:

- **Anyone who obtains that signature can take XMR you have not yet collected and act on your open swaps.** The signature is the key. A phishing site only has to get you to sign the same message once.
- **Only sign this message on immortalswap.io, or on a copy you run yourself.** On a copy opened at `127.0.0.1` or `localhost` the page asks without further warning. On any other address the page warns you first that it is not immortalswap.io; do not continue past that warning on a page you do not run.
- A look-alike address is the obvious attack. Check the address bar letter by letter before signing; the message naming immortalswap.io proves nothing about the page that is asking.
- Wallets show the message before signing. Read it. A request to sign "unlock your XMR swap keys" on a site you did not open for swapping is an attack.
- The signature is never sent anywhere or stored by the page. That does not help if you sign it for an attacker's page.
- If you lose the wallet, you lose access to those swaps, unless you also exported a recovery file. The page offers "Export recovery file" in this mode; use it.

Who sees what in this mode: nobody new. The signature never leaves your browser, and the chain shows nothing different. The mode changes what can be stolen from you by trickery, not what is visible.

## What you are trusting

This page is about what others can see. What others can **do** is a separate question, answered in full under [What you are trusting](README.md#what-you-are-trusting). In short, for the first deployment:

- The project owner alone holds the upgrade and administrator keys, and the contracts will not be frozen for now.
- Until they are frozen, that one person can upgrade the program and the contract, set the beta limits, and set the protocol fee up to 0.05%.
- No administrator setting can block a claim, a refund or any other exit of a swap that is already open. An upgrade is not a setting: it replaces the code.
- If you do not want to trust that, wait for the freeze.

Relays, watchers, RPC providers and Monero nodes, by contrast, can see things and can fail, but none of them can move your funds.

## Reducing what others see

| You want | Do this |
| --- | --- |
| No relay operator learning your IP address | Run the bundle (self-hosted mode) |
| Your RPC provider not seeing your queries | Run your own Solana node and set `SOLANA_RPC_URL` to it |
| Monero nodes not seeing your IP address or your lock transaction | Run your own Monero node, or use `.onion` nodes |
| Nobody choosing the code you run | Run the bundle from a download you have [verified](verifying-the-download.md) |
| Nobody but you seeing the Monero side of a watched swap | Run [your own watcher](watcher.md), on a machine that stays up |
