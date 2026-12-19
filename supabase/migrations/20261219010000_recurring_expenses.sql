-- Gastos recurrentes operativos (docs/manual-usuario.md, "Gastos recurrentes").
--
-- The company's own fixed costs that belong to no job and no client's
-- recurring service: accountant, phones, software, rent... They are GENERAL
-- costs of the month. Same pattern as recurring_service_cost_periods
-- (20261020010000): a template and one period per month (or per anniversary
-- for a yearly one), with an expected amount that is an estimate until
-- something real replaces it.
--
-- 1. recurring_expenses: the template (description, supplier, category,
--    currency, expected amount, monthly | annual, dates, status, "usually
--    has an invoice").
-- 2. recurring_expense_periods: one row per expense and period, unique.
--    status:
--      estimated  only the expected amount (it counts, as an estimate)
--      confirmed  confirmed WITHOUT an invoice: confirmed_amount is the cost
--      linked     tied to one cost_document: the document's net is the cost
--      voided     no expense that month: counts nothing
-- 3. Never twice: a cost_document linked to a period (at most one, unique
--    cost_document_id) is no longer a general cost of its own -- the computed
--    column recurring_expense_linked_amount takes its net out of the general
--    costs (lib/reporting.ts generalNet), and the period counts it instead.
--    Linking needs a plain general document (no job, no split, no recurring
--    service allocations, no technician charges, not in an MS pool), and
--    once linked the document cannot get any of those.
-- 4. Generation: like the services' cost periods, from max(start, January
--    2026) through the company's current month, never past end_date;
--    idempotent (unique + on conflict do nothing). Triggered by the template,
--    by the module's page and by the monthly cron.
-- 5. Suggestions of invoices for a period and auto-link of an imported
--    purchase when it is the only candidate both ways.

-- ---------------------------------------------------------------------
-- 1. recurring_expenses
-- ---------------------------------------------------------------------
create table public.recurring_expenses (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id),
  description text not null check (btrim(description) <> ''),
  supplier_id uuid references public.suppliers (id),
  -- Free text grouping (Contabilidad, Telefonía, Software, Arriendo...).
  category text,
  currency text not null check (currency in ('CLP', 'UYU', 'USD')),
  -- Net of VAT, per period (frequency).
  expected_amount numeric not null default 0 check (expected_amount >= 0),
  frequency text not null default 'monthly' check (frequency in ('monthly', 'annual')),
  start_date date not null,
  end_date date,
  status text not null default 'active' check (status in ('active', 'paused', 'cancelled')),
  usually_invoiced boolean not null default true,
  notes text,
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) default auth.uid(),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) default auth.uid(),
  constraint recurring_expenses_dates_check check (end_date is null or end_date >= start_date)
);

comment on table public.recurring_expenses is
  'Fixed operating costs of the company (no job, no client): templates of recurring_expense_periods. General costs of each month.';
comment on column public.recurring_expenses.expected_amount is
  'Expected cost per period, net of VAT, in currency. Pre-fills each period; a confirmed amount or a linked invoice replaces it.';
comment on column public.recurring_expenses.frequency is
  'monthly: a period every month; annual: one period in the month of each anniversary of start_date.';
comment on column public.recurring_expenses.usually_invoiced is
  'Whether a purchase invoice usually comes for it (informative: periods can always be confirmed without one).';

create index recurring_expenses_company_idx on public.recurring_expenses (company_id);
create index recurring_expenses_supplier_idx on public.recurring_expenses (supplier_id) where supplier_id is not null;

create trigger recurring_expenses_set_updated_at
  before update on public.recurring_expenses
  for each row
  execute function public.set_updated_at();

alter table public.recurring_expenses enable row level security;

create policy "Members can view their company's recurring expenses"
  on public.recurring_expenses for select to authenticated
  using (public.is_company_member(recurring_expenses.company_id));

create policy "Members can create recurring expenses for their company"
  on public.recurring_expenses for insert to authenticated
  with check (public.is_company_member(recurring_expenses.company_id));

