import { describe, expect, it } from 'vitest';
import {
  installDateRoas,
  cohortArpu,
  payerTable,
  placeTables,
  addDays,
  adTree,
  blendedDay,
  cohortTable,
  daysBetween,
  div,
  engagementAndMoney,
  integrationChecklist,
  levelFunnel,
  toTotals,
  type CohortRow,
} from '../src/metrics.js';

describe('dates', () => {
  it('adds days across month ends', () => {
    expect(addDays('2026-10-30', 3)).toBe('2026-11-02');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
  it('counts days between', () => {
    expect(daysBetween('2026-11-01', '2026-11-08')).toBe(7);
  });
});

describe('div', () => {
  it('returns null instead of dividing by zero', () => {
    expect(div(5, 0)).toBeNull();
    expect(div(null, 2)).toBeNull();
    expect(div(6, 3)).toBe(2);
  });
});

describe('engagementAndMoney', () => {
  const totals = toTotals(
    {
      dau: 1000, new_players: 200, sessions: 3500, playtime_sec: 1_200_000,
      ad_impressions: 8000, rewarded_impressions: 2000, rewarded_viewers: 300,
      ad_revenue_usd: 80, rewarded_revenue_usd: 40, payers: 20, iap_revenue_net_usd: 120,
      level_completes: 700, level_fails: 300, store_viewers: 100, store_viewer_payers: 10,
    },
    10,
  );
  const m = engagementAndMoney(totals);

  it('computes per-DAU figures from player-days', () => {
    expect(m.avg_dau).toBe(100);
    expect(m.sessions_per_dau).toBe(3.5);
    expect(m.playtime_min_per_dau).toBe(20);
  });
  it('splits ARPDAU into ads and IAP', () => {
    expect(m.arpdau).toBeCloseTo(0.2);
    expect(m.ad_arpdau).toBeCloseTo(0.08);
    expect(m.iap_arpdau).toBeCloseTo(0.12);
  });
  it('computes eCPM, opt-in, conversion and ARPPU', () => {
    expect(m.ecpm).toBe(10);
    expect(m.rewarded_ecpm).toBe(20);
    expect(m.rewarded_opt_in).toBe(0.3);
    expect(m.payer_conversion).toBe(0.02);
    expect(m.arppu).toBe(6);
    expect(m.store_conversion).toBe(0.1);
    expect(m.level_win_rate).toBe(0.7);
  });
  it('returns null ratios when there is no data', () => {
    const empty = engagementAndMoney(toTotals({}, 7));
    expect(empty.arpdau).toBeNull();
    expect(empty.ecpm).toBeNull();
    expect(empty.avg_dau).toBe(0);
  });
});

// Two cohorts: 100 installs on Nov 1 and 50 on Nov 5. Last complete day is Nov 8.
const rows: CohortRow[] = [
  { install_date: '2026-11-01', day_n: 0, active_players: 100, ad_revenue_usd: 5, iap_revenue_net_usd: 0 },
  { install_date: '2026-11-01', day_n: 1, active_players: 40, ad_revenue_usd: 2, iap_revenue_net_usd: 3 },
  { install_date: '2026-11-01', day_n: 7, active_players: 15, ad_revenue_usd: 1, iap_revenue_net_usd: 0 },
  { install_date: '2026-11-05', day_n: 0, active_players: 50, ad_revenue_usd: 1, iap_revenue_net_usd: 0 },
  { install_date: '2026-11-05', day_n: 1, active_players: 25, ad_revenue_usd: 1, iap_revenue_net_usd: 0 },
];
const LAST = '2026-11-08';

describe('cohorts', () => {
  it('blends Dn retention only over cohorts that reached day n', () => {
    const d1 = blendedDay(rows, LAST, 1);
    expect(d1.cohorts).toBe(2);
    expect(d1.players).toBe(150);
    expect(d1.retention).toBeCloseTo(65 / 150);

    const d7 = blendedDay(rows, LAST, 7);
    expect(d7.cohorts).toBe(1); // Nov 5 + 7 = Nov 12, not reached yet
    expect(d7.retention).toBe(0.15);
  });

  it('computes cumulative LTV per installer', () => {
    expect(blendedDay(rows, LAST, 7).ltv).toBeCloseTo(11 / 100);
    expect(blendedDay(rows, LAST, 1).ltv).toBeCloseTo((10 + 2) / 150);
  });

  it('builds the cohort triangle with nulls for days not reached', () => {
    const table = cohortTable(rows, LAST, 7);
    expect(table.map((c) => c.install_date)).toEqual(['2026-11-05', '2026-11-01']);
    const nov5 = table[0]!;
    expect(nov5.size).toBe(50);
    expect(nov5.retention.slice(0, 5)).toEqual([1, 0.5, 0, 0, null]);
    const nov1 = table[1]!;
    expect(nov1.retention[7]).toBe(0.15);
    expect(nov1.retention[3]).toBe(0); // no row means nobody came back that day
    expect(nov1.ltv[7]).toBeCloseTo(0.11);
  });

  it('returns null retention when no cohort is old enough', () => {
    expect(blendedDay(rows, LAST, 30).retention).toBeNull();
  });
});

describe('levelFunnel', () => {
  it('computes difficulty and reach per level', () => {
    const out = levelFunnel([
      { level_number: 2, level_name: 'l2', starts: 120, completes: 60, fails: 60, players_started: 80, players_completed: 60, complete_duration_sec: 3000, completes_with_duration: 60, boosters_used: 12, churned_players: 8 },
      { level_number: 1, level_name: 'l1', starts: 110, completes: 100, fails: 10, players_started: 100, players_completed: 100, complete_duration_sec: 2000, completes_with_duration: 100, boosters_used: 0, churned_players: 0 },
    ]);
    expect(out.map((l) => l.level_number)).toEqual([1, 2]);
    expect(out[1]).toMatchObject({ win_rate: 0.5, attempts_per_completion: 2, avg_completion_sec: 50, reached_share: 0.8, churn_share: 0.1 });
  });
});

describe('integrationChecklist', () => {
  const base = { events_24h: 1, last_seen_at: '2026-11-03T10:00:00Z', missing_level_number: 0, ad_impressions_not_counted: 0, missing_currency_name: 0 };
  it('marks groups ok, missing or warning', () => {
    const list = integrationChecklist([
      { ...base, event_name: 'first_open', events_7d: 5, sources: ['firebase'] },
      { ...base, event_name: 'session_start', events_7d: 9, sources: ['firebase'] },
      { ...base, event_name: 'user_engagement', events_7d: 9, sources: ['firebase'] },
      { ...base, event_name: 'level_start', events_7d: 9, sources: ['unity-0.1.0'] },
      { ...base, event_name: 'level_end', events_7d: 7, sources: ['unity-0.1.0'], missing_level_number: 2 },
    ]);
    const byGroup = Object.fromEntries(list.map((i) => [i.group, i]));
    expect(byGroup.wrapper!.status).toBe('ok');
    expect(byGroup.lifecycle!.status).toBe('ok');
    expect(byGroup.progression!.status).toBe('warning');
    expect(byGroup.progression!.problems[0]).toContain('without level_number');
    expect(byGroup.ads!.status).toBe('missing');
    expect(byGroup.ads!.missing_events).toEqual(['ad_impression']);
  });
  it('accepts either purchase source for IAP', () => {
    const list = integrationChecklist([
      { ...base, event_name: 'store_view', events_7d: 3, sources: ['flutter-0.1.0'] },
      { ...base, event_name: 'in_app_purchase', events_7d: 1, sources: ['firebase'] },
    ]);
    expect(list.find((i) => i.group === 'iap')!.status).toBe('ok');
  });
  it('flags a game with no wrapper events', () => {
    const list = integrationChecklist([{ ...base, event_name: 'first_open', events_7d: 5, sources: ['firebase'] }]);
    expect(list.find((i) => i.group === 'wrapper')!.status).toBe('missing');
  });
});

describe('adTree', () => {
  const spend = (ad: string, adset: string, usd: number, d7 = usd) => ({
    campaign_id: 'c1', campaign_name: 'Launch', adset_id: adset, adset_name: `Set ${adset}`, ad_id: ad, ad_name: `Ad ${ad}`,
    spend_usd: usd, spend_d7_usd: d7, impressions: 1000, clicks: 10, paid_installs: 50, network_purchases: 1, network_purchase_value_usd: 5,
  });
  const cohort = (ad: string, adset: string, installs: number, d7Rev: number) => ({
    campaign_id: 'c1', adset_id: adset, ad_id: ad, installs, installs_d1: installs, returned_d1: installs / 2,
    installs_d7: installs, returned_d7: installs / 10, revenue_d7_usd: d7Rev, revenue_usd: d7Rev * 2,
  });

  it('nests ads under ad sets and campaigns with spend and our own cohorts', () => {
    const tree = adTree([spend('a1', 's1', 100), spend('a2', 's1', 50), spend('a3', 's2', 30)],
      [cohort('a1', 's1', 400, 80), cohort('a2', 's1', 100, 10), cohort('a4', 's2', 20, 1)],
      [{ ad_id: 'a1', status: 'ACTIVE', thumbnail_url: 'https://x/t.png', title: 'Hi' }]);
    expect(tree).toHaveLength(1);
    const c = tree[0]!;
    expect(c.name).toBe('Launch');
    expect(c.spend_usd).toBe(180);
    expect(c.installs).toBe(520);
    expect(c.children.map((s) => s.id)).toEqual(['s1', 's2']);
    const a1 = c.children[0]!.children[0]!;
    expect(a1.id).toBe('a1');
    expect(a1.cpi).toBeCloseTo(0.25);
    expect(a1.meta_cpi).toBeCloseTo(2);
    expect(a1.d1).toBeCloseTo(0.5);
    expect(a1.roas_d7).toBeCloseTo(0.8);
    expect(a1.meta_roas).toBeCloseTo(0.05);
    expect(a1.reliable).toBe(true);
    expect(a1.thumbnail_url).toBe('https://x/t.png');
    expect(c.children[0]!.children[1]!.reliable).toBe(false);
    // An ad with installs but no spend in the range is kept, without ROAS.
    const a4 = c.children[1]!.children.find((a) => a.id === 'a4')!;
    expect(a4.spend_usd).toBe(0);
    expect(a4.roas_d7).toBeNull();
    expect(a4.name).toBe('Ad a4');
  });

  it('gives no ROAS or retention without our own installs', () => {
    const [c] = adTree([spend('a1', 's1', 100)], []);
    expect(c!.roas_d7).toBeNull();
    expect(c!.d1).toBeNull();
    expect(c!.cpi).toBeNull();
    expect(c!.meta_cpi).toBeCloseTo(2);
  });
});

describe('installDateRoas', () => {
  const cohort = (install_date: string, installs: number, revs: number[], total: number) => ({
    install_date, installs, rev_d0: revs[0]!, rev_d3: revs[1]!, rev_d7: revs[2]!, rev_d14: revs[3]!, rev_d30: revs[4]!, revenue_usd: total,
  });

  it('divides each install day\'s cohort revenue by that day\'s spend, hiding days not yet lived', () => {
    const out = installDateRoas(
      [
        { day: '2026-12-01', spend_usd: 100, paid_installs: 40 },
        { day: '2026-12-08', spend_usd: 50, paid_installs: 20 },
        { day: '2026-12-09', spend_usd: 0, paid_installs: 0 },
      ],
      [cohort('2026-12-01', 50, [10, 30, 50, 60, 70], 70), cohort('2026-12-08', 25, [5, 15, 15, 15, 15], 15)],
      '2026-12-11',
    );
    expect(out.days).toEqual([0, 3, 7, 14, 30]);
    // Newest first; no-spend days left out.
    expect(out.rows.map((r) => r.date)).toEqual(['2026-12-08', '2026-12-01']);
    const [dec8, dec1] = out.rows;
    // Dec 8 has lived days 0..2 (Dec 11 is not over): D0 shown, D3 not.
    expect(dec8!.roas).toEqual([0.1, null, null, null, null]);
    // Dec 1 has lived days 0..9: D0, D3, D7.
    expect(dec1!.roas).toEqual([0.1, 0.3, 0.5, null, null]);
    expect(dec1!.blended_cpi).toBe(2);
    expect(dec1!.cpi).toBe(2.5);
    expect(dec1!.roas_to_date).toBe(0.7);
    // Totals use only the days old enough for each column.
    expect(out.total.roas).toEqual([15 / 150, 30 / 100, 50 / 100, null, null]);
    expect(out.total.spend_usd).toBe(150);
    expect(out.total.roas_to_date).toBeCloseTo(85 / 150);
  });

  it('shows 0% for a spend day whose installs earned nothing', () => {
    const out = installDateRoas([{ day: '2026-12-01', spend_usd: 10, paid_installs: 5 }], [], '2026-12-11');
    expect(out.rows[0]!.roas.slice(0, 3)).toEqual([0, 0, 0]);
    expect(out.rows[0]!.installs).toBe(0);
    expect(out.rows[0]!.blended_cpi).toBeNull();
  });
});

describe('cohortArpu', () => {
  const row = (install_date: string, day_n: number, active_players: number, ad: number, iap: number) =>
    ({ install_date, day_n, active_players, ad_revenue_usd: ad, iap_revenue_usd: iap });
  const rows = [
    row('2026-12-08', 0, 100, 10, 0), row('2026-12-08', 1, 40, 4, 20), row('2026-12-08', 2, 30, 3, 0),
    row('2026-12-10', 0, 50, 5, 5), row('2026-12-10', 1, 20, 2, 0),
  ];
  const r = cohortArpu(rows, '2026-12-11', 3);

  it('gives revenue per installer on each day, empty once the day has not ended', () => {
    expect(r.cohorts.map((c) => c.install_date)).toEqual(['2026-12-10', '2026-12-08']);
    const old = r.cohorts[1]!;
    expect(old.ads).toEqual([0.1, 0.04, 0.03, 0]);
    expect(old.iap).toEqual([0, 0.2, 0, 0]);
    expect(old.iap_usd).toBe(20);
    expect(r.cohorts[0]!.ads).toEqual([0.1, 0.04, null, null]);
  });

  it('averages only cohorts that reached the day, weighted by installs, and never falls when cumulative', () => {
    expect(r.average.installs).toEqual([150, 150, 100, 100]);
    expect(r.average.ads[1]).toBeCloseTo(6 / 150);
    expect(r.average.iap_cum[1]).toBeCloseTo(25 / 150);
    // Day 2: only the 12-08 cohort reached it; the cumulative average adds daily averages.
    expect(r.average.ads[2]).toBeCloseTo(3 / 100);
    expect(r.average.ads_cum[2]).toBeCloseTo(15 / 150 + 6 / 150 + 3 / 100);
    expect(r.average.ads_cum[3]).toBe(r.average.ads_cum[2]);
  });
});

describe('payerTable', () => {
  const pd = (player_id: string, install_date: string, day_n: number, iap: number, purchases = 1) =>
    ({ player_id, install_date, platform: 'android', country: 'India', ua_source: 'meta', day_n, purchases, iap_revenue_net_usd: iap });
  const cohorts = [
    { install_date: '2026-12-10', installs: 50, ads: [], iap: [], iap_usd: 0 },
    { install_date: '2026-12-08', installs: 100, ads: [], iap: [], iap_usd: 30 },
    { install_date: '2026-12-07', installs: 80, ads: [], iap: [], iap_usd: 12 },
  ];
  const t = payerTable([pd('a', '2026-12-08', 0, 5), pd('a', '2026-12-08', 3, 10, 2), pd('b', '2026-12-08', 5, 15), pd('c', '2026-12-08', 40, 1)], cohorts, 30);

  it('counts first and repeat purchases by day since install', () => {
    expect(t.by_day[0]).toMatchObject({ first_purchases: 1, repeat_purchases: 0, iap_usd: 5 });
    expect(t.by_day[3]).toMatchObject({ first_purchases: 0, repeat_purchases: 2, iap_usd: 10 });
    expect(t.by_day[5]!.first_purchases).toBe(1);
    expect(t.later).toEqual({ first_purchases: 1, repeat_purchases: 0, iap_usd: 1 });
    expect(t.by_day[30]!.arppu_cum).toBeCloseTo(30 / 3);
  });

  it('summarises each install day, with payers unknown where only GA4 revenue exists', () => {
    const [d10, d08, d07] = t.cohorts;
    expect(d10).toMatchObject({ payers: 0, conversion: 0, iap_usd: 0 });
    expect(d08).toMatchObject({ payers: 3, purchases: 5, iap_usd: 31, conversion: 0.03 });
    expect(d08!.first_purchase).toEqual([1, 0, 0, 0, 1, 0, 0, 1]);
    expect(d07).toMatchObject({ payers: null, conversion: null, iap_usd: 12 });
    expect(t.total).toMatchObject({ installs: 150, payers: 3, repeat_payers: 1 });
  });

  it('lists each payer with their purchase days', () => {
    expect(t.players.at(-1)).toMatchObject({ player_id: 'c', first_day: 40, iap_usd: 1 });
    expect(t.players.find((p) => p.player_id === 'a')!.days).toEqual([
      { day: 0, purchases: 1, iap_usd: 5 }, { day: 3, purchases: 2, iap_usd: 10 },
    ]);
  });
});

describe('placeTables', () => {
  const places = [{ place_index: 1, label: 'Depth 1 Ch1' }, { place_index: 0, label: 'Opening' }, { place_index: 2, label: 'Depth 1 Ch2' }];
  const player = (reached: number, last: number, play: number, eligible: boolean, churned: boolean, afterAd = false) => ({
    reached_place: reached, last_place: last, play_sec: play, churn_eligible: eligible, churned, left_after_ad: afterAd, data_as_of: '2026-12-22T18:00:00Z',
  });
  const players = [
    player(0, 0, 60, true, true),
    player(1, 1, 600, true, true, true),
    player(1, 1, 1200, true, true),
    player(2, 2, 3000, true, false),
    player(2, 1, 1800, false, false), // installed < 48 h ago: not in churn
  ];
  const buys = [
    { place_index: 1, player_id: 'a', product_id: 'founders_pack', value_usd: 9.99 },
    { place_index: 1, player_id: 'a', product_id: 'gems', value_usd: 1.99 },
    { place_index: 1, player_id: 'b', product_id: 'founders_pack', value_usd: 9.99 },
  ];
  const t = placeTables(places, players, buys);

  it('orders places and counts players who reached each one', () => {
    expect(t.iap.map((r) => r.label)).toEqual(['Opening', 'Depth 1 Ch1', 'Depth 1 Ch2']);
    expect(t.iap.map((r) => r.reached)).toEqual([5, 4, 2]);
  });
  it('sums sales per place with the main products first', () => {
    const ch1 = t.iap[1]!;
    expect(ch1.sales).toBe(3);
    expect(ch1.buyers).toBe(2);
    expect(ch1.revenue_usd).toBeCloseTo(21.97);
    expect(ch1.products[0]).toEqual({ product_id: 'founders_pack', sales: 2, usd: 19.98 });
    expect(t.iap_total.sales).toBe(3);
  });
  it('counts churn only for players installed 48 h before the data', () => {
    expect(t.churn_players).toBe(4);
    expect(t.churn.map((r) => r.reached)).toEqual([4, 3, 1]);
    expect(t.churn.map((r) => r.left)).toEqual([1, 2, 0]);
    expect(t.churn[1]!.left_share).toBeCloseTo(2 / 3);
    expect(t.churn[1]!.median_play_sec).toBe(900);
    expect(t.churn[1]!.left_after_ad).toBe(1);
    expect(t.churn[2]!.median_play_sec).toBeNull();
    expect(t.data_as_of).toBe('2026-12-22T18:00:00Z');
  });
});
