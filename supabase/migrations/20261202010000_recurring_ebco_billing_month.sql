-- EBCO QUILLOTA FER MONCK: left out of "Recalcular período"
-- (docs/fix-periodos-anticipado.md §4.4).
--
-- Its cycles were generated as vencido (due the month after their period)
-- and the service was then switched to anticipado. Unlike Microsoft SIMTA /
-- TOTAL GP / TREI, its PERIODS are the right ones: the service ran from
-- 2026-07-01 to 2026-11-30, it has exactly five cycles, July to November,
-- each with its own invoice. Only their due dates are a month late, and
-- with them the billing_month backfilled by 20261130020000 (the month of
-- invoice_due_date), so "Recalcular período" listed all five as "resolver a
-- mano". Decided with the user on 2026-12-02: EBCO needs no correction.
--
-- Its billing_month becomes the month its period is generated in under its
-- current rule (anticipado: the period itself). Nothing else changes: not
-- the period, the due dates, the status, the invoices nor updated_at. Only
-- cycles whose period that rule really generates are touched, so on a
-- database without these cycles (or where they changed) this does nothing.

alter table public.recurring_service_occurrences disable trigger user;

update public.recurring_service_occurrences o
set billing_month = o.period
from public.recurring_services rs
where rs.id = o.recurring_service_id
  and rs.id = 'ce9b273f-ee22-4aa0-88ed-2d44be7af1dd'
  and rs.periodicity = 'monthly'
  and rs.invoicing_mode = 'advance'
  and o.billing_month <> o.period
  and public.recurring_service_period_for_month(
        rs.periodicity, rs.invoicing_mode, rs.start_date, rs.end_date, o.period
      ) = o.period;

alter table public.recurring_service_occurrences enable trigger user;
