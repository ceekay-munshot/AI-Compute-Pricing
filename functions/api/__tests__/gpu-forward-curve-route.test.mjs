/**
 * The /api/gpu-forward-curve handler: fetching, assembly, edge caching and the
 * fail-soft last-good path. fetch and caches.default are mocked so these run
 * with no network and no KV. What they pin down:
 *   - a healthy response carries spot + history + forward and is edge-cacheable;
 *   - a second identical call is served from the edge (X-Edge-Cache HIT) without
 *     re-fetching upstream;
 *   - when Polymarket fails, the last-good copy is served with stale:true,
 *     its original asOf and no-store, never a fabricated curve;
 *   - months come from the GPU's Polymarket series listing, so a month listed
 *     beyond 2028 shows up with no code change; the per-slug probe is only a
 *     fallback;
 *   - a fresh-but-incomplete answer is flagged partial, not passed off as stale;
 *   - an unknown gpu is a 400.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { onRequestGet } from '../gpu-forward-curve.js';
import { forwardSlug, monthId } from '../_forward-curve.js';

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

/** {year, month} `k` months after the current UTC month (k may be negative). */
function monthFromNow(k) {
  const d = new Date();
  const t = d.getUTCFullYear() * 12 + d.getUTCMonth() + k;
  return { year: Math.floor(t / 12), month: (t % 12) + 1 };
}
const THIS_MONTH = monthFromNow(0);
const NEXT_MONTH = monthFromNow(1);
const LAST_MONTH = monthFromNow(-1);
const FAR_MONTH = monthFromNow(60); // five years out — well past any fixed end
const slugOf = (ym) => forwardSlug('h100', ym.year, ym.month);
const withSlug = (ym, ev = NEAR) => ({ ...ev, slug: slugOf(ym), closed: false });

/**
 * Install a fetch mock. `gammaMode`:
 *   'ok'          — the series listing returns this month + a month five years
 *                   out + last month (must be dropped) + a foreign slug
 *   'series-fail' — the series listing throws; per-slug: this month is NEAR,
 *                   the rest 404
 *   'flaky'       — the series listing throws once, then answers like 'ok'
 *   'partial'     — the series listing throws; per-slug: this month is NEAR,
 *                   next month throws, the rest 404
 *   'fail'        — every gamma request throws (Polymarket unreachable)
 * Returns a counter of upstream calls so a cache HIT can be proven.
 */
function installFetch({ gammaMode = 'ok', ornn = true } = {}) {
  const calls = { ornn: 0, gamma: 0, series: 0, slug: 0 };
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
      if (u.includes('/events?')) {
        calls.series += 1;
        assert.match(u, /series_slug=h100-average-rental-price/);
        assert.match(u, /closed=false/);
        const seriesDown = gammaMode === 'series-fail' || gammaMode === 'partial' ||
          (gammaMode === 'flaky' && calls.series === 1);
        if (seriesDown) throw new Error('series listing down');
        return new Response(JSON.stringify([
          withSlug(FAR_MONTH),
          withSlug(THIS_MONTH),
          withSlug(LAST_MONTH),                                   // ended: dropped
          { ...NEAR, slug: 'h100-something-else-entirely', closed: false }, // foreign: dropped
        ]), { status: 200 });
      }
      calls.slug += 1;
      if (u.endsWith('/events/slug/' + slugOf(THIS_MONTH))) {
        return new Response(JSON.stringify(withSlug(THIS_MONTH)), { status: 200 });
      }
      if (gammaMode === 'partial' && u.endsWith('/events/slug/' + slugOf(NEXT_MONTH))) {
        throw new Error('one month unreadable');
      }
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
  const cA = ctx('H100'); const rA = await onRequestGet(cA); await cA._settle();
  const good = await rA.json();
  // 2) a fresh edge (drop only the response entry, keep last-good) + gamma failing
  for (const key of [...store.keys()]) if (!key.includes('last-good')) store.delete(key);
  installFetch({ gammaMode: 'fail' });
  const cB = ctx('H100'); const rB = await onRequestGet(cB); await cB._settle();
  const j = await rB.json();
  assert.equal(j.stale, true);
  assert.equal(j.partial, undefined, 'a last-good copy is stale, not partial');
  assert.ok(j.forward.some(f => f.median != null), 'last-good forward is real, previously-fetched numbers');
  assert.ok(j.warnings.some(w => /last-good/.test(w)));
  assert.equal(j.asOf, good.asOf, 'asOf keeps the time the numbers were fetched, so the page can say how old they are');
  assert.ok(j.checkedAt >= good.asOf, 'checkedAt is the failed attempt');
  assert.ok(!j.warnings.some(w => /Ornn/.test(w)), 'gated Ornn is not reported as a failure');
  assert.match(rB.headers.get('Cache-Control'), /no-store/);
});

