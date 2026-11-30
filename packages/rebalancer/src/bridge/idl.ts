/**
 * The wXMR bridge's IDL, as the bridge publishes it on its program (fetched from the on-chain
 * IDL account; in the repository at `vendor/wxmr_bridge.json` since 2026-11-30).
 *
 * This is the source of truth for discriminators, instruction arguments, account order and
 * flags, account and event layouts, enum order and PDA seed constants. Nothing in this package
 * writes those by hand; `test/bridge-idl.test.ts` holds an independent copy of what the adapter
 * was built against, so a changed IDL fails a test instead of silently changing the encoding.
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type ArgType = 'u64' | 'string' | 'bool';
export interface AccountSpec { name: string; writable: boolean; signer: boolean }
export interface InstructionSpec { name: string; discriminator: Buffer; args: { name: string; type: ArgType }[]; accounts: AccountSpec[] }
export type FieldType = 'pubkey' | 'u64' | 'i64' | 'u16' | 'u8' | 'bool' | 'string' | 'bytes32' | 'bytes' | 'enum';
export interface FieldSpec { name: string; type: FieldType }
/** One PDA seed as the IDL states it: a constant, an account's key, or an instruction argument. */
export type SeedSpec = { kind: 'const'; value: Buffer } | { kind: 'account' | 'arg'; path: string };

/** From `src/bridge/` and from `dist/bridge/` alike, two levels up is the package root. */
export const BRIDGE_IDL_PATH = fileURLToPath(new URL('../../vendor/wxmr_bridge.json', import.meta.url));

export class BridgeIdlError extends Error {
  constructor(message: string) { super(`wXMR bridge IDL (packages/rebalancer/vendor/wxmr_bridge.json): ${message}`); this.name = 'BridgeIdlError'; }
}

interface RawIdl {
  address: string;
  instructions: { name: string; discriminator: number[]; args: { name: string; type: unknown }[]; accounts: { name: string; writable?: boolean; signer?: boolean; address?: string; pda?: { seeds: { kind: string; value?: number[]; path?: string }[]; program?: unknown } }[] }[];
  accounts: { name: string; discriminator: number[] }[];
  events: { name: string; discriminator: number[] }[];
  types: { name: string; type: { kind: string; fields?: { name: string; type: unknown }[]; variants?: { name: string }[] } }[];
  errors?: { code: number; name: string; msg?: string }[];
}

function load(): RawIdl {
  if (!existsSync(BRIDGE_IDL_PATH)) {
    throw new BridgeIdlError('the file is missing. It is part of the repository and the bridge adapter cannot encode or decode anything without it; restore it (git checkout) or fetch the IDL the bridge publishes on its program.');
  }
  let raw: RawIdl;
  try { raw = JSON.parse(readFileSync(BRIDGE_IDL_PATH, 'utf8')) as RawIdl; } catch (e) { throw new BridgeIdlError(`not valid JSON (${(e as Error).message})`); }
  for (const k of ['address', 'instructions', 'accounts', 'events', 'types'] as const) if (!raw[k]) throw new BridgeIdlError(`has no "${k}"; it is not an Anchor 0.30+ IDL`);
  return raw;
}

const raw = load();
const types = new Map(raw.types.map((t) => [t.name, t.type]));

function fieldType(t: unknown, where: string): FieldType {
  if (t === 'pubkey' || t === 'publicKey') return 'pubkey';
  if (t === 'u64' || t === 'i64' || t === 'u16' || t === 'u8' || t === 'bool' || t === 'string' || t === 'bytes') return t;
  if (t && typeof t === 'object') {
    const o = t as { array?: [unknown, number]; vec?: unknown; defined?: { name: string } | string };
    if (o.array && o.array[0] === 'u8' && o.array[1] === 32) return 'bytes32';
    if (o.vec === 'u8') return 'bytes';
    if (o.defined) {
      const name = typeof o.defined === 'string' ? o.defined : o.defined.name;
      if (types.get(name)?.kind === 'enum') return 'enum';
    }
  }
  throw new BridgeIdlError(`${where} has a type this adapter cannot read: ${JSON.stringify(t)}`);
}

