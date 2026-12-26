-- One list of everything that is lent: loans and credit lines. Parts that look after borrowers read it, so that a line is not forgotten.
-- A line that is open counts as 'active', and a closed one as 'paid', like a loan.
create view credits as
  select l.id, 'loan' kind, 'term' product, l.customer, l.purpose, l.status, l.terms, case when l.state is null then null else l.state || jsonb_build_object('owed', l.owed) end state, l.weights, l.asked, l.own_part amount_asked, (l.terms->>'principal')::bigint original, false may_refuse
  from loan l
  union all
  select l.id, 'line', l.kind, l.customer, l.purpose, case l.status when 'open' then 'active' when 'closed' then 'paid' else l.status end, l.terms, l.state, '[1]'::jsonb, l.asked, coalesce(l.state->>'limit', l.terms->>'limit')::bigint, coalesce(l.state->>'limit', l.terms->>'limit')::bigint, l.may_refuse
  from credit_line l;
