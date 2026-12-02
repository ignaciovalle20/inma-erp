/**
 * Periods of recurring services, in one place (docs/fix-periodos-anticipado.md).
 *
 * Pure and time-zone free: months are "YYYY-MM" strings and dates
 * "YYYY-MM-DD" strings, handled as integers. Never `new Date("YYYY-MM-DD")`
 * (UTC midnight, which is the previous day in Chile / Uruguay).
 *
 * The rule (mirrors public.recurring_service_period_for_month, migration
 * 20261130020000):
 * - Monthly, anticipado: the cycle generated in month M bills period M.
 * - Monthly, vencido: the cycle generated in M bills period M-1.
 *   Either way only when the service is active on some day of the period.
 * - Annual: the anniversary year that starts (anticipado) or ends (vencido)
 *   in M, keyed by its first month (20261020020000).
 *
 * A cycle's "billing month" (recurring_service_occurrences.billing_month)
 * is the M it was generated for -- the month to invoice / collect it.
 */

/** "YYYY-MM" */
export type Month = string;

export type PeriodRuleService = {
  periodicity: string;
  invoicingMode: string;
  /** "YYYY-MM-DD" */
  startDate: string;
  /** "YYYY-MM-DD" or null */
  endDate: string | null;
};

function parse(value: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})(?:-(\d{2}))?/.exec(value);
  if (!match) throw new Error(`Not a month or date: ${value}`);
  return { year: Number(match[1]), month: Number(match[2]), day: match[3] ? Number(match[3]) : 1 };
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** "YYYY-MM" of a month or a date. */
export function monthOf(value: string): Month {
  const { year, month } = parse(value);
  return `${pad(year, 4)}-${pad(month)}`;
}

