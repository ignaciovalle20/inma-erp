-- Recurring services: anticipado cycles one month off after a mode change
-- (docs/fix-periodos-anticipado.md).
--
-- The bug (prod, 2026-11): Microsoft TREI / SIMTA / TOTAL GP were created
-- as vencido (arrears) and switched to anticipado (advance) on 26/10, 04/11
-- and 08/11. Their cycles kept the key of the old rule (the cycle due in M
-- carries period M-1), and the re-sync after the edit
-- (generate_recurring_service_occurrences_since_start) created one more
-- cycle for the current month next to the old one: two cycles due in
-- November for the same service. The generator's idempotency key was the
-- period derived from the mode, so changing the mode changed the key.
--
-- 1. recurring_service_period_for_month(): the period rule in ONE place
--    (mirrors web/src/lib/recurringPeriods.ts, periodForBillingMonth).
-- 2. recurring_service_occurrences.billing_month: the month a cycle was
--    generated for (to invoice / collect). The generator now skips a month
--    the service already has a cycle for, whatever period that cycle
--    carries, so a mode change can no longer duplicate a month.
--    Backfill: the month of invoice_due_date (every cycle has one, and the
--    generator always put it inside the month it generated; checked in
--    prod on 2026-11-30: no cycle without a due date).
-- 3. apply_recurring_service_period_recalc(): "Recalcular período" on the
--    service page -- re-keys a service's cycles to the rule of its current
--    mode and deletes the duplicate a mode change left. The plan (preview)
--    is computed by the app (planPeriodRecalculation); this function
--    re-checks every step and refuses collected cycles.
--
-- No data is changed beyond the billing_month backfill (a new column).

-- ---------------------------------------------------------------------
-- 1. The rule
-- ---------------------------------------------------------------------
-- The period a service generates in p_month, or null when it generates
-- nothing that month (before its start, after its end, or not the month of
-- an annual service).
-- * Monthly, anticipado: the month itself. Vencido: the month before.
--   Only when the service is active on some day of that period.
-- * Annual (20261020020000): the anniversary year that starts (anticipado)
--   or ends (vencido) in p_month; keyed by its first month.
create or replace function public.recurring_service_period_for_month(
  p_periodicity text,
  p_invoicing_mode text,
  p_start_date date,
  p_end_date date,
  p_month date
)
returns date
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_month date := date_trunc('month', p_month)::date;
  v_period date;
  v_period_end date;
  v_anniversary date;
  v_years int;
begin
  if p_start_date is null or p_month is null then
    return null;
  end if;

  if p_periodicity = 'monthly' then
    v_period := case
      when p_invoicing_mode = 'arrears' then (v_month - interval '1 month')::date
      else v_month
    end;
    v_period_end := (v_period + interval '1 month - 1 day')::date;
    if p_start_date > v_period_end or (p_end_date is not null and p_end_date < v_period) then
      return null;
    end if;
    return v_period;
  end if;

  if p_invoicing_mode = 'advance' then
    if extract(month from p_start_date) <> extract(month from v_month) then
      return null;
    end if;
    v_years := extract(year from v_month)::int - extract(year from p_start_date)::int;
  else
    v_period_end := (p_start_date + interval '1 year' - interval '1 day')::date;
    if extract(month from v_period_end) <> extract(month from v_month) then
      return null;
    end if;
    v_years := extract(year from v_month)::int - extract(year from v_period_end)::int;
  end if;

  if v_years < 0 then
    return null;
  end if;

  v_anniversary := (p_start_date + make_interval(years => v_years))::date;
  if p_end_date is not null and p_end_date < v_anniversary then
    return null;
  end if;
  return date_trunc('month', v_anniversary)::date;
end;
$$;

revoke execute on function public.recurring_service_period_for_month(text, text, date, date, date) from public, anon;
grant execute on function public.recurring_service_period_for_month(text, text, date, date, date) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 2. billing_month
-- ---------------------------------------------------------------------
alter table public.recurring_service_occurrences add column billing_month date;

comment on column public.recurring_service_occurrences.billing_month is
  'Month (day 1) the cycle was generated for: the month to invoice / collect it. The generator makes one cycle per service and billing month; period is derived from it with recurring_service_period_for_month.';

-- A data move, not an edit: updated_at / updated_by stay as they were.
alter table public.recurring_service_occurrences disable trigger user;
update public.recurring_service_occurrences
set billing_month = date_trunc('month', coalesce(invoice_due_date, period))::date;
alter table public.recurring_service_occurrences enable trigger user;

-- Rows inserted without it (by hand, tests): the month they are due in.
create or replace function public.recurring_service_occurrences_default_billing_month()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.billing_month is null then
    new.billing_month := date_trunc('month', coalesce(new.invoice_due_date, new.period))::date;
  else
    new.billing_month := date_trunc('month', new.billing_month)::date;
  end if;
  return new;
