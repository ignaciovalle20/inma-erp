-- Follow-up of 20261130020000 (docs/fix-periodos-anticipado.md):
-- 1. billing_month of ANNUAL cycles comes from their period.
-- 2. "Recalcular período" may also re-label collected cycles, on request.
--
-- 1. billing_month of ANNUAL cycles
--
-- 20261130020000 backfilled billing_month with the month of
-- invoice_due_date. That is right for monthly cycles, whose period is what a
-- mode change leaves stale. Annual cycles are different: their period is the
-- anniversary month whatever the mode (20261020020000 re-keyed them), while
-- the cycles made before that migration kept the due date of the old
-- calendar-year rule. In prod 17 annual vencido cycles (hostings: period
-- 2025-04, due 2026-04-30, ...) got a billing month the current rule never
-- generates, and "Recalcular período" listed them as "resolver a mano".
--
-- So an annual cycle's billing month is the month its period is generated
-- in under the service's current rule (anticipado: the anniversary month;
-- vencido: the month the year ends) -- the inverse of
-- recurring_service_period_for_month, mirrored by billingMonthForPeriod in
-- web/src/lib/recurringPeriods.ts. Rows inserted without a billing month
-- follow the same rule.

create or replace function public.recurring_service_billing_month_for_period(
  p_periodicity text,
  p_invoicing_mode text,
  p_start_date date,
  p_period date
)
returns date
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_month date := date_trunc('month', p_period)::date;
  v_day int;
  v_anniversary date;
begin
  if p_period is null then
    return null;
  end if;

  if p_periodicity = 'monthly' then
    return case
      when p_invoicing_mode = 'arrears' then (v_month + interval '1 month')::date
      else v_month
    end;
  end if;

  if p_invoicing_mode = 'advance' or p_start_date is null then
    return v_month;
  end if;

  -- The anniversary in that month (day of the start, clamped), and the
  -- month its year ends.
  v_day := least(
    extract(day from p_start_date)::int,
    extract(day from (v_month + interval '1 month - 1 day'))::int
  );
  v_anniversary := make_date(extract(year from v_month)::int, extract(month from v_month)::int, v_day);
  return date_trunc('month', v_anniversary + interval '1 year' - interval '1 day')::date;
end;
$$;

revoke execute on function public.recurring_service_billing_month_for_period(text, text, date, date) from public, anon;
grant execute on function public.recurring_service_billing_month_for_period(text, text, date, date) to authenticated, service_role;

-- A data move, not an edit: updated_at / updated_by stay as they were.
alter table public.recurring_service_occurrences disable trigger user;
update public.recurring_service_occurrences o
set billing_month = public.recurring_service_billing_month_for_period(
  rs.periodicity, rs.invoicing_mode, rs.start_date, o.period
)
from public.recurring_services rs
where rs.id = o.recurring_service_id
  and rs.periodicity = 'annual'
  and o.billing_month is distinct from public.recurring_service_billing_month_for_period(
    rs.periodicity, rs.invoicing_mode, rs.start_date, o.period
  );
alter table public.recurring_service_occurrences enable trigger user;

-- Rows inserted without it: monthly, the month they are due in (the month
-- the generator would have made them in); annual, the rule above.
create or replace function public.recurring_service_occurrences_default_billing_month()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_service record;
begin
  if new.billing_month is not null then
    new.billing_month := date_trunc('month', new.billing_month)::date;
    return new;
  end if;

  select periodicity, invoicing_mode, start_date into v_service
  from public.recurring_services
  where id = new.recurring_service_id;

  if v_service.periodicity = 'annual' then
    new.billing_month := public.recurring_service_billing_month_for_period(
      v_service.periodicity, v_service.invoicing_mode, v_service.start_date, new.period
    );
  else
    new.billing_month := date_trunc('month', coalesce(new.invoice_due_date, new.period))::date;
  end if;
  return new;
end;
$$;

revoke execute on function public.recurring_service_occurrences_default_billing_month() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- 2. Re-labelling collected cycles
-- ---------------------------------------------------------------------
-- The MS-licenses pool is split among the cycles whose PERIOD is the pool's
-- month (recurring_service_cost_pool_shares). Collected cycles left with
-- the period of the old mode stay in the wrong month's cohort, so
-- "Recalcular período" can now include them when the person asks
-- (p_include_collected): only `period` changes -- status, dates, invoices,
-- allocations, pool shares and billing_month stay as they are. Voided
-- cycles are still never moved. Same body as 20261130020000 otherwise.
drop function public.apply_recurring_service_period_recalc(uuid, jsonb, jsonb);

create or replace function public.apply_recurring_service_period_recalc(
  p_service_id uuid,
  p_moves jsonb,
  p_deletes jsonb,
  p_include_collected boolean default false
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
    if v_cycle.status = 'void' then
      raise exception 'El ciclo % está anulado: no se recalcula', v_cycle.period;
    end if;
    if v_cycle.status = 'collected' and not coalesce(p_include_collected, false) then
      raise exception 'El ciclo % está cobrado: no se recalcula', v_cycle.period;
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
  -- Only `period` is written.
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

revoke execute on function public.apply_recurring_service_period_recalc(uuid, jsonb, jsonb, boolean) from public, anon;
grant execute on function public.apply_recurring_service_period_recalc(uuid, jsonb, jsonb, boolean) to authenticated, service_role;