create policy "Members can update their company's recurring expenses"
  on public.recurring_expenses for update to authenticated
  using (public.is_company_member(recurring_expenses.company_id))
  with check (public.is_company_member(recurring_expenses.company_id));

create policy "Members can delete their company's recurring expenses"
  on public.recurring_expenses for delete to authenticated
  using (public.is_company_member(recurring_expenses.company_id));

-- Same company for the supplier, an active one when it is chosen; Chile
-- is always CLP.
create or replace function public.recurring_expenses_validate()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_supplier record;
  v_country text;
begin
  new.description := btrim(new.description);
  new.category := nullif(btrim(coalesce(new.category, '')), '');

  select upper(coalesce(c.country, '')) into v_country from public.companies c where c.id = new.company_id;
  if v_country in ('CL', 'CHILE') and new.currency <> 'CLP' then
    raise exception 'En Chile los gastos recurrentes son siempre en CLP';
  end if;

  if new.supplier_id is not null then
    select company_id, active into v_supplier from public.suppliers where id = new.supplier_id;
    if v_supplier.company_id is null or v_supplier.company_id <> new.company_id then
      raise exception 'supplier_id must belong to the same company as the recurring expense';
    end if;
    if (tg_op = 'INSERT' or new.supplier_id is distinct from old.supplier_id) and not v_supplier.active then
      raise exception 'El proveedor elegido está inactivo';
    end if;
  end if;

  if tg_op = 'UPDATE' and new.company_id <> old.company_id then
    raise exception 'A recurring expense cannot move to another company';
  end if;

  if tg_op = 'UPDATE' and new.currency <> old.currency
     and exists (select 1 from public.recurring_expense_periods p where p.recurring_expense_id = new.id) then
    raise exception 'La moneda no se puede cambiar: el gasto ya tiene períodos';
  end if;

  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- 2. recurring_expense_periods
-- ---------------------------------------------------------------------
create table public.recurring_expense_periods (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id),
  recurring_expense_id uuid not null references public.recurring_expenses (id) on delete cascade,
  -- Day 1 of the month (annual: the month of the anniversary).
  period date not null check (extract(day from period) = 1),
  -- Snapshot of the template's amount when created; editable. Net of VAT.
  expected_amount numeric not null default 0 check (expected_amount >= 0),
  currency text not null check (currency in ('CLP', 'UYU', 'USD')),
  status text not null default 'estimated' check (status in ('estimated', 'confirmed', 'linked', 'voided')),
  -- The real cost confirmed without an invoice (kept while linked, so that
  -- unlinking goes back to it).
  confirmed_amount numeric check (confirmed_amount is null or confirmed_amount >= 0),
  -- The invoice that is the real cost. One document, one period at most.
  cost_document_id uuid unique references public.cost_documents (id) on delete set null,
  notes text,
  -- Rate of the period's month for expected/confirmed (an invoice keeps its own).
  exchange_rate numeric,
  exchange_rate_period date,
  confirmed_at timestamptz,
  confirmed_by uuid references auth.users (id),
  created_at timestamptz not null default now(),
  created_by uuid references auth.users (id) default auth.uid(),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) default auth.uid(),
  constraint recurring_expense_periods_expense_period_unique unique (recurring_expense_id, period),
  constraint recurring_expense_periods_linked_check check ((status = 'linked') = (cost_document_id is not null)),
  constraint recurring_expense_periods_confirmed_check check (status <> 'confirmed' or confirmed_amount is not null)
);

comment on table public.recurring_expense_periods is
  'One period of a recurring expense. Counts once in the monthly result: linked -> the invoice''s net; confirmed -> confirmed_amount; estimated -> expected_amount (provisional); voided -> nothing.';

create index recurring_expense_periods_company_period_idx on public.recurring_expense_periods (company_id, period);

create trigger recurring_expense_periods_set_updated_at
  before update on public.recurring_expense_periods
  for each row
  execute function public.set_updated_at();

alter table public.recurring_expense_periods enable row level security;

