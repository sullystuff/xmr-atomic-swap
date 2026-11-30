/**
 * The protocol fee as the daemon sees it (Amendment 2): the admin's setting, read from the chain
 * before every pricing pass and never assumed. Zero on a fresh deployment, never above the
 * ceiling. It is pinned into a swap when the swap opens; the claimer pays it, so the maker pays
 * it when it sells XMR (direction A) and states in each offer and quote the highest fee it
 * accepts. An open while the fee in force is higher is refused on chain (`FeeAboveMax`).
 */
import { type ChainName, MAX_FEE_BPS, type ProtocolFee } from '@xmrswap/protocol';
import type { EthereumChain } from '../chains/ethereum.js';
import type { SolanaChain } from '../chains/solana.js';
import { errMsg } from '../util.js';

export interface FeesOptions {
  solana: () => SolanaChain | null;
  ethereum: () => EthereumChain | null;
  /** Called when a chain's fee is seen to differ from the last reading. */
  onChange?: (chain: ChainName, before: number, after: number) => void;
  /** Unix seconds. */
  now?: () => number;
}

export class Fees {
  private readings = new Map<ChainName, ProtocolFee>();
  private errors = new Map<ChainName, string>();
  /** When this daemon last saw a chain's fee change (unix seconds), and from what. Not the chain's event time. */
  private changed = new Map<ChainName, { at: number; from: number }>();

  constructor(private readonly o: FeesOptions) {}

  /** Read the fee in force on every connected chain: the state an open executes on (`confirmed`, `latest`). */
  async refresh(): Promise<void> {
    for (const chain of ['solana', 'ethereum'] as const) {
      const c = chain === 'solana' ? this.o.solana() : this.o.ethereum();
      if (!c) {
        this.readings.delete(chain);
        continue;
      }
      try {
        const fee = chain === 'solana' ? await this.o.solana()!.client.getFee('confirmed') : await this.o.ethereum()!.client.getFee('latest');
        const prev = this.readings.get(chain);
        if (prev && prev.feeBps !== fee.feeBps) {
          this.changed.set(chain, { at: (this.o.now ?? (() => Math.floor(Date.now() / 1000)))(), from: prev.feeBps });
          this.o.onChange?.(chain, prev.feeBps, fee.feeBps);
        }
        this.readings.set(chain, fee);
        this.errors.delete(chain);
      } catch (e) {
        this.errors.set(chain, errMsg(e));
        this.readings.delete(chain);
      }
    }
  }
  /** The last reading; `null` = the chain is not connected or could not be read. */
  of(chain: ChainName): ProtocolFee | null {
    return this.readings.get(chain) ?? null;
  }
  connected(chain: ChainName): boolean {
    return (chain === 'solana' ? this.o.solana() : this.o.ethereum()) !== null;
  }
  errorOf(chain: ChainName): string | null {
    return this.errors.get(chain) ?? null;
  }
  changeOf(chain: ChainName): { at: number; from: number } | null {
    return this.changed.get(chain) ?? null;
  }
  /**
   * The limit an offer publishes (`max_fee_bps`): `"current"` follows the fee in force, so the offer is re-published when
   * the fee changes; a number is the maker's own ceiling and is never raised by the daemon. Never above the protocol's ceiling.
   */
  static limit(setting: 'current' | number, fee: ProtocolFee): number {
    return Math.min(setting === 'current' ? fee.feeBps : setting, fee.maxFeeBps);
  }
}
export { MAX_FEE_BPS };
