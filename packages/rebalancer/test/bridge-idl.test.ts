/**
 * IDL conformance for the wXMR bridge adapter.
 *
 * `vendor/wxmr_bridge.json` is the IDL the bridge publishes on its program, and the adapter
 * reads every discriminator, argument layout, account order and account layout from it. This
 * file holds an INDEPENDENT, hand-written copy of what the adapter was built and tested
 * against (`EXPECTED`). If the vendored IDL changes in any way the adapter depends on, a test
 * here fails and somebody has to look, rather than the encoding changing silently.
 *
 * The file is part of the repository: its absence is a failure, not a skip.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const idlPath = fileURLToPath(new URL('../vendor/wxmr_bridge.json', import.meta.url));
const present = existsSync(idlPath);
const MISSING = 'packages/rebalancer/vendor/wxmr_bridge.json is missing. It is part of the repository (the IDL the bridge publishes on its program) and the bridge adapter cannot work without it: restore it with `git checkout -- packages/rebalancer/vendor/wxmr_bridge.json`.';

const acc = (name: string, flags = '') => ({ name, writable: flags.includes('w'), signer: flags.includes('s') });
const f = (name: string, type: string) => ({ name, type });

const EXPECTED = {
  address: 'EzBkC8P5wxab9kwrtV5hRdynHAfB5w3UPcPXNgMseVA8',
  instructions: {
    request_withdrawal: {
      discriminator: 'fb5579cd38c90cb1',
      args: [f('nonce', 'u64'), f('amount', 'u64'), f('xmr_address', 'string'), f('exact_out', 'bool')],
      accounts: [acc('config'), acc('withdrawal', 'w'), acc('wxmr_mint', 'w'), acc('user_token_account', 'w'), acc('fee_treasury', 'w'), acc('fee_override'),
        acc('user', 'ws'), acc('token_program'), acc('system_program'), acc('withdrawal_state', 'w')],
    },
    cancel_withdrawal: {
      discriminator: 'b768b5fa1c80d246',
      args: [],
      accounts: [acc('config'), acc('withdrawal', 'w'), acc('wxmr_mint', 'w'), acc('user_token_account', 'w'), acc('user', 'ws'), acc('authority', 'w'),
        acc('withdrawal_state', 'w'), acc('token_program'), acc('associated_token_program'), acc('system_program')],
    },
    create_deposit_account: {
      discriminator: '19d952cf16967ab5',
      args: [],
      accounts: [acc('config'), acc('deposit', 'w'), acc('user', 'ws'), acc('system_program')],
    },
  } as Record<string, { discriminator: string; args: { name: string; type: string }[]; accounts: { name: string; writable: boolean; signer: boolean }[] }>,
  accounts: {
    BridgeConfig: { discriminator: '28ce33e9f628b255', fields: [f('authority', 'pubkey'), f('wxmr_mint', 'pubkey'), f('total_deposits', 'u64'), f('total_withdrawals', 'u64'), f('bump', 'u8'), f('fee_bps', 'u16')] },
    FeeOverride: { discriminator: '2d2129f8fdecef55', fields: [f('user', 'pubkey'), f('fee_bps', 'u16'), f('bump', 'u8')] },
    DepositRecord: { discriminator: '53e80a1ffb31bda7', fields: [f('owner', 'pubkey'), f('xmr_deposit_address', 'string'), f('total_deposited', 'u64'), f('status', 'enum'), f('bump', 'u8'), f('created_at', 'i64')] },
    WithdrawalRecord: { discriminator: '583b9acad8d2d3ed', fields: [f('user', 'pubkey'), f('nonce', 'u64'), f('amount', 'u64'), f('xmr_address', 'string'), f('exact_out', 'bool'), f('status', 'enum'), f('bump', 'u8'), f('created_at', 'i64'), f('fee', 'u64')] },
    UserWithdrawalState: { discriminator: 'ce5d3f6a2292e7e6', fields: [f('user', 'pubkey'), f('last_nonce', 'u64'), f('bump', 'u8')] },
    Heartbeat: { discriminator: '6ab4d833b0744331', fields: [f('generation', 'u64'), f('updated_at', 'i64'), f('page_count', 'u16'), f('digest', 'bytes32')] },
    HeartbeatPage: { discriminator: '46c9691be07a33f9', fields: [f('generation', 'u64'), f('index', 'u16'), f('data', 'bytes')] },
    AuditRecord: { discriminator: '1785fa0c553c408b', fields: [f('epoch', 'u64'), f('timestamp', 'i64'), f('circulating_supply', 'u64'), f('spendable_balance', 'u64'), f('unconfirmed_balance', 'u64'), f('data', 'string'), f('bump', 'u8')] },
  } as Record<string, { discriminator: string; fields: { name: string; type: string }[] }>,
  events: {
    WithdrawCompletedEvent: { discriminator: 'c0a228c5535ec642', fields: [f('withdrawal_pda', 'pubkey'), f('user', 'pubkey'), f('amount', 'u64'), f('xmr_address', 'string'), f('xmr_tx_hash', 'string'), f('xmr_tx_key', 'string')] },
    WithdrawRevertedEvent: { discriminator: '295eba2138188550', fields: [f('withdrawal_pda', 'pubkey'), f('user', 'pubkey'), f('amount', 'u64'), f('fee', 'u64'), f('reason', 'string')] },
  } as Record<string, { discriminator: string; fields: { name: string; type: string }[] }>,
  enums: { DepositStatus: ['Pending', 'Active', 'Closed'], WithdrawalStatus: ['Pending', 'Sending', 'Completed'] } as Record<string, string[]>,
  /** instruction.account -> seeds: a quoted string is a constant, `@x` an account key, `$x` an instruction argument. */
  seeds: {
    'request_withdrawal.config': ['"config"'],
    'request_withdrawal.withdrawal': ['"withdrawal"', '@user', '$nonce'],
    'request_withdrawal.fee_treasury': ['"fee_treasury"'],
    'request_withdrawal.fee_override': ['"fee_override"', '@user'],
    'request_withdrawal.withdrawal_state': ['"withdrawal_state"', '@user'],
    'cancel_withdrawal.withdrawal': ['"withdrawal"', '@user', '@withdrawal.nonce'],
    'cancel_withdrawal.withdrawal_state': ['"withdrawal_state"', '@user'],
    'create_deposit_account.deposit': ['"deposit"', '@user'],
    'publish_heartbeat.heartbeat': ['"heartbeat"'],
    'create_audit_record.audit': ['"audit"', '$epoch'],
  } as Record<string, string[]>,
};