create policy "Members can view their company's recurring expense periods"
  on public.recurring_expense_periods for select to authenticated
  using (public.is_company_member(recurring_expense_periods.company_id));

create policy "Members can create recurring expense periods for their company"
  on public.recurring_expense_periods for insert to authenticated
  with check (public.is_company_member(recurring_expense_periods.company_id));

create policy "Members can update their company's recurring expense periods"
  on public.recurring_expense_periods for update to authenticated
  using (public.is_company_member(recurring_expense_periods.company_id))
  with check (public.is_company_member(recurring_expense_periods.company_id));

create policy "Members can delete their company's recurring expense periods"
  on public.recurring_expense_periods for delete to authenticated
  using (public.is_company_member(recurring_expense_periods.company_id));

-- Now that the periods table exists the template's validation can see it.
create trigger recurring_expenses_validate
  before insert or update on public.recurring_expenses
  for each row
  execute function public.recurring_expenses_validate();

-- Why a cost document can't be the invoice of a recurring expense, or null
-- when it can: a plain general purchase of the company, with a positive net,
-- not already counted somewhere else.
create or replace function public.recurring_expense_document_block_reason(
  p_cost_document_id uuid,
  p_company_id uuid
)
returns text
language plpgsql
stable
set search_path = public
as $$
declare
  v_doc public.cost_documents;
begin
  select * into v_doc from public.cost_documents where id = p_cost_document_id;
  if v_doc.id is null then
    return 'Documento de costo no encontrado';
  end if;
  if v_doc.company_id <> p_company_id then
    return 'El documento es de otra empresa';
  end if;
  if v_doc.project_id is not null or v_doc.classification <> 'general' then
    return 'Este costo está asignado a un trabajo: no puede ser además un gasto recurrente';
  end if;
  if coalesce(v_doc.net_amount, 0) <= 0 then
    return 'Solo se puede vincular un documento con neto positivo (no una nota de crédito)';
  end if;
  if exists (select 1 from public.cost_allocations ca where ca.cost_document_id = v_doc.id) then
    return 'Este costo está dividido entre trabajos, clientes o áreas: no puede ser además un gasto recurrente';
  end if;
  if exists (
    select 1 from public.cost_service_allocations a
    where a.cost_document_id = v_doc.id and a.status = 'confirmed'
  ) then
    return 'Este costo está asignado a servicios recurrentes: no puede ser además un gasto recurrente';
  end if;
  if exists (select 1 from public.technician_charges tc where tc.cost_document_id = v_doc.id)
     or exists (select 1 from public.technician_charge_documents l where l.cost_document_id = v_doc.id) then
    return 'Este documento respalda cargos de técnicos: no puede ser además un gasto recurrente';
  end if;
  if public.covered_by_cost_pool_id(v_doc) is not null then
    return 'Este costo está cubierto por el reparto de licencias MS: no puede ser además un gasto recurrente';
  end if;
  return null;
end;
$$;

-- Same company and currency as the template; the link rules; unlinking
-- goes back to "confirmed" when there was a confirmed amount, else to
-- "estimated" (also when the document is deleted: on delete set null).
create or replace function public.recurring_expense_periods_validate()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_expense record;
  v_reason text;
  v_other uuid;
