-- A votação de desempate da comunidade acrescenta um voto à apuração,
-- preservando as cédulas originais e o registro administrativo da desclassificação.
with original as (
  select nominee_id, votes_count, rank
  from awards.result_snapshots
  where edition_id = 'f10fa509-a18e-4f3f-9805-3f1a2f7cc8ed'
    and category_id = '55886870-5d7f-4dfa-aa25-8e46f3de6d32'
  for update
), adjusted as (
  select nominee_id, votes_count + (rank = 1)::int as votes
  from original
  where (select array_agg(votes_count order by rank) from original) = array[14,14,9,7,24]
    and exists (select 1 from original where rank = 1 and nominee_id = '7e264fff-94e8-440f-9d81-fc92948b0195')
), updated as (
  update awards.result_snapshots r
  set votes_count = a.votes, percentage = a.votes * 100.0 / (select sum(votes) from adjusted)
  from adjusted a
  where r.edition_id = 'f10fa509-a18e-4f3f-9805-3f1a2f7cc8ed'
    and r.category_id = '55886870-5d7f-4dfa-aa25-8e46f3de6d32'
    and r.nominee_id = a.nominee_id
  returning r.rank, r.votes_count
)
insert into awards.audit_logs(edition_id, action, entity_id, reason, details)
select 'f10fa509-a18e-4f3f-9805-3f1a2f7cc8ed', 'result.community_tiebreak',
  '55886870-5d7f-4dfa-aa25-8e46f3de6d32', 'Voto adicional de desempate da comunidade',
  jsonb_build_object('nominee_id','7e264fff-94e8-440f-9d81-fc92948b0195','previous_votes',14,'votes',15)
from updated having count(*) = 5;