describe('wXMR bridge IDL: the vendored file', () => {
  it('is in the repository', () => {
    expect(present, MISSING).toBe(true);
  });

  it('is current: it has cancel_withdrawal and the heartbeat instructions (the stale copy named in local-assets.md lacks them)', () => {
    expect(present, MISSING).toBe(true);
    const idl = JSON.parse(readFileSync(idlPath, 'utf8'));
    const names = new Set((idl.instructions ?? []).map((i: any) => i.name));
    for (const n of ['cancel_withdrawal', 'publish_heartbeat', 'write_heartbeat_page', 'create_deposit_account', 'request_withdrawal']) expect(names.has(n), n).toBe(true);
  });
});

describe('wXMR bridge IDL conformance', async () => {
  if (!present) {
    it('cannot run', () => { throw new Error(MISSING); });
    return;
  }
  const idl = JSON.parse(readFileSync(idlPath, 'utf8'));
  const src = await import('../src/index.js');
  const hex = (b: number[] | Buffer) => Buffer.from(b).toString('hex');
  const types: Record<string, any> = Object.fromEntries((idl.types ?? []).map((t: any) => [t.name, t.type]));
  const typeName = (t: any): string => {
    if (typeof t === 'string') return t;
    if (t.array && t.array[0] === 'u8' && t.array[1] === 32) return 'bytes32';
    if (t.defined) { const n = typeof t.defined === 'string' ? t.defined : t.defined.name; return types[n]?.kind === 'enum' ? 'enum' : `defined:${n}`; }
    return JSON.stringify(t);
  };
  const rawFields = (name: string) => (types[name]?.fields ?? []).map((x: any) => ({ name: x.name, type: typeName(x.type) }));

  it('is the IDL of the bridge program', () => {
    expect(idl.address).toBe(EXPECTED.address);
    expect(src.BRIDGE_IDL_ADDRESS).toBe(EXPECTED.address);
    expect(src.BRIDGE_PROGRAM_ID.toBase58()).toBe(EXPECTED.address);
  });

  for (const [name, exp] of Object.entries(EXPECTED.instructions)) {
    it(`instruction ${name}: discriminator, arguments and account order with flags, in the IDL and in the code`, () => {
      const ix = idl.instructions.find((i: any) => i.name === name);
      expect(ix, `the IDL has no instruction ${name}`).toBeDefined();
      expect(hex(ix.discriminator)).toBe(exp.discriminator);
      expect(hex(src.anchorDiscriminator('global', name))).toBe(exp.discriminator);
      expect(ix.args.map((a: any) => ({ name: a.name, type: typeName(a.type) }))).toEqual(exp.args);
      expect(ix.accounts.map((a: any) => ({ name: a.name, writable: !!a.writable, signer: !!a.signer }))).toEqual(exp.accounts);
      // What the encoders actually use.
      const used = src.LAYOUT.instructions[name as keyof typeof src.LAYOUT.instructions];
      expect({ discriminator: hex(used.discriminator), args: used.args, accounts: used.accounts }).toEqual(exp);
      expect(hex(src.instructionDiscriminator(name))).toBe(exp.discriminator);
    });
  }

  for (const [name, exp] of Object.entries(EXPECTED.accounts)) {
    it(`account ${name}: discriminator and field layout, in the IDL and in the code`, () => {
      const a = idl.accounts.find((x: any) => x.name === name);
      expect(a, `the IDL has no account ${name}`).toBeDefined();
      expect(hex(a.discriminator)).toBe(exp.discriminator);
      expect(hex(src.anchorDiscriminator('account', name))).toBe(exp.discriminator);
      expect(rawFields(name)).toEqual(exp.fields);
      expect(src.LAYOUT.accounts[name as keyof typeof src.LAYOUT.accounts]).toEqual(exp.fields);
      expect(hex(src.accountDiscriminator(name))).toBe(exp.discriminator);
    });
  }

  for (const [name, exp] of Object.entries(EXPECTED.events)) {
    it(`event ${name}: discriminator and field layout, in the IDL and in the code`, () => {
      const e = idl.events.find((x: any) => x.name === name);
      expect(e, `the IDL has no event ${name}`).toBeDefined();
      expect(hex(e.discriminator)).toBe(exp.discriminator);
      expect(hex(src.anchorDiscriminator('event', name))).toBe(exp.discriminator);
      expect(rawFields(name)).toEqual(exp.fields);
      expect(src.LAYOUT.events[name as keyof typeof src.LAYOUT.events]).toEqual(exp.fields);
    });
  }

  for (const [name, variants] of Object.entries(EXPECTED.enums)) {
    it(`enum ${name}: variant order`, () => {
      expect((types[name]?.variants ?? []).map((v: any) => v.name)).toEqual(variants);
      expect(src.LAYOUT.enums[name as keyof typeof src.LAYOUT.enums]).toEqual(variants);
    });
  }

  it('PDA seeds: the constants and the order of account and argument seeds', () => {
    for (const [where, exp] of Object.entries(EXPECTED.seeds)) {
      const [ix, account] = where.split('.') as [string, string];
      const got = src.idlSeeds(ix, account).map((s) => (s.kind === 'const' ? JSON.stringify(s.value.toString('utf8')) : s.kind === 'account' ? `@${s.path}` : `$${s.path}`));
      expect(got, where).toEqual(exp);
    }
    // The seed arguments are u64, which Anchor serialises little-endian.
    expect(idl.instructions.find((i: any) => i.name === 'request_withdrawal').args[0]).toEqual({ name: 'nonce', type: 'u64' });
    expect(idl.instructions.find((i: any) => i.name === 'create_audit_record').args[0]).toEqual({ name: 'epoch', type: 'u64' });
  });

  it('cancel_withdrawal takes the owner\'s associated token account, and the IDL pins the three programs', () => {
    const uta = idl.instructions.find((i: any) => i.name === 'cancel_withdrawal').accounts.find((a: any) => a.name === 'user_token_account');
    expect(Buffer.from(uta.pda.program.value).equals(src.ASSOCIATED_TOKEN_PROGRAM_ID.toBuffer())).toBe(true);
    expect(uta.pda.seeds.map((s: any) => (s.kind === 'const' ? hex(s.value) : s.path))).toEqual(['user', src.TOKEN_PROGRAM_ID.toBuffer().toString('hex'), 'wxmr_mint']);
    expect(src.idlFixedAddress('request_withdrawal', 'token_program')).toBe(src.TOKEN_PROGRAM_ID.toBase58());
    expect(src.idlFixedAddress('cancel_withdrawal', 'associated_token_program')).toBe(src.ASSOCIATED_TOKEN_PROGRAM_ID.toBase58());
    expect(src.idlFixedAddress('request_withdrawal', 'system_program')).toBe('11111111111111111111111111111111');
  });

  it('the IDL\'s error list still states the rules the adapter relies on', () => {
    expect(src.idlError('WithdrawalTooSmall')).toEqual({ code: 6013, msg: 'Withdrawal amount too small (minimum 0.1 XMR)' });
    expect(src.idlError('DepositTooSmall')).toEqual({ code: 6009, msg: 'Deposit amount too small (minimum 0.1 XMR)' });
    expect(src.idlError('NonceNotIncreasing').code).toBe(6017);
    expect(src.idlError('WithdrawalCancellationTooEarly')).toEqual({ code: 6018, msg: 'Withdrawal must be Pending for at least five minutes before the owner can cancel' });
    expect(src.idlError('WithdrawalNotPending').code).toBe(6010);
    expect(src.idlError('InvalidFeeBps').msg).toMatch(/<= 10000/);
  });

  it('the IDL does NOT describe the heartbeat page PDA: its seeds rest on the operator\'s source', () => {
    const page = idl.instructions.find((i: any) => i.name === 'write_heartbeat_page').accounts.filter((a: any) => a.pda).map((a: any) => a.name);
    expect(page).toEqual(['config', 'heartbeat']);
    expect(() => src.idlSeeds('write_heartbeat_page', 'page')).toThrow(/gives no PDA seeds/);
  });

  it('asking the IDL for something it does not have fails with the file named', () => {
    expect(() => src.idlInstruction('pause_bridge')).toThrow('wXMR bridge IDL (packages/rebalancer/vendor/wxmr_bridge.json): has no instruction "pause_bridge"');
    expect(() => src.idlAccount('Nope')).toThrow(/has no account "Nope"/);
    expect(() => src.idlSeedPrefix('request_withdrawal', 'withdrawal', ['account'])).toThrow(/are no longer \[const, account\]/);
    // An instruction whose arguments the encoder cannot write is refused rather than mis-encoded.
    expect(() => src.idlInstruction('publish_heartbeat')).toThrow(/cannot encode/);
  });
});