begin
  select company_id, currency into v_expense
  from public.recurring_expenses
  where id = new.recurring_expense_id;

  if v_expense.company_id is null or v_expense.company_id <> new.company_id then
    raise exception 'recurring_expense_id must belong to the same company as the period';
  end if;

  new.currency := v_expense.currency;

  -- The document went away (unlinked, or deleted): back to what it was.
  if new.cost_document_id is null and new.status = 'linked' then
    if new.confirmed_amount is not null then
      new.status := 'confirmed';
    else
      new.status := 'estimated';
    end if;
  end if;

  if new.cost_document_id is not null
     and (tg_op = 'INSERT' or new.cost_document_id is distinct from old.cost_document_id) then
    select p.id into v_other
    from public.recurring_expense_periods p
    where p.cost_document_id = new.cost_document_id and p.id <> new.id;
    if v_other is not null then
      raise exception 'Este documento ya está vinculado a otro período de gasto recurrente';
    end if;

    v_reason := public.recurring_expense_document_block_reason(new.cost_document_id, new.company_id);
    if v_reason is not null then
      raise exception '%', v_reason;
    end if;

    new.status := 'linked';
    -- Its pending service suggestions go away: it is this expense's now.
    delete from public.cost_service_allocations a
    where a.cost_document_id = new.cost_document_id and a.status = 'suggested';
  end if;

  if new.status = 'confirmed' and (tg_op = 'INSERT' or old.status not in ('confirmed', 'linked')) then
    new.confirmed_at := now();
    new.confirmed_by := auth.uid();
  end if;

  if new.status = 'estimated' then
    new.confirmed_amount := null;
    new.confirmed_at := null;
    new.confirmed_by := null;
  end if;

  if auth.uid() is not null then
    new.updated_by := auth.uid();
  end if;

  return new;
end;
$$;

create trigger recurring_expense_periods_validate
  before insert or update on public.recurring_expense_periods
  for each row
  execute function public.recurring_expense_periods_validate();

-- Stored exchange rate of the period's month, like the services' cost periods.
create or replace function public.recurring_expense_periods_set_exchange_rate()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_company_currency text;
begin
  select currency into v_company_currency from public.companies where id = new.company_id;
  select r.rate, r.period into new.exchange_rate, new.exchange_rate_period
  from public.document_exchange_rate(
    v_company_currency, new.currency, new.period,
    case when tg_op = 'UPDATE' then old.currency end,
    case when tg_op = 'UPDATE' then old.period end,
    case when tg_op = 'UPDATE' then old.exchange_rate end,
    case when tg_op = 'UPDATE' then old.exchange_rate_period end,
    tg_op = 'INSERT'
  ) r;
  return new;
end;
$$;

create trigger recurring_expense_periods_zz_set_exchange_rate
  before insert or update on public.recurring_expense_periods
  for each row
  execute function public.recurring_expense_periods_set_exchange_rate();

-- ---------------------------------------------------------------------
-- 3. Never twice
-- ---------------------------------------------------------------------
-- What of a cost document is a recurring expense's (its whole net when
-- linked), in its own currency. Computed column: the reports take it out of
-- the general costs, like service_allocated_amount.
create or replace function public.recurring_expense_linked_amount(public.cost_documents)
returns numeric
language sql
stable
as $$
  select case
    when exists (select 1 from public.recurring_expense_periods p where p.cost_document_id = $1.id)
      then coalesce($1.net_amount, 0)
    else 0
  end;
$$;

-- The period a cost document is linked to (for the costs list).
create or replace function public.recurring_expense_period_id(public.cost_documents)
returns uuid
language sql
stable
as $$
  select p.id from public.recurring_expense_periods p where p.cost_document_id = $1.id;
$$;

-- The other direction: a linked document cannot go to a job, be split, be
-- allocated to services or back technician charges.
create or replace function public.cost_documents_guard_recurring_expense()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if (new.project_id is not null or new.classification <> 'general' or coalesce(new.net_amount, 0) <= 0)
     and exists (select 1 from public.recurring_expense_periods p where p.cost_document_id = new.id) then
    raise exception 'Este costo está vinculado a un gasto recurrente: desvinculalo antes de cambiarlo';
  end if;
  return new;
end;
$$;

create trigger cost_documents_guard_recurring_expense
  before update of project_id, classification, net_amount on public.cost_documents
  for each row
  execute function public.cost_documents_guard_recurring_expense();

create or replace function public.cost_allocations_guard_recurring_expense()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if exists (select 1 from public.recurring_expense_periods p where p.cost_document_id = new.cost_document_id) then
    raise exception 'Este costo está vinculado a un gasto recurrente: desvinculalo antes de dividirlo';
  end if;
  return new;
end;
$$;

create trigger cost_allocations_guard_recurring_expense
  before insert or update of cost_document_id on public.cost_allocations
  for each row
  execute function public.cost_allocations_guard_recurring_expense();