/** `month` moved `delta` months (any sign, across years). */
export function addMonths(month: string, delta: number): Month {
  const { year, month: m } = parse(month);
  const index = year * 12 + (m - 1) + delta;
  const y = Math.floor(index / 12);
  return `${pad(y, 4)}-${pad(index - y * 12 + 1)}`;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** Days in a month: 28..31. */
export function daysInMonth(month: string): number {
  const { year, month: m } = parse(month);
  if (m === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(m) ? 30 : 31;
}

/** Last day of the month, "YYYY-MM-DD". */
export function lastDayOf(month: string): string {
  return `${monthOf(month)}-${pad(daysInMonth(month))}`;
}

/** Like Postgres `date + interval 'N years'`: Feb 29 lands on Feb 28. */
export function addYearsToDate(date: string, years: number): string {
  const { year, month, day } = parse(date);
  const target = `${pad(year + years, 4)}-${pad(month)}`;
  return `${target}-${pad(Math.min(day, daysInMonth(target)))}`;
}

/** The calendar day before `date`. */
export function dayBefore(date: string): string {
  const { year, month, day } = parse(date);
  if (day > 1) return `${pad(year, 4)}-${pad(month)}-${pad(day - 1)}`;
  return lastDayOf(addMonths(`${pad(year, 4)}-${pad(month)}`, -1));
}

/**
 * The period ("YYYY-MM") a service bills in the cycle generated for
 * `billingMonth`, or null when it generates nothing that month (before its
 * start, after its end, or not the month of an annual service).
 */
export function periodForBillingMonth(service: PeriodRuleService, billingMonth: string): Month | null {
  const month = monthOf(billingMonth);
  const { startDate, endDate } = service;

  if (service.periodicity === "monthly") {
    const period = service.invoicingMode === "arrears" ? addMonths(month, -1) : month;
    if (startDate > lastDayOf(period)) return null;
    if (endDate !== null && endDate < `${period}-01`) return null;
    return period;
  }

  const start = parse(startDate);
  const { year, month: m } = parse(month);
  let years: number;
  if (service.invoicingMode === "advance") {
    if (start.month !== m) return null;
    years = year - start.year;
  } else {
    const firstEnd = parse(dayBefore(addYearsToDate(startDate, 1)));
    if (firstEnd.month !== m) return null;
    years = year - firstEnd.year;
  }
  if (years < 0) return null;

  const anniversary = addYearsToDate(startDate, years);
  if (endDate !== null && endDate < anniversary) return null;
  return monthOf(anniversary);
}

/**
 * The inverse, for cycles without a stored billing month: the month the
 * cycle of `period` is generated in. Monthly anticipado: the period;
 * vencido: the month after. Annual anticipado: the anniversary month;
 * vencido: the month its year ends.
 */
export function billingMonthForPeriod(service: PeriodRuleService, period: string): Month {
  const month = monthOf(period);
  if (service.periodicity === "monthly") {
    return service.invoicingMode === "arrears" ? addMonths(month, 1) : month;
  }
  if (service.invoicingMode === "advance") return month;
  const startDay = parse(service.startDate).day;
  const anniversary = `${month}-${pad(Math.min(startDay, daysInMonth(month)))}`;
  return monthOf(dayBefore(addYearsToDate(anniversary, 1)));
}

// ---------------------------------------------------------------------
// "Recalcular período"
// ---------------------------------------------------------------------

export type RecalcCycle = {
  id: string;
  /** "YYYY-MM-DD" (day 1) */
  period: string;
  /** "YYYY-MM-DD" (day 1) or "YYYY-MM" */
  billingMonth: string;
  status: string;
  /** Linked the old way (sales_document_id) or with any sales allocation. */
  hasInvoice: boolean;
  /** MS-licenses pools it holds a share of. */
  poolIds: string[];
  createdAt: string;
};

export type RecalcAction =
  /** Re-keyed to the period of the current rule. */
  | "move"
  /** A second cycle for the same month, pending and without invoice: deleted. */
  | "delete_duplicate"
  /** Collected: never changed here. */
  | "blocked_collected"
  /** Needs a person: its period is held by a cycle that stays, or a duplicate has an invoice. */
  | "conflict"
  /** The current rule generates nothing in its month (e.g. an annual service whose start month changed). */
  | "no_rule";

export type RecalcRow = {
  id: string;
  billingMonth: Month;
  currentPeriod: Month;
  correctPeriod: Month | null;
  status: string;
  hasInvoice: boolean;
  action: RecalcAction;
  reason: string;
  /** delete_duplicate: the cycle of the same month that stays. */
  keeperId?: string;
  /** delete_duplicate: MS-pool shares handed to the keeper. */
  poolShares?: number;
  /** move of a collected cycle: only its period (the label) changes. */
  labelOnly?: boolean;
};

export type RecalcOptions = {
  /**
   * Also re-key collected cycles. Only `period` changes: status, dates,
   * invoices, allocations and billing_month stay. Off by default.
   */
  includeCollected?: boolean;
};

export type RecalcPlan = {
  rows: RecalcRow[];
  moves: { id: string; period: string }[];
  deletes: { id: string; keeper_id: string }[];
  /** Rows that need a person (collected, conflict, no rule). */
  blocked: number;
};

export type RecalcPool = { id: string; period: string; currency: string };

/**
 * The MS-licenses pools a plan affects. A pool is split among the cycles
 * whose period is its month (recurring_service_cost_pool_shares), so every
 * month a cycle leaves or enters changes that split:
 * - `resplit`: months where the service still has a cycle afterwards --
 *   split them again ("Volver a repartir") after applying.
 * - `keep`: months the plan leaves with no cycle of the service (a cycle
 *   moves out and a collected one that should move in stays). Splitting
 *   those again would leave the service out of the month: keep their
 *   current split until the collected cycles are re-labelled too.
 */
export function poolsToResplit(
  plan: RecalcPlan,
  pools: RecalcPool[],
  cycles: { period: string; status: string }[],
): { resplit: RecalcPool[]; keep: RecalcPool[] } {
  const touched = new Set<Month>();
  const after = new Set<Month>(cycles.filter((c) => c.status !== "void").map((c) => monthOf(c.period)));
  // Every cycle that moves or is deleted leaves its month; then the moves
  // land on theirs (a chain of moves refills the months it vacates).
  for (const row of plan.rows) {
    if (row.action === "move" || row.action === "delete_duplicate") {
      touched.add(row.currentPeriod);
      after.delete(row.currentPeriod);
    }
  }
  for (const row of plan.rows) {
    if (row.action === "move" && row.correctPeriod) {
      touched.add(row.correctPeriod);
      after.add(row.correctPeriod);
    }
  }
  const sorted = pools
    .filter((pool) => touched.has(monthOf(pool.period)))
    .sort((a, b) => a.period.localeCompare(b.period) || a.currency.localeCompare(b.currency));
  return {
    resplit: sorted.filter((pool) => after.has(monthOf(pool.period))),
    keep: sorted.filter((pool) => !after.has(monthOf(pool.period))),
  };
}

const STATUS_RANK: Record<string, number> = {
  collected: 4,
  invoiced: 3,
  pending_collection: 2,
  pending_invoice: 1,
};

function isPending(status: string): boolean {
  return status === "pending_invoice" || status === "pending_collection";
}

/**
 * What "Recalcular período" would do to a service's cycles: every cycle
 * whose period is not the one its billing month gives under the service's
 * current rule, plus the duplicates a mode change left (two cycles for the
 * same month). Collected cycles are left alone unless `includeCollected`
 * (then only their period changes); a move whose period is held by a cycle
 * that stays becomes a conflict. Pure: the preview and the
 * apply action compute the same plan, and the database re-checks it.
 */
export function planPeriodRecalculation(
  service: PeriodRuleService,
  cycles: RecalcCycle[],
  options: RecalcOptions = {},
): RecalcPlan {
  const rows = new Map<string, RecalcRow>();
  const live = cycles.filter((c) => c.status !== "void");
  const deleted = new Set<string>();

  const rowFor = (cycle: RecalcCycle, action: RecalcAction, reason: string): RecalcRow => ({
    id: cycle.id,
    billingMonth: monthOf(cycle.billingMonth),
    currentPeriod: monthOf(cycle.period),
    correctPeriod: periodForBillingMonth(service, cycle.billingMonth),
    status: cycle.status,
    hasInvoice: cycle.hasInvoice,
    action,
    reason,
  });

  // 1. Two or more cycles for the same month.
  const byMonth = new Map<Month, RecalcCycle[]>();
  for (const cycle of live) {
    const key = monthOf(cycle.billingMonth);
    byMonth.set(key, [...(byMonth.get(key) ?? []), cycle]);
  }
  for (const [month, group] of byMonth) {
    if (group.length < 2) continue;
    const ordered = [...group].sort(
      (a, b) =>
        Number(b.hasInvoice) - Number(a.hasInvoice) ||
        (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0) ||
        a.createdAt.localeCompare(b.createdAt) ||
        a.id.localeCompare(b.id),
    );
    const [keeper, ...others] = ordered;
    const deletable = others.every(
      (o) => isPending(o.status) && !o.hasInvoice && !o.poolIds.some((pool) => keeper.poolIds.includes(pool)),
    );
    if (deletable) {
      for (const other of others) {
        deleted.add(other.id);
        rows.set(other.id, {
          ...rowFor(other, "delete_duplicate", `Segundo ciclo de ${month}, sin factura: se elimina.`),
          keeperId: keeper.id,
          poolShares: other.poolIds.length,
        });
      }
    } else {
      for (const cycle of group) {
        rows.set(
          cycle.id,
          rowFor(cycle, "conflict", `Hay ${group.length} ciclos para ${month} y alguno tiene factura o está cobrado.`),
        );
      }
    }
  }

  // 2. Each remaining cycle against the rule.
  const target = new Map<string, Month>();
  for (const cycle of live) {
    if (deleted.has(cycle.id) || rows.has(cycle.id)) continue;
    const correct = periodForBillingMonth(service, cycle.billingMonth);
    const current = monthOf(cycle.period);
    if (correct === current) continue;
    if (correct === null) {
      rows.set(cycle.id, rowFor(cycle, "no_rule", "La regla actual no genera ciclo en su mes: revisalo a mano."));
    } else if (cycle.status === "collected" && !options.includeCollected) {
      rows.set(cycle.id, rowFor(cycle, "blocked_collected", "Cobrado: no se recalcula desde acá."));
    } else if (cycle.status === "collected") {
      rows.set(cycle.id, {
        ...rowFor(cycle, "move", `Cobrado: solo la etiqueta pasa de ${current} a ${correct}; estado y factura no cambian.`),
        labelOnly: true,
      });
      target.set(cycle.id, correct);
    } else {
      rows.set(cycle.id, rowFor(cycle, "move", `Pasa de ${current} a ${correct}.`));
      target.set(cycle.id, correct);
    }
  }

  // 3. A move whose period is held by a cycle that stays is a conflict
  //    (which may in turn pin the cycle behind it).
  let changed = true;
  while (changed) {
    changed = false;
    const held = new Map<Month, string>();
    for (const cycle of cycles) {
      if (deleted.has(cycle.id) || target.has(cycle.id)) continue;
      held.set(monthOf(cycle.period), cycle.id);
    }
    const claimed = new Map<Month, string[]>();
    for (const [id, month] of target) claimed.set(month, [...(claimed.get(month) ?? []), id]);
    for (const [id, month] of target) {
      const holder = held.get(month);
      const rivals = claimed.get(month)!.length;
      if (holder !== undefined || rivals > 1) {
        target.delete(id);
        rows.set(id, {
          ...rows.get(id)!,
          action: "conflict",
          reason: `El período ${month} lo tiene otro ciclo que no se mueve: resolvelo a mano.`,
        });
        changed = true;
      }
    }
  }

  const ordered = [...rows.values()].sort(
    (a, b) => a.billingMonth.localeCompare(b.billingMonth) || a.currentPeriod.localeCompare(b.currentPeriod),
  );
  return {
    rows: ordered,
    moves: ordered.filter((r) => r.action === "move").map((r) => ({ id: r.id, period: `${r.correctPeriod}-01` })),
    deletes: ordered
      .filter((r) => r.action === "delete_duplicate")
      .map((r) => ({ id: r.id, keeper_id: r.keeperId! })),
    blocked: ordered.filter((r) => r.action !== "move" && r.action !== "delete_duplicate").length,
  };
}
