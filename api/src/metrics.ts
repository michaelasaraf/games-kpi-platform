// Pure KPI math. Everything here is unit tested; the SQL only sums and counts.

export function div(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null;
  return a / b;
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

const n = (v: unknown): number => (typeof v === 'number' ? v : v == null ? 0 : Number(v));

/** Additive totals from kpi_daily, summed over any filter. `dau` is player-days. */
export interface Totals {
  days: number;
  dau: number;
  new_players: number;
  sessions: number;
  playtime_sec: number;
  level_starts: number;
  level_completes: number;
  level_fails: number;
  ad_impressions: number;
  rewarded_impressions: number;
  interstitial_impressions: number;
  banner_impressions: number;
  rewarded_viewers: number;
  ad_revenue_usd: number;
  rewarded_revenue_usd: number;
  interstitial_revenue_usd: number;
  banner_revenue_usd: number;
  ad_offers_shown: number;
  ad_offers_accepted: number;
  purchases: number;
  payers: number;
  iap_revenue_gross_usd: number;
  iap_revenue_net_usd: number;
  store_viewers: number;
  store_viewer_payers: number;
  blocked_players: number;
  blocker_hits: number;
}

export const TOTAL_FIELDS = [
  'dau', 'new_players', 'sessions', 'playtime_sec', 'level_starts', 'level_completes', 'level_fails',
  'ad_impressions', 'rewarded_impressions', 'interstitial_impressions', 'banner_impressions',
  'rewarded_viewers', 'ad_revenue_usd', 'rewarded_revenue_usd', 'interstitial_revenue_usd',
  'banner_revenue_usd', 'ad_offers_shown', 'ad_offers_accepted', 'purchases', 'payers',
  'iap_revenue_gross_usd', 'iap_revenue_net_usd', 'store_viewers', 'store_viewer_payers',
  'blocked_players', 'blocker_hits',
] as const satisfies readonly (keyof Totals)[];

export function toTotals(row: Record<string, unknown>, days: number): Totals {
  const t = { days } as Totals;
  for (const f of TOTAL_FIELDS) t[f] = n(row[f]);
  return t;
}

/** Ratios a PM reads, from additive totals. Null when the denominator is zero. */
export function engagementAndMoney(t: Totals) {
  const revenue = t.ad_revenue_usd + t.iap_revenue_net_usd;
  return {
    avg_dau: div(t.dau, t.days),
    installs: t.new_players,
    sessions_per_dau: div(t.sessions, t.dau),
    playtime_min_per_dau: div(t.playtime_sec / 60, t.dau),
    revenue_usd: revenue,
    ad_revenue_usd: t.ad_revenue_usd,
    iap_revenue_net_usd: t.iap_revenue_net_usd,
    iap_revenue_gross_usd: t.iap_revenue_gross_usd,
    arpdau: div(revenue, t.dau),
    ad_arpdau: div(t.ad_revenue_usd, t.dau),
    iap_arpdau: div(t.iap_revenue_net_usd, t.dau),
    impressions_per_dau: div(t.ad_impressions, t.dau),
    rewarded_per_dau: div(t.rewarded_impressions, t.dau),
    interstitial_per_dau: div(t.interstitial_impressions, t.dau),
    banner_per_dau: div(t.banner_impressions, t.dau),
    ecpm: div(t.ad_revenue_usd * 1000, t.ad_impressions),
    rewarded_ecpm: div(t.rewarded_revenue_usd * 1000, t.rewarded_impressions),
    interstitial_ecpm: div(t.interstitial_revenue_usd * 1000, t.interstitial_impressions),
    banner_ecpm: div(t.banner_revenue_usd * 1000, t.banner_impressions),
    rewarded_opt_in: div(t.rewarded_viewers, t.dau),
    rewarded_offer_acceptance: div(t.ad_offers_accepted, t.ad_offers_shown),
    payer_conversion: div(t.payers, t.dau),
    arppu: div(t.iap_revenue_net_usd, t.payers),
    store_conversion: div(t.store_viewer_payers, t.store_viewers),
    level_win_rate: div(t.level_completes, t.level_completes + t.level_fails),
    blocked_share: div(t.blocked_players, t.dau),
  };
}

/** One row of kpi_cohort summed over platform and country: install day x day since install. */
export interface CohortRow {
  install_date: string;
  day_n: number;
  active_players: number;
  ad_revenue_usd: number;
  iap_revenue_net_usd: number;
}

export interface CohortSummary {
  install_date: string;
  size: number;
  /** retention[d] = share of the cohort active on day d; null when day d is not over yet. */
  retention: (number | null)[];
  /** ltv[d] = cumulative revenue per installer up to and including day d. */
  ltv: (number | null)[];
}

function indexCohorts(rows: CohortRow[]) {
  const byDate = new Map<string, Map<number, CohortRow>>();
  for (const r of rows) {
    const row = {
      ...r,
      day_n: n(r.day_n),
      active_players: n(r.active_players),
      ad_revenue_usd: n(r.ad_revenue_usd),
      iap_revenue_net_usd: n(r.iap_revenue_net_usd),
    };
    if (!byDate.has(row.install_date)) byDate.set(row.install_date, new Map());
    byDate.get(row.install_date)!.set(row.day_n, row);
  }
  return byDate;
}

/**
 * Cohort table. `lastCompleteDate` is the last fully processed day: day d of a cohort counts
 * only once install_date + d <= lastCompleteDate. Cohort size = players active on day 0.
 */
export function cohortTable(rows: CohortRow[], lastCompleteDate: string, maxDay = 30): CohortSummary[] {
  const byDate = indexCohorts(rows);
  const out: CohortSummary[] = [];
  for (const [installDate, days] of [...byDate.entries()].sort(([a], [b]) => (a < b ? 1 : -1))) {
    const size = days.get(0)?.active_players ?? 0;
    if (size === 0) continue;
    const reached = daysBetween(installDate, lastCompleteDate);
    const retention: (number | null)[] = [];
    const ltv: (number | null)[] = [];
    let cumulative = 0;
    for (let d = 0; d <= maxDay; d++) {
      const r = days.get(d);
      cumulative += (r?.ad_revenue_usd ?? 0) + (r?.iap_revenue_net_usd ?? 0);
      if (d > reached) {
        retention.push(null);
        ltv.push(null);
      } else {
        retention.push((r?.active_players ?? 0) / size);
        ltv.push(cumulative / size);
      }
    }
    out.push({ install_date: installDate, size, retention, ltv });
  }
  return out;
}

/**
 * Size-weighted retention and LTV on day d across all cohorts that have reached day d.
 * Returns null when no cohort has reached day d yet.
 */
export function blendedDay(rows: CohortRow[], lastCompleteDate: string, day: number) {
  const byDate = indexCohorts(rows);
  let size = 0;
  let active = 0;
  let revenue = 0;
  let cohorts = 0;
  for (const [installDate, days] of byDate) {
    const cohortSize = days.get(0)?.active_players ?? 0;
    if (cohortSize === 0 || addDays(installDate, day) > lastCompleteDate) continue;
    cohorts++;
    size += cohortSize;
    active += days.get(day)?.active_players ?? 0;
    for (let d = 0; d <= day; d++) {
      const r = days.get(d);
      revenue += (r?.ad_revenue_usd ?? 0) + (r?.iap_revenue_net_usd ?? 0);
    }
  }
  return {
    day,
    cohorts,
    players: size,
    retention: div(active, size),
    ltv: div(revenue, size),
  };
}

/** Below this many installs a retention or LTV figure is shown greyed out as unreliable. */
export const MIN_RELIABLE_COHORT = 1000;

export interface LevelRow {
  level_number: number;
  level_name: string | null;
  starts: number;
  completes: number;
  fails: number;
  players_started: number;
  players_completed: number;
  complete_duration_sec: number;
  completes_with_duration: number;
  boosters_used: number;
  churned_players?: number;
}

/** Level funnel: difficulty per level and the share of level-1 players who got that far. */
export function levelFunnel(rows: LevelRow[]) {
  const sorted = [...rows].map((r) => ({ ...r, level_number: n(r.level_number) })).sort((a, b) => a.level_number - b.level_number);
  const firstPlayers = n(sorted[0]?.players_started);
  return sorted.map((r) => ({
    level_number: r.level_number,
    level_name: r.level_name,
    starts: n(r.starts),
    completes: n(r.completes),
    fails: n(r.fails),
    players_started: n(r.players_started),
    players_completed: n(r.players_completed),
    win_rate: div(n(r.completes), n(r.completes) + n(r.fails)),
    attempts_per_completion: div(n(r.starts), n(r.completes)),
    avg_completion_sec: div(n(r.complete_duration_sec), n(r.completes_with_duration)),
    boosters_per_attempt: div(n(r.boosters_used), n(r.completes) + n(r.fails)),
    reached_share: div(n(r.players_started), firstPlayers),
    churned_players: n(r.churned_players),
    churn_share: div(n(r.churned_players), n(r.players_started)),
  }));
}

/** Event groups the integration checklist checks, and which events satisfy each. */
export const CHECKLIST: { group: string; label: string; anyOf: string[][]; ifMissing?: string }[] = [
  { group: 'lifecycle', label: 'Installs, sessions and playtime (automatic)', anyOf: [['first_open', 'session_start', 'user_engagement']] },
  { group: 'tutorial', label: 'Tutorial funnel', anyOf: [['tutorial_begin', 'tutorial_step', 'tutorial_complete']] },
  { group: 'progression', label: 'Level start and end', anyOf: [['level_start', 'level_end']] },
  { group: 'ads', label: 'Ad impressions with revenue', anyOf: [['ad_impression']] },
  { group: 'rewarded_offers', label: 'Rewarded ad offers', anyOf: [['ad_offer_shown', 'ad_offer_accepted']] },
  { group: 'iap', label: 'Store views and purchases', anyOf: [['store_view', 'iap_purchase'], ['store_view', 'in_app_purchase']] },
  { group: 'economy', label: 'Currency earned and spent', anyOf: [['earn_virtual_currency', 'spend_virtual_currency']] },
  { group: 'blockers', label: 'Blockers (out of lives, coins)', anyOf: [['blocker_hit']] },
  {
    group: 'attribution',
    label: 'UA source (Play referrer or attribution SDK)',
    anyOf: [['install_attribution']],
    ifMissing: 'No install_attribution yet: players are split by Firebase\'s install source only, which cannot see Meta. Check the game runs the current wrapper on Android, and forwards Tenjin attribution where the game has Tenjin.',
  },
];

export interface HealthRow {
  event_name: string;
  /** kpi_sdk values seen ('firebase' for Firebase's own events). */
  sources?: string[];
  events_7d: number;
  events_24h: number;
  last_seen_at: string | null;
  missing_level_number: number;
  ad_impressions_not_counted: number;
  missing_currency_name: number;
}

export function integrationChecklist(rows: HealthRow[]) {
  const seen = new Map(rows.map((r) => [r.event_name, r]));
  const wrapperRows = rows.filter((r) => (r.sources ?? []).some((s) => s !== 'firebase'));
  const wrapper = {
    group: 'wrapper',
    label: 'Games KPI wrapper sending events',
    status: wrapperRows.length ? 'ok' : 'missing',
    missing_events: [] as string[],
    problems: wrapperRows.length ? [] : ['No event from the Unity or Flutter wrapper yet: check that Kpi.init() runs after Firebase starts.'],
    events_7d: wrapperRows.reduce((s, r) => s + n(r.events_7d), 0),
    last_seen_at: wrapperRows.map((r) => r.last_seen_at).filter(Boolean).sort().at(-1) ?? null,
  };
  return [wrapper, ...CHECKLIST.map((item) => {
    const satisfied = item.anyOf.find((set) => set.every((e) => n(seen.get(e)?.events_7d) > 0));
    const relevant = [...new Set(item.anyOf.flat())];
    const problems: string[] = [];
    for (const e of relevant) {
      const r = seen.get(e);
      if (!r) continue;
      if (n(r.missing_level_number) > 0) problems.push(`${r.missing_level_number} ${e} events without level_number`);
      if (n(r.ad_impressions_not_counted) > 0) problems.push(`${r.ad_impressions_not_counted} ad_impression events without format or revenue (check ad_revenue_source)`);
      if (n(r.missing_currency_name) > 0) problems.push(`${r.missing_currency_name} ${e} events without virtual_currency_name`);
    }
    const missing = satisfied ? [] : (item.anyOf[0] ?? []).filter((e) => !(n(seen.get(e)?.events_7d) > 0));
    if (!satisfied && item.ifMissing) problems.push(item.ifMissing);
    return {
      group: item.group,
      label: item.label,
      // An item with an ifMissing note is optional: it warns instead of failing.
      status: !satisfied ? (item.ifMissing ? 'warning' : 'missing') : problems.length ? 'warning' : 'ok',
      missing_events: missing,
      problems,
      events_7d: relevant.reduce((s, e) => s + n(seen.get(e)?.events_7d), 0),
      last_seen_at: relevant.map((e) => seen.get(e)?.last_seen_at ?? null).filter(Boolean).sort().at(-1) ?? null,
    };
  })];
}

/** Income and UA spend for one slice (a game, a day, a campaign, a country). */
export interface PnlInput {
  ad_revenue_usd: number;
  iap_revenue_net_usd: number;
  spend_usd: number;
  /** Every new player (organic and paid) in the slice. */
  installs: number;
  /** Installs the ad networks report for their own campaigns. */
  paid_installs: number;
}

/**
 * Income minus UA spend over the same days. ROAS here is same-period (blended): all income in the
 * range divided by spend in the range, since store revenue has no player to tie to a campaign.
 */
export function pnl(i: PnlInput) {
  const income = i.ad_revenue_usd + i.iap_revenue_net_usd;
  return {
    ad_revenue_usd: i.ad_revenue_usd,
    iap_revenue_net_usd: i.iap_revenue_net_usd,
    income_usd: income,
    spend_usd: i.spend_usd,
    profit_usd: income - i.spend_usd,
    roas: i.spend_usd > 0 ? income / i.spend_usd : null,
    installs: i.installs,
    paid_installs: i.paid_installs,
    cpi: i.paid_installs > 0 ? i.spend_usd / i.paid_installs : null,
    blended_cpi: i.installs > 0 && i.spend_usd > 0 ? i.spend_usd / i.installs : null,
  };
}

/** Sums PnlInput-shaped rows (numbers may arrive as strings from the warehouse). */
export function sumPnl(rows: object[]): PnlInput {
  const t: PnlInput = { ad_revenue_usd: 0, iap_revenue_net_usd: 0, spend_usd: 0, installs: 0, paid_installs: 0 };
  for (const r of rows) for (const k of Object.keys(t) as (keyof PnlInput)[]) t[k] += Number((r as Record<string, unknown>)[k] ?? 0) || 0;
  return t;
}

/** Ads with fewer of our own attributed installs than this are shown greyed out (too noisy to judge). */
export const MIN_RELIABLE_AD_INSTALLS = 300;

/** One ad's spend in the range, from kpi_ua_spend (Meta's own numbers). */
export interface AdSpendRow {
  campaign_id: string;
  campaign_name: string | null;
  adset_id: string;
  adset_name: string | null;
  ad_id: string;
  ad_name: string | null;
  spend_usd: number;
  /** Spend on days at least 7 days ago: the base of D7 ROAS. */
  spend_d7_usd: number;
  impressions: number;
  clicks: number;
  paid_installs: number;
  network_purchases: number;
  network_purchase_value_usd: number;
}

/** One ad's install cohorts in the range, from kpi_ua_ad_cohort (our own attribution). */
export interface AdCohortRow {
  campaign_id: string;
  adset_id: string;
  ad_id: string;
  installs: number;
  /** Installs at least 1 (7) days old, and how many of them came back on day 1 (7). */
  installs_d1: number;
  returned_d1: number;
  installs_d7: number;
  returned_d7: number;
  /** Revenue in days 0-7 of the installs at least 7 days old. */
  revenue_d7_usd: number;
  revenue_usd: number;
}

export interface AdInfo {
  ad_id: string;
  status: string | null;
  thumbnail_url: string | null;
  title: string | null;
}

const AD_SUMS = ['spend_usd', 'spend_d7_usd', 'impressions', 'clicks', 'paid_installs', 'network_purchases',
  'network_purchase_value_usd', 'installs', 'installs_d1', 'returned_d1', 'installs_d7', 'returned_d7',
  'revenue_d7_usd', 'revenue_usd'] as const;
type AdSums = Record<(typeof AD_SUMS)[number], number>;

export interface AdNode extends AdSums {
  level: 'campaign' | 'adset' | 'ad';
  id: string;
  name: string;
  ctr: number | null;
  /** Spend per install Meta reports, and per install our attribution gives the ad. */
  meta_cpi: number | null;
  cpi: number | null;
  d1: number | null;
  d7: number | null;
  roas_d7: number | null;
  roas: number | null;
  /** Purchase value Meta reports (Meta SDK purchases) / spend. */
  meta_roas: number | null;
  reliable: boolean;
  status?: string | null;
  thumbnail_url?: string | null;
  title?: string | null;
  children: AdNode[];
}

const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

function node(level: AdNode['level'], id: string, name: string, s: AdSums, children: AdNode[]): AdNode {
  return {
    level, id, name, ...s, children,
    ctr: ratio(s.clicks, s.impressions),
    meta_cpi: ratio(s.spend_usd, s.paid_installs),
    cpi: ratio(s.spend_usd, s.installs),
    d1: ratio(s.returned_d1, s.installs_d1),
    d7: ratio(s.returned_d7, s.installs_d7),
    roas_d7: s.installs_d7 > 0 ? ratio(s.revenue_d7_usd, s.spend_d7_usd) : null,
    roas: s.installs > 0 ? ratio(s.revenue_usd, s.spend_usd) : null,
    // No purchase value at all usually means the game sends Meta no purchase events: show nothing, not 0%.
    meta_roas: s.network_purchase_value_usd > 0 ? ratio(s.network_purchase_value_usd, s.spend_usd) : null,
    reliable: s.installs >= MIN_RELIABLE_AD_INSTALLS,
  };
}

function addSums(rows: object[]): AdSums {
  const t = Object.fromEntries(AD_SUMS.map((k) => [k, 0])) as AdSums;
  for (const r of rows) for (const k of AD_SUMS) t[k] += Number((r as Record<string, unknown>)[k] ?? 0) || 0;
  return t;
}

/**
 * Campaign > ad set > ad tree with Meta's spend next to our own installs, retention and revenue
 * per ad, biggest spend first. Ads with installs but no spend in the range are kept.
 */
export function adTree(spend: AdSpendRow[], cohorts: AdCohortRow[], info: AdInfo[] = []): AdNode[] {
  const key = (r: { campaign_id: string; adset_id: string; ad_id: string }) => `${r.campaign_id}|${r.adset_id}|${r.ad_id}`;
  type Ad = { campaign_id: string; adset_id: string; ad_id: string; names: Partial<AdSpendRow>; rows: object[] };
  const ads = new Map<string, Ad>();
  for (const r of [...spend, ...cohorts]) {
    const k = key(r);
    const a = ads.get(k) ?? { campaign_id: r.campaign_id, adset_id: r.adset_id, ad_id: r.ad_id, names: {}, rows: [] };
    a.rows.push(r);
    if ('campaign_name' in r) a.names = r;
    ads.set(k, a);
  }
  const infoById = new Map(info.map((i) => [i.ad_id, i]));
  const bySpend = (a: AdNode, b: AdNode) => b.spend_usd - a.spend_usd || b.installs - a.installs;
  const campaigns = new Map<string, Map<string, Ad[]>>();
  for (const a of ads.values()) {
    const sets = campaigns.get(a.campaign_id) ?? new Map<string, Ad[]>();
    sets.set(a.adset_id, [...(sets.get(a.adset_id) ?? []), a]);
    campaigns.set(a.campaign_id, sets);
  }
  const out: AdNode[] = [];
  for (const [campaignId, sets] of campaigns) {
    const setNodes: AdNode[] = [];
    let campaignName = '';
    for (const [adsetId, list] of sets) {
      let adsetName = '';
      const adNodes = list.map((a) => {
        campaignName ||= a.names.campaign_name ?? '';
        adsetName ||= a.names.adset_name ?? '';
        const i = infoById.get(a.ad_id);
        const n = node('ad', a.ad_id, a.ad_id ? (a.names.ad_name ?? `Ad ${a.ad_id}`) : 'Before per-ad data', addSums(a.rows), []);
        return { ...n, status: i?.status ?? null, thumbnail_url: i?.thumbnail_url ?? null, title: i?.title ?? null };
      }).sort(bySpend);
      setNodes.push(node('adset', adsetId, adsetName || `Ad set ${adsetId}`, addSums(adNodes), adNodes));
    }
    setNodes.sort(bySpend);
    out.push(node('campaign', campaignId, campaignName || `Campaign ${campaignId}`, addSums(setNodes), setNodes));
  }
  return out.sort(bySpend);
}

/** Days since install at which install-date ROAS is shown (cumulative revenue up to and including that day). */
export const COHORT_ROAS_DAYS = [0, 3, 7, 14, 30] as const;

/** One install day's cohort revenue from kpi_cohort (per-player revenue), cumulative per COHORT_ROAS_DAYS. */
export interface InstallCohortRevenueRow {
  install_date: string;
  installs: number;
  /** rev_d{n}: revenue of the day's installers in days 0..n; revenue_usd: to date. */
  [k: `rev_d${number}`]: number;
  revenue_usd: number;
}

export interface InstallDaySpendRow {
  day: string;
  spend_usd: number;
  paid_installs: number;
}

export interface InstallDateRoas {
  date: string;
  spend_usd: number;
  installs: number;
  paid_installs: number;
  /** Spend over all installs that day (organic included) and over the installs Meta reports. */
  blended_cpi: number | null;
  cpi: number | null;
  /** roas[i] for COHORT_ROAS_DAYS[i]; null until the cohort has lived through that day. */
  roas: (number | null)[];
  revenue_usd: number;
  roas_to_date: number | null;
}

/**
 * ROAS by install date: what the players who installed on a day earned in their first n days,
 * over the UA spend of that same day. Only days with spend. A day's Dn is shown once day n since
 * install is over (`today` is the first day not yet over). The total row sums, for each n, only the
 * days whose Dn is shown, so it is not pulled down by young cohorts. Newest day first.
 */
export function installDateRoas(spend: InstallDaySpendRow[], cohorts: InstallCohortRevenueRow[], today: string) {
  const byDate = new Map(cohorts.map((c) => [String(c.install_date), c]));
  const days = spend
    .map((s) => ({ ...s, day: String(s.day), spend_usd: n(s.spend_usd), paid_installs: n(s.paid_installs) }))
    .filter((s) => s.spend_usd > 0)
    .sort((a, b) => b.day.localeCompare(a.day));
  const tot = COHORT_ROAS_DAYS.map(() => ({ rev: 0, spend: 0 }));
  const all = { spend: 0, installs: 0, paid: 0, rev: 0 };
  const rows: InstallDateRoas[] = days.map((s) => {
    const c = byDate.get(s.day);
    const installs = n(c?.installs);
    const revenue = n(c?.revenue_usd);
    const roas = COHORT_ROAS_DAYS.map((d, i) => {
      if (daysBetween(s.day, today) <= d) return null;
      const rev = n(c?.[`rev_d${d}`]);
      tot[i]!.rev += rev;
      tot[i]!.spend += s.spend_usd;
      return rev / s.spend_usd;
    });
    all.spend += s.spend_usd; all.installs += installs; all.paid += s.paid_installs; all.rev += revenue;
    return {
      date: s.day, spend_usd: s.spend_usd, installs, paid_installs: s.paid_installs,
      blended_cpi: div(s.spend_usd, installs), cpi: div(s.spend_usd, s.paid_installs),
      roas, revenue_usd: revenue, roas_to_date: revenue / s.spend_usd,
    };
  });
  return {
    days: [...COHORT_ROAS_DAYS],
    rows,
    total: {
      spend_usd: all.spend, installs: all.installs, paid_installs: all.paid,
      blended_cpi: div(all.spend, all.installs), cpi: div(all.spend, all.paid),
      roas: tot.map((t) => div(t.rev, t.spend)), revenue_usd: all.rev, roas_to_date: div(all.rev, all.spend),
    },
  };
}

/** Last day since install shown on the ARPU curves. */
export const ARPU_MAX_DAY = 30;

/** kpi_cohort summed per install day and day since install, with per-player revenue. */
export interface ArpuRow {
  install_date: string;
  day_n: number;
  active_players: number;
  ad_revenue_usd: number;
  iap_revenue_usd: number;
}

export interface ArpuCohort {
  install_date: string;
  installs: number;
  /** Revenue on day d per installer (not cumulative); null once d is past the last complete day. */
  ads: (number | null)[];
  iap: (number | null)[];
  /** IAP revenue of the cohort to date, for the payer table. */
  iap_usd: number;
}

/**
 * ARPU by install date: for each install day, ad and IAP revenue per installer on each day since
 * install (0..maxDay), newest day first. The average of day d weights cohorts by installs and uses
 * only cohorts that have lived through day d; the cumulative average adds those daily averages up, so
 * it never falls when older, weaker cohorts are all that is left on later days.
 */
export function cohortArpu(rows: ArpuRow[], lastCompleteDate: string, maxDay = ARPU_MAX_DAY) {
  const byDate = new Map<string, Map<number, ArpuRow>>();
  for (const r of rows) {
    const date = String(r.install_date);
    let m = byDate.get(date);
    if (!m) byDate.set(date, (m = new Map()));
    m.set(n(r.day_n), r);
  }
  const days = Array.from({ length: maxDay + 1 }, (_, d) => d);
  const sums = days.map(() => ({ installs: 0, cohorts: 0, ads: 0, iap: 0 }));
  const cohorts: ArpuCohort[] = [];
  for (const [date, m] of [...byDate.entries()].sort(([a], [b]) => b.localeCompare(a))) {
    const installs = n(m.get(0)?.active_players);
    if (installs === 0) continue;
    const reached = daysBetween(date, lastCompleteDate);
    let iapAll = 0;
    for (const r of m.values()) iapAll += n(r.iap_revenue_usd);
    const ads: (number | null)[] = [];
    const iap: (number | null)[] = [];
    for (const d of days) {
      const a = n(m.get(d)?.ad_revenue_usd);
      const i = n(m.get(d)?.iap_revenue_usd);
      if (d > reached) {
        ads.push(null);
        iap.push(null);
        continue;
      }
      ads.push(a / installs);
      iap.push(i / installs);
      const s = sums[d]!;
      s.installs += installs; s.cohorts++; s.ads += a; s.iap += i;
    }
    cohorts.push({ install_date: date, installs, ads, iap, iap_usd: iapAll });
  }
  const ads = sums.map((s) => div(s.ads, s.installs));
  const iap = sums.map((s) => div(s.iap, s.installs));
  const running = (v: (number | null)[]) => {
    let t = 0;
    return v.map((x) => (x == null ? null : (t += x)));
  };
  return {
    days,
    last_complete_date: lastCompleteDate,
    cohorts,
    average: {
      installs: sums.map((s) => s.installs),
      cohorts: sums.map((s) => s.cohorts),
      ads,
      iap,
      ads_cum: running(ads),
      iap_cum: running(iap),
    },
  };
}

/** One payer's purchase day (kpi_payer_days). */
export interface PayerDayRow {
  install_date: string;
  platform: string;
  country: string;
  ua_source: string;
  player_id: string;
  day_n: number;
  purchases: number;
  iap_revenue_net_usd: number;
}

/** Days since install a payer's first purchase is bucketed into, as [from, to] (to null = and later). */
export const FIRST_PURCHASE_BUCKETS: [number, number | null][] = [[0, 0], [1, 1], [2, 2], [3, 3], [4, 7], [8, 14], [15, 30], [31, null]];

/** Most payers listed one by one; the rest still count in the totals. */
export const MAX_PAYERS_LISTED = 300;

const inBucket = (d: number, [from, to]: [number, number | null]) => d >= from && (to == null || d <= to);

/**
 * Payers only: when they buy and how their spend grows.
 * - by_day: across all payers, first and repeat purchases and IAP revenue on each day since install,
 *   with the cumulative IAP per payer (ARPPU) by that day.
 * - cohorts: per install day, payers, conversion, IAP per payer, and on which day the payers first bought.
 *   Install days that earned IAP but have no payer rows (filled from GA4, no player ids) get payers null.
 * - players: one row per payer with the revenue and purchases of each day they bought, newest install first.
 */
export function payerTable(rows: PayerDayRow[], cohorts: ArpuCohort[], maxDay = ARPU_MAX_DAY) {
  type Player = {
    player_id: string; install_date: string; platform: string; country: string; ua_source: string;
    first_day: number; last_day: number; purchases: number; iap_usd: number;
    days: { day: number; purchases: number; iap_usd: number }[];
  };
  const players = new Map<string, Player>();
  for (const r of rows) {
    const id = String(r.player_id);
    const day = n(r.day_n);
    let p = players.get(id);
    if (!p) {
      p = {
        player_id: id, install_date: String(r.install_date), platform: r.platform, country: r.country, ua_source: r.ua_source,
        first_day: day, last_day: day, purchases: 0, iap_usd: 0, days: [],
      };
      players.set(id, p);
    }
    p.first_day = Math.min(p.first_day, day);
    p.last_day = Math.max(p.last_day, day);
    p.purchases += n(r.purchases);
    p.iap_usd += n(r.iap_revenue_net_usd);
    p.days.push({ day, purchases: n(r.purchases), iap_usd: n(r.iap_revenue_net_usd) });
  }
  const list = [...players.values()];
  for (const p of list) p.days.sort((a, b) => a.day - b.day);

  const days = Array.from({ length: maxDay + 1 }, (_, d) => d);
  const byDay = days.map((d) => ({ day: d, first_purchases: 0, repeat_purchases: 0, iap_usd: 0, arppu_cum: null as number | null }));
  const later = { first_purchases: 0, repeat_purchases: 0, iap_usd: 0 };
  for (const p of list) {
    for (const pd of p.days) {
      const first = pd.day === p.first_day ? 1 : 0;
      const t = pd.day <= maxDay ? byDay[pd.day]! : later;
      t.first_purchases += first;
      t.repeat_purchases += pd.purchases - first;
      t.iap_usd += pd.iap_usd;
    }
  }
  let cum = 0;
  for (const b of byDay) {
    cum += b.iap_usd;
    b.arppu_cum = div(cum, list.length);
  }

  const byDate = new Map<string, Player[]>();
  for (const p of list) {
    const a = byDate.get(p.install_date) ?? [];
    a.push(p);
    byDate.set(p.install_date, a);
  }
  const cohortRows = cohorts.map((c) => {
    const ps = byDate.get(c.install_date) ?? [];
    const unknown = ps.length === 0 && c.iap_usd > 0;
    const iap = ps.reduce((s, p) => s + p.iap_usd, 0);
    return {
      install_date: c.install_date,
      installs: c.installs,
      payers: unknown ? null : ps.length,
      conversion: unknown ? null : ps.length / c.installs,
      purchases: unknown ? null : ps.reduce((s, p) => s + p.purchases, 0),
      iap_usd: unknown ? c.iap_usd : iap,
      arppu: unknown ? null : div(iap, ps.length),
      first_purchase: FIRST_PURCHASE_BUCKETS.map((b) => (unknown ? null : ps.filter((p) => inBucket(p.first_day, b)).length)),
    };
  });
  const known = cohortRows.filter((c) => c.payers != null);
  const installs = known.reduce((s, c) => s + c.installs, 0);
  const totalIap = list.reduce((s, p) => s + p.iap_usd, 0);
  return {
    buckets: FIRST_PURCHASE_BUCKETS,
    by_day: byDay,
    later,
    cohorts: cohortRows,
    total: {
      installs,
      payers: list.length,
      conversion: div(list.length, installs),
      purchases: list.reduce((s, p) => s + p.purchases, 0),
      iap_usd: totalIap,
      arppu: div(totalIap, list.length),
      repeat_payers: list.filter((p) => p.days.length > 1).length,
      first_purchase: FIRST_PURCHASE_BUCKETS.map((b) => list.filter((p) => inBucket(p.first_day, b)).length),
    },
    players: list
      .sort((a, b) => b.install_date.localeCompare(a.install_date) || b.iap_usd - a.iap_usd || a.first_day - b.first_day)
      .slice(0, MAX_PAYERS_LISTED),
  };
}

export interface PlaceRow {
  place_index: number;
  label: string;
}
export interface PlacePlayerRow {
  reached_place: number;
  last_place: number;
  play_sec: number | null;
  churn_eligible: boolean;
  churned: boolean;
  left_after_ad: boolean;
  data_as_of?: string | null;
}
export interface PlacePurchaseRow {
  place_index: number;
  player_id: string;
  product_id: string | null;
  value_usd: number | null;
}

/** Products listed per place in the IAP table; the rest are counted in "other". */
export const PLACE_TOP_PRODUCTS = 3;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/**
 * IAP and churn by place (depth, chapter...) for games with progress_places: one row per place.
 * Players count as having reached every place up to their highest one. Churn counts only players
 * installed more than 48 h before the data's latest event (churn_eligible).
 */
export function placeTables(places: PlaceRow[], players: PlacePlayerRow[], purchases: PlacePurchaseRow[]) {
  const truthy = (v: unknown) => v === true || v === 'true' || v === 1;
  const ordered = [...places].map((p) => ({ place_index: n(p.place_index), label: String(p.label) })).sort((a, b) => a.place_index - b.place_index);
  const iap = ordered.map((p) => {
    const reached = players.filter((x) => n(x.reached_place) >= p.place_index).length;
    const buys = purchases.filter((b) => n(b.place_index) === p.place_index);
    const byProduct = new Map<string, { sales: number; usd: number }>();
    for (const b of buys) {
      const key = b.product_id ?? 'unknown';
      const e = byProduct.get(key) ?? { sales: 0, usd: 0 };
      e.sales += 1;
      e.usd += n(b.value_usd);
      byProduct.set(key, e);
    }
    const products = [...byProduct.entries()]
      .map(([product_id, e]) => ({ product_id, ...e }))
      .sort((a, b) => b.sales - a.sales || b.usd - a.usd || a.product_id.localeCompare(b.product_id));
    const buyers = new Set(buys.map((b) => String(b.player_id))).size;
    const usd = buys.reduce((s, b) => s + n(b.value_usd), 0);
    return {
      ...p,
      reached,
      sales: buys.length,
      buyers,
      revenue_usd: usd,
      buyers_share: div(buyers, reached),
      products: products.slice(0, PLACE_TOP_PRODUCTS),
      other_products_sales: products.slice(PLACE_TOP_PRODUCTS).reduce((s, x) => s + x.sales, 0),
    };
  });
  const eligible = players.filter((x) => truthy(x.churn_eligible));
  const churn = ordered.map((p) => {
    const reached = eligible.filter((x) => n(x.reached_place) >= p.place_index).length;
    const left = eligible.filter((x) => truthy(x.churned) && n(x.last_place) === p.place_index);
    return {
      ...p,
      reached,
      left: left.length,
      left_share: div(left.length, reached),
      median_play_sec: median(left.map((x) => n(x.play_sec))),
      left_after_ad: left.filter((x) => truthy(x.left_after_ad)).length,
      left_after_ad_share: div(left.filter((x) => truthy(x.left_after_ad)).length, left.length),
    };
  });
  const asOf = players.map((x) => x.data_as_of).filter((v): v is string => !!v).sort().at(-1) ?? null;
  return {
    data_as_of: asOf,
    players: players.length,
    churn_players: eligible.length,
    iap,
    iap_total: { sales: purchases.length, revenue_usd: purchases.reduce((s, b) => s + n(b.value_usd), 0) },
    churn,
  };
}