test('months come from the series listing: no fixed end date, past and foreign slugs dropped', async () => {
  freshCaches();
  const calls = installFetch({ gammaMode: 'ok' });
  const c = ctx('H100');
  const res = await onRequestGet(c); await c._settle();
  const j = await res.json();
  assert.equal(calls.series, 1, 'one listing request per GPU');
  assert.equal(calls.slug, 0, 'no per-slug probing when the listing works');
  assert.equal(j.discovery, 'series');
  assert.deepEqual(j.forward.map(f => f.month),
    [monthId(THIS_MONTH.year, THIS_MONTH.month), monthId(FAR_MONTH.year, FAR_MONTH.month)],
    'sorted oldest-first; a month five years out is kept; last month and a foreign slug are not');
  assert.equal(j.stale, undefined);
  assert.equal(j.partial, undefined);
  assert.match(res.headers.get('Cache-Control'), /s-maxage/, 'a healthy answer is edge-cacheable');
});

test('one failed listing request is retried, not reported as degraded', async () => {
  freshCaches();
  const calls = installFetch({ gammaMode: 'flaky' });
  const c = ctx('H100');
  const res = await onRequestGet(c); await c._settle();
  const j = await res.json();
  assert.equal(calls.series, 2);
  assert.equal(j.discovery, 'series');
  assert.equal(j.stale, undefined);
  assert.equal(j.partial, undefined);
});

test('when the series listing is down, per-slug probing still builds the curve', async () => {
  freshCaches();
  const calls = installFetch({ gammaMode: 'series-fail' });
  const c = ctx('H100');
  const res = await onRequestGet(c); await c._settle();
  const j = await res.json();
  assert.equal(j.discovery, 'slug');
  assert.ok(calls.slug >= 1 && calls.slug <= 36, 'the fallback stays inside the subrequest budget');
  assert.deepEqual(j.forward.map(f => f.month), [monthId(THIS_MONTH.year, THIS_MONTH.month)]);
  assert.equal(j.stale, undefined);
  assert.equal(j.partial, undefined);
});

test('a fresh answer missing some months, with no last-good copy, is partial — not "last-good"', async () => {
  freshCaches();
  installFetch({ gammaMode: 'partial' });
  const c = ctx('H100');
  const res = await onRequestGet(c); await c._settle();
  const j = await res.json();
  assert.equal(j.partial, true);
  assert.equal(j.stale, undefined, 'nothing here came from a last-good copy');
  assert.ok(j.forward.some(f => f.median != null), 'the months that did load are shown');
  assert.ok(j.warnings.some(w => /could not be fetched/.test(w)));
  assert.match(res.headers.get('Cache-Control'), /no-store/);
});

test('unknown gpu is a 400', async () => {
  freshCaches();
  installFetch();
  const res = await onRequestGet(ctx('RTX5090'));
  assert.equal(res.status, 400);
  const j = await res.json();
  assert.deepEqual(j.allowed, ['H100', 'H200', 'B200', 'B300']);
});
