import type { PlacesData } from '../api';
import { fmt } from '../format';

/** Games with progress_places in dbt_project.yml (Lost Treasure's depths and chapters). */
const hasPlaces = (p: PlacesData) => p.iap.length > 0;

const asOf = (p: PlacesData) =>
  p.data_as_of ? new Date(p.data_as_of).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : 'the latest data';

/** Where players buy: one row per depth and chapter, the place of their last level_start before the buy. */
export function PlaceIap({ data }: { data: PlacesData }) {
  if (!hasPlaces(data)) return null;
  return (
    <div className="card section">
      <h2>IAP by depth and chapter</h2>
      <p className="sub">
        Installers in range. The place is the chapter of the player's last level start before the purchase. A purchase counts only
        when the store's own in_app_purchase event confirms it within 3 minutes, which leaves out restores after a reinstall and
        TestFlight buys. Test devices are left out. {fmt.int(data.iap_total.sales)} purchases, {fmt.usd(data.iap_total.revenue_usd, 2)} gross.
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Place</th><th>Players reached</th><th>Sales</th><th>Buyers</th><th>Buyers / reached</th><th>Revenue (gross)</th><th>Main products</th></tr>
          </thead>
          <tbody>
            {data.iap.map((r) => (
              <tr key={r.place_index}>
                <td>{r.label}</td>
                <td>{fmt.int(r.reached)}</td>
                <td>{fmt.int(r.sales)}</td>
                <td>{fmt.int(r.buyers)}</td>
                <td>{fmt.pct(r.buyers_share, 1)}</td>
                <td>{r.sales ? fmt.usd(r.revenue_usd, 2) : '–'}</td>
                <td>
                  {r.products.map((p) => `${p.product_id} ×${p.sales}`).join(', ')}
                  {r.other_products_sales > 0 && `, other ×${r.other_products_sales}`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Where players leave: the chapter they played last, for players gone 48 h. */
export function PlaceChurn({ data }: { data: PlacesData }) {
  if (!hasPlaces(data)) return null;
  return (
    <div className="card section">
      <h2>Churn by depth and chapter</h2>
      <p className="sub">
        Installers in range who installed more than 48 h before {asOf(data)} ({fmt.int(data.churn_players)} players). Left = no
        event in those last 48 h; the row is the chapter of their last level start (Opening = none yet). Play time sums
        engagement_time_msec. "Right after an ad" = the last event came within 90 s of an interstitial. Test devices are left out.
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr><th>Last place played</th><th>Reached</th><th>Left here</th><th>% of reached</th><th>Median total play</th><th>Left right after an ad</th></tr>
          </thead>
          <tbody>
            {data.churn.map((r) => (
              <tr key={r.place_index}>
                <td>{r.label}</td>
                <td>{fmt.int(r.reached)}</td>
                <td>{fmt.int(r.left)}</td>
                <td>{fmt.pct(r.left_share, 0)}</td>
                <td>{r.median_play_sec == null ? '–' : fmt.min(r.median_play_sec / 60)}</td>
                <td>{r.left ? `${fmt.int(r.left_after_ad)} (${fmt.pct(r.left_after_ad_share, 0)})` : '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