-- A suggestion for a linked document is simply not stored; a confirmed
-- allocation is refused.
create or replace function public.cost_service_allocations_guard_recurring_expense()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if exists (select 1 from public.recurring_expense_periods p where p.cost_document_id = new.cost_document_id) then
    if new.status = 'suggested' then
      return null;
    end if;
    raise exception 'Este costo está vinculado a un gasto recurrente: desvinculalo antes de asignarlo a servicios';
  end if;
  return new;
end;
$$;

create trigger cost_service_allocations_guard_recurring_expense
  before insert or update on public.cost_service_allocations
  for each row
  execute function public.cost_service_allocations_guard_recurring_expense();

create or replace function public.technician_charge_documents_guard_recurring_expense()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if exists (select 1 from public.recurring_expense_periods p where p.cost_document_id = new.cost_document_id) then
    raise exception 'Este documento está vinculado a un gasto recurrente: desvinculalo antes de usarlo de respaldo';
  end if;
  return new;
end;
$$;

create trigger technician_charge_documents_guard_recurring_expense
  before insert or update of cost_document_id on public.technician_charge_documents
  for each row
  execute function public.technician_charge_documents_guard_recurring_expense();

create or replace function public.recurring_service_cost_pools_guard_recurring_expense()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if new.cost_document_id is not null
     and exists (select 1 from public.recurring_expense_periods p where p.cost_document_id = new.cost_document_id) then
    raise exception 'Esta factura está vinculada a un gasto recurrente: desvinculala antes de usarla en el reparto';
  end if;
  return new;
end;
$$;

create trigger recurring_service_cost_pools_guard_recurring_expense
  before insert or update of cost_document_id on public.recurring_service_cost_pools
  for each row
  execute function public.recurring_service_cost_pools_guard_recurring_expense();

-- The MS pool's month rule never takes a document linked to a recurring
-- expense (the period already counts it). Same body as 20261109010000 plus
-- that exclusion.
create or replace function public.covered_by_cost_pool_id(public.cost_documents)
returns uuid
language sql
stable
as $function$
  select p.id
  from public.recurring_service_cost_pools p
  where p.company_id = $1.company_id
    and p.service_type = 'ms_licenses'
    and (
      p.cost_document_id = $1.id
      or (
        -- A pool typed by hand: the month rule of 20261020010000.
        p.cost_document_id is null
        and p.period = coalesce($1.recognized_period, date_trunc('month', $1.document_date)::date)
        and not exists (
          select 1 from public.cost_service_allocations a
          where a.cost_document_id = $1.id and a.status = 'confirmed'
        )
        and not exists (
          select 1 from public.recurring_expense_periods rep
          where rep.cost_document_id = $1.id
        )
        and not exists (
          select 1
          from public.projects pr
          where pr.id = $1.project_id
            and not public.is_ms_licenses_area(pr.business_area_id)
        )
        and not exists (
          select 1
          from public.cost_allocations ca
          left join public.projects pr on pr.id = ca.project_id
          where ca.cost_document_id = $1.id
            and (
              (ca.business_area_id is not null and not public.is_ms_licenses_area(ca.business_area_id))
              or (ca.project_id is not null and not public.is_ms_licenses_area(pr.business_area_id))
            )
        )
        and (
          (p.supplier_id is not null and p.supplier_id = $1.supplier_id)
          or exists (
            select 1
            from public.projects pr
            where pr.id = $1.project_id
              and public.is_ms_licenses_area(pr.business_area_id)
          )
          or exists (
            select 1
            from public.cost_allocations ca
            left join public.projects pr on pr.id = ca.project_id
            where ca.cost_document_id = $1.id
              and (
                public.is_ms_licenses_area(ca.business_area_id)
                or public.is_ms_licenses_area(pr.business_area_id)
              )
          )
        )
      )
    )
  order by (p.cost_document_id is not null) desc, p.created_at, p.id
  limit 1;
$function$;

