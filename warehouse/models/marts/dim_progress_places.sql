{#-
  The places (depths, chapters...) of games that set progress_places in dbt_project.yml, in order.
  Place 0 is "Opening": before the player's first level_start.
-#}
{%- set pg = [] %}
{%- for g in games() if g.get('progress_places') %}{% do pg.append(g) %}{% endfor %}
{%- if pg | length == 0 %}
select cast(null as string) as game_id, cast(null as int64) as place_index, cast(null as string) as label,
  cast(null as int64) as from_level, cast(null as int64) as to_level
from unnest([1]) where false
{%- else %}
{%- for g in pg %}
select '{{ g.game_id }}' as game_id, 0 as place_index, 'Opening' as label,
  cast(null as int64) as from_level, cast(null as int64) as to_level
{%- for pl in g.progress_places %}
union all
select '{{ g.game_id }}', {{ loop.index }}, '{{ pl.label | replace("'", "\\'") }}', {{ pl.levels[0] }}, {{ pl.levels[1] }}
{%- endfor %}
{% if not loop.last %}union all{% endif %}
{%- endfor %}
{%- endif %}
