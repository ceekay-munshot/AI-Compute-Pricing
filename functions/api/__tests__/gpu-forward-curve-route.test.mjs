/**
 * The /api/gpu-forward-curve handler: fetching, assembly, edge caching and the
 * fail-soft last-good path. fetch and caches.default are mocked so these run
 * with no network and no KV. What they pin down:
 *   - a healthy response carries spot + history + forward and is edge-cacheable;
 *   - a second identical call is served from the edge (X-Edge-Cache HIT) without
 *     re-fetching upstream;
 *   - when Polymarket fails, the last-good copy is served with stale:true and
 *     no-store, never a fabricated curve;
 *   - an unknown gpu is a 400.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestGet } from '../gpu-forward-curve.js';

const ORNN_LATEST = {
  success: true, date: '2026-11-29T05:00:00.000Z',
  data: [
    { gpu_type: 'H100 SXM', region: 'global', index_value: 3.2, date: '2026-11-29T05:00:00.000Z' },
    { gpu_type: 'H200', region: 'global', index_value: 7.15, date: '2026-11-29T05:00:00.000Z' },
  ],
};
const ORNN_HISTORY = {
  success: true, gpu_type: 'H100 SXM', access: 'public-3mo',
  data: [
    { timestamp: '2026-09-01T04:00:00.000Z', index_value: 2.82 },
    { timestamp: '2026-09-02T04:00:00.000Z', index_value: 2.92 },
  ],
};
function ladderEvent(strikesProbs) {
  return {
    markets: strikesProbs.map(([K, p]) => ({
      groupItemTitle: 'Above $' + K.toFixed(2),
      groupItemThreshold: '0',
      outcomes: '["Yes", "No"]',
      outcomePrices: `["${p}", "${(1 - p).toFixed(4)}"]`,
      volumeNum: 5000,
    })),
  };
}
// A well-bracketed near ladder (confident) for whichever month is listed.
const NEAR = ladderEvent([
  [3.5, 0.095], [3.3, 0.285], [3.1, 0.505], [2.9, 0.695], [2.7, 0.885], [2.5, 0.955],
]);

/** Fresh caches.default backed by a Map, keyed by request URL. */
function freshCaches() {
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(key) { const r = store.get(key.url); return r ? r.clone() : undefined; },
      async put(key, resp) { store.set(key.url, resp.clone()); },
    },
  };
  return store;
}

/**
 * Install a fetch mock. `gammaMode`:
 *   'ok'   — the first listed month returns NEAR, the rest 404
 *   'fail' — every gamma request throws (Polymarket unreachable)
 * Returns a counter of upstream calls so a cache HIT can be proven.
 */
function installFetch({ gammaMode = 'ok', ornn = true } = {}) {
  const calls = { ornn: 0, gamma: 0 };
  let firstGammaServed = false;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('data.ornn.com')) {
      calls.ornn += 1;
      if (!ornn) throw new Error('ornn down');
      const body = u.includes('/daily-index/all') ? ORNN_LATEST : ORNN_HISTORY;
      return new Response(JSON.stringify(body), { status: 200 });
    }
    if (u.includes('gamma-api.polymarket.com')) {
      calls.gamma += 1;
      if (gammaMode === 'fail') throw new Error('gamma down');
      if (!firstGammaServed) { firstGammaServed = true; return new Response(JSON.stringify(NEAR), { status: 200 }); }
      return new Response('null', { status: 404 });
    }
    throw new Error('unexpected fetch: ' + u);
  };
  return calls;
}

function ctx(gpu, env = {}) {
  const pending = [];
  return {
    request: new Request(`https://x.pages.dev/api/gpu-forward-curve?gpu=${gpu}`),
    env,
    waitUntil: (p) => pending.push(p),
    _settle: () => Promise.allSettled(pending),
  };
}
const LICENSED = { ORNN_LICENSE_OK: '1' };

test('gated by default: Ornn is never fetched, spot is null, forward still ships', async () => {
  freshCaches();
  const calls = installFetch({ gammaMode: 'ok' });
  const c = ctx('H100'); // no ORNN_LICENSE_OK → gated
  const res = await onRequestGet(c);
  await c._settle();
  const j = await res.json();
  assert.equal(calls.ornn, 0, 'must NOT fetch or cache Ornn without a licence');
  assert.equal(j.ornnGated, true);
  assert.equal(j.spot, null);
  assert.deepEqual(j.history, []);
  assert.deepEqual(j.sources, ['Polymarket']);
  assert.ok(j.notice && /licensing/i.test(j.notice));
  assert.ok(j.forward.some(f => f.median != null), 'Polymarket-implied forward still renders');
  assert.ok(!j.warnings.some(w => /Ornn/.test(w)), 'gating is not a failure, so not warned');
});

test('licensed (ORNN_LICENSE_OK set): spot + history + forward, edge MISS', async () => {
  freshCaches();
  const calls = installFetch({ gammaMode: 'ok' });
  const c = ctx('H100', LICENSED);
  const res = await onRequestGet(c);
  await c._settle();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Edge-Cache'), 'MISS');
  const j = await res.json();
  assert.equal(j.gpu, 'H100');
  assert.equal(j.ornnGated, false);
  assert.deepEqual(j.spot, { date: '2026-11-29', value: 3.2, source: 'Ornn OCPI' });
  assert.equal(j.history.length, 2);
  assert.ok(j.forward.length >= 1 && j.forward.some(f => f.median != null));
  assert.deepEqual(j.sources, ['Ornn Data — OCPI', 'Polymarket']);
  assert.ok(calls.ornn >= 1 && calls.gamma >= 1);
});

test('a second identical call is served from the edge without re-fetching', async () => {
  freshCaches();
  const first = installFetch({ gammaMode: 'ok' });
  const c1 = ctx('H100', LICENSED); const r1 = await onRequestGet(c1); await c1._settle(); await r1.text();
  const upstreamAfterFirst = first.ornn + first.gamma;
  const c2 = ctx('H100', LICENSED); const r2 = await onRequestGet(c2); await c2._settle();
  assert.equal(r2.headers.get('X-Edge-Cache'), 'HIT');
  assert.equal(first.ornn + first.gamma, upstreamAfterFirst, 'no upstream calls on an edge HIT');
});

test('when Polymarket is unreachable, the last-good copy is served stale, never fabricated', async () => {
  const store = freshCaches();
  // 1) one healthy call populates the last-good stash (gated default is fine —
  //    the forward comes from Polymarket)
  installFetch({ gammaMode: 'ok' });
  const cA = ctx('H100'); const rA = await onRequestGet(cA); await cA._settle(); await rA.text();
  // 2) a fresh edge (drop only the response entry, keep last-good) + gamma failing
  for (const key of [...store.keys()]) if (!key.includes('last-good')) store.delete(key);
  installFetch({ gammaMode: 'fail' });
  const cB = ctx('H100'); const rB = await onRequestGet(cB); await cB._settle();
  const j = await rB.json();
  assert.equal(j.stale, true);
  assert.ok(j.forward.some(f => f.median != null), 'last-good forward is real, previously-fetched numbers');
  assert.ok(j.warnings.some(w => /last-good/.test(w)));
  assert.match(rB.headers.get('Cache-Control'), /no-store/);
});

test('unknown gpu is a 400', async () => {
  freshCaches();
  installFetch();
  const res = await onRequestGet(ctx('RTX5090'));
  assert.equal(res.status, 400);
  const j = await res.json();
  assert.deepEqual(j.allowed, ['H100', 'H200', 'B200', 'B300']);
});
