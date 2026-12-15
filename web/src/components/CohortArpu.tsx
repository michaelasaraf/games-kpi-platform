import { useMemo, useState } from 'react';
import type { ArpuData, PayerRow, PayersData } from '../api';
import { sourceLabel } from '../api';
import { fmt } from '../format';
import { Chart, type Series } from './Chart';

type Metric = 'total' | 'ads' | 'iap';
type Mode = 'cum' | 'daily';

const METRICS: { id: Metric; label: string }[] = [
  { id: 'total', label: 'Total' },
  { id: 'ads', label: 'Ads' },
  { id: 'iap', label: 'IAP' },
];

/** Table columns: every day when showing each day's ARPU (to see on which days players pay), fewer when cumulative. */
const CUM_DAYS = [0, 1, 2, 3, 4, 5, 6, 7, 10, 14, 21, 30];

const ARPU_NOTE =
  'Revenue per installer of each install day, by day since install (D0 = install day). Cumulative shows how ARPU grows and where the curve flattens; ' +
  'Per day shows on which days the cohort earned, so IAP spikes stand out. Revenue is per player (the game’s ad and purchase events, IAP after store fee), ' +
  'so it can be a little below the AdMob and store totals. Empty cells: the day has not ended yet. The average row weights cohorts by installs and, ' +
  'for each day, only counts cohorts that have reached it; its cumulative value adds up those daily averages. Click a row to chart that install day.';

const PAYERS_NOTE =
  'Only the players who bought, from the install days in range. A payer is a player with a purchase event that day ' +
  '(more than 5 in a day is treated as a tester). IAP is net of the store fee. Games whose purchase events carry no price show purchases with $0.';

function Segmented<T extends string>({ value, options, onChange, label }: {
  value: T; options: { id: T; label: string }[]; onChange: (v: T) => void; label: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.id} type="button" aria-pressed={value === o.id} onClick={() => onChange(o.id)}>{o.label}</button>
      ))}
    </div>
  );
}

/** Sequential blue ramp relative to the table's largest value: one hue, light to dark. */
function heat(v: number | null, max: number) {
  if (v == null || max <= 0 || v <= 0) return undefined;
  const idx = Math.min(6, Math.max(1, Math.ceil(Math.sqrt(v / max) * 6)));
  return { background: `var(--seq-${idx})`, color: idx >= 4 ? '#ffffff' : 'var(--text-primary)' };
}

const pick = (ads: (number | null)[], iap: (number | null)[], m: Metric) =>
  ads.map((a, d) => (a == null ? null : m === 'ads' ? a : m === 'iap' ? iap[d] ?? 0 : a + (iap[d] ?? 0)));

function cumulate(values: (number | null)[]) {
  let s = 0;
  return values.map((v) => (v == null ? null : (s += v)));
}

/** Index of the last element matching `f`, or -1 (Array.prototype.findLastIndex is ES2023). */
function lastIndex<T>(a: T[], f: (v: T) => boolean) {
  for (let i = a.length - 1; i >= 0; i--) if (f(a[i]!)) return i;
  return -1;
}

const usdCell = (v: number | null) => (v == null ? '' : fmt.usd(v, v !== 0 && Math.abs(v) < 0.01 ? 4 : 3));

