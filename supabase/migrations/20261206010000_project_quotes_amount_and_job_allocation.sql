-- Quotes keep their own amount, and what is billed can go to one quote or
-- to the whole job (2026-12-06).
--
-- Problem 1: the amount of a job's original quote got lost.
-- create_project_with_quote stored the quoted amount only in
-- projects.quoted_amount and created the project_quotes row without one;
-- project_quote_billing_summary lent the job's amount to its first quote
-- only while no other quote had an amount. Adding a second quote with an
-- amount left the original at "—" and out of "Total cotizado", the reports
-- (lib/reporting.ts) read projects.quoted_amount as it was, and "Editar
-- trabajo → Monto neto cotizado" stopped counting.
--
--   1. Backfill: the original quote of each job (its first real quote,
--      by created_at, id) with no amount takes projects.quoted_amount.
--   2. create_project_with_quote stores the amount in that quote too.
--   3. Trigger project_quotes_sync_project_quoted_amount: a job with at
--      least one real quote has projects.quoted_amount = the sum of its real
--      quotes' amounts (null when none has one). A job without real quotes
--      keeps its own amount, edited by hand; its first real quote, added
--      without an amount, inherits it (project_quotes_inherit_job_amount).
--      So the projects list, the reports and the assistant read the same
--      figure as the job's detail.
--   4. project_quote_billing_summary: a quote shows its own amount; only
--      the placeholder of a job with NO real quote shows the job's amount.
--
-- Problem 2: what was billed always went to the first quote.
-- A manual sale (create_manual_sale_without_invoice) gets its allocation
-- from sales_documents_sync_project_allocation, which targets
-- project_default_quote_id: the job's first real quote.
--
--   5. project_job_quote_id(p_project_id): the job's placeholder quote
--      ("S/C-..."), created when missing: "Trabajo completo (sin separar
--      por cotización)". project_default_quote_id now uses it.
--   6. create_manual_sale_without_invoice(..., p_project_quote_id uuid
--      default null): the allocation goes to that quote (it must be of the
--      job); with null, a job with real quotes gets it on the whole job
--      (project_job_quote_id); a job without real quotes, as before.
--   7. project_quotes_take_over_placeholder only acts when the new quote is
--      the job's FIRST real one: what was assigned to the whole job of a job
--      that already has quotes stays there.

-- ---------------------------------------------------------------------
-- 1. The job's placeholder quote ("Trabajo completo")
-- ---------------------------------------------------------------------
create or replace function public.project_job_quote_id(p_project_id uuid)
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_id uuid;
  v_company_id uuid;
  v_number text := 'S/C-' || upper(left(p_project_id::text, 8));
begin
  select q.id into v_id
  from public.project_quotes q
  where q.project_id = p_project_id and q.placeholder
  order by q.created_at, q.id
  limit 1;

  if v_id is not null then
    return v_id;
  end if;

  select company_id into v_company_id from public.projects where id = p_project_id;

  if v_company_id is null then
    raise exception 'Job not found';
  end if;

  insert into public.project_quotes (project_id, company_id, quote_number, placeholder)
  values (p_project_id, v_company_id, v_number, true)
  on conflict (company_id, quote_number) do nothing
  returning id into v_id;

  if v_id is null then
    select q.id into v_id
    from public.project_quotes q
    where q.company_id = v_company_id
      and q.quote_number = v_number
      and q.project_id = p_project_id;
  end if;

  if v_id is null then
    raise exception 'The job''s internal quote number % is taken', v_number;
  end if;

  return v_id;
end;
$$;

comment on function public.project_job_quote_id(uuid) is
  'The job''s placeholder quote (S/C-...), created when missing: what is billed to the whole job, not to one of its quotes.';

revoke execute on function public.project_job_quote_id(uuid) from public, anon;
grant execute on function public.project_job_quote_id(uuid) to authenticated, service_role;

-- The quote a job's sales go to when nothing else is said: its oldest real
-- quote, else its placeholder (created when missing). Same result as
-- before; the placeholder now comes from project_job_quote_id.
create or replace function public.project_default_quote_id(p_project_id uuid)
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_id uuid;
begin
  select q.id into v_id
  from public.project_quotes q
  where q.project_id = p_project_id and not q.placeholder
  order by q.created_at, q.id
  limit 1;

  if v_id is not null then
    return v_id;
  end if;

  return public.project_job_quote_id(p_project_id);
end;
$$;

-- ---------------------------------------------------------------------
-- 2. A new real quote takes over the placeholder only when it is the
--    job's first one
-- ---------------------------------------------------------------------
-- A job billed without a quote that later gets its quote number: what it
-- received moves to that quote (as before). Once the job has a real quote,
-- its placeholder is "Trabajo completo" and keeps what was assigned to it.
create or replace function public.project_quotes_take_over_placeholder()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.placeholder then
    return null;
  end if;

  if exists (
    select 1 from public.project_quotes q
    where q.project_id = new.project_id
      and not q.placeholder
      and q.id <> new.id
  ) then
    return null;
  end if;

  update public.sales_allocations a
  set project_quote_id = new.id
  from public.project_quotes q
  where a.project_quote_id = q.id
    and q.project_id = new.project_id
    and q.placeholder
    and not exists (
      select 1 from public.sales_allocations a2
      where a2.sales_document_id = a.sales_document_id and a2.project_quote_id = new.id
    );

  return null;
