{#-
  One row per player of the games that set progress_places: how far they got, where they were
  last, how long they played and whether they have left. The dashboard's "churn by depth and
  chapter" table counts these rows.

  - reached_place / last_place: the place (dim_progress_places) of the player's highest and of
    their latest level_start; 0 = Opening (no level_start yet).
  - churned: installed more than 48 h before the data's latest event (data_as_of) and no event in
    those 48 h. churn_eligible marks the players installed more than 48 h before it.
  - left_after_ad: the churned player's last event came within 90 s after an interstitial.
  - play_sec: all engagement_time_msec the player logged.
  Players from the game's test_markets (the studio's own devices) are left out.
  player_id is Firebase's app-instance id (user_pseudo_id): pseudonymous, no personal data.
-#}
{{ config(cluster_by=['game_id', 'install_date']) }}

{%- set pg = [] %}
{%- for g in games() if g.get('progress_places') %}{% do pg.append(g) %}{% endfor %}

{%- if pg | length == 0 %}
select
  cast(null as string) as game_id, cast(null as string) as player_id, cast(null as date) as install_date,
  cast(null as string) as platform, cast(null as string) as country, cast(null as string) as ua_source,
  cast(null as int64) as reached_place, cast(null as int64) as last_place, cast(null as float64) as play_sec,
  cast(null as timestamp) as last_event_ts, cast(null as timestamp) as data_as_of,
  cast(null as bool) as churn_eligible, cast(null as bool) as churned, cast(null as bool) as left_after_ad
from unnest([1]) where false
{%- else %}

with events as (
  select game_id, player_id, event_ts, event_name, install_ts, install_date, platform, level_number,
    engagement_msec, ad_format
  from {{ ref('clean_events') }}
  where game_id in ({% for g in pg %}'{{ g.game_id }}'{% if not loop.last %}, {% endif %}{% endfor %})
    -- Events the phone or the store log without the player: they do not mean the player was there.
    and event_name not in ('app_remove', 'app_clear_data', 'app_update', 'os_update', 'app_data_clear')
),

as_of as (
  -- "Now" for the churn rule: the latest event in the data (no later than the build time), so a
  -- late build does not count everyone as gone.
  select game_id, least(max(event_ts), current_timestamp()) as data_as_of
  from events
  group by game_id
),

players as (
  select
    game_id,
    player_id,
    coalesce(min(install_ts), min(event_ts)) as install_ts,
    min(install_date) as install_date,
    array_agg(platform ignore nulls order by event_ts limit 1)[safe_offset(0)] as platform,
    max(if(event_name = 'level_start', level_number, null)) as max_level,
    array_agg(if(event_name = 'level_start', level_number, null) ignore nulls order by event_ts desc limit 1)[safe_offset(0)] as last_level,
    max(event_ts) as last_event_ts,
    max(if(event_name = 'interstitial_shown' or (event_name = 'ad_impression' and ad_format = 'interstitial'), event_ts, null)) as last_interstitial_ts,
    coalesce(sum(engagement_msec), 0) / 1000 as play_sec
  from events
  group by game_id, player_id
),

places as (
  select * from {{ ref('dim_progress_places') }} where place_index > 0
),

reached as (
  select p.game_id, p.player_id, coalesce(max(pl.place_index), 0) as reached_place
  from players as p
  left join places as pl on pl.game_id = p.game_id and pl.from_level <= p.max_level
  group by 1, 2
),

last_place as (
  select p.game_id, p.player_id, coalesce(max(pl.place_index), 0) as last_place
  from players as p
  left join places as pl on pl.game_id = p.game_id and pl.from_level <= p.last_level
  group by 1, 2
),

placed as (
  select
    p.*,
    coalesce(pc.country, 'unknown') as country,
    coalesce(ua.ua_source, 'unknown') as ua_source,
    r.reached_place,
    lp.last_place,
    a.data_as_of
  from players as p
  join as_of as a using (game_id)
  join reached as r using (game_id, player_id)
  join last_place as lp using (game_id, player_id)
  left join {{ ref('player_country') }} as pc using (game_id, player_id)
  left join {{ ref('player_attribution') }} as ua using (game_id, player_id)
)

select
  game_id,
  player_id,
  install_date,
  coalesce(platform, 'unknown') as platform,
  country,
  ua_source,
  reached_place,
  last_place,
  play_sec,
  last_event_ts,
  data_as_of,
  install_ts <= timestamp_sub(data_as_of, interval 48 hour) as churn_eligible,
  install_ts <= timestamp_sub(data_as_of, interval 48 hour)
    and last_event_ts <= timestamp_sub(data_as_of, interval 48 hour) as churned,
  install_ts <= timestamp_sub(data_as_of, interval 48 hour)
    and last_event_ts <= timestamp_sub(data_as_of, interval 48 hour)
    and timestamp_diff(last_event_ts, last_interstitial_ts, second) between 0 and 90 as left_after_ad
from placed
where not (false
  {%- for g in pg %}{% for m in g.get('test_markets', []) %}
  or (game_id = '{{ g.game_id }}' and platform = '{{ m.platform }}' and country = '{{ m.country }}')
  {%- endfor %}{% endfor %})
{%- endif %}
