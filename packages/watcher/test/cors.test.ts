// Cross-origin access: off by default, exact listed origins only, the three routes a locker's
// page calls and nothing else. It lets a browser read answers; it authenticates nobody.
import { afterEach, describe, expect, it } from 'vitest';
import { type AppSettings, type Listening, createApp, listen } from '../src/app.js';
import { createLogger } from '../src/log.js';
import { hex, makeWorld } from './world.js';

const SITE = 'https://swap.example.org';
const OTHER = 'https://evil.example';
const APP: AppSettings = { bindHost: '127.0.0.1', bindPort: 0, trustProxyHops: 0, requestsPerMinute: 1_000, registrationsPerMinute: 1_000, maxBodyBytes: 1024 };
const open: Listening[] = [];
afterEach(async () => {
  for (const l of open.splice(0)) await l.close();
});
async function serve(app: Partial<AppSettings> = {}) {
  const w = await makeWorld('solana');
  const store = w.store();
  const svc = w.service({ store });
  const settings = { ...APP, ...app };
  const http = await listen(createApp(svc, settings, createLogger(false, () => {}), () => w.clock.ms), settings, createLogger(false, () => {}));
  open.push(http);
  const call = (path: string, init: RequestInit = {}) => fetch(`${http.url}${path}`, init);
  const preflight = (path: string, origin: string, method: string, extra: Record<string, string> = {}) => call(path, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': method, 'access-control-request-headers': 'content-type', ...extra } });
  const post = (body: unknown, origin?: string) => call('/watch/v1/swaps', { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify(body) });
  return { w, svc, store, call, preflight, post };
}
const cors = (res: Response): Record<string, string> => Object.fromEntries([...res.headers].filter(([k]) => k.startsWith('access-control-')));
const REF = 'ab'.repeat(32);

describe('cross-origin access', () => {
  it('is off by default: no CORS header on any answer or preflight, whatever the Origin', async () => {
    const { w, call, preflight, post } = await serve();
    const s = await w.addSwap();
    for (const origin of [SITE, OTHER, 'null']) {
      for (const res of [await call('/watch/v1/info', { headers: { origin } }), await call(`/watch/v1/swaps/${REF}`, { headers: { origin } }), await call('/watch/v1/health', { headers: { origin } }), await preflight('/watch/v1/swaps', origin, 'POST'), await preflight('/watch/v1/info', origin, 'GET')]) {
        expect(cors(res)).toEqual({});
        expect(res.headers.get('vary')).toBe(null);
      }
    }
    // Every route answers as before.
    expect((await post(s.request(), SITE)).status).toBe(200);
    expect((await call('/watch/v1/info')).status).toBe(200);
  });

  it('echoes a listed origin exactly, on the three routes and their preflights, and nothing else', async () => {
    const { w, call, preflight, post } = await serve({ allowedOrigins: [SITE, 'http://localhost:5173'] });
    const s = await w.addSwap();
    const routes: [string, string][] = [['/watch/v1/info', 'GET'], ['/watch/v1/swaps', 'POST'], [`/watch/v1/swaps/${hex(s.ref)}`, 'GET']];
    for (const [path, method] of routes) {
      const pre = await preflight(path, SITE, method);
      expect(pre.status, path).toBe(204);
      expect(cors(pre), path).toEqual({ 'access-control-allow-origin': SITE, 'access-control-allow-methods': method, 'access-control-allow-headers': 'Content-Type', 'access-control-max-age': '600' });
      expect(pre.headers.get('vary')).toBe('Origin');
      expect(await pre.text()).toBe('');
    }
    const accepted = await post(s.request(), SITE);
    expect(accepted.status).toBe(200);
    expect(cors(accepted)).toEqual({ 'access-control-allow-origin': SITE });
    expect(cors(await call('/watch/v1/info', { headers: { origin: 'http://localhost:5173' } }))).toEqual({ 'access-control-allow-origin': 'http://localhost:5173' });
    expect(cors(await call(`/watch/v1/swaps/${hex(s.ref)}`, { headers: { origin: SITE } }))).toEqual({ 'access-control-allow-origin': SITE });
    // Errors on those routes are readable by the page too.
    const refused = await post({}, SITE);
    expect([refused.status, cors(refused)]).toEqual([400, { 'access-control-allow-origin': SITE }]);
    // Never a wildcard, never credentials, never an origin that is not on the list (however similar).
    for (const origin of [OTHER, 'null', `${SITE}.evil.example`, 'http://swap.example.org', `${SITE}:8443`, SITE.toUpperCase(), `${SITE}/`]) {
      for (const res of [await call('/watch/v1/info', { headers: { origin } }), await post(s.request(), origin), await preflight('/watch/v1/swaps', origin, 'POST')]) {
        expect(cors(res), origin).toEqual({});
        expect(res.headers.get('vary'), origin).toBe('Origin');
      }
    }
    for (const res of [await call('/watch/v1/info', { headers: { origin: SITE } }), await preflight('/watch/v1/swaps', SITE, 'POST')]) expect(res.headers.get('access-control-allow-credentials')).toBe(null);
    // Not exposed across origins: health, unknown paths, a malformed reference.
    for (const path of ['/watch/v1/health', '/watch/v1/swaps/', '/watch/v1/swaps/zz', '/metrics', '/']) {
      expect(cors(await call(path, { headers: { origin: SITE } })), path).toEqual({});
      expect(cors(await preflight(path, SITE, 'GET')), path).toEqual({});
    }
    // A request with no Origin (the daemon, curl) is served as always, without CORS headers.
    const plain = await call('/watch/v1/info');
    expect([plain.status, cors(plain)]).toEqual([200, {}]);
  });

  it('is not authentication: from a listed origin, only the swap\'s locker can still register it', async () => {
    const { w, store, post } = await serve({ allowedOrigins: [SITE] });
    const s = await w.addSwap();
    const forged = [s.request({ lockerEncSecret: new Uint8Array(32).fill(0x33) }), s.request({ lockerEncSecret: s.claimerEncSecret }), s.request({ noticeKey: new Uint8Array(32).fill(0x66), lockerEncSecret: new Uint8Array(32).fill(0x34) })];
    for (const body of forged) {
      const res = await post(body, SITE);
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe('not_the_locker');
    }
    const unnamed = await w.addSwap({ watcher: null });
    expect((await post(unnamed.request(), SITE)).status).toBe(404);
    expect(store.activeCount()).toBe(0);
    expect(w.signedOrSimulated()).toEqual([]);
    // And the locker's own request is accepted from an origin that is NOT listed just the same: the browser, not the service, is what CORS restrains.
    expect((await post(s.request(), OTHER)).status).toBe(200);
    expect((await post(s.request())).status).toBe(200);
    expect(store.activeCount()).toBe(1);
  });

  it('rate limits and the size cap apply to preflights', async () => {
    const { w, preflight, call } = await serve({ allowedOrigins: [SITE], requestsPerMinute: 3 });
    expect((await preflight('/watch/v1/swaps', SITE, 'POST')).status).toBe(204);
    // A preflight announcing a body over the cap is refused, and counted.
    const big = await call('/watch/v1/swaps', { method: 'OPTIONS', headers: { origin: SITE, 'access-control-request-method': 'POST', 'content-type': 'application/json' }, body: 'x'.repeat(5_000) });
    expect([big.status, await big.json()]).toEqual([413, { error: 'too_large' }]);
    expect((await preflight('/watch/v1/info', SITE, 'GET')).status).toBe(204);
    const limited = await preflight('/watch/v1/swaps', SITE, 'POST');
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate_limited' });
    expect(limited.headers.get('access-control-allow-methods')).toBe(null);
    // The page can read the refusal.
    expect(limited.headers.get('access-control-allow-origin')).toBe(SITE);
    w.clock.ms += 60_001;
    expect((await preflight('/watch/v1/swaps', SITE, 'POST')).status).toBe(204);
  });
});
