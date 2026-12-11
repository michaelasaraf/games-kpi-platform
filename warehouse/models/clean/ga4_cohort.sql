{#-
  Install cohorts from the game's GA4 property (scripts/load_history.py, src_ga4_cohort) for the
  install days before its BigQuery export holds full days (export_coverage.complete_from), in
  kpi_cohort's shape. GA4 has no player id, so the UA source is 'unknown' and payers and playtime
  are not known (0). Revenue: GA4's ad revenue and purchase revenue less the store fee.
-#}
{%- set ga4_games = [] %}
{%- for g in games() %}
  {%- set m = modules.re.match('^analytics_(\\d+)$', g.get('analytics_dataset', '') or '') %}
  {%- set prop = g.get('ga4_property_id') or (m.group(1) if m else none) %}
  {%- if prop %}{% do ga4_games.append({'game_id': g.game_id, 'property_id': prop | string, 'store_fee': g.get('store_fee', 0.15)}) %}{% endif %}
{%- endfor %}

with ga4_games as (
  {%- for g in ga4_games %}
  select '{{ g.game_id }}' as game_id, '{{ g.property_id }}' as property_id, {{ g.store_fee }} as store_fee
  {% if not loop.last %}union all{% endif %}
  {%- else %}
  select cast(null as string) as game_id, cast(null as string) as property_id, 0.0 as store_fee from unnest([1]) where false
  {%- endfor %}
)

select
  g.game_id,
  s.install_date,
  coalesce(nullif(s.platform, ''), 'unknown') as platform,
  coalesce(s.country, 'unknown') as country,
  'unknown' as ua_source,
  s.day_n,
  sum(s.active_users) as active_players,
  0.0 as ad_revenue_usd,
  0.0 as iap_revenue_net_usd,
  sum(coalesce(s.ad_revenue_usd, 0)) as player_ad_revenue_usd,
  sum(coalesce(s.purchase_revenue_usd, 0)) * (1 - any_value(g.store_fee)) as player_iap_revenue_net_usd,
  0 as payers,
  0 as playtime_sec,
  sum(s.cohort_users) as cohort_size
from {{ source('store', 'src_ga4_cohort') }} as s
join ga4_games as g on g.property_id = s.property_id
join {{ ref('export_coverage') }} as e on e.game_id = g.game_id
where s.install_date < e.complete_from
  and s.install_date >= {{ start_date_expr() }}
group by 1, 2, 3, 4, 5, 6
