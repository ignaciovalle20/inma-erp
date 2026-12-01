import { describe, expect, it } from "vitest";
import {
  addMonths,
  addYearsToDate,
  billingMonthForPeriod,
  dayBefore,
  daysInMonth,
  lastDayOf,
  periodForBillingMonth,
  planPeriodRecalculation,
  poolsToResplit,
  type PeriodRuleService,
  type RecalcCycle,
} from "@/lib/recurringPeriods";

const monthly = (invoicingMode: string, startDate: string, endDate: string | null = null): PeriodRuleService => ({
  periodicity: "monthly",
  invoicingMode,
  startDate,
  endDate,
});
const annual = (invoicingMode: string, startDate: string, endDate: string | null = null): PeriodRuleService => ({
  periodicity: "annual",
  invoicingMode,
  startDate,
  endDate,
});

describe("month arithmetic, no Date and no time zone", () => {
  it("adds months across years, both ways", () => {
    expect(addMonths("2026-12", 1)).toBe("2027-01");
    expect(addMonths("2027-01", -1)).toBe("2026-12");
    expect(addMonths("2026-01-01", -13)).toBe("2024-12");
    expect(addMonths("2026-11", 0)).toBe("2026-11");
    expect(addMonths("2026-03", 24)).toBe("2028-03");
  });

  it("knows month lengths, February and leap years", () => {
    expect(daysInMonth("2026-01")).toBe(31);
    expect(daysInMonth("2026-04")).toBe(30);
    expect(daysInMonth("2026-02")).toBe(28);
    expect(daysInMonth("2028-02")).toBe(29);
    expect(daysInMonth("2100-02")).toBe(28);
    expect(daysInMonth("2000-02")).toBe(29);
    expect(lastDayOf("2026-12-01")).toBe("2026-12-31");
  });

  it("years and days like Postgres", () => {
    expect(addYearsToDate("2028-02-29", 1)).toBe("2029-02-28");
    expect(addYearsToDate("2026-10-15", 1)).toBe("2027-10-15");
    expect(dayBefore("2027-01-01")).toBe("2026-12-31");
    expect(dayBefore("2026-03-01")).toBe("2026-02-28");
    expect(dayBefore("2026-10-15")).toBe("2026-10-14");
  });

  it("does not depend on the process time zone", () => {
    // The day-1 dates that `new Date(...)` would turn into the previous
    // month in Chile / Uruguay.
    expect(periodForBillingMonth(monthly("advance", "2026-09-01"), "2026-11-01")).toBe("2026-11");
    expect(periodForBillingMonth(monthly("arrears", "2026-09-01"), "2026-11-01")).toBe("2026-10");
  });
});