export function CohortArpu({ data }: { data: ArpuData }) {
  const [metric, setMetric] = useState<Metric>('total');
  const [mode, setMode] = useState<Mode>('cum');
  const [selected, setSelected] = useState<string>('avg');

  const cols = mode === 'cum' ? CUM_DAYS : data.days;
  const rows = useMemo(() => data.cohorts.map((c) => {
    const daily = pick(c.ads, c.iap, metric);
    return { date: c.install_date, installs: c.installs, values: mode === 'cum' ? cumulate(daily) : daily };
  }), [data, metric, mode]);
  const avg = useMemo(() => {
    const a = data.average;
    if (mode === 'daily') return pick(a.ads, a.iap, metric);
    return pick(a.ads_cum, a.iap_cum, metric);
  }, [data, metric, mode]);
  const max = useMemo(() => Math.max(0, ...rows.flatMap((r) => cols.map((d) => r.values[d] ?? 0))), [rows, cols]);

  const chart = useMemo(() => {
    const c = data.cohorts.find((x) => x.install_date === selected);
    const ads = c ? c.ads : mode === 'cum' ? data.average.ads_cum : data.average.ads;
    const iap = c ? c.iap : mode === 'cum' ? data.average.iap_cum : data.average.iap;
    const shape = (v: (number | null)[]) => (c && mode === 'cum' ? cumulate(v) : v);
    // Cut the chart at the last day the selection has reached, so it does not trail off into empty days.
    const last = Math.max(0, lastIndex(ads, (v) => v != null));
    const x = data.days.slice(0, last + 1).map((d) => `D${d}`);
    const cut = (v: (number | null)[]) => shape(v).slice(0, last + 1);
    const series: Series[] = mode === 'cum'
      ? [
          { name: 'Total', values: cut(pick(ads, iap, 'total')), color: '--series-1' },
          { name: 'Ads', values: cut(ads), color: '--series-3' },
          { name: 'IAP', values: cut(pick(ads, iap, 'iap')), color: '--series-2' },
        ]
      : [
          { name: 'Ads', values: cut(ads), color: '--series-3', kind: 'bar' },
          { name: 'IAP', values: cut(pick(ads, iap, 'iap')), color: '--series-2', kind: 'bar' },
        ];
    return { x, series, installs: c ? c.installs : null };
  }, [data, selected, mode]);

  if (data.cohorts.length === 0) return null;
  return (
    <div className="card section">
      <h2>ARPU by install date</h2>
      <p className="sub">{ARPU_NOTE}</p>
      <div className="filters" style={{ marginBottom: 12 }}>
        <Segmented label="ARPU mode" value={mode} onChange={setMode} options={[{ id: 'cum', label: 'Cumulative' }, { id: 'daily', label: 'Per day' }]} />
        <select className="control" aria-label="Install day" value={selected} onChange={(e) => setSelected(e.target.value)}>
          <option value="avg">All install days (average)</option>
          {data.cohorts.map((c) => <option key={c.install_date} value={c.install_date}>{c.install_date} ({fmt.int(c.installs)} installs)</option>)}
        </select>
      </div>
      <Chart
        x={chart.x}
        series={chart.series}
        format={(v) => (v == null ? '–' : fmt.usd(v, 3))}
        height={280}
      />
      <div className="filters" style={{ margin: '16px 0 8px' }}>
        <Segmented label="Revenue" value={metric} onChange={setMetric} options={METRICS} />
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Install day</th><th>Installs</th>
              {cols.map((d) => <th key={d}>D{d}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr
                key={r.date}
                onClick={() => setSelected(r.date === selected ? 'avg' : r.date)}
                style={{ cursor: 'pointer', fontWeight: r.date === selected ? 600 : undefined }}
              >
                <td>{r.date}</td>
                <td>{fmt.int(r.installs)}</td>
                {cols.map((d) => {
                  const v = r.values[d] ?? null;
                  return <td key={d} className={v == null ? 'empty' : 'heat'} style={heat(v, max)}>{usdCell(v)}</td>;
                })}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="total">
              <td>Average</td>
              <td>{fmt.int(data.average.installs[0] ?? 0)}</td>
              {cols.map((d) => (
                <td key={d} title={`${data.average.cohorts[d] ?? 0} install days, ${fmt.int(data.average.installs[d] ?? 0)} installs`}>
                  {usdCell(avg[d] ?? null)}
                </td>
              ))}
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

const bucketLabel = ([from, to]: [number, number | null]) => (to == null ? `D${from}+` : from === to ? `D${from}` : `D${from}–${to}`);

/** Columns of the per-payer table: each day of the first two weeks, then the rest together. */
const PAYER_DAYS = 15;

function PayerCell({ cell }: { cell: { purchases: number; iap_usd: number } | null }) {
  if (!cell) return <td className="empty" />;
  const label = cell.iap_usd > 0 ? fmt.usd(cell.iap_usd, 2) : `${cell.purchases} buy${cell.purchases === 1 ? '' : 's'}`;
  return (
    <td className="heat" style={{ background: 'var(--seq-2)' }} title={`${cell.purchases} purchase${cell.purchases === 1 ? '' : 's'}`}>
      {label}{cell.purchases > 1 && cell.iap_usd > 0 ? ` ×${cell.purchases}` : ''}
    </td>
  );
}

function payerCells(p: PayerRow) {
  const cells: ({ purchases: number; iap_usd: number } | null)[] = Array.from({ length: PAYER_DAYS + 1 }, () => null);
  for (const d of p.days) {
    const i = Math.min(d.day, PAYER_DAYS);
    const c = cells[i] ?? { purchases: 0, iap_usd: 0 };
    c.purchases += d.purchases;
    c.iap_usd += d.iap_usd;
    cells[i] = c;
  }
  return cells;
}

export function Payers({ data }: { data: PayersData }) {
  const t = data.total;
  const chart = useMemo(() => {
    const last = Math.max(7, lastIndex(data.by_day, (b) => b.first_purchases + b.repeat_purchases > 0));
    const days = data.by_day.slice(0, last + 1);
    const x = [...days.map((b) => `D${b.day}`), ...(data.later.first_purchases + data.later.repeat_purchases > 0 ? [`D${data.by_day.length}+`] : [])];
    const withLater = (v: number[], l: number) => (x.length > days.length ? [...v, l] : v);
    const purchases: Series[] = [
      { name: 'First purchase', values: withLater(days.map((b) => b.first_purchases), data.later.first_purchases), color: '--series-2', kind: 'bar' },
      { name: 'Repeat purchase', values: withLater(days.map((b) => b.repeat_purchases), data.later.repeat_purchases), color: '--series-4', kind: 'bar' },
    ];
    const arppu: Series[] = [{ name: 'IAP per payer (cumulative)', values: days.map((b) => b.arppu_cum), color: '--series-2' }];
    return { x, purchases, arppuX: days.map((b) => `D${b.day}`), arppu };
  }, [data]);

  if (t.payers === 0) {
    return (
      <div className="card section">
        <h2>Payers by install date</h2>
        <p className="empty-state">No payers among the installs in this range.</p>
      </div>
    );
  }
  return (
    <div className="card section">
      <h2>Payers by install date</h2>
      <p className="sub">{PAYERS_NOTE}</p>
      <p>
        <strong>{fmt.int(t.payers)}</strong> payers of {fmt.int(t.installs)} installs ({fmt.pct(t.conversion, 2)}),{' '}
        {fmt.int(t.repeat_payers)} bought on more than one day. {fmt.int(t.purchases)} purchases, {fmt.usd(t.iap_usd, 2)} IAP,{' '}
        {fmt.usd(t.arppu, 2)} per payer.
      </p>
      <div className="grid two section">
        <div>
          <h3 className="sub">When payers buy (purchases by day since install)</h3>
          <Chart x={chart.x} series={chart.purchases} format={(v) => fmt.int(v)} height={240} />
        </div>
        <div>
          <h3 className="sub">IAP per payer, cumulative by day since install</h3>
          <Chart x={chart.arppuX} series={chart.arppu} format={(v) => fmt.usd(v, 2)} height={240} />
        </div>
      </div>

      <div className="table-wrap section">
        <table>
          <thead>
            <tr>
              <th>Install day</th><th>Installs</th><th>Payers</th><th>Conversion</th><th>Purchases</th><th>IAP</th><th>IAP per payer</th>
              {data.buckets.map((b) => <th key={b[0]} title="Payers whose first purchase was on this day since install">1st buy {bucketLabel(b)}</th>)}
            </tr>
          </thead>
          <tbody>
            {data.cohorts.map((c) => (
              <tr key={c.install_date}>
                <td>{c.install_date}</td>
                <td>{fmt.int(c.installs)}</td>
                <td title={c.payers == null ? 'Install day filled from GA4: no player-level data' : undefined}>{fmt.int(c.payers)}</td>
                <td>{fmt.pct(c.conversion, 2)}</td>
                <td>{fmt.int(c.purchases)}</td>
                <td>{fmt.usd(c.iap_usd, 2)}</td>
                <td>{fmt.usd(c.arppu, 2)}</td>
                {c.first_purchase.map((v, i) => <td key={i} className={v ? 'heat' : 'empty'} style={v ? { background: 'var(--seq-2)' } : undefined}>{v ? fmt.int(v) : ''}</td>)}
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="total">
              <td>Total</td><td>{fmt.int(t.installs)}</td><td>{fmt.int(t.payers)}</td><td>{fmt.pct(t.conversion, 2)}</td>
              <td>{fmt.int(t.purchases)}</td><td>{fmt.usd(t.iap_usd, 2)}</td><td>{fmt.usd(t.arppu, 2)}</td>
              {t.first_purchase.map((v, i) => <td key={i}>{v ? fmt.int(v) : ''}</td>)}
            </tr>
          </tfoot>
        </table>
      </div>

      <h3 className="sub section">Each payer: what they spent on each day since install</h3>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Player</th><th>Install day</th><th>Platform</th><th>Country</th><th>Source</th>
              <th>1st buy</th><th>Purchases</th><th>IAP</th>
              {Array.from({ length: PAYER_DAYS }, (_, d) => <th key={d}>D{d}</th>)}
              <th>D{PAYER_DAYS}+</th>
            </tr>
          </thead>
          <tbody>
            {data.players.map((p) => (
              <tr key={p.player_id}>
                <td title={p.player_id} className="muted">{p.player_id.slice(0, 8)}</td>
                <td>{p.install_date}</td>
                <td>{p.platform}</td>
                <td>{p.country}</td>
                <td>{sourceLabel(p.ua_source)}</td>
                <td>D{p.first_day}</td>
                <td>{fmt.int(p.purchases)}</td>
                <td>{fmt.usd(p.iap_usd, 2)}</td>
                {payerCells(p).map((c, i) => <PayerCell key={i} cell={c} />)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {t.payers > data.players.length && <p className="sub">Showing the newest {data.players.length} of {fmt.int(t.payers)} payers.</p>}
    </div>
  );
}
