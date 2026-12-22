import { beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { accessSchema } from '../src/config.js';
import { DemoWarehouse } from '../src/demo.js';
import { KpiService } from '../src/queries.js';

// Runs every endpoint's real SQL against the demo data in DuckDB.
describe('API on demo data', () => {
  let app: ReturnType<typeof buildApp>;
  const get = async (url: string) => {
    const res = await app.inject({ url, headers: { authorization: 'Bearer demo' } });
    expect(res.statusCode, url).toBe(200);
    return res.json();
  };

  beforeAll(async () => {
    app = buildApp({
      kpis: new KpiService(await DemoWarehouse.create()),
      authenticate: async () => ({ email: 'demo@example.com' }),
      access: accessSchema.parse({ admins: ['demo@example.com'] }),
      publicConfig: { googleClientId: null, devAuth: true },
    });
  }, 120_000);

  it('answers every per-game endpoint, with and without filters', async () => {
    for (const name of ['summary', 'daily', 'retention', 'arpu', 'levels', 'places', 'tutorial', 'economy', 'sources', 'platforms', 'integration', 'ua']) {
      await get(`/api/games/demo_puzzle/${name}`);
      await get(`/api/games/demo_puzzle/${name}?platform=android&source=meta`);
      await get(`/api/games/demo_puzzle/${name}?country=Germany`);
    }
    await get('/api/portfolio?source=organic');
    await get('/api/profit?platform=android&country=Germany');
    await get('/api/compare?platform=android&source=meta&country=Germany');
  });

  it('splits installs by UA source and the filter narrows to one', async () => {
    const sources: { ua_source: string; installs: number; install_share: number; d1: { retention: number } }[] =
      await get('/api/games/demo_puzzle/sources');
    expect(sources.map((s) => s.ua_source).sort()).toEqual(['google_ads', 'meta', 'organic']);
    expect(sources.reduce((sum, s) => sum + s.install_share, 0)).toBeCloseTo(1);
    const all = await get('/api/games/demo_puzzle/summary');
    const meta = await get('/api/games/demo_puzzle/summary?source=meta');
    const metaRow = sources.find((s) => s.ua_source === 'meta')!;
    expect(meta.installs).toBe(metaRow.installs);
    expect(meta.installs).toBeLessThan(all.installs);
    expect(meta.retention.d1.retention).toBeCloseTo(metaRow.d1.retention);
    expect(await get('/api/ua-sources')).toEqual(['google_ads', 'meta', 'organic']);
  });

  it('narrows every tab to one country and lists countries by players', async () => {
    expect(await get('/api/countries')).toEqual(['United States', 'Brazil', 'Germany', 'India']);
    const all = await get('/api/games/demo_puzzle/summary');
    const de = await get('/api/games/demo_puzzle/summary?country=Germany');
    expect(de.installs).toBeGreaterThan(0);
    expect(de.installs).toBeLessThan(all.installs * 0.3);
    const levels = await get('/api/games/demo_puzzle/levels?country=Germany');
    const allLevels = await get('/api/games/demo_puzzle/levels');
    expect(levels.levels[0].starts).toBeLessThan(allLevels.levels[0].starts * 0.3);
    const none = await get('/api/games/demo_puzzle/summary?country=Peru');
    expect(none.installs).toBe(0);
  });

  it('shows IAP and churn by place only for games with places', async () => {
    const p = await get('/api/games/demo_puzzle/places');
    expect(p.iap[0].label).toBe('Opening');
    expect(p.iap[0].reached).toBe(p.players);
    expect(p.iap_total.sales).toBeGreaterThan(0);
    expect(p.churn.reduce((t: number, r: { left: number }) => t + r.left, 0)).toBeGreaterThan(0);
    const ios = await get('/api/games/demo_puzzle/places?platform=ios');
    expect(ios.players).toBeLessThan(p.players);
    const other = await get('/api/games/demo_tycoon/places');
    expect(other.iap).toEqual([]);
  });

  it('puts income next to UA spend, per game and in total', async () => {
    const profit = await get('/api/profit');
    expect(profit.games.length).toBeGreaterThan(0);
    const sum = (k: string) => profit.games.reduce((t: number, g: Record<string, number>) => t + g[k]!, 0);
    for (const k of ['ad_revenue_usd', 'iap_revenue_net_usd', 'income_usd', 'spend_usd']) expect(profit.total[k]).toBeCloseTo(sum(k));
    // Every day together adds up to the total too, newest day first.
    const daySum = (k: string) => profit.daily.reduce((t: number, d: Record<string, number>) => t + d[k]!, 0);
    for (const k of ['income_usd', 'spend_usd', 'profit_usd']) expect(daySum(k)).toBeCloseTo(profit.total[k]);
    expect(profit.daily[0].date > profit.daily.at(-1).date).toBe(true);
    const g = profit.games[0];
    expect(g.spend_usd).toBeGreaterThan(0);
    expect(g.income_usd).toBeCloseTo(g.ad_revenue_usd + g.iap_revenue_net_usd);
    expect(g.profit_usd).toBeCloseTo(g.income_usd - g.spend_usd);
    expect(g.roas).toBeCloseTo(g.income_usd / g.spend_usd);

    const ua = await get(`/api/games/${g.game_id}/ua`);
    expect(ua.total.spend_usd).toBeCloseTo(g.spend_usd);
    expect(ua.total.income_usd).toBeCloseTo(g.income_usd);
    expect(ua.campaigns.reduce((t: number, c: { spend_usd: number }) => t + c.spend_usd, 0)).toBeCloseTo(g.spend_usd);
    expect(ua.daily.reduce((t: number, d: { spend_usd: number }) => t + d.spend_usd, 0)).toBeCloseTo(g.spend_usd);
    expect(ua.total.cpi).toBeGreaterThan(0);
    // The UA source filter does not apply: store revenue has no UA source.
    const filtered = await get(`/api/games/${g.game_id}/ua?source=organic`);
    expect(filtered.total.spend_usd).toBeCloseTo(g.spend_usd);
    const de = await get(`/api/games/${g.game_id}/ua?country=Germany`);
    expect(de.countries.map((c: { country: string }) => c.country)).toEqual(['Germany']);
 

    // ROAS by install date: only spend days, newest first, spend adds up, D0 <= D7 where both shown.
    const ir = ua.install_roas;
    expect(ir.days).toEqual([0, 3, 7, 14, 30]);
    expect(ir.rows.reduce((t: number, r: { spend_usd: number }) => t + r.spend_usd, 0)).toBeCloseTo(g.spend_usd);
    expect(ir.rows[0].date > ir.rows.at(-1).date).toBe(true);
    const old = ir.rows.at(-1);
    expect(old.roas[2]).toBeGreaterThanOrEqual(old.roas[0]);
    expect(ir.rows[0].roas[4]).toBeNull();
    expect(ir.total.roas[0]).toBeGreaterThan(0);

    // Campaign > ad set > ad tree: spend adds up at every level, and ads carry our own cohort numbers.
    type N = { level: string; spend_usd: number; installs: number; d1: number | null; d7: number | null; roas_d7: number | null; reliable: boolean; children: N[] };
    const tree: N[] = ua.ads;
    expect(tree.reduce((t, c) => t + c.spend_usd, 0)).toBeCloseTo(g.spend_usd);
    for (const c of tree) {
      expect(c.level).toBe('campaign');
      expect(c.children.reduce((t, a) => t + a.spend_usd, 0)).toBeCloseTo(c.spend_usd);
      for (const a of c.children) expect(a.children.reduce((t, x) => t + x.installs, 0)).toBe(a.installs);
    }
    const ad = tree[0]!.children[0]!.children[0]!;
    expect(ad.level).toBe('ad');
    expect(ad.installs).toBeGreaterThan(0);
    expect(ad.d1).toBeGreaterThan(0);
    expect(ad.d7).toBeGreaterThan(0);
    expect(ad.roas_d7).toBeGreaterThan(0);
    expect(tree[0]!.spend_usd).toBeGreaterThanOrEqual(tree.at(-1)!.spend_usd);
  });

  it('returns ARPU curves by install date and the payers of those cohorts', async () => {
    const r = await get('/api/games/demo_puzzle/arpu');
    expect(r.days).toHaveLength(31);
    expect(r.cohorts.length).toBeGreaterThan(3);
    expect(r.cohorts[0].installs).toBeGreaterThan(0);
    expect(r.average.ads_cum[3]).toBeGreaterThan(r.average.ads_cum[0]);
    expect(r.payers.total.payers).toBeGreaterThan(0);
    expect(r.payers.players[0].days.length).toBeGreaterThan(0);
    const meta = await get('/api/games/demo_puzzle/arpu?source=meta');
    expect(meta.payers.total.payers).toBeLessThan(r.payers.total.payers);
    expect(meta.payers.players.every((p: { ua_source: string }) => p.ua_source === 'meta')).toBe(true);
  });
});
