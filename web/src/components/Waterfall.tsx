import Link from "next/link";
import { Money } from "@/components/Money";

/** A part of the general costs shown under its row (e.g. the recurring expenses, with how much is still estimated). */
export type WaterfallGeneralDetail = {
  label: string;
  value: number;
  /** Part of `value` that is still an estimate. */
  estimated?: number;
  href?: string;
};

export function Waterfall({
  currency,
  netSales,
  directCosts,
  directMargin,
  generalCosts,
  operatingResult,
  generalDetail,
}: {
  currency: string;
  netSales: number;
  directCosts: number;
  directMargin: number;
  generalCosts: number;
  operatingResult: number;
  generalDetail?: WaterfallGeneralDetail;
}) {
  const base = netSales !== 0 ? netSales : 1;
  const rows = [
    { label: "Ventas netas", value: netSales, bold: false },
    { label: "− Costos directos", value: directCosts, bold: false },
    { label: "Margen directo", value: directMargin, bold: true },
    { label: "− Costos generales", value: generalCosts, bold: false },
    { label: "Resultado operativo", value: operatingResult, bold: true, final: true },
  ];

  return (
    <div className="flex flex-col gap-3">
      {rows.map((row) => (
        <div key={row.label} className="flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <span
              className={`text-[13px] ${row.bold ? "font-semibold text-[var(--color-ink)]" : "text-[var(--color-ink-2)]"}`}
            >
              {row.label}
            </span>
            <Money
              value={row.value}
              currency={currency}
              className={`text-[13px] ${
                row.final
                  ? "font-semibold text-[var(--color-accent-strong)]"
                  : row.bold
                    ? "font-semibold text-[var(--color-ink)]"
                    : "text-[var(--color-ink)]"
              }`}
            />
          </div>
          {row.label === "− Costos generales" && generalDetail && Math.abs(generalDetail.value) >= 0.005 ? (
            <div className="flex items-center justify-between pl-3 text-[11.5px] text-[var(--color-muted)]">
              {generalDetail.href ? (
                <Link href={generalDetail.href} className="text-[var(--color-accent-strong)]">
                  {generalDetail.label}
                </Link>
              ) : (
                <span>{generalDetail.label}</span>
              )}
              <span className="flex items-center gap-1.5">
                <Money value={generalDetail.value} currency={currency} showCurrency={false} />
                {generalDetail.estimated && Math.abs(generalDetail.estimated) >= 0.005 ? (
                  <span className="text-[var(--color-warning-ink)]">
                    (<Money value={generalDetail.estimated} currency={currency} showCurrency={false} /> estimado)
                  </span>
                ) : null}
              </span>
            </div>
          ) : null}
          <div className="h-1.5 w-full rounded-full bg-[var(--color-hairline-soft)]">
            <div
              className="h-1.5 rounded-full bg-[var(--color-accent-bright)]"
              style={{
                width: `${Math.max(0, Math.min(100, (Math.abs(row.value) / Math.abs(base)) * 100))}%`,
              }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}
