/**
 * The self-hosting documentation (DESIGN "What the documentation must cover", SPEC 8.8): every
 * required page and heading exists, the warnings are near the top, links and commands point at
 * things that exist, commands that were not run say so, and nothing machine-specific leaked in.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROGRAM_ID } from '@xmrswap/protocol';
import { describe, expect, it } from 'vitest';
import { torGuidance } from '../src/guidance.js';

const docsDir = fileURLToPath(new URL('../../docs/self-hosting/', import.meta.url));
const deployDir = fileURLToPath(new URL('..', import.meta.url));
const repoDir = path.resolve(deployDir, '..');
const page = (name: string): string => readFileSync(path.join(docsDir, name), 'utf8');
const headings = (text: string): string[] => [...text.replace(/```[\s\S]*?```/g, '').matchAll(/^#{1,4} (.+)$/gm)].map((m) => m[1]!.trim());
const pages = readdirSync(docsDir).filter((f) => f.endsWith('.md')).sort();

/** One page per topic the design requires, and the headings each must have. */
const REQUIRED: Record<string, string[]> = {
  'README.md': ['Running ImmortalSwap on your own machine', 'Read this first', 'What you are trusting', 'Fees, and what can still change', 'What you run', 'Pages'],
  'quick-start.md': ['Quick start', 'Prerequisites', 'The one command', 'The local address to open', 'Tor', 'With containers'],
  'configuration.md': ['Configuration reference', 'Where settings come from', 'Settings file', 'Other environment variables', 'Watcher settings', 'Settings in the browser', 'The wallet-key site name, and two settings that are unset on purpose'],
  'safe-defaults.md': ['Safe defaults', 'What is on by default', 'What the defaults do not protect'],
  'exposing-the-relay.md': [
    'Exposing the relay publicly',
    'Requirements',
    '1. Forward only to registered makers',
    '2. Enforce the size cap and per-address rate limits',
    '3. Keep no message logs',
    '4. Let the interface fall back',
  ],
  'who-sees-what.md': ['Who sees what', 'What a relay operator can and cannot do', 'The four ways to connect', 'Each way of running the interface, party by party', 'A watcher', 'A separate payout address when selling XMR', 'The wallet-key mode and phishing', 'What you are trusting'],
  'verifying-the-download.md': [
    'Verifying the download',
    'What exists today, stated plainly',
    'What each hash covers',
    'Checking files you downloaded',
    'Rebuilding from source and comparing',
    'How far this is known to reproduce',
    'The program: local build and Docker build',
    'Comparing the program on-chain',
    'What a mismatch means',
    'The bundle says what it serves',
    'Checking the program id and contract address',
    'Making a record',
  ],
  'checking-it-works.md': ['Checking it works', 'The status command', 'The Status page', 'The release panel'],
  'troubleshooting.md': ['Troubleshooting', 'Tor unreachable', 'The fallback to on-chain messaging', 'RPC rate limits', 'A Monero node out of sync, or nodes disagreeing', '"The protocol is not open yet", and other limits', 'The protocol fee changed, or an offer is "not available" because of it', 'The program hash does not match'],
  'backups-and-upgrades.md': ['Backups and upgrades', 'Where swap state and recovery files live', 'Upgrades', 'If a swap is in progress and you cannot wait'],
  'makers.md': ['For makers', 'Running the daemon', 'Running the console', 'Keys', 'Backups', 'What a missed deadline costs', 'Beta limits', 'Letting takers pause a swap', 'A watcher for the daemon', 'The priority fee bound', 'The protocol fee and your offers', 'The check before the first refill', 'wXMR left in the wallet', 'Refilling inventory: the wXMR bridge by default', 'What the default does', 'Every refill waits for your approval', "The bridge's terms", 'The risks', 'Switching it off, or adding other venues'],
  'watcher.md': [
    'Running a watcher',
    'What it is for',
    'What it sees',
    'What it can do',
    'How it can fail',
    'Where to run it',
    'Funding and running it',
    'Pointing the taker page at it',
    'Pointing the maker daemon at it',
  ],
};