end;
$$;

-- ---------------------------------------------------------------------
-- 3. Backfill: the original quote takes the job's amount
-- ---------------------------------------------------------------------
-- Without stamping updated_at / updated_by (nobody edited these rows).
alter table public.project_quotes disable trigger project_quotes_set_updated_at;
alter table public.projects disable trigger projects_set_updated_at;

update public.project_quotes q
set quoted_amount = p.quoted_amount
from public.projects p
where p.id = q.project_id
  and q.quoted_amount is null
  and p.quoted_amount is not null
  and not q.placeholder
  and q.id = (
    select q2.id from public.project_quotes q2
    where q2.project_id = q.project_id and not q2.placeholder
    order by q2.created_at, q2.id
    limit 1
  );

-- Every job with a real quote: its amount is the sum of its quotes'.
update public.projects p
set quoted_amount = s.total
from (
  select q.project_id, sum(q.quoted_amount) as total
  from public.project_quotes q
  where not q.placeholder
  group by q.project_id
) s
where p.id = s.project_id
  and p.quoted_amount is distinct from s.total;

alter table public.projects enable trigger projects_set_updated_at;
alter table public.project_quotes enable trigger project_quotes_set_updated_at;

-- ---------------------------------------------------------------------
-- 4. projects.quoted_amount follows the job's quotes
-- ---------------------------------------------------------------------
create or replace function public.project_quotes_sync_project_quoted_amount()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_project_ids uuid[] := '{}';
begin
  if tg_op <> 'DELETE' then
    v_project_ids := v_project_ids || new.project_id;
  end if;

  if tg_op <> 'INSERT' then
    v_project_ids := v_project_ids || old.project_id;
  end if;

  -- Only jobs with at least one real quote (the group by yields no row for
  -- the others): a job without quotes keeps the amount edited by hand.
  update public.projects p
  set quoted_amount = s.total
  from (
    select q.project_id, sum(q.quoted_amount) as total
    from public.project_quotes q
    where q.project_id = any (v_project_ids) and not q.placeholder
    group by q.project_id
  ) s
  where p.id = s.project_id
    and p.quoted_amount is distinct from s.total;

  return null;
end;
$$;

drop trigger if exists project_quotes_sync_project_quoted_amount on public.project_quotes;
create trigger project_quotes_sync_project_quoted_amount
  after insert or update of quoted_amount, placeholder, project_id or delete
  on public.project_quotes
  for each row
  execute function public.project_quotes_sync_project_quoted_amount();

-- A job created without a quote (por_cotizar) carries its amount by hand;
-- its first real quote, added without an amount, takes it (as the backfill
-- above does), so adding the quote number never blanks the job's amount.
create or replace function public.project_quotes_inherit_job_amount()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.placeholder or new.quoted_amount is not null then
    return new;
  end if;

  if exists (
    select 1 from public.project_quotes q
    where q.project_id = new.project_id and not q.placeholder
  ) then
    return new;
  end if;

  select p.quoted_amount into new.quoted_amount
  from public.projects p
  where p.id = new.project_id;

  return new;
end;
$$;

drop trigger if exists project_quotes_inherit_job_amount on public.project_quotes;
create trigger project_quotes_inherit_job_amount
  before insert on public.project_quotes
  for each row
  execute function public.project_quotes_inherit_job_amount();

comment on column public.project_quotes.quoted_amount is
  'Net amount of this quote, in the job''s currency. A job with real quotes has projects.quoted_amount = the sum of these (trigger project_quotes_sync_project_quoted_amount).';
comment on column public.projects.quoted_amount is
  'Net quoted amount of the job. With real quotes: the sum of their amounts, kept by trigger (edit the quotes, not this). Without: edited on the job.';

-- ---------------------------------------------------------------------
-- 5. create_project_with_quote: the amount goes to the quote too
-- ---------------------------------------------------------------------
create or replace function public.create_project_with_quote(
  p_company_id uuid,
  p_client_id uuid,
  p_business_area_id uuid,
  p_name text,
  p_status text,
  p_quote_number text,
  p_start_date date,
  p_end_date date,
  p_quoted_amount numeric,
  p_cost_budget numeric,
  p_responsible text,
  p_invoiceable boolean,
  p_currency text default null
)
returns public.projects
language plpgsql
as $$
declare
  v_user_id uuid := auth.uid();
  v_project public.projects;
  v_quote_number text := nullif(btrim(coalesce(p_quote_number, '')), '');
