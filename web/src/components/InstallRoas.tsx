import type { InstallRoas as InstallRoasData, InstallRoasRow } from '../api';
import { fmt } from '../format';
import { Roas } from './Pnl';

const NOTE =
  'Each row is one install day: what the players who installed that day earned in their first days (D0 = install day, D7 = days 0 to 7), divided by that day’s UA spend. ' +
  'A cell stays empty until the cohort has lived through that day. Installs are all of the day’s new players, organic included, so the ROAS is fair where paid UA brings most installs. ' +
  'Revenue is per player (the game’s ad revenue and purchase events), so it can be a little below the AdMob and store totals. The total row uses only the days old enough for each column.';

function Cells({ r }: { r: Omit<InstallRoasRow, 'date'> }) {
  return (
    <>
      <td className="neg">{fmt.usd(r.spend_usd, 0)}</td>
      <td>{fmt.int(r.installs)}</td>
      <td>{fmt.usd(r.blended_cpi, 2)}</td>
      <td>{fmt.usd(r.cpi, 2)}</td>
      {r.roas.map((v, i) => <td key={i}><Roas v={v} /></td>)}
      <td className="pos">{fmt.usd(r.revenue_usd, 0)}</td>
      <td><Roas v={r.roas_to_date} /></td>
    </>
  );
}

/** ROAS per install-date cohort, newest day first, with a total row. */
export function InstallRoas({ data }: { data: InstallRoasData | undefined }) {
  if (!data || data.rows.length === 0) return null;
  return (
    <div className="card section">
      <h2>ROAS by install date</h2>
      <p className="sub">{NOTE}</p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Install day</th><th>UA spend</th><th>Installs</th><th>CPI (all)</th><th>CPI (Meta)</th>
              {data.days.map((d) => <th key={d}>ROAS D{d}</th>)}
              <th>Revenue to date</th><th>ROAS to date</th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((r) => <tr key={r.date}><td>{r.date}</td><Cells r={r} /></tr>)}
          </tbody>
          <tfoot>
            <tr className="total"><td>Total</td><Cells r={data.total} /></tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}