end;
$$;

revoke execute on function public.recurring_service_occurrences_default_billing_month() from public, anon, authenticated;

create trigger recurring_service_occurrences_default_billing_month
  before insert on public.recurring_service_occurrences
  for each row
  execute function public.recurring_service_occurrences_default_billing_month();

alter table public.recurring_service_occurrences alter column billing_month set not null;

create index recurring_service_occurrences_service_billing_month_idx
  on public.recurring_service_occurrences (recurring_service_id, billing_month);

-- ---------------------------------------------------------------------
-- 3. Generation (body of 20261020020000, with the rule above and the
--    billing-month check)
-- ---------------------------------------------------------------------
create or replace function public.generate_recurring_service_occurrences_for_month(
  p_month date,
  p_company_id uuid default null,
  p_service_id uuid default null
)
returns table (occurrence_id uuid, service_id uuid, occurrence_period date)
language plpgsql
set search_path = public
as $$
declare
  c_first_month constant date := date '2026-01-01';
  v_month date := date_trunc('month', p_month)::date;
  v_service record;
  v_period date;
  v_last_day int;
  v_due_date date;
  v_new_id uuid;
begin
  -- The first month managed in the ERP.
  if v_month < c_first_month then
    return;
  end if;

  for v_service in
    select *
    from public.recurring_services
    where status = 'active'
      and (p_company_id is null or company_id = p_company_id)
      and (p_service_id is null or id = p_service_id)
  loop
    v_period := public.recurring_service_period_for_month(
      v_service.periodicity, v_service.invoicing_mode, v_service.start_date, v_service.end_date, v_month
    );
    if v_period is null then
      continue;
    end if;

    -- This month already has its cycle, whatever period it carries (the
    -- mode may have changed since it was generated): never a second one.
    if exists (
      select 1 from public.recurring_service_occurrences o
      where o.recurring_service_id = v_service.id and o.billing_month = v_month
    ) then
      continue;
    end if;

    -- Due within the month being generated; day 1 when not configured.
    v_last_day := extract(day from (v_month + interval '1 month - 1 day'))::int;
    v_due_date := make_date(
      extract(year from v_month)::int,
      extract(month from v_month)::int,
      least(coalesce(v_service.due_day, 1), v_last_day)
    );

    v_new_id := null;

    insert into public.recurring_service_occurrences (
      recurring_service_id,
      period,
      billing_month,
      invoice_due_date,
      collection_due_date,
      amount,
      quantity,
      currency,
      status
    )
    values (
      v_service.id,
      v_period,
      v_month,
      v_due_date,
      v_due_date,
      coalesce(v_service.reference_amount, 0),
      case when v_service.pricing_mode = 'per_unit' then v_service.default_quantity end,
      v_service.currency,
      case when v_service.requires_invoice then 'pending_invoice' else 'pending_collection' end
    )
    on conflict (recurring_service_id, period) do nothing
    returning id into v_new_id;

    if v_new_id is not null then
      occurrence_id := v_new_id;
      service_id := v_service.id;
      occurrence_period := v_period;
      return next;
    end if;
  end loop;
end;
$$;

