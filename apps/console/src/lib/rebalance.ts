/**
 * The rebalancer's settings as they are in effect: what the file says, and the rebalancer's own
 * default where the file says nothing (`packages/rebalancer`, "Defaults"). The wXMR bridge is the
 * default venue: a file with no `[rebalance.venues.*]` table gets the bridge alone; a file with
 * any venue table is read exactly as written, so one that omits the bridge does not get it.
 * `test/rebalance.test.tsx` checks these values against the rebalancer's source.
 */
import { VENUES } from './config/schema.js';
import { getPath, isTable, type Toml } from './config/toml.js';

export const REBALANCE_DEFAULTS = {
  mode: 'approve',
  max_cost_pct: 1.5,
  max_in_transit_usd: 2_000,
  test_transfer_usd: 50,
  max_per_tx_usd: 1_000,
  max_per_day_usd: 10_000,
  max_wxmr_held: 5,
  max_piece_pct_of_pool: 2.0,
  redeem_immediately: true,
  require_heartbeat: true,
  stalled_redeem_minutes: 60,
  cooldown_minutes: 30,
  venue_timeout_minutes: 120,
} as const;

/** The rebalancer's own words for a file that lists venues but not the bridge. */
export const BRIDGE_NOT_LISTED = 'rebalance.venues has no wxmr_bridge table: the default venue is not listed and stays off';
export const BRIDGE_NO_ENABLED = 'rebalance.venues.wxmr_bridge has settings but no `enabled`; it stays off';

export interface EffectiveSetting {
  key: string;
  label: string;
  value: string | number | boolean | readonly string[];
  unit?: string;
  /** The file does not name it: the rebalancer's default is in effect. */
  fromDefault: boolean;
}
export interface EffectiveRebalance {
  /** The file has no venue table at all: the default venue (the bridge alone) applies. */
  noVenueTables: boolean;
  /** The file lists venues but has no bridge table: the bridge stays off. */
  bridgeNotListed: boolean;
  /** The file has bridge settings but no `enabled`: the bridge stays off. */
  bridgeNoEnabled: boolean;
  bridgeOn: boolean;
  /** Venues the file (or the default) switches on. */
  enabled: string[];
  mode: 'auto' | 'approve' | 'alert';
  settings: EffectiveSetting[];
  /** No address of that kind is listed in the file. */
  allowlistUnset: { xmr: boolean; sol: boolean; eth: boolean };
}

export function effectiveRebalance(cfg: Toml): EffectiveRebalance {
  const venues = getPath(cfg, 'rebalance.venues');
  const noVenueTables = venues === undefined || (isTable(venues) && Object.keys(venues).length === 0);
  const bridge = isTable(venues) ? venues.wxmr_bridge : undefined;
  const bridgeNotListed = !noVenueTables && bridge === undefined;
  const bridgeNoEnabled = !noVenueTables && isTable(bridge) && bridge.enabled === undefined;
  const enabled = noVenueTables ? ['wxmr_bridge'] : VENUES.filter((v) => getPath(cfg, `rebalance.venues.${v}.enabled`) === true);
  const bridgeOn = enabled.includes('wxmr_bridge');
  const modeRaw = getPath(cfg, 'rebalance.mode');
  const mode = modeRaw === 'auto' || modeRaw === 'approve' || modeRaw === 'alert' ? modeRaw : REBALANCE_DEFAULTS.mode;
  const pick = (key: string, label: string, def: EffectiveSetting['value'], unit?: string): EffectiveSetting => {
    const v = getPath(cfg, `rebalance.${key}`);
    const set = typeof v === typeof def && (!Array.isArray(def) || Array.isArray(v));
    return { key: `rebalance.${key}`, label, value: set ? (v as EffectiveSetting['value']) : def, fromDefault: !set, ...(unit ? { unit } : {}) };
  };
  const settings: EffectiveSetting[] = [
    { key: 'rebalance.venues', label: 'Venues switched on', value: enabled, fromDefault: noVenueTables },
    pick('routing.priority', 'Order in which venues are tried', noVenueTables ? ['wxmr_bridge'] : [], undefined),
    { key: 'rebalance.mode', label: 'Mode', value: mode, fromDefault: mode !== modeRaw },
    pick('max_cost_pct', 'Largest total cost of a refill', REBALANCE_DEFAULTS.max_cost_pct, '%'),
    pick('routing.max_per_tx_usd', 'Largest single refill', REBALANCE_DEFAULTS.max_per_tx_usd, 'USD'),
    pick('routing.max_per_day_usd', 'Most in 24 hours', REBALANCE_DEFAULTS.max_per_day_usd, 'USD'),
    pick('max_in_transit_usd', 'Most with third parties at once', REBALANCE_DEFAULTS.max_in_transit_usd, 'USD'),
    pick('test_transfer_usd', 'First transfer to a new venue or address', REBALANCE_DEFAULTS.test_transfer_usd, 'USD'),
    ...(bridgeOn
      ? [
          pick('venues.wxmr_bridge.max_wxmr_held', 'Most wXMR held at once', REBALANCE_DEFAULTS.max_wxmr_held, 'wXMR'),
          pick('venues.wxmr_bridge.redeem_immediately', 'Redeem each piece as soon as it is bought', REBALANCE_DEFAULTS.redeem_immediately),
          pick('venues.wxmr_bridge.require_heartbeat', 'No refill while the bridge’s heartbeat is stale', REBALANCE_DEFAULTS.require_heartbeat),
        ]
      : []),
  ];
  const listed = (k: string): boolean => {
    const v = getPath(cfg, `rebalance.allowlist.${k}`);
    return Array.isArray(v) && v.length > 0;
  };
  return { noVenueTables, bridgeNotListed, bridgeNoEnabled, bridgeOn, enabled, mode, settings, allowlistUnset: { xmr: !listed('xmr'), sol: !listed('sol'), eth: !listed('eth') } };
}