-- ---------------------------------------------------------------------
-- 4. Generation
-- ---------------------------------------------------------------------
-- Every missing period of the active expenses, from max(start, January
-- 2026) through p_until's month (default: today where the company
-- operates), never past end_date. Monthly: every month; annual: the month
-- of each anniversary of start_date. Idempotent; never touches existing
-- periods. Returns how many it created.
create or replace function public.generate_recurring_expense_periods(
  p_company_id uuid default null,
  p_expense_id uuid default null,
  p_until date default null
)
returns integer
language plpgsql
set search_path = public
as $$
declare
  c_first_month constant date := date '2026-01-01';
  v_expense record;
  v_until date;
  v_month date;
  v_years int;
  v_anniversary date;
  v_count int := 0;
  v_new uuid;
begin
  for v_expense in
    select *
    from public.recurring_expenses
    where status = 'active'
      and (p_company_id is null or company_id = p_company_id)
      and (p_expense_id is null or id = p_expense_id)
  loop
    v_until := date_trunc('month', coalesce(p_until, public.company_local_date(v_expense.company_id)))::date;

    if v_expense.frequency = 'monthly' then
      v_month := greatest(date_trunc('month', v_expense.start_date)::date, c_first_month);
      while v_month <= v_until
            and (v_expense.end_date is null or v_month <= v_expense.end_date) loop
        v_new := null;
        insert into public.recurring_expense_periods (
          company_id, recurring_expense_id, period, expected_amount, currency
        )
        values (
          v_expense.company_id, v_expense.id, v_month, v_expense.expected_amount, v_expense.currency
        )
        on conflict (recurring_expense_id, period) do nothing
        returning id into v_new;
        if v_new is not null then v_count := v_count + 1; end if;
        v_month := (v_month + interval '1 month')::date;
      end loop;
    else
      v_years := 0;
      loop
        v_anniversary := (v_expense.start_date + make_interval(years => v_years))::date;
        v_month := date_trunc('month', v_anniversary)::date;
        exit when v_month > v_until;
        exit when v_expense.end_date is not null and v_anniversary > v_expense.end_date;
        if v_month >= c_first_month then
          v_new := null;
          insert into public.recurring_expense_periods (
            company_id, recurring_expense_id, period, expected_amount, currency
          )
          values (
            v_expense.company_id, v_expense.id, v_month, v_expense.expected_amount, v_expense.currency
          )
          on conflict (recurring_expense_id, period) do nothing
          returning id into v_new;
          if v_new is not null then v_count := v_count + 1; end if;
        end if;
        v_years := v_years + 1;
      end loop;
    end if;
  end loop;

  return v_count;
end;
$$;

-- The monthly cron (service role only): every company.
create or replace function public.generate_due_recurring_expense_periods()
returns integer
language plpgsql
security definer
set search_path = public
as $$
begin
  return public.generate_recurring_expense_periods(null, null, null);
end;
$$;

-- When the template changes. A new amount re-estimates this month's and
-- later ESTIMATED periods (past ones and anything confirmed, linked or
-- voided keep what they are). A new frequency or start date drops this
-- month's and later estimated periods so they are made again; an end date
-- drops the estimated periods after it. Periods are (re)generated after.
create or replace function public.recurring_expenses_sync_periods()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_current_month date := date_trunc('month', public.company_local_date(new.company_id))::date;
begin
  if new.frequency is distinct from old.frequency or new.start_date is distinct from old.start_date then
    delete from public.recurring_expense_periods p
    where p.recurring_expense_id = new.id
      and p.period >= v_current_month
      and p.status = 'estimated';
  elsif new.expected_amount is distinct from old.expected_amount then
    update public.recurring_expense_periods p
    set expected_amount = new.expected_amount
    where p.recurring_expense_id = new.id
      and p.period >= v_current_month
      and p.status = 'estimated';
  end if;

  if new.end_date is not null then
    delete from public.recurring_expense_periods p
    where p.recurring_expense_id = new.id
      and p.period > new.end_date
      and p.status = 'estimated';
  end if;

  perform public.generate_recurring_expense_periods(new.company_id, new.id, null);
  return null;
end;
$$;