revoke execute on function public.generate_recurring_service_occurrences_for_month(date, uuid, uuid) from public, anon;
grant execute on function public.generate_recurring_service_occurrences_for_month(date, uuid, uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- 4. "Recalcular período"
-- ---------------------------------------------------------------------
-- p_moves:   [{ "id": uuid, "period": "YYYY-MM-DD" }] -- each must be the
--            period the current mode gives its billing month.
-- p_deletes: [{ "id": uuid, "keeper_id": uuid }]     -- a duplicate of the
--            same billing month, still pending, with no invoice: deleted,
--            its MS-pool shares handed to the keeper (same service, so the
--            numbers by client / area / service do not change).
-- Collected and voided cycles are never moved. All or nothing.
create or replace function public.apply_recurring_service_period_recalc(
  p_service_id uuid,
  p_moves jsonb,
  p_deletes jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
  v_service public.recurring_services;
  v_item jsonb;
  v_dup public.recurring_service_occurrences;
  v_keeper public.recurring_service_occurrences;
  v_cycle public.recurring_service_occurrences;
  v_target date;
  v_shares int := 0;
  v_count int;
  v_deleted int := 0;
  v_moved int := 0;
  v_pending int;
  v_progress int;
begin
  if v_user_id is null then
    raise exception 'Authentication required';
  end if;

  select * into v_service from public.recurring_services where id = p_service_id for update;
  if v_service.id is null then
    raise exception 'Servicio no encontrado';
  end if;

  if not exists (
    select 1 from public.company_memberships cm
    where cm.company_id = v_service.company_id and cm.user_id = v_user_id
  ) then
    raise exception 'No tenés acceso a este servicio';
  end if;

  perform 1 from public.recurring_service_occurrences
  where recurring_service_id = p_service_id
  for update;

  -- Duplicates first: they free the period a move may need.
  for v_item in select * from jsonb_array_elements(coalesce(p_deletes, '[]'::jsonb)) loop
    select * into v_dup from public.recurring_service_occurrences where id = (v_item->>'id')::uuid;
    select * into v_keeper from public.recurring_service_occurrences where id = (v_item->>'keeper_id')::uuid;

    if v_dup.id is null or v_dup.recurring_service_id <> p_service_id
       or v_keeper.id is null or v_keeper.recurring_service_id <> p_service_id or v_keeper.id = v_dup.id then
      raise exception 'Ciclo duplicado no encontrado en este servicio';
    end if;
    if v_keeper.status = 'void' or v_keeper.billing_month <> v_dup.billing_month then
      raise exception 'El ciclo % no es un duplicado del mismo mes', v_dup.period;
    end if;
    if v_dup.status not in ('pending_invoice', 'pending_collection')
       or v_dup.sales_document_id is not null
       or exists (select 1 from public.sales_allocations a where a.recurring_service_period_id = v_dup.id) then
      raise exception 'El ciclo duplicado % tiene factura o ya no está pendiente: resolvelo a mano', v_dup.period;
    end if;
    if exists (
      select 1
      from public.recurring_service_cost_allocations d
      join public.recurring_service_cost_allocations k
        on k.cost_pool_id = d.cost_pool_id and k.occurrence_id = v_keeper.id
      where d.occurrence_id = v_dup.id
    ) then
      raise exception 'El ciclo duplicado % y el que queda tienen parte del mismo pool: resolvelo a mano', v_dup.period;
    end if;

    update public.recurring_service_cost_allocations
    set occurrence_id = v_keeper.id
    where occurrence_id = v_dup.id;
    get diagnostics v_count = row_count;
    v_shares := v_shares + v_count;

    delete from public.recurring_service_occurrence_bulk_changes where occurrence_id = v_dup.id;
    delete from public.recurring_service_occurrences where id = v_dup.id;
    v_deleted := v_deleted + 1;
  end loop;

  -- Moves: every target re-checked against the rule.
  create temp table _recalc_moves (id uuid primary key, target date not null, done boolean not null default false)
    on commit drop;

  for v_item in select * from jsonb_array_elements(coalesce(p_moves, '[]'::jsonb)) loop
    select * into v_cycle from public.recurring_service_occurrences where id = (v_item->>'id')::uuid;
    if v_cycle.id is null or v_cycle.recurring_service_id <> p_service_id then
      raise exception 'Ciclo no encontrado en este servicio';
    end if;
    if v_cycle.status in ('collected', 'void') then
      raise exception 'El ciclo % está cobrado o anulado: no se recalcula', v_cycle.period;
    end if;
    v_target := public.recurring_service_period_for_month(
      v_service.periodicity, v_service.invoicing_mode, v_service.start_date, v_service.end_date, v_cycle.billing_month
    );
    if v_target is null or v_target <> (v_item->>'period')::date then
      raise exception 'El período pedido para el ciclo % no es el de la regla actual', v_cycle.period;
    end if;
    if v_target <> v_cycle.period then
      insert into _recalc_moves (id, target) values (v_cycle.id, v_target);
    end if;
  end loop;

  -- Apply in an order where each target is already free (a chain of
  -- +1 month moves goes newest first); no progress = a real collision.
  loop
    select count(*) into v_pending from _recalc_moves where not done;
    exit when v_pending = 0;

    update public.recurring_service_occurrences o
    set period = m.target
    from _recalc_moves m
    where m.id = o.id
      and not m.done
      and not exists (
        select 1 from public.recurring_service_occurrences x
        where x.recurring_service_id = p_service_id and x.period = m.target
      );
    get diagnostics v_progress = row_count;

    if v_progress = 0 then
      raise exception 'Dos ciclos quedarían con el mismo período: resolvelo a mano';
    end if;

    update _recalc_moves m
    set done = true
    from public.recurring_service_occurrences o
    where o.id = m.id and o.period = m.target and not m.done;
    v_moved := v_moved + v_progress;
  end loop;

  return jsonb_build_object('moved', v_moved, 'deleted', v_deleted, 'pool_shares_moved', v_shares);
end;
$$;

revoke execute on function public.apply_recurring_service_period_recalc(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.apply_recurring_service_period_recalc(uuid, jsonb, jsonb) to authenticated, service_role;