describe("periodForBillingMonth: the business rule", () => {
  // The table of docs/fix-periodos-anticipado.md.
  it.each([
    ["anticipado mensual 2026-09-01, generado 2026-11", monthly("advance", "2026-09-01"), "2026-11", "2026-11"],
    ["anticipado mensual 2026-09-15, generado 2026-12", monthly("advance", "2026-09-15"), "2026-12", "2026-12"],
    ["anticipado mensual 2026-12-01, generado 2027-01 (cruce de año)", monthly("advance", "2026-12-01"), "2027-01", "2027-01"],
    ["vencido mensual 2026-09-01, generado 2026-11", monthly("arrears", "2026-09-01"), "2026-11", "2026-10"],
    ["vencido mensual 2026-09-01, generado 2027-01 (cruce de año)", monthly("arrears", "2026-09-01"), "2027-01", "2026-12"],
    ["anticipado anual 2026-10-01, generado 2026-10", annual("advance", "2026-10-01"), "2026-10", "2026-10"],
  ])("%s", (_label, service, generated, expected) => {
    expect(periodForBillingMonth(service, generated)).toBe(expected);
  });

  it("nothing before the start", () => {
    expect(periodForBillingMonth(monthly("advance", "2026-09-01"), "2026-08")).toBeNull();
    expect(periodForBillingMonth(monthly("advance", "2026-12-01"), "2026-11")).toBeNull();
    // Vencido: the start month itself is billed the month after.
    expect(periodForBillingMonth(monthly("arrears", "2026-09-01"), "2026-09")).toBeNull();
    expect(periodForBillingMonth(monthly("arrears", "2026-09-15"), "2026-10")).toBe("2026-09");
    // Started mid-month: that month is still billed.
    expect(periodForBillingMonth(monthly("advance", "2026-09-30"), "2026-09")).toBe("2026-09");
  });

  it("nothing after the end", () => {
    const ended = monthly("advance", "2026-09-01", "2026-11-30");
    expect(periodForBillingMonth(ended, "2026-11")).toBe("2026-11");
    expect(periodForBillingMonth(ended, "2026-12")).toBeNull();
    // Vencido: the last month is billed the month after it ends.
    const endedArrears = monthly("arrears", "2026-09-01", "2026-11-30");
    expect(periodForBillingMonth(endedArrears, "2026-12")).toBe("2026-11");
    expect(periodForBillingMonth(endedArrears, "2027-01")).toBeNull();
    // Ended on day 1: that month still counts.
    expect(periodForBillingMonth(monthly("advance", "2026-09-01", "2026-12-01"), "2026-12")).toBe("2026-12");
  });

  it("end of month (day 31) and February", () => {
    expect(periodForBillingMonth(monthly("advance", "2026-01-31"), "2026-02")).toBe("2026-02");
    expect(periodForBillingMonth(monthly("arrears", "2026-01-31"), "2026-02")).toBe("2026-01");
    expect(periodForBillingMonth(monthly("advance", "2026-01-31"), "2026-01")).toBe("2026-01");
    expect(periodForBillingMonth(monthly("arrears", "2026-02-28"), "2026-03")).toBe("2026-02");
    expect(periodForBillingMonth(monthly("advance", "2028-02-29"), "2028-02")).toBe("2028-02");
    expect(periodForBillingMonth(monthly("advance", "2026-09-01", "2027-02-28"), "2027-02")).toBe("2027-02");
  });

  it("annual anticipado: at the start and every 12 months", () => {
    const service = annual("advance", "2026-10-01");
    expect(periodForBillingMonth(service, "2026-10")).toBe("2026-10");
    expect(periodForBillingMonth(service, "2026-11")).toBeNull();
    expect(periodForBillingMonth(service, "2027-09")).toBeNull();
    expect(periodForBillingMonth(service, "2027-10")).toBe("2027-10");
    expect(periodForBillingMonth(service, "2025-10")).toBeNull();
    expect(periodForBillingMonth(annual("advance", "2026-10-01", "2027-09-30"), "2027-10")).toBeNull();
  });

  it("annual vencido: the month the year ends", () => {
    // Day 1: the year ends the day before, in the previous month.
    expect(periodForBillingMonth(annual("arrears", "2026-10-01"), "2027-09")).toBe("2026-10");
    expect(periodForBillingMonth(annual("arrears", "2026-10-01"), "2027-10")).toBeNull();
    // Mid-month: it ends in the same month a year later.
    expect(periodForBillingMonth(annual("arrears", "2026-10-15"), "2027-10")).toBe("2026-10");
    // Leap day.
    expect(periodForBillingMonth(annual("advance", "2028-02-29"), "2029-02")).toBe("2029-02");
    expect(periodForBillingMonth(annual("arrears", "2028-02-29"), "2029-02")).toBe("2028-02");
  });

  it("billingMonthForPeriod is the inverse", () => {
    const services = [
      monthly("advance", "2026-01-15"),
      monthly("arrears", "2026-01-15"),
      annual("advance", "2026-07-01"),
      annual("arrears", "2026-07-01"),
      annual("arrears", "2026-07-20"),
    ];
    for (const service of services) {
      for (let i = 0; i < 30; i += 1) {
        const billing = addMonths("2026-01", i);
        const period = periodForBillingMonth(service, billing);
        if (period) expect(billingMonthForPeriod(service, period)).toBe(billing);
      }
    }
  });
});

