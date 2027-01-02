{#-
  Store revenue per game, day, platform, country, type (iap | ad), ad format, ad source and product,
  from Google Play's and the App Store's sales reports and AdMob's mediation report
  and Unity LevelPlay's reporting API (scripts/load_revenue.py). Only games whose config says iap_source: play_reports or
  ad_revenue_source: admob_api are included, matched by package_name (and extra_package_names,
  e.g. the game's iOS App Store id). App Store rows match a game when its package_name or one of
  its extra_package_names is the app's App Store id or its iOS bundle id.

  Play days are in the game's timezone. App Store days are Apple's report days (Pacific Time);
  gross is the customer price with tax and net is Apple's developer proceeds, both in USD. AdMob days are in the AdMob account's time zone (the API
  reports whole days only).
  LevelPlay rows belong to the game that lists their app key in levelplay_app_keys (days are UTC);
  they add to AdMob's: a platform that moved to LevelPlay stops appearing in AdMob's report as its
  players update, so the two never cover the same ad.
  These are account totals with no player id: kpi_daily adds them with ua_source 'unattributed'.
-#}
{%- set gs = games() %}
{%- set play_games = [] %}
{%- set admob_games = [] %}
{%- set levelplay_keys = [] %}
{%- for g in gs %}
  {%- if g.get('iap_source') == 'play_reports' %}{% do play_games.append(g) %}{% endif %}
  {%- if g.get('ad_revenue_source') == 'admob_api' %}{% do admob_games.append(g) %}{% endif %}
  {%- for k in g.get('levelplay_app_keys', []) %}{% do levelplay_keys.append((g.game_id, k)) %}{% endfor %}
{%- endfor %}

with play_games as (
  {%- for g in play_games %}
  {%- set outer = loop %}
  {%- for p in [g.package_name] + g.get("extra_package_names", []) %}
  select '{{ g.game_id }}' as game_id, '{{ p }}' as package_name,
    '{{ g.get("timezone", "UTC") }}' as tz, cast({{ g.get("store_fee", 0.15) }} as float64) as store_fee
  {% if not (outer.last and loop.last) %}union all{% endif %}
  {%- endfor %}
  {%- else %}
  select cast(null as string) as game_id, cast(null as string) as package_name, 'UTC' as tz, 0.0 as store_fee
  from unnest([1]) where false
  {%- endfor %}
),

admob_games as (
  {%- for g in admob_games %}
  {%- set outer = loop %}
  {%- for p in [g.package_name] + g.get("extra_package_names", []) %}
  select '{{ g.game_id }}' as game_id, '{{ p }}' as package_name
  {% if not (outer.last and loop.last) %}union all{% endif %}
  {%- endfor %}
  {%- else %}
  select cast(null as string) as game_id, cast(null as string) as package_name from unnest([1]) where false
  {%- endfor %}
),

levelplay_apps as (
  {%- for gid, k in levelplay_keys %}
  select '{{ gid }}' as game_id, '{{ k }}' as app_key
  {% if not loop.last %}union all{% endif %}
  {%- else %}
  select cast(null as string) as game_id, cast(null as string) as app_key from unnest([1]) where false
  {%- endfor %}
),

play as (
  select
    g.game_id,
    date(s.charged_ts, g.tz) as revenue_date,
    'android' as platform,
    s.country_code,
    'iap' as revenue_type,
    cast(null as string) as ad_format,
    cast(null as string) as ad_source,
    s.sku_id as product_id,
    coalesce(s.item_price_usd, 0) as gross_usd,
    coalesce(s.item_price_usd, 0) * (1 - g.store_fee) as net_usd,
    if(coalesce(s.item_price_usd, 0) >= 0, 1, 0) as orders,
    if(s.item_price_usd < 0, 1, 0) as refunds,
    0 as impressions
  from {{ source('store', 'src_play_sales') }} as s
  join play_games as g using (package_name)
),

appstore as (
  select
    g.game_id,
    s.report_date as revenue_date,
    'ios' as platform,
    s.country_code,
    'iap' as revenue_type,
    cast(null as string) as ad_format,
    cast(null as string) as ad_source,
    coalesce(nullif(s.title, ''), s.sku) as product_id,
    coalesce(s.gross_usd, 0) as gross_usd,
    coalesce(s.net_usd, 0) as net_usd,
    cast(greatest(s.units, 0) as int64) as orders,
    cast(greatest(-s.units, 0) as int64) as refunds,
    0 as impressions
  from {{ source('store', 'src_appstore_sales') }} as s
  -- One row per game even when both its bundle id and its App Store id are listed.
  join (select game_id, array_agg(distinct package_name) as ids from play_games group by game_id) as g
    on s.app_apple_id in unnest(g.ids) or s.bundle_id in unnest(g.ids)
  -- In-app purchases only (IA1, IA9, IAY and their Mac forms, FI1); IA3 restores carry no money.
  where (starts_with(s.product_type, 'IA') or s.product_type = 'FI1') and s.product_type != 'IA3'
),

admob as (
  select
    g.game_id,
    s.report_date as revenue_date,
    coalesce(s.platform, 'unknown') as platform,
    s.country_code,
    'ad' as revenue_type,
    case s.ad_format when 'rewarded_interstitial' then 'rewarded' else s.ad_format end as ad_format,
    s.ad_source,
    cast(null as string) as product_id,
    s.earnings_usd as gross_usd,
    s.earnings_usd as net_usd,
    0 as orders,
    0 as refunds,
    s.impressions
  from {{ source('store', 'src_admob_daily') }} as s
  join admob_games as g using (package_name)
),

levelplay as (
  select
    g.game_id,
    s.report_date as revenue_date,
    coalesce(s.platform, 'unknown') as platform,
    upper(s.country_code) as country_code,
    'ad' as revenue_type,
    case s.ad_format when 'rewarded_video' then 'rewarded' else s.ad_format end as ad_format,
    s.ad_source,
    cast(null as string) as product_id,
    s.revenue_usd as gross_usd,
    s.revenue_usd as net_usd,
    0 as orders,
    0 as refunds,
    s.impressions
  from {{ source('store', 'src_levelplay_daily') }} as s
  join levelplay_apps as g using (app_key)
),

unioned as (
  select * from play
  union all
  select * from appstore
  union all
  select * from admob
  union all
  select * from levelplay
)

select
  u.game_id,
  u.revenue_date,
  u.platform,
  coalesce(cc.country, u.country_code, 'unknown') as country,
  u.revenue_type,
  u.ad_format,
  u.ad_source,
  u.product_id,
  sum(u.gross_usd) as gross_usd,
  sum(u.net_usd) as net_usd,
  sum(u.orders) as orders,
  sum(u.refunds) as refunds,
  sum(u.impressions) as impressions
from unioned as u
left join {{ ref('country_codes') }} as cc on cc.country_code = u.country_code
where u.revenue_date >= {{ start_date_expr() }}
group by 1, 2, 3, 4, 5, 6, 7, 8
