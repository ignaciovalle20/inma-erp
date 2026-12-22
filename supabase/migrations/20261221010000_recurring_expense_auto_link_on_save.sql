-- Recurring expenses: link the supplier's invoices as soon as the expense is
-- saved with a supplier (created, or edited: supplier, amount, frequency,
-- dates or status), not only on purchase import or with "Buscar facturas".
-- Same strict rule as auto_link_recurring_expense_documents: same supplier,
-- same month, one invoice for the period and one period for the invoice;
-- anything ambiguous stays for the user (suggestions on the period).

create or replace function public.recurring_expenses_create_periods()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  perform public.generate_recurring_expense_periods(new.company_id, new.id, null);
  if new.supplier_id is not null then
    perform public.auto_link_recurring_expense_documents(new.company_id, null);
  end if;
  return null;
end;
$$;

-- Same body as 20261219010000 plus the auto-link at the end.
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

  if new.supplier_id is not null then
    perform public.auto_link_recurring_expense_documents(new.company_id, null);
  end if;
  return null;
end;
$$;

-- Also fire when only the supplier changes.
drop trigger if exists recurring_expenses_sync_periods on public.recurring_expenses;
create trigger recurring_expenses_sync_periods
  after update of expected_amount, frequency, status, start_date, end_date, supplier_id
  on public.recurring_expenses
  for each row
  execute function public.recurring_expenses_sync_periods();

-- Catch up the expenses already saved with a supplier.
do $$
declare
  v_company uuid;
begin
  for v_company in
    select distinct company_id from public.recurring_expenses where supplier_id is not null
  loop
    perform public.auto_link_recurring_expense_documents(v_company, null);
  end loop;
end;
$$;
