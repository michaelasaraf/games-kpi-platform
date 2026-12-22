{#-
  One row per real in-app purchase in the games that set progress_places, with the place
  (dim_progress_places) the player was in: the place of their last level_start before the buy
  (0 = Opening). The dashboard's "IAP by depth and chapter" table counts these rows.

  A purchase is the game's iap_purchase, counted only when Firebase's own in_app_purchase (logged by
  the store SDK on a real transaction) comes within 3 minutes of it for the same player. That leaves
  out restores after a reinstall and TestFlight / sandbox buys, which log iap_purchase alone.
  value_usd is the iap_purchase price (gross, before the store fee).
  Players from the game's test_markets (the studio's own devices) are left out.
-#}
{{ config(cluster_by=['game_id', 'install_date']) }}

{%- set pg = [] %}
{%- for g in games() if g.get('progress_places') %}{% do pg.append(g) %}{% endfor %}

{%- if pg | length == 0 %}
select
  cast(null as string) as game_id, cast(null as string) as player_id, cast(null as date) as install_date,
  cast(null as string) as platform, cast(null as string) as country, cast(null as string) as ua_source,
  cast(null as timestamp) as purchase_ts, cast(null as int64) as place_index,
  cast(null as string) as product_id, cast(null as float64) as value_usd
from unnest([1]) where false
{%- else %}

with events as (
  select game_id, player_id, event_ts, event_name, level_number, product_id, value_param
  from {{ ref('clean_events') }}
  where game_id in ({% for g in pg %}'{{ g.game_id }}'{% if not loop.last %}, {% endif %}{% endfor %})
    and event_name in ('iap_purchase', 'in_app_purchase', 'level_start')
),

buys as (
  select game_id, player_id, event_ts as purchase_ts, product_id, value_param as value_usd
  from events
  where event_name = 'iap_purchase'
),

real_buys as (
  select b.*
  from buys as b
  where exists (
    select 1 from events as s
    where s.game_id = b.game_id and s.player_id = b.player_id and s.event_name = 'in_app_purchase'
      and abs(timestamp_diff(s.event_ts, b.purchase_ts, second)) <= 180
  )
),

with_level as (
  select
    b.*,
    array_agg(l.level_number ignore nulls order by l.event_ts desc limit 1)[safe_offset(0)] as level_number
  from real_buys as b
  left join events as l
    on l.game_id = b.game_id and l.player_id = b.player_id
   and l.event_name = 'level_start' and l.event_ts <= b.purchase_ts
  group by b.game_id, b.player_id, b.purchase_ts, b.product_id, b.value_usd
),

placed as (
  select w.game_id, w.player_id, w.purchase_ts, w.product_id, w.value_usd,
    coalesce(max(pl.place_index), 0) as place_index
  from with_level as w
  left join {{ ref('dim_progress_places') }} as pl
    on pl.game_id = w.game_id and pl.place_index > 0 and pl.from_level <= w.level_number
  group by 1, 2, 3, 4, 5
)

select
  p.game_id,
  p.player_id,
  pp.install_date,
  pp.platform,
  pp.country,
  pp.ua_source,
  p.purchase_ts,
  p.place_index,
  p.product_id,
  p.value_usd
from placed as p
-- Same players, attributes and test-market rule as kpi_place_players.
join {{ ref('kpi_place_players') }} as pp using (game_id, player_id)
{%- endif %}
