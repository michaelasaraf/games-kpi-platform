{#-
  Payers only: one row per payer and day on which they bought (is_payer), with the day since install,
  so the dashboard can show when each payer buys and how their spend grows.
  As in kpi_cohort, a player counts only when their install day is in the data, and the cohort
  attributes (platform, country, UA source) are those of the install day.

  Revenue is per player (player_day.player_*: the game's purchase and ad events), not the store
  totals. Games whose purchase events carry no price (Gem Mine's `purchase`) show purchases with $0.
  player_id is Firebase's app-instance id (user_pseudo_id): pseudonymous, no personal data.
-#}
with cohort_players as (
  select
    pd.game_id,
    pd.player_id,
    pd.install_date,
    coalesce(pd.platform, 'unknown') as platform,
    coalesce(pd.country, 'unknown') as country,
    coalesce(ua.ua_source, 'unknown') as ua_source
  from {{ ref('player_day') }} as pd
  left join {{ ref('player_attribution') }} as ua using (game_id, player_id)
  where pd.days_since_install = 0
)

select
  c.game_id,
  c.install_date,
  c.platform,
  c.country,
  c.ua_source,
  c.player_id,
  pd.event_date,
  pd.days_since_install as day_n,
  greatest(coalesce(pd.player_purchase_events, 0), pd.purchases) as purchases,
  pd.player_iap_revenue_net_usd as iap_revenue_net_usd
from cohort_players as c
join {{ ref('player_day') }} as pd
  on pd.game_id = c.game_id
 and pd.player_id = c.player_id
where {{ is_payer('pd') }}