function structFields(name: string): FieldSpec[] {
  const t = types.get(name);
  if (!t || t.kind !== 'struct' || !t.fields) throw new BridgeIdlError(`has no struct type "${name}"`);
  return t.fields.map((f) => ({ name: f.name, type: fieldType(f.type, `${name}.${f.name}`) }));
}

/** The instruction as the IDL defines it. Throws when the IDL has none by that name, or an argument type the encoder does not know. */
export function idlInstruction(name: string): InstructionSpec {
  const ix = raw.instructions.find((i) => i.name === name);
  if (!ix) throw new BridgeIdlError(`has no instruction "${name}"`);
  return {
    name,
    discriminator: Buffer.from(ix.discriminator),
    args: ix.args.map((a) => {
      if (a.type !== 'u64' && a.type !== 'string' && a.type !== 'bool') throw new BridgeIdlError(`${name}.${a.name} has an argument type this adapter cannot encode: ${JSON.stringify(a.type)}`);
      return { name: a.name, type: a.type };
    }),
    accounts: ix.accounts.map((a) => ({ name: a.name, writable: !!a.writable, signer: !!a.signer })),
  };
}

export function idlAccount(name: string): { discriminator: Buffer; fields: FieldSpec[] } {
  const a = raw.accounts.find((x) => x.name === name);
  if (!a) throw new BridgeIdlError(`has no account "${name}"`);
  return { discriminator: Buffer.from(a.discriminator), fields: structFields(name) };
}

export function idlEvent(name: string): { discriminator: Buffer; fields: FieldSpec[] } {
  const e = raw.events.find((x) => x.name === name);
  if (!e) throw new BridgeIdlError(`has no event "${name}"`);
  return { discriminator: Buffer.from(e.discriminator), fields: structFields(name) };
}

export function idlEnum(name: string): string[] {
  const t = types.get(name);
  if (!t || t.kind !== 'enum' || !t.variants) throw new BridgeIdlError(`has no enum "${name}"`);
  return t.variants.map((v) => v.name);
}

/** The PDA seeds the IDL gives for an account of an instruction. */
export function idlSeeds(instruction: string, account: string): SeedSpec[] {
  const ix = raw.instructions.find((i) => i.name === instruction);
  const acc = ix?.accounts.find((a) => a.name === account);
  if (!acc?.pda) throw new BridgeIdlError(`gives no PDA seeds for ${instruction}.${account}`);
  return acc.pda.seeds.map((s) => (s.kind === 'const' ? { kind: 'const', value: Buffer.from(s.value ?? []) } : { kind: s.kind as 'account' | 'arg', path: s.path ?? '' }));
}

/** The constant an account's seeds start with (`"config"`, `"withdrawal"`, …), checked to be followed by exactly the seed kinds the adapter supplies. */
export function idlSeedPrefix(instruction: string, account: string, then: ('account' | 'arg')[]): Buffer {
  const seeds = idlSeeds(instruction, account);
  const [first, ...rest] = seeds;
  if (!first || first.kind !== 'const' || rest.length !== then.length || rest.some((s, i) => s.kind !== then[i])) {
    throw new BridgeIdlError(`seeds of ${instruction}.${account} are no longer [const${then.map((t) => `, ${t}`).join('')}]`);
  }
  return first.value;
}

/** A fixed address the IDL pins on an instruction account (the token, associated-token and system programs). */
export function idlFixedAddress(instruction: string, account: string): string {
  const a = raw.instructions.find((i) => i.name === instruction)?.accounts.find((x) => x.name === account)?.address;
  if (!a) throw new BridgeIdlError(`pins no address on ${instruction}.${account}`);
  return a;
}

export function idlError(name: string): { code: number; msg: string } {
  const e = raw.errors?.find((x) => x.name === name);
  if (!e) throw new BridgeIdlError(`has no error "${name}"`);
  return { code: e.code, msg: e.msg ?? '' };
}

export const BRIDGE_IDL_ADDRESS: string = raw.address;
export const BRIDGE_IDL_INSTRUCTIONS: readonly string[] = raw.instructions.map((i) => i.name);
