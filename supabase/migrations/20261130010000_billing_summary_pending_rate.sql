-- project_quote_billing_summary: an invoice with no exchange rate into the
-- job's currency is no longer lost without a word (2026-11-30).
--
-- Until now `sum(a.amount * fx.rate)` simply skipped an allocation whose rate
-- was null: the job's Total facturado came out lower and nothing said so (a
-- missing figure read as zero, against the rule of docs/architecture.md).
-- It is still left out of billed_amount -- never added 1:1 -- but:
--
-- 1. New column `billed_pending_rate` (appended): the confirmed allocations
--    with no rate, per document currency, as
--    [{"currency": "USD", "amount": 100}, ...] ('[]' when none). The screens
--    show them as "tipo de cambio pendiente".
-- 2. `billed_pct` is null (unknown) while any confirmed allocation is
--    pending: a percentage over a partial sum would be understated.
--
-- Additive: same columns in the same order plus one at the end.

create or replace view public.project_quote_billing_summary
with (security_invoker = true) as
select
  q.id as project_quote_id,
  q.project_id,
  q.company_id,
  q.quote_number,
  q.placeholder,
  quoted.quoted_amount,
  coalesce(b.billed_amount, 0) as billed_amount,
  coalesce(b.suggested_amount, 0) as suggested_amount,
  case
    when pend.items is not null then null
    when quoted.quoted_amount > 0
      then round(100 * coalesce(b.billed_amount, 0) / quoted.quoted_amount, 1)
  end as billed_pct,
  p.currency,
  coalesce(pend.items, '[]'::jsonb) as billed_pending_rate
from public.project_quotes q
join public.projects p on p.id = q.project_id
join public.companies c on c.id = p.company_id
cross join lateral (
  select coalesce(
    q.quoted_amount,
    case
      when q.id = (
        select q2.id from public.project_quotes q2
        where q2.project_id = q.project_id
        order by q2.placeholder, q2.created_at, q2.id
        limit 1
      )
      and not exists (
        select 1 from public.project_quotes q3
        where q3.project_id = q.project_id and q3.id <> q.id and q3.quoted_amount is not null
      )
      then p.quoted_amount
    end
  ) as quoted_amount
) quoted
left join lateral (
  select
    sum(a.amount * fx.rate) filter (where a.status = 'confirmed') as billed_amount,
    sum(a.amount * fx.rate) filter (where a.status = 'suggested') as suggested_amount
  from public.sales_allocations a
  join public.sales_documents sd on sd.id = a.sales_document_id
  cross join lateral (
    select case
      when sd.currency = p.currency then 1::numeric
      when p.currency = c.currency and sd.exchange_rate is not null then sd.exchange_rate
      else (select r.rate from public.exchange_rate_on(sd.currency, p.currency, sd.document_date) r)
    end as rate
  ) fx
  where a.project_quote_id = q.id
) b on true
left join lateral (
  select jsonb_agg(jsonb_build_object('currency', t.currency, 'amount', t.amount) order by t.currency) as items
  from (
    select sd.currency, sum(a.amount) as amount
    from public.sales_allocations a
    join public.sales_documents sd on sd.id = a.sales_document_id
    cross join lateral (
      select case
        when sd.currency = p.currency then 1::numeric
        when p.currency = c.currency and sd.exchange_rate is not null then sd.exchange_rate
        else (select r.rate from public.exchange_rate_on(sd.currency, p.currency, sd.document_date) r)
      end as rate
    ) fx
    where a.project_quote_id = q.id and a.status = 'confirmed' and fx.rate is null
    group by sd.currency
  ) t
) pend on true;

comment on column public.project_quote_billing_summary.billed_pending_rate is
  'Confirmed allocations with no exchange rate into the job currency, per document currency ([{currency, amount}]): left out of billed_amount, shown as pending.';

grant select on public.project_quote_billing_summary to authenticated, service_role;

notify pgrst, 'reload schema';