create trigger recurring_expenses_sync_periods
  after update of expected_amount, frequency, status, start_date, end_date
  on public.recurring_expenses
  for each row
  execute function public.recurring_expenses_sync_periods();

create or replace function public.recurring_expenses_create_periods()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  perform public.generate_recurring_expense_periods(new.company_id, new.id, null);
  return null;
end;
$$;

create trigger recurring_expenses_create_periods
  after insert on public.recurring_expenses
  for each row
  execute function public.recurring_expenses_create_periods();

-- ---------------------------------------------------------------------
-- 5. Invoice suggestions and auto-link
-- ---------------------------------------------------------------------
-- Candidate invoices for a period, best first: linkable general documents
-- (not linked anywhere) within two months of the period, of the expense's
-- supplier, or of any supplier with an amount within 15% of what is
-- expected. score: lower is better.
create or replace function public.recurring_expense_period_candidates(p_period_id uuid)
returns table (
  cost_document_id uuid,
  supplier_id uuid,
  supplier_name text,
  document_date date,
  effective_month date,
  document_label text,
  currency text,
  net_amount numeric,
  same_supplier boolean,
  month_distance integer,
  amount_difference numeric,
  score numeric
)
language sql
stable
set search_path = public
as $$
  with target as (
    select p.id, p.company_id, p.period, p.currency,
           coalesce(p.confirmed_amount, p.expected_amount) as amount,
           e.supplier_id
    from public.recurring_expense_periods p
    join public.recurring_expenses e on e.id = p.recurring_expense_id
    where p.id = p_period_id
  ),
  docs as (
    select d.id, d.supplier_id, s.name as supplier_name, d.document_date,
           coalesce(d.recognized_period, date_trunc('month', d.document_date)::date) as effective_month,
           nullif(btrim(concat_ws(' ', d.source_document_type, d.document_number)), '') as document_label,
           d.currency, d.net_amount,
           (t.supplier_id is not null and d.supplier_id = t.supplier_id) as same_supplier,
           abs(
             (extract(year from coalesce(d.recognized_period, d.document_date)) * 12
              + extract(month from coalesce(d.recognized_period, d.document_date)))
             - (extract(year from t.period) * 12 + extract(month from t.period))
           )::int as month_distance,
           case
             when d.currency = t.currency and t.amount > 0 then abs(d.net_amount - t.amount) / t.amount
             else null
           end as amount_difference
    from target t
    join public.cost_documents d on d.company_id = t.company_id
    left join public.suppliers s on s.id = d.supplier_id
    where d.classification = 'general'
      and d.project_id is null
      and d.net_amount > 0
      and coalesce(d.recognized_period, d.document_date) >= (t.period - interval '2 months')
      and coalesce(d.recognized_period, d.document_date) < (t.period + interval '3 months')
      and not exists (select 1 from public.recurring_expense_periods o where o.cost_document_id = d.id)
      and not exists (select 1 from public.cost_allocations ca where ca.cost_document_id = d.id)
      and not exists (
        select 1 from public.cost_service_allocations a
        where a.cost_document_id = d.id and a.status = 'confirmed'
      )
      and not exists (select 1 from public.technician_charge_documents l where l.cost_document_id = d.id)
      and not exists (select 1 from public.technician_charges tc where tc.cost_document_id = d.id)
      and public.covered_by_cost_pool_id(d) is null
  )
  select d.id, d.supplier_id, d.supplier_name, d.document_date, d.effective_month, d.document_label,
         d.currency, d.net_amount, d.same_supplier, d.month_distance, d.amount_difference,
         (case when d.same_supplier then 0 else 10 end)
           + d.month_distance
           + coalesce(least(d.amount_difference, 1) * 5, 3) as score
  from docs d
  where d.same_supplier or (d.amount_difference is not null and d.amount_difference <= 0.15)
  order by score, d.document_date desc
  limit 20;
$$;