begin
  if v_user_id is null then
    raise exception 'Authentication required to create a project';
  end if;

  if coalesce(p_status, 'en_ejecucion') <> 'por_cotizar' and v_quote_number is null then
    raise exception 'A quote number is required unless the job status is por_cotizar';
  end if;

  insert into public.projects (
    company_id,
    client_id,
    business_area_id,
    name,
    start_date,
    end_date,
    status,
    quoted_amount,
    cost_budget,
    responsible,
    invoiceable,
    currency,
    created_by,
    updated_by
  )
  values (
    p_company_id,
    p_client_id,
    p_business_area_id,
    p_name,
    p_start_date,
    p_end_date,
    coalesce(p_status, 'en_ejecucion'),
    p_quoted_amount,
    p_cost_budget,
    p_responsible,
    coalesce(p_invoiceable, true),
    nullif(btrim(coalesce(p_currency, '')), ''),
    v_user_id,
    v_user_id
  )
  returning * into v_project;

  if v_quote_number is not null then
    insert into public.project_quotes (
      project_id, company_id, quote_number, quoted_amount, created_by, updated_by
    )
    values (v_project.id, p_company_id, v_quote_number, p_quoted_amount, v_user_id, v_user_id);
  end if;

  return v_project;
end;
$$;

-- ---------------------------------------------------------------------
-- 6. Venta sin factura: to a quote of the job, or to the whole job
-- ---------------------------------------------------------------------
-- A new optional argument: the 6-argument function goes (keeping both
-- would make a call with six named arguments ambiguous).
drop function if exists public.create_manual_sale_without_invoice(uuid, uuid, date, numeric, numeric, text);

create or replace function public.create_manual_sale_without_invoice(
  p_company_id uuid,
  p_project_id uuid,
  p_document_date date,
  p_net_amount numeric,
  p_tax_amount numeric,
  p_description text,
  p_project_quote_id uuid default null
)
returns public.sales_documents
language plpgsql
as $$
declare
  v_user_id uuid := auth.uid();
  v_project public.projects;
  v_currency text;
  v_tax numeric := coalesce(p_tax_amount, 0);
  v_document public.sales_documents;
  v_target uuid;
begin
  if v_user_id is null then
    raise exception 'Authentication required to create a sale';
  end if;

  if p_document_date is null then
    raise exception 'The sale date is required';
  end if;

  if p_net_amount is null or p_net_amount <= 0 then
    raise exception 'The net amount must be greater than zero';
  end if;

  if v_tax < 0 then
    raise exception 'The tax amount must be non-negative';
  end if;

  select * into v_project
  from public.projects
  where id = p_project_id and company_id = p_company_id;

  if v_project.id is null then
    raise exception 'Job not found';
  end if;

  if p_project_quote_id is not null then
    select q.id into v_target
    from public.project_quotes q
    where q.id = p_project_quote_id and q.project_id = v_project.id;

    if v_target is null then
      raise exception 'The quote does not belong to this job';
    end if;
  end if;

  v_currency := v_project.currency;
  if v_currency is null then
    select currency into v_currency from public.companies where id = p_company_id;
  end if;

  insert into public.sales_documents (
    company_id, client_id, project_id, business_area_id,
    document_type, document_date, currency,
    net_amount, tax_amount, total_amount,
    payment_status, payment_status_updated_at,
    source, created_by, updated_by
  )
  values (
    p_company_id, v_project.client_id, v_project.id, v_project.business_area_id,
    'manual', p_document_date, v_currency,
    p_net_amount, v_tax, p_net_amount + v_tax,
    'impago', now(),
    'manual', v_user_id, v_user_id
  )
  returning * into v_document;

  insert into public.sales_lines (
    sales_document_id, description, amount, created_by, updated_by
  )
  values (
    v_document.id,
    coalesce(nullif(btrim(coalesce(p_description, '')), ''), 'Venta sin factura'),
    p_net_amount,
    v_user_id,
    v_user_id
  );

  -- sales_documents_sync_project_allocation already allocated the sale to
  -- the job's default quote; move it where it was asked for.
  if v_target is null and exists (
    select 1 from public.project_quotes q
    where q.project_id = v_project.id and not q.placeholder
  ) then
    v_target := public.project_job_quote_id(v_project.id);
  end if;

  if v_target is not null then
    update public.sales_allocations a
    set project_quote_id = v_target
    where a.sales_document_id = v_document.id
      and a.project_quote_id is not null
      and a.project_quote_id <> v_target;
  end if;

  return v_document;
end;
$$;

revoke execute on function public.create_manual_sale_without_invoice(uuid, uuid, date, numeric, numeric, text, uuid) from public, anon;
grant execute on function public.create_manual_sale_without_invoice(uuid, uuid, date, numeric, numeric, text, uuid) to authenticated;

-- ---------------------------------------------------------------------
-- 7. Billed vs. quoted per quote: each quote with its own amount
-- ---------------------------------------------------------------------
-- Same columns in the same order as 20261130010000; only `quoted` changes.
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
  -- A quote has its own amount. The placeholder of a job with no real
  -- quote stands for the job: it shows the job's amount.
  select coalesce(
    q.quoted_amount,
    case
      when q.placeholder and not exists (
        select 1 from public.project_quotes q3
        where q3.project_id = q.project_id and not q3.placeholder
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

grant select on public.project_quote_billing_summary to authenticated, service_role;

notify pgrst, 'reload schema';
