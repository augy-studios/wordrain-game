-- Word Rain skill for online matches (see migrations/002_uwugames_matchmaking.sql).
-- Safe to run again.
--
-- A browser's skill is a percentile from 0 to 1 (1 is best): where its best
-- submitted game's score sits among every name's best score on the "best"
-- leaderboard, counting half of those it ties. Only games submitted from this
-- client key count; the client key is the one the run was started with, so
-- nothing the browser sends at match time can change it. Null when it has
-- submitted no game, which the matchmaking queue treats as 0.5.

create or replace function wordrain_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with mine as (
    select max(l.score) as score
    from wordrain_leaderboard l
    join wordrain_runs r on r.id = l.run_id
    where r.client_key = p_client_key
  )
  select case
    when m.score is null then null
    else (
      (count(*) filter (where b.score < m.score))
      + 0.5 * (count(*) filter (where b.score = m.score))
    )::real / greatest(count(*), 1)
  end
  from mine m
  left join wordrain_leaderboard_best b on true
  group by m.score;
$$;

revoke all on function wordrain_match_skill(text) from public, anon, authenticated;
grant execute on function wordrain_match_skill(text) to service_role;