describe("planPeriodRecalculation", () => {
  let seq = 0;
  const cycle = (period: string, billingMonth: string, status: string, extra: Partial<RecalcCycle> = {}): RecalcCycle => {
    seq += 1;
    return {
      id: `c${String(seq).padStart(3, "0")}`,
      period: `${period}-01`,
      billingMonth: `${billingMonth}-01`,
      status,
      hasInvoice: status === "invoiced" || status === "collected",
      poolIds: [],
      createdAt: `2026-01-01T00:00:${String(seq).padStart(2, "0")}Z`,
      ...extra,
    };
  };

  it("nothing to do when every period follows the rule", () => {
    const plan = planPeriodRecalculation(monthly("advance", "2026-09-01"), [
      cycle("2026-09", "2026-09", "collected"),
      cycle("2026-10", "2026-10", "invoiced"),
      cycle("2026-11", "2026-11", "pending_invoice"),
    ]);
    expect(plan).toEqual({ rows: [], moves: [], deletes: [], blocked: 0 });
  });

  it("vencido -> anticipado, like Microsoft SIMTA in prod", () => {
    // Keys of the old rule (due in M, period M-1) plus the November cycle
    // the re-sync created after the switch.
    const aug = cycle("2026-08", "2026-09", "collected");
    const sep = cycle("2026-09", "2026-10", "invoiced");
    const oct = cycle("2026-10", "2026-11", "invoiced");
    const dup = cycle("2026-11", "2026-11", "pending_invoice", { hasInvoice: false });
    const plan = planPeriodRecalculation(monthly("advance", "2025-12-05"), [aug, sep, oct, dup]);

    expect(plan.deletes).toEqual([{ id: dup.id, keeper_id: oct.id }]);
    expect(plan.moves).toEqual([
      { id: sep.id, period: "2026-10-01" },
      { id: oct.id, period: "2026-11-01" },
    ]);
    const byId = Object.fromEntries(plan.rows.map((r) => [r.id, r]));
    expect(byId[aug.id]).toMatchObject({ action: "blocked_collected", currentPeriod: "2026-08", correctPeriod: "2026-09" });
    expect(plan.blocked).toBe(1);
  });

  it("with includeCollected, collected cycles are re-labelled too (label only), and the pools to split again", () => {
    const aug = cycle("2026-08", "2026-09", "collected", { poolIds: ["pool-aug"] });
    const sep = cycle("2026-09", "2026-10", "invoiced", { poolIds: ["pool-sep"] });
    const oct = cycle("2026-10", "2026-11", "pending_invoice", { poolIds: ["pool-oct"] });
    const dup = cycle("2026-11", "2026-11", "pending_invoice", { hasInvoice: false, poolIds: ["pool-nov"] });
    const service = monthly("advance", "2024-06-04");
    const pools = ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"].map((month) => ({
      id: `pool-${month}`,
      period: `${month}-01`,
      currency: "CLP",
    }));

    const plan = planPeriodRecalculation(service, [aug, sep, oct, dup], { includeCollected: true });
    expect(plan.blocked).toBe(0);
    expect(plan.moves).toEqual([
      { id: aug.id, period: "2026-09-01" },
      { id: sep.id, period: "2026-10-01" },
      { id: oct.id, period: "2026-11-01" },
    ]);
    expect(plan.rows.find((r) => r.id === aug.id)).toMatchObject({ action: "move", labelOnly: true });
    expect(plan.rows.find((r) => r.id === sep.id)?.labelOnly).toBeUndefined();
    const all = [aug, sep, oct, dup];
    // Every month a cycle leaves or enters: Aug..Nov. August is left with
    // no cycle of the service (re-splitting it would drop the service).
    const withPools = poolsToResplit(plan, pools, all);
    expect(withPools.resplit.map((p) => p.period)).toEqual(["2026-09-01", "2026-10-01", "2026-11-01"]);
    expect(withPools.keep.map((p) => p.period)).toEqual(["2026-08-01"]);

    // Without it: the collected August cycle stays, so August is untouched,
    // but September is vacated and must keep its split.
    const without = planPeriodRecalculation(service, all);
    const withoutPools = poolsToResplit(without, pools, all);
    expect(withoutPools.resplit.map((p) => p.period)).toEqual(["2026-10-01", "2026-11-01"]);
    expect(withoutPools.keep.map((p) => p.period)).toEqual(["2026-09-01"]);
  });

  it("the duplicate hands its MS-pool shares to the keeper (TREI), unless both share a pool", () => {
    const oct = cycle("2026-10", "2026-11", "pending_invoice", { poolIds: ["pool-oct"] });
    const dup = cycle("2026-11", "2026-11", "pending_invoice", { poolIds: ["pool-nov"] });
    const plan = planPeriodRecalculation(monthly("advance", "2024-06-04"), [oct, dup]);
    expect(plan.deletes).toEqual([{ id: dup.id, keeper_id: oct.id }]);
    expect(plan.rows.find((r) => r.id === dup.id)?.poolShares).toBe(1);
    expect(plan.moves).toEqual([{ id: oct.id, period: "2026-11-01" }]);

    const same = planPeriodRecalculation(monthly("advance", "2024-06-04"), [
      cycle("2026-10", "2026-11", "pending_invoice", { poolIds: ["pool-nov"] }),
      cycle("2026-11", "2026-11", "pending_invoice", { poolIds: ["pool-nov"] }),
    ]);
    expect(same.deletes).toEqual([]);
    expect(same.rows.every((r) => r.action === "conflict")).toBe(true);
  });

  it("two invoiced cycles for one month are left to a person, and pin the chain behind (EBCO)", () => {
    const sep = cycle("2026-09", "2026-10", "invoiced");
    const oct = cycle("2026-10", "2026-11", "invoiced");
    const nov = cycle("2026-11", "2026-11", "invoiced");
    const plan = planPeriodRecalculation(monthly("advance", "2026-07-01"), [sep, oct, nov]);
    expect(plan.moves).toEqual([]);
    expect(plan.deletes).toEqual([]);
    expect(plan.rows.map((r) => [r.id, r.action])).toEqual([
      [sep.id, "conflict"],
      [oct.id, "conflict"],
      [nov.id, "conflict"],
    ]);
  });

  it("anticipado -> vencido moves periods back, oldest first is irrelevant: the database orders them", () => {
    const sep = cycle("2026-09", "2026-09", "pending_invoice");
    const oct = cycle("2026-10", "2026-10", "pending_invoice");
    const plan = planPeriodRecalculation(monthly("arrears", "2026-08-01"), [sep, oct]);
    expect(plan.moves).toEqual([
      { id: sep.id, period: "2026-08-01" },
      { id: oct.id, period: "2026-09-01" },
    ]);
  });

  it("a voided cycle keeps its period: a move onto it is a conflict", () => {
    const voided = cycle("2026-11", "2026-12", "void");
    const oct = cycle("2026-10", "2026-11", "pending_invoice");
    const plan = planPeriodRecalculation(monthly("advance", "2026-01-01"), [voided, oct]);
    expect(plan.moves).toEqual([]);
    expect(plan.rows).toEqual([expect.objectContaining({ id: oct.id, action: "conflict" })]);
  });

  it("a month the rule no longer generates is flagged, not guessed", () => {
    // Annual whose start month changed from July to March.
    const july = cycle("2026-07", "2026-07", "pending_invoice");
    const plan = planPeriodRecalculation(annual("advance", "2026-03-01"), [july]);
    expect(plan.rows).toEqual([expect.objectContaining({ action: "no_rule", correctPeriod: null })]);
    expect(plan.moves).toEqual([]);
  });
});