-- Links each given document (or every linkable document of the company
-- when p_document_ids is null) to the period of a recurring expense when it
-- is unambiguous: same supplier, same month (the document's effective month
-- = the period), the document has exactly one open period (estimated or
-- confirmed, not linked) of that supplier that month, and that period has
-- exactly one such document. Anything else is left for the user (the
-- suggestions). Returns how many it linked.
create or replace function public.auto_link_recurring_expense_documents(
  p_company_id uuid,
  p_document_ids uuid[] default null
)
returns integer
language plpgsql
set search_path = public
as $$
declare
  v_pair record;
  v_count int := 0;
begin
  for v_pair in
    with docs as (
      select d.id, d.supplier_id,
             coalesce(d.recognized_period, date_trunc('month', d.document_date)::date) as effective_month
      from public.cost_documents d
      where d.company_id = p_company_id
        and d.supplier_id is not null
        and d.classification = 'general'
        and d.project_id is null
        and d.net_amount > 0
        and not exists (select 1 from public.recurring_expense_periods o where o.cost_document_id = d.id)
        -- Only suppliers of an open period that month (keeps the check below cheap).
        and exists (
          select 1
          from public.recurring_expense_periods op
          join public.recurring_expenses oe on oe.id = op.recurring_expense_id
          where op.company_id = p_company_id
            and oe.supplier_id = d.supplier_id
            and op.status in ('estimated', 'confirmed')
            and op.period = coalesce(d.recognized_period, date_trunc('month', d.document_date)::date)
        )
        and public.recurring_expense_document_block_reason(d.id, d.company_id) is null
    ),
    periods as (
      select p.id, p.period, e.supplier_id
      from public.recurring_expense_periods p
      join public.recurring_expenses e on e.id = p.recurring_expense_id
      where p.company_id = p_company_id
        and e.supplier_id is not null
        and p.status in ('estimated', 'confirmed')
    ),
    pairs as (
      select d.id as document_id, p.id as period_id,
             count(*) over (partition by d.id) as periods_for_document,
             count(*) over (partition by p.id) as documents_for_period
      from docs d
      join periods p on p.supplier_id = d.supplier_id and p.period = d.effective_month
    )
    select document_id, period_id
    from pairs
    where periods_for_document = 1
      and documents_for_period = 1
      and (p_document_ids is null or document_id = any (p_document_ids))
  loop
    update public.recurring_expense_periods
    set cost_document_id = v_pair.document_id
    where id = v_pair.period_id
      and cost_document_id is null;
    if found then v_count := v_count + 1; end if;
  end loop;

  return v_count;
end;
$$;

-- ---------------------------------------------------------------------
-- 6. Backfill and grants
-- ---------------------------------------------------------------------
grant select, insert, update, delete on public.recurring_expenses to authenticated, service_role;
grant select, insert, update, delete on public.recurring_expense_periods to authenticated, service_role;

revoke execute on function public.recurring_expense_document_block_reason(uuid, uuid) from public, anon;
grant execute on function public.recurring_expense_document_block_reason(uuid, uuid) to authenticated, service_role;
revoke execute on function public.recurring_expense_linked_amount(public.cost_documents) from public, anon;
grant execute on function public.recurring_expense_linked_amount(public.cost_documents) to authenticated, service_role;
revoke execute on function public.recurring_expense_period_id(public.cost_documents) from public, anon;
grant execute on function public.recurring_expense_period_id(public.cost_documents) to authenticated, service_role;
revoke execute on function public.generate_recurring_expense_periods(uuid, uuid, date) from public, anon;
grant execute on function public.generate_recurring_expense_periods(uuid, uuid, date) to authenticated, service_role;
revoke execute on function public.generate_due_recurring_expense_periods() from public, anon, authenticated;
grant execute on function public.generate_due_recurring_expense_periods() to service_role;
revoke execute on function public.recurring_expense_period_candidates(uuid) from public, anon;
grant execute on function public.recurring_expense_period_candidates(uuid) to authenticated, service_role;
revoke execute on function public.auto_link_recurring_expense_documents(uuid, uuid[]) from public, anon;
grant execute on function public.auto_link_recurring_expense_documents(uuid, uuid[]) to authenticated, service_role;