describe('docs/self-hosting', () => {
  it('has exactly the required pages', () => {
    expect(pages).toEqual(Object.keys(REQUIRED).sort());
  });

  it('every required heading exists', () => {
    for (const [name, required] of Object.entries(REQUIRED)) {
      const found = headings(page(name));
      for (const h of required) expect(found, `${name}: "${h}"`).toContain(h);
      // One title per page, and it is the first line.
      expect(page(name).startsWith(`# ${required[0]}\n`), name).toBe(true);
    }
  });

  it('states the three warnings plainly near the top', () => {
    const top = page('README.md').split('\n').slice(0, 14).join('\n');
    expect(top).toMatch(/\*\*The software is unaudited\.\*\*/);
    expect(top).toMatch(/\*\*The contracts can still be changed by the project owner, and will not be frozen for now\.\*\*/);
    expect(top).toMatch(/upgradable/);
    expect(top).toMatch(/\*\*Closing the tab at the wrong moment can lose your funds\.\*\*/);
    // The two pages a reader may land on first repeat them in their opening lines.
    for (const name of ['quick-start.md', 'makers.md']) {
      const opening = page(name).split('\n').slice(0, 8).join('\n');
      expect(opening, name).toMatch(/unaudited/);
      expect(opening, name).toMatch(/upgradable/);
    }
    expect(page('quick-start.md').split('\n').slice(0, 8).join('\n')).toMatch(/closing the tab at the wrong moment can lose your funds/);
  });

  it('carries the relay table and the connection-mode table, and says who sees the Solana queries', () => {
    const text = page('who-sees-what.md');
    for (const row of ['| Can see |', '| Cannot see |', '| Can do |', '| Cannot do |']) expect(text, row).toContain(row);
    for (const mode of ['| Hosted |', '| Self-hosted |', '| Tor Browser, direct |', '| On-chain only |']) expect(text, mode).toContain(mode);
    expect(text).toContain('Your Solana RPC provider sees your on-chain queries and transactions in every mode, unless you run your own Solana node.');
    expect(text).toMatch(/untested/);
  });

  it('the public-relay page turns each relay rule into a requirement with a check', () => {
    const text = page('exposing-the-relay.md');
    for (const phrase of ['open proxy', 'onion_not_listed', '16,384 bytes', 'rate_limited', 'trust_proxy_hops', 'debug_log = false', 'falls back to on-chain', 'allowed_origins', 'Never `"*"`', 'public_origin', 'give_page_rpc_urls = false'])
      expect(text, phrase).toContain(phrase);
    // The safe-defaults page sends public operators here instead of covering it in passing.
    expect(page('safe-defaults.md')).toContain('(exposing-the-relay.md)');
  });

  it('names the status checks, the start address and the pinned program id as the code has them', () => {
    const checking = page('checking-it-works.md');
    for (const label of ['ImmortalSwap web UI served', 'Relay reachable', 'Tor proxy reachable', 'Solana RPC connected', 'Monero nodes in agreement', 'Maker reachable over Tor', 'Everything needed for a swap is reachable'])
      expect(checking, label).toContain(label);
    expect(page('quick-start.md')).toContain('http://127.0.0.1:8780/');
    expect(page('verifying-the-download.md')).toContain(PROGRAM_ID);
    // The Tor guidance in the quick start is the text the start command prints.
    for (const line of torGuidance('127.0.0.1:9050')) expect(page('quick-start.md'), line).toContain(line);
  });

  it('the watcher page says what a watcher is, sees, can do and how it fails, and uses the word "pause"', () => {
    const text = page('watcher.md');
    // The term is explained once, with the protocol's word beside it, and then used throughout.
    expect(text).toContain('**The word "pause".**');
    expect(text).toMatch(/call the same thing a \*freeze\*/);
    expect((text.match(/\bpause[sd]?\b/gi) ?? []).length).toBeGreaterThan(25);
    expect((text.match(/\bfr[eo]ezes?\b|\bfrozen\b/gi) ?? []).length).toBeLessThanOrEqual(4);
    for (const phrase of [
      'the bundle never starts a watcher unless you ask it to',
      'the Monero transaction that pays the swap',
      '**pause one swap, once**',
      'move, receive or redirect anyone',
      '**It can be down.**',
      '**It can pause wrongly.**',
      '**possibly your deposit**',
      '**Running a watcher on the same computer as your browser adds very little.**',
      'somewhere that stays up',
      '**Do not publish its port.**',
      'Fund each with a small fee balance and nothing else.',
      'watcher_upstream = "http://127.0.0.1:8790"',
      '**Through the UI server** (what this bundle does by default)',
      '`[watcher] allowed_origins`',
      '`"*"` is refused',
      '**It is not authentication.**',
      'solana_key = ',
      'is not a guarantee',
    ])
      expect(text, phrase).toContain(phrase);
    // The same word on the other pages a user reads; "freeze" appears only where the setting or the protocol term is named.
    expect(page('makers.md')).toContain('The protocol calls a pause a *freeze*');
    expect(page('who-sees-what.md')).toContain('explains what a pause is');
  });

  it('documents the unset wallet-key site, the served files and the amendment items a user meets', () => {
    const cfg = page('configuration.md');
    for (const phrase of ['Default `immortalswap.io`', '**on every copy, including one you run yourself**', '**Available, with no extra warning.**', '**Available, with a warning**', 'only continue if you run this copy yourself', '**changing it changes every derived key.**', 'it does not mean a site is live at that address', '`/release.json`', '`/config.json`', '`[ui] hosted_watcher_url`', 'pinned by the release'])
      expect(cfg, phrase).toContain(phrase);
    const who = page('who-sees-what.md');
    for (const phrase of [
      '**Yes. The payout address is written in the swap that the connected wallet opened.**',
      'Nothing on Solana or Ethereum links either address to the Monero side',
      '**Anyone who obtains that signature can take XMR you have not yet collected and act on your open swaps.**',
      'A phishing site only has to get you to sign the same message once.',
      '**Only sign this message on immortalswap.io, or on a copy you run yourself.**',
      '(Nothing is deployed at that address yet.)',
    ])
      expect(who, phrase).toContain(phrase);
    const trouble = page('troubleshooting.md');
    for (const phrase of ['"The protocol is not open yet"', "set by the protocol's administrator", 'cannot stop, delay or change a swap that is **already open**', 'so locking is disabled', 'There is no published build to compare with'])
      expect(trouble, phrase).toContain(phrase);
    const checking = page('checking-it-works.md');
    for (const phrase of ['**"This build"**', '"Development snapshot"', '**not a release**', '**The page refuses to open new swaps.**', 'Not checked by this page']) expect(checking, phrase).toContain(phrase);
    const makers = page('makers.md');
    for (const phrase of ['`freeze_window_hours`', '17 times longer', '`deny_watchers`', '`refuse_watchers = true`', '`[solana].max_priority_fee_microlamports`', '5,000,000', '**It is a mitigation, not a guarantee.**', '**Do not run the watcher on the daemon', 'the protocol is not open'])
      expect(makers, phrase).toContain(phrase);
    for (const phrase of [
      '**No refill has ever been run against the live bridge from this code.**',
      '0.1% in each direction',
      '0.1 XMR in each direction',
      'after 10 Monero confirmations',
      'can be cancelled after an on-chain waiting period',
      'Published daily',
      'after 6 minutes without an update',
      '**does nothing until you approve it**',
      '**Custody.**',
      '**Thin pools.**',
      '**Refills are public.**',
      'link your Solana wallet to your Monero destination',
      'enabled = false',
      '**not verified independently**',
    ])
      expect(makers, phrase).toContain(phrase);
    // The terms are DESIGN's, and the interface file the page names is in the repository.
    const design = readFileSync(path.join(repoDir, 'docs/DESIGN.md'), 'utf8');
    for (const term of ['0.1% in each direction', '0.1 XMR in each direction', 'after 10 Monero confirmations', 'after 6 minutes without an update', 'Published daily']) expect(design, term).toContain(term);
    expect(existsSync(path.join(repoDir, 'packages/rebalancer/vendor/wxmr_bridge.json'))).toBe(true);
    const web = (rel: string): string => readFileSync(path.join(repoDir, 'apps/web/src', rel), 'utf8');
    // The protocol fee (Amendment 2): read from chain, zero during the beta, a ceiling, pinned per swap, paid by the claimer, bounded by its payer.
    const readme = page('README.md');
    for (const phrase of [
      'there is no protocol fee during the beta',
      'refuse any value above **0.05%**',
      '**Whoever claims the escrowed asset pays it**',
      '**The payer names the highest fee it accepts, and a swap cannot be opened at a higher one.**',
      '**The deposit split is something else.**',
      'half returns to the taker and half goes to the treasury',
      'on Ethereum the fee is fixed forever at its last value once ownership is given up',
      'on Solana the fee can no longer be set once the configuration is frozen',
      'has to be set **before** freezing',
    ])
      expect(readme, phrase).toContain(phrase);
    for (const phrase of ['**Your limit: `max_fee_bps`**', '`"current"` (the default)', '**The daemon never raises it.**', '**you net the deviation you configured**', 'the offer is withdrawn', 'a separate rule that has nothing to do with this fee'])
      expect(makers, phrase).toContain(phrase);
    // No page states a fixed protocol fee of every swap.
    for (const name of pages) expect(page(name), name).not.toMatch(/0\.05% of (each|every)/);
    // The numbers and names are the code's: the ceiling, the daemon's key, and the page's own wording.
    const protocol = readFileSync(path.join(repoDir, 'packages/protocol/src/constants.ts'), 'utf8');
    expect(protocol).toMatch(/MAX_FEE_BPS[^=]*= 5\b/);
    expect(readFileSync(path.join(repoDir, 'packages/daemon/src/config/schema.ts'), 'utf8')).toContain('max_fee_bps');
    expect(web('lib/fee.ts')).toContain('Protocol fee: none during the beta');
    expect(web('lib/market.ts')).toContain('Not available: the maker pays the protocol fee on this swap, and its offer does not accept the fee now in force.');
    // The bridge defaults quoted on the maker page are the rebalancer's own table.
    const rebalancer = readFileSync(path.join(repoDir, 'packages/rebalancer/README.md'), 'utf8');
    for (const [setting, value] of [['max_cost_pct', '1.5'], ['max_per_tx_usd', '1,000'], ['max_per_day_usd', '10,000'], ['max_in_transit_usd', '2,000'], ['test_transfer_usd', '50'], ['max_wxmr_held', '5'], ['max_piece_pct_of_pool', '2.0'], ['stalled_redeem_minutes', '60']] as const) {
      expect(rebalancer, setting).toMatch(new RegExp(`${setting}\`? \\| ${value.replace('.', '\\.')} \\|`));
      expect(makers, setting).toMatch(new RegExp(`${setting}\` \\| \`${value.replace(/,/g, '').replace('.', '\\.')}\` \\|`));
    }
    for (const phrase of ['**A file that has any venue table is read exactly as written.**', 'the bridge is **off**', '`POST /api/rebalance/venues/wxmr_bridge/probe`', '**A failed check blocks refills**', '`probe_failed`', '`POST /api/rebalance/redeem-held`', '"Redeem held wXMR"']) expect(makers, phrase).toContain(phrase);
    const daemonNotes = readFileSync(path.join(repoDir, 'packages/daemon/DEVIATIONS.md'), 'utf8');
    for (const phrase of ['/api/rebalance/venues/wxmr_bridge/probe', '409 probe_failed', '/api/rebalance/redeem-held']) expect(daemonNotes, phrase).toContain(phrase);
    // The name of the product, and what the first deployment asks a user to trust.
    expect(readme).toContain('ImmortalSwap is the name of this software');
    expect(readme).toContain('the identifiers keep the older prefix `xmrswap`');
    for (const name of pages) expect(page(name), name).not.toMatch(/Immortal Swap|Immortalswap\b|immortalSwap|IMMORTALSWAP/);
    for (const phrase of [
      '**One person holds the keys.**',
      '**The contracts will not be frozen for now.**',
      '**upgrade the program and the contract**',
      '**set the beta limits**',
      '**set the protocol fee**, up to 0.05% and no higher',
      'can block, delay or change a claim, a refund or any other way out of a swap that is already open',
      '**If you do not want to trust one person with that, wait for the freeze.**',
      '**1,000 USD per swap and 10,000 USD open at once, per asset**',
      'These are the intended launch values, not live facts',
    ])
      expect(readme, phrase).toContain(phrase);
    expect(who).toContain('If you do not want to trust that, wait for the freeze.');
    expect(makers).toContain('**`mode = "auto"`**: an allowed setting. **Refills are then sent without asking you.**');
    expect(makers).toContain('funds can only go out to your own addresses and only within those limits');
    // The project's site is named, never as a live address: no URL under it appears anywhere in the docs.
    for (const name of pages) expect(page(name), name).not.toMatch(/https?:\/\/[a-z0-9.-]*immortalswap\.io|immortalswap\.io\//);
    expect(page('README.md')).toContain('immortalswap.io; nothing is deployed there yet');
    // The wording quoted from the page is the page's own.
    expect(web('lib/caps.ts')).toContain('The protocol is not open yet');
    expect(web('pages/StatusPage.tsx')).toContain('The page and the chain disagree, so locking is disabled');
    expect(web('pages/StatusPage.tsx')).toContain('There is no published build to compare with');
    expect(web('pages/StatusPage.tsx')).toContain('This build');
  });

  it('the verification page states the limits and quotes the recorded snapshot exactly', () => {
    const text = page('verifying-the-download.md');
    for (const phrase of [
      '**Nothing is deployed.**',
      '**There is no release yet.**',
      '**Nobody independent has verified anything.**',
      'It does not prove the source is safe.',
      'unaudited',
      'Never compare a hash of one method with a hash of the other.',
      '| Any of them on a second machine, another operating system or another CPU type | **Not tested** | Unknown |',
      'upgrade authority',
      'there is no on-chain program to verify yet',
      'solana-verify get-program-hash',
      'cargo install solana-verify --version 0.4.11 --locked',
    ])
      expect(text, phrase).toContain(phrase);
    // The hashes printed on the page are the ones in the tracked snapshot, not stale copies.
    const record = JSON.parse(readFileSync(path.join(repoDir, 'releases/dev-snapshot/release.json'), 'utf8')) as { status: string; commit: string; web_tree_hash: string; console_tree_hash: string; web_cid: string; program_builds: { method: string; executable_hash: string }[] };
    expect(record.status).toBe('development-snapshot');
    for (const value of [record.commit, record.web_tree_hash, record.console_tree_hash, record.web_cid, ...record.program_builds.map((b) => b.executable_hash)]) expect(text, value).toContain(value);
    expect(record.program_builds.map((b) => b.method)).toEqual(['local-sbf', 'solana-verify-docker']);
    // The deploy README carries the same limits.
    const readme = readFileSync(path.join(deployDir, 'README.md'), 'utf8');
    for (const phrase of ['It is not a release.', 'Nothing is deployed', 'unaudited', 'never compared with each other']) expect(readme, phrase).toContain(phrase);
  });

  it('every link between pages, and every file a page names, exists', () => {
    for (const name of pages) {
      const text = page(name);
      for (const m of text.matchAll(/\]\(([^)#\s]+)(#[^)\s]*)?\)/g)) {
        const target = m[1]!;
        if (/^[a-z]+:/.test(target)) continue;
        const file = path.resolve(docsDir, target);
        expect(existsSync(file), `${name} links to ${target}`).toBe(true);
        if (m[2] && target.endsWith('.md')) {
          const anchors = headings(readFileSync(file, 'utf8')).map((h) => h.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-'));
          expect(anchors, `${name} links to ${target}${m[2]}`).toContain(m[2].slice(1));
        }
      }
      for (const m of text.matchAll(/\]\((#[^)\s]+)\)/g)) {
        const anchors = headings(text).map((h) => h.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-'));
        expect(anchors, `${name} links to ${m[1]}`).toContain(m[1]!.slice(1));
      }
      // Repository files named in backticks.
      for (const m of text.matchAll(/`((?:deploy|docs|apps|packages|releases|solana)\/[A-Za-z0-9_./-]+)`/g)) {
        const rel = m[1]!;
        // The user's own settings file and release directory do not exist until they create them.
        if (rel === 'deploy/xmrswap.toml' || rel.startsWith('deploy/release') || rel.startsWith('deploy/watcher-data')) continue;
        expect(existsSync(path.join(repoDir, rel)), `${name} names ${rel}`).toBe(true);
      }
    }
  });

  it('every pnpm command names a package script that exists', () => {
    const scriptsOf = (dir: string): Record<string, string> => (JSON.parse(readFileSync(path.join(repoDir, dir, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
    const packages: Record<string, Record<string, string>> = {
      '@xmrswap/deploy': scriptsOf('deploy'),
      '@xmrswap/web': scriptsOf('apps/web'),
      '@xmrswap/console': scriptsOf('apps/console'),
      '@xmrswap/daemon': scriptsOf('packages/daemon'),
    };
    let seen = 0;
    for (const name of [...pages.map((p) => path.join(docsDir, p)), path.join(deployDir, 'README.md'), path.join(deployDir, 'xmrswap.example.toml'), path.join(deployDir, 'compose.yaml')]) {
      for (const m of readFileSync(name, 'utf8').matchAll(/pnpm --filter (@xmrswap\/[a-z-]+) (?:run )?([a-z:-]+)/g)) {
        const [, pkg, script] = m;
        if (script === 'exec') continue;
        seen += 1;
        expect(packages[pkg!], `${name}: ${m[0]}`).toBeDefined();
        expect(Object.keys(packages[pkg!]!), `${name}: ${m[0]}`).toContain(script);
      }
    }
    expect(seen).toBeGreaterThan(15);
  });

  it('marks every command that was not run on the build machine', () => {
    let notRun = 0;
    for (const name of pages) {
      const lines = page(name).split('\n');
      lines.forEach((line, i) => {
        const fence = /^\s*```(\S+)?\s*(\S+)?/.exec(line);
        if (!fence || !fence[1]) return;
        const before = lines.slice(Math.max(0, i - 6), i).join('\n');
        if (fence[2] === 'not-run') {
          notRun += 1;
          expect(before, `${name}:${i + 1}`).toMatch(/Not run (in this form |against a real cluster )?on the machine where this was written/);
        }
        // Commands that can only be "not run" here must be marked: Docker, a real Tor, systemd, a real node, git.
        if (fence[1] === 'sh' && fence[2] !== 'not-run') {
          const end = lines.findIndex((l, j) => j > i && /^\s*```\s*$/.test(l));
          const body = lines.slice(i + 1, end).join('\n');
          expect(body, `${name}:${i + 1} must be marked not-run`).not.toMatch(/\b(docker compose .* up|docker run|systemctl|monerod|git (pull|fetch|checkout)|rustup|cargo install|--onchain|get-program-hash)\b|^\s*tor /m);
          expect(body, `${name}:${i + 1} must be marked not-run`).not.toMatch(/@xmrswap\/(web|console) build|@xmrswap\/daemon start/);
        }
      });
    }
    expect(notRun).toBeGreaterThanOrEqual(10);
    // The compose path says exactly how far it was exercised.
    expect(page('quick-start.md')).toContain('**This path was built but not fully run.**');
    expect(page('quick-start.md')).toContain('with the port published on localhost and the Tor client running, was **not** run');
  });

  it('contains nothing from the machine it was written on, and no secret', () => {
    const files = [
      ...pages.map((p) => path.join(docsDir, p)),
      ...['README.md', 'DEVIATIONS.md', 'xmrswap.example.toml', 'compose.yaml', 'compose.schema.json', 'docker/Dockerfile', 'docker/tor.Dockerfile', 'systemd/xmrswap-selfhost.service'].map((f) => path.join(deployDir, f)),
    ];
    const home = process.env['HOME'] ?? '/nonexistent-home';
    const user = path.basename(home);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      expect(text, file).not.toContain(home);
      expect(text, file).not.toMatch(/\/home\/[a-z]/);
      // The one fixed directory the program is compiled in is a convention of the tools, not a path of this machine.
      expect(text.replaceAll('/tmp/xmrswap-program-build', ''), file).not.toMatch(/\/tmp\//);
      if (user.length > 3) expect(text.toLowerCase(), file).not.toContain(user.toLowerCase());
      // No RPC URL with a key, no key-looking value, no real host names besides the documentation domain.
      expect(text, file).not.toMatch(/api[-_]?key=[A-Za-z0-9]/i);
      expect(text, file).not.toMatch(/https?:\/\/[^\s"'`)]*(helius|alchemy|infura|quicknode|ankr|triton)[^\s"'`)]*/i);
      for (const m of text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)) {
        const host = m[1]!;
        // Loopback, the schema namespace, and names under the reserved documentation domain.
        expect(host === '127.0.0.1' || host === 'localhost' || host === 'json-schema.org' || host.endsWith('.example.org') || host === 'wxmr.io', `${file}: ${m[0]}`).toBe(true);
      }
    }
  });
});
