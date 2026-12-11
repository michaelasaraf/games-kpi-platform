{#-
  Per game: the first day in its BigQuery export, and the first install / activity day the export
  holds in full. Days before `complete_from` come from GA4 where it has them (history_daily for
  daily totals, ga4_cohort for install cohorts).

  By default the export's first day counts as partial (the export starts mid-day), so complete_from
  is the day after it. A game whose export trickled in for a few days sets export_complete_from
  (YYYY-MM-DD) in dbt_project.yml.
-#}
{%- set overrides = [] %}
{%- for g in games() if g.get('export_complete_from') %}{% do overrides.append(g) %}{% endfor %}

with configured as (
  {%- for g in overrides %}
  select '{{ g.game_id }}' as game_id, date('{{ g.export_complete_from }}') as export_complete_from
  {% if not loop.last %}union all{% endif %}
  {%- else %}
  select cast(null as string) as game_id, cast(null as date) as export_complete_from from unnest([1]) where false
  {%- endfor %}
),

first_day as (
  select game_id, min(event_date) as first_export_date
  from {{ ref('player_day') }}
  group by game_id
)

select
  f.game_id,
  f.first_export_date,
  coalesce(c.export_complete_from, date_add(f.first_export_date, interval 1 day)) as complete_from
from first_day as f
left join configured as c using (game_id)
