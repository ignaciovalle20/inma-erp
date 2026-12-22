import "server-only";

import { cache } from "react";
import type { User } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import type { ExistingDocument, JobBalance, LegacyDocument } from "@/lib/nubox";
import type { MsLicenseInvoice, MsLicensePool, PoolCohortCycle, PoolShareProposal } from "@/lib/msLicensePool";
import { otherLicenseInvoicesOfMonth } from "@/lib/msLicensePool";
import { staleDueCutoff } from "@/lib/pending";
import { fetchAllPages } from "@/lib/pagination";
import { selectAll } from "@/lib/pagination";
import { describeTechnicianError, isBacking, readDefaultRates, type Backing, type DefaultRates } from "@/lib/technicians";
import { boardMonthOf } from "@/lib/recurringServicePending";
import { costAllocationShare, quotedTotal } from "@/lib/projectSummary";
import {
  attributeSale,
  attributedTo,
  describeSaleLinks,
  loadAttributionAllocations,
  type LinkedService,
  type SalePart,
} from "@/lib/salesAttribution";

/** What the Área column says for a document whose parts land in more than one area. */
export const MULTIPLE_AREAS_LABEL = "Varias";

export type UserCompany = {
  id: string;
  name: string;
  country: string | null;
  currency: string;
  active: boolean;
  role: string;
};

/**
 * Returns the current authenticated user, or null. Reused by later
 * epics' Server Components/Actions to check auth state.
 *
 * `supabase.auth.getUser()` is a real network round-trip to Supabase
 * Auth (it revalidates the JWT server-side, unlike the local
 * `getSession()` client method) -- and it's called by nearly every DAL
 * function below. Wrapped in React's `cache()` so every call during a
 * single request/render (e.g. a layout and its page both checking
 * auth) shares one round-trip instead of one each.
 */
export const getSession = cache(async (): Promise<User | null> => {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  return user;
});

/**
 * Returns the companies the current user holds a membership for, via
 * RLS-scoped queries (no client-side filtering). Empty array covers
 * both "no session" and "no memberships".
 */
export const getUserCompanies = cache(async (): Promise<UserCompany[]> => {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("company_memberships")
    .select("role, companies (id, name, country, currency, active)");

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data
    .filter(
      (
        row,
      ): row is typeof row & {
        companies: {
          id: string;
          name: string;
          country: string | null;
          currency: string;
          active: boolean;
        };
      } => row.companies !== null,
    )
    .map((row) => ({
      id: row.companies.id,
      name: row.companies.name,
      country: row.companies.country,
      currency: row.companies.currency,
      active: row.companies.active,
      role: row.role,
    }));
});

export type Company = {
  id: string;
  name: string;
  country: string | null;
  tax_id: string | null;
  currency: string;
  active: boolean;
};

/**
 * Returns a single company by id (RLS-scoped to the caller's
 * memberships) plus the caller's role for it, or null if not found /
 * not a member. Used by the edit page to gate access and prefill the
 * form. Cached per request/companyId -- called by both a company
 * section's layout and every page under it.
 */
export const getCompanyForEdit = cache(async (
  companyId: string,
): Promise<{ company: Company; role: string } | null> => {
  const user = await getSession();

  if (!user) {
    return null;
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("company_memberships")
    .select(
      "role, companies (id, name, country, tax_id, currency, active)",
    )
    .eq("company_id", companyId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  const company = Array.isArray(data.companies)
    ? data.companies[0]
    : data.companies;

  if (!company) {
    return null;
  }

  return { company, role: data.role };
});

export type Client = {
  id: string;
  company_id: string;
  name: string;
  tax_id: string | null;
  country: string | null;
  notes: string | null;
  active: boolean;
  invoiceable: boolean;
  monthly: boolean;
};

/**
 * Returns the clients for a company, RLS-scoped (no client-side
 * filtering). Empty array covers "no session", "not a member", and
 * "member with zero clients" alike -- callers that need to distinguish
 * "not a member" for a redirect should gate with getCompanyForEdit
 * first, as the clients list page does.
 */
export const getClients = cache(async (companyId: string): Promise<Client[]> => {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("clients")
    .select("id, company_id, name, tax_id, country, notes, active, invoiceable, monthly")
    .eq("company_id", companyId)
    .order("name");

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data;
});

/**
 * Returns a single client scoped to a company (RLS-scoped), or null if
 * not found / caller isn't a member of that company. Used by the edit
 * page, which relies entirely on RLS to reject non-members.
 */
export async function getClientForEdit(
  companyId: string,
  clientId: string,
): Promise<Client | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data, error } = await supabase
    .from("clients")
    .select("id, company_id, name, tax_id, country, notes, active, invoiceable, monthly")
    .eq("company_id", companyId)
    .eq("id", clientId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  return data;
}

/**
 * Case-insensitive substring match against existing client names in a
 * company -- powers the non-blocking near-duplicate-name warning on
 * create. Not a data-integrity rule: a UX warning only (see Story 1.3
 * Design Notes).
 *
 * Checked both directions (does the new name contain an existing one,
 * or vice versa) so e.g. "Acme Corp" vs "Acme Corporation" catches each
 * other regardless of which was entered first -- a single-direction
 * `ilike` would miss the case where the new name is the longer one.
 */
export async function findSimilarClients(
  companyId: string,
  name: string,
): Promise<Pick<Client, "id" | "name">[]> {
  const user = await getSession();
  const supabase = await createClient();

  const trimmed = name.trim();

  if (!user || !trimmed) {
    return [];
  }

  const { data, error } = await supabase
    .from("clients")
    .select("id, name")
    .eq("company_id", companyId);

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  const needle = trimmed.replace(/\s+/g, " ").toLowerCase();

  return data.filter(({ name: existingName }) => {
    const haystack = existingName.replace(/\s+/g, " ").toLowerCase();
    return haystack.includes(needle) || needle.includes(haystack);
  });
}

export type ClientAlias = {
  id: string;
  company_id: string;
  external_name: string;
  client_id: string;
};

/**
 * Returns the CSV-import client-name aliases for a company (Story:
 * import client resolution). `external_name` is stored normalized
 * (trimmed + lowercased) -- callers should normalize a CSV row's
 * client name the same way before looking it up in this list.
 */
export const getClientAliases = cache(
  async (companyId: string): Promise<ClientAlias[]> => {
    const user = await getSession();

    if (!user) {
      return [];
    }

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("client_aliases")
      .select("id, company_id, external_name, client_id")
      .eq("company_id", companyId);

    if (error || !data) {
      if (error) {
        console.error(error);
      }
      return [];
    }

    return data;
  },
);

export type PersonnelType = "employee" | "partner" | "contractor";

export type Personnel = {
  id: string;
  company_id: string;
  name: string;
  type: PersonnelType;
  active: boolean;
  // The ficha of an external technician (type 'contractor'); empty for the rest.
  tax_id: string | null;
  payment_document: string | null;
  /** Chile: "Respaldo habitual" (factura, boleta, none). */
  default_backing: Backing;
  default_rates: DefaultRates;
  payment_details: string | null;
};

const PERSONNEL_COLUMNS =
  "id, company_id, name, type, active, tax_id, payment_document, default_backing, default_rates, payment_details";

function toPersonnel(row: {
  id: string;
  company_id: string;
  name: string;
  type: PersonnelType;
  active: boolean;
  tax_id: string | null;
  payment_document: string | null;
  default_backing: unknown;
  default_rates: unknown;
  payment_details: string | null;
}): Personnel {
  return {
    ...row,
    default_backing: isBacking(row.default_backing) ? row.default_backing : "none",
    default_rates: readDefaultRates(row.default_rates),
  };
}

/**
 * Returns the personnel roster for a company, RLS-scoped (no
 * client-side filtering). Empty array covers "no session", "not a
 * member", and "member with zero personnel" alike -- callers that need
 * to distinguish "not a member" for a redirect should gate with
 * getCompanyForEdit first, as the personnel list page does.
 *
 * A failed query THROWS (like the technician readers): returning [] made
 * "the database is missing a column" look like "there is no personnel", and
 * the screens then sent people to create a person they already had.
 */
export const getPersonnel = cache(async (companyId: string): Promise<Personnel[]> => {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return [];
  }

  const { data, error } = await supabase
    .from("personnel")
    .select(PERSONNEL_COLUMNS)
    .eq("company_id", companyId)
    .order("name");

  if (error) {
    console.error(error);
    throw new Error(`No se pudo leer el personal: ${describeTechnicianError(error.message)}`);
  }

  return (data ?? []).map(toPersonnel);
});

/**
 * Returns a single person scoped to a company (RLS-scoped), or null if
 * not found / caller isn't a member of that company. Used by the edit
 * page, which relies entirely on RLS to reject non-members.
 */
export const getPersonnelForEdit = cache(async (
  companyId: string,
  personnelId: string,
): Promise<Personnel | null> => {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data, error } = await supabase
    .from("personnel")
    .select(PERSONNEL_COLUMNS)
    .eq("company_id", companyId)
    .eq("id", personnelId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  return toPersonnel(data);
});

export type PersonnelCost = {
  id: string;
  personnel_id: string;
  period: string;
  amount: number;
  currency: string;
};

/**
 * Returns the monthly cost records for a person, RLS-scoped (join
 * through personnel.company_id). Empty array covers "no session", "not
 * a member of that person's company", and "person with zero cost
 * records" alike -- callers that need to distinguish "not
 * found/not a member" for a redirect should gate with
 * getPersonnelForEdit first, as the costs list page does.
 */
export async function getPersonnelCosts(
  personnelId: string,
): Promise<PersonnelCost[]> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return [];
  }

  const { data, error } = await selectAll(supabase
    .from("personnel_costs")
    .select("id, personnel_id, period, amount, currency")
    .eq("personnel_id", personnelId)
    .order("period", { ascending: false }));

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data;
}

/**
 * Returns a single personnel cost record scoped to a company and person
 * (RLS-scoped, plus an explicit join check), or null if not found /
 * caller isn't a member. Used by the allocate page to fetch the cost's
 * total `amount` for the remainder calculation.
 */
export async function getPersonnelCostForEdit(
  companyId: string,
  personnelId: string,
  personnelCostId: string,
): Promise<PersonnelCost | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data, error } = await supabase
    .from("personnel_costs")
    .select("id, personnel_id, period, amount, currency")
    .eq("id", personnelCostId)
    .eq("personnel_id", personnelId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  // Confirm the person actually belongs to companyId -- mirrors the
  // "person belongs to this company" check done elsewhere (e.g.
  // createPersonnelCost) rather than trusting the URL segment alone.
  const person = await getPersonnelForEdit(companyId, personnelId);

  if (!person) {
    return null;
  }

  return data;
}

export type WorkAllocation = {
  id: string;
  personnel_cost_id: string;
  project_id: string;
  amount: number;
  hours: number | null;
};

export type WorkAllocationWithProjectName = WorkAllocation & {
  project_name: string | null;
};

/**
 * Returns the work allocations for a personnel cost, RLS-scoped, joined
 * with the target project's name. Used by the allocate page to show
 * existing allocations and compute the unallocated remainder.
 */
export async function getWorkAllocations(
  personnelCostId: string,
): Promise<WorkAllocationWithProjectName[]> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return [];
  }

  const { data, error } = await selectAll(supabase
    .from("work_allocations")
    .select("id, personnel_cost_id, project_id, amount, hours, projects (name)")
    .eq("personnel_cost_id", personnelCostId)
    .order("created_at"));

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data.map((row) => {
    const project = Array.isArray(row.projects) ? row.projects[0] : row.projects;

    return {
      id: row.id,
      personnel_cost_id: row.personnel_cost_id,
      project_id: row.project_id,
      amount: row.amount,
      hours: row.hours,
      project_name: project?.name ?? null,
    };
  });
}

/**
 * Computes the unallocated remainder of a personnel cost -- total
 * `amount` minus the sum of its work allocations. Always returned
 * explicitly (never omitted or treated as zero when it isn't), per the
 * spec's "never silently dropped" requirement.
 */
export function getWorkAllocationRemainder(
  totalAmount: number,
  allocations: WorkAllocation[],
): number {
  const allocatedSum = allocations.reduce((sum, a) => sum + a.amount, 0);
  return totalAmount - allocatedSum;
}

export type RecurringServicePeriodicity = "monthly" | "annual";

const RECURRING_SERVICE_COLUMNS =
  "id, company_id, client_id, name, reference_amount, pricing_mode, unit_price, default_quantity, currency, periodicity, start_date, end_date, active, business_area_id, service_type, invoicing_mode, due_day, due_month, status, fixed_cost, cost_periodicity, supplier_id, uses_cost_pool, quote_ref, country, requires_invoice, notes";

export type RecurringService = {
  id: string;
  company_id: string;
  client_id: string;
  name: string;
  // 20261016010000: the old `price`. Only projects and pre-fills each
  // period's expected amount; null = no reference. Per unit: unit_price x
  // default_quantity (computed by the database).
  reference_amount: number | null;
  pricing_mode: "fixed" | "per_unit";
  unit_price: number | null;
  default_quantity: number | null;
  currency: string;
  periodicity: RecurringServicePeriodicity;
  start_date: string;
  end_date: string | null;
  active: boolean;
  // Added in the servicios-recurrentes redesign (Phase 2). `status`
  // (active/paused/cancelled) is the source of truth -- the monthly job
  // and the list read it; the edit action derives the legacy `active`
  // boolean from it, and new services start as active/true by default
  // (see 20260922010000's migration notes).
  business_area_id: string | null;
  service_type: string | null;
  invoicing_mode: string;
  due_day: number | null;
  // Annual services: derived by the database from start_date and the mode
  // (20261020020000) -- the month the anniversary period starts (advance)
  // or ends (arrears).
  due_month: number | null;
  status: string;
  // 20261020010000: fixed cost net of VAT per cost period, paid monthly or
  // on each anniversary (cost_periodicity, independent of `periodicity`);
  // the supplier whose invoices are allocated to its cost periods.
  fixed_cost: number | null;
  cost_periodicity: "monthly" | "annual";
  supplier_id: string | null;
  uses_cost_pool: boolean;
  quote_ref: string | null;
  // 20261002010000: country is copied from the company by a DB trigger
  // (never edited in the UI); requires_invoice=false starts each cycle
  // as pending collection; notes is the card's free-text detail.
  country: string | null;
  requires_invoice: boolean;
  notes: string | null;
};

export type RecurringServiceWithClient = RecurringService & {
  client_name: string | null;
};

/**
 * Returns the recurring services for a company, RLS-scoped (no
 * client-side filtering), joined with the client's name for display.
 * Empty array covers "no session", "not a member", and "member with
 * zero recurring services" alike -- callers that need to distinguish
 * "not a member" for a redirect should gate with getCompanyForEdit
 * first, as the recurring services list page does.
 */
export const getRecurringServices = cache(async (
  companyId: string,
): Promise<RecurringServiceWithClient[]> => {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return [];
  }

  const { data, error } = await supabase
    .from("recurring_services")
    .select(`${RECURRING_SERVICE_COLUMNS}, clients(name)`)
    .eq("company_id", companyId)
    .order("name");

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data.map((row) => {
    const { clients, ...rest } = row as typeof row & {
      clients: { name: string } | { name: string }[] | null;
    };
    const client = Array.isArray(clients) ? clients[0] : clients;
    return { ...rest, client_name: client?.name ?? null };
  });
});

/**
 * Returns a single recurring service scoped to a company (RLS-scoped),
 * or null if not found / caller isn't a member of that company. Used
 * by the edit page, which relies entirely on RLS to reject
 * non-members.
 */
export async function getRecurringServiceForEdit(
  companyId: string,
  recurringServiceId: string,
): Promise<RecurringService | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data, error } = await supabase
    .from("recurring_services")
    .select(RECURRING_SERVICE_COLUMNS)
    .eq("company_id", companyId)
    .eq("id", recurringServiceId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  return data;
}

export type RecurringServiceOccurrenceStatus =
  | "pending_invoice"
  | "invoiced"
  | "pending_collection"
  | "collected"
  | "void";

/**
 * One billing cycle with what its board card shows of the parent
 * service and client.
 */
export type RecurringServiceOccurrenceRow = {
  id: string;
  recurring_service_id: string;
  period: string;
  /** Month (day 1) it was generated for: to invoice / collect (20261130020000). */
  billing_month: string;
  invoice_due_date: string | null;
  collection_due_date: string | null;
  amount: number;
  currency: string;
  status: RecurringServiceOccurrenceStatus;
  invoiced_at: string | null;
  collected_at: string | null;
  note: string | null;
  sales_document_id: string | null;
  // Invoice matching (20261005010000): 'no_match' / 'multiple' = needs a
  // manual link ("revisar vínculo"); 'dismissed' = reviewed, no invoice.
  link_review: "no_match" | "multiple" | "dismissed" | null;
  sales_document_number: string | null;
  /**
   * From its confirmed allocations (recurring_service_period_summary): what
   * was billed and how much of it is still unpaid, in the cycle's currency;
   * null when no invoice is allocated. invoice_count: how many invoices.
   * See cycleMoney (lib/recurringServicePending.ts) for which one counts.
   */
  billed_amount: number | null;
  unpaid_amount: number | null;
  invoice_count: number;
  service_name: string;
  service_type: string | null;
  service_periodicity: RecurringServicePeriodicity;
  service_invoicing_mode: string;
  service_due_day: number | null;
  service_due_month: number | null;
  service_notes: string | null;
  service_quote_ref: string | null;
  service_requires_invoice: boolean;
  client_id: string | null;
  client_name: string | null;
};

/** Kept for the existing callers; same shape. */
export type PendingRecurringServiceOccurrence = RecurringServiceOccurrenceRow;

const OCCURRENCE_COLUMNS =
  "id, recurring_service_id, period, billing_month, invoice_due_date, collection_due_date, amount, currency, status, invoiced_at, collected_at, note, sales_document_id, link_review, sales_documents(document_number), recurring_services!inner(company_id, client_id, name, service_type, periodicity, invoicing_mode, due_day, due_month, notes, quote_ref, requires_invoice, clients(name))";

type OccurrenceFilters = {
  statuses?: RecurringServiceOccurrenceStatus[];
  recurringServiceId?: string;
  /** Due in [dueFrom, dueTo), plus cycles with no due date at all. */
  dueFrom?: string;
  dueTo?: string;
};

function firstOf<T>(value: T | T[] | null | undefined): T | null {
  return (Array.isArray(value) ? value[0] : value) ?? null;
}

async function fetchRecurringServiceOccurrences(
  companyId: string,
  filters: OccurrenceFilters,
): Promise<RecurringServiceOccurrenceRow[]> {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  let query = supabase
    .from("recurring_service_occurrences")
    .select(OCCURRENCE_COLUMNS)
    .eq("recurring_services.company_id", companyId);

  if (filters.statuses) query = query.in("status", filters.statuses);
  if (filters.recurringServiceId) query = query.eq("recurring_service_id", filters.recurringServiceId);
  if (filters.dueFrom && filters.dueTo) {
    query = query.or(
      `and(invoice_due_date.gte.${filters.dueFrom},invoice_due_date.lt.${filters.dueTo}),invoice_due_date.is.null`,
    );
  }

  const { data, error } = await selectAll(
    query
      .order("invoice_due_date", { ascending: true, nullsFirst: false })
      .order("period", { ascending: true }),
  );

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  // What each cycle billed by allocation (a cycle may have several
  // invoices, and an invoice several cycles): the summary view, by id.
  const billing = new Map<string, { billed: number; unpaid: number; count: number }>();
  const linkedIds = data
    .filter((row) => row.sales_document_id)
    .map((row) => row.id as string);
  for (let i = 0; i < linkedIds.length; i += 150) {
    const { data: summaries, error: summaryError } = await supabase
      .from("recurring_service_period_summary")
      .select("recurring_service_period_id, billed_amount, unpaid_amount, confirmed_count")
      .in("recurring_service_period_id", linkedIds.slice(i, i + 150));
    if (summaryError) console.error(summaryError);
    for (const summary of summaries ?? []) {
      billing.set(summary.recurring_service_period_id as string, {
        billed: Number(summary.billed_amount),
        unpaid: Number(summary.unpaid_amount),
        count: Number(summary.confirmed_count),
      });
    }
  }

  return data.map((row) => {
    type EmbeddedService = {
      client_id: string;
      name: string;
      service_type: string | null;
      periodicity: RecurringServicePeriodicity;
      invoicing_mode: string;
      due_day: number | null;
      due_month: number | null;
      notes: string | null;
      quote_ref: string | null;
      requires_invoice: boolean;
      clients: { name: string } | { name: string }[] | null;
    };
    const billed = billing.get(row.id as string);
    const { recurring_services, sales_documents, ...rest } = row as typeof row & {
      recurring_services: EmbeddedService | EmbeddedService[];
      sales_documents: { document_number: string | null } | { document_number: string | null }[] | null;
    };
    const service = firstOf(recurring_services);
    const client = firstOf(service?.clients);

    return {
      ...rest,
      amount: Number(rest.amount),
      status: rest.status as RecurringServiceOccurrenceStatus,
      link_review: (rest.link_review ?? null) as RecurringServiceOccurrenceRow["link_review"],
      sales_document_number: firstOf(sales_documents)?.document_number ?? null,
      billed_amount: billed && billed.count > 0 ? billed.billed : null,
      unpaid_amount: billed && billed.count > 0 ? billed.unpaid : null,
      invoice_count: billed?.count ?? (rest.sales_document_id ? 1 : 0),
      service_name: service?.name ?? "Servicio desconocido",
      service_type: service?.service_type ?? null,
      service_periodicity: service?.periodicity ?? "monthly",
      service_invoicing_mode: service?.invoicing_mode ?? "advance",
      service_due_day: service?.due_day ?? null,
      service_due_month: service?.due_month ?? null,
      service_notes: service?.notes ?? null,
      service_quote_ref: service?.quote_ref ?? null,
      service_requires_invoice: service?.requires_invoice ?? true,
      client_id: service?.client_id ?? null,
      client_name: client?.name ?? null,
    };
  });
}

/**
 * The cycles a company still needs to act on (to invoice or to collect),
 * any month -- powers the "Deuda" view and the service list's badges.
 * Ordered by due date (most overdue first), undated last.
 */
export const getPendingRecurringServiceOccurrences = cache(async (
  companyId: string,
): Promise<RecurringServiceOccurrenceRow[]> =>
  fetchRecurringServiceOccurrences(companyId, {
    statuses: ["pending_invoice", "invoiced", "pending_collection"],
  }),
);

/**
 * The cycles shown on the month board for `month` ("YYYY-MM"): those due
 * that month (see boardMonthOf for cycles without a due date).
 */
export async function getRecurringServiceOccurrencesForMonth(
  companyId: string,
  month: string,
): Promise<RecurringServiceOccurrenceRow[]> {
  const [year, m] = month.split("-").map(Number);
  const next = new Date(Date.UTC(year, m, 1)).toISOString().slice(0, 10);
  const rows = await fetchRecurringServiceOccurrences(companyId, {
    dueFrom: `${month}-01`,
    dueTo: next,
  });
  return rows.filter((row) => boardMonthOf(row) === month);
}

/** Every cycle of one service, newest period first (its history). */
export async function getRecurringServiceOccurrenceHistory(
  companyId: string,
  recurringServiceId: string,
): Promise<RecurringServiceOccurrenceRow[]> {
  const rows = await fetchRecurringServiceOccurrences(companyId, { recurringServiceId });
  return rows.sort((a, b) => (a.period < b.period ? 1 : a.period > b.period ? -1 : 0));
}

/**
 * Creates whatever cycles are missing for `month` ("YYYY-MM") in this
 * company -- idempotent (unique (service, period) + ON CONFLICT DO
 * NOTHING in generate_recurring_service_occurrences_for_month), so
 * opening a month twice never duplicates anything. Runs with the
 * caller's own session: RLS keeps it to companies they belong to.
 * Returns how many cycles it created, or null on error.
 */
export async function ensureRecurringServiceOccurrencesForMonth(
  companyId: string,
  month: string,
): Promise<number | null> {
  const user = await getSession();

  if (!user) {
    return null;
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("generate_recurring_service_occurrences_for_month", {
    p_month: `${month}-01`,
    p_company_id: companyId,
  });

  if (error) {
    console.error(error);
    return null;
  }

  return Array.isArray(data) ? data.length : 0;
}

export type RecurringServiceCostPool = {
  id: string;
  company_id: string;
  service_type: string;
  period: string;
  total_expense_amount: number;
  currency: string;
  supplier_id: string | null;
  /** The licenses invoice the pool splits (20261109010000); null when typed by hand. */
  cost_document_id: string | null;
};

export type RecurringServiceCostPoolWithSupplier = RecurringServiceCostPool & {
  supplier_name: string | null;
};

export type RecurringServiceCostPoolListRow = RecurringServiceCostPoolWithSupplier & {
  is_allocated: boolean;
};

const COST_POOL_COLUMNS =
  "id, company_id, service_type, period, total_expense_amount, currency, supplier_id, cost_document_id";

function mapCostPoolRow<T extends { suppliers: { name: string } | { name: string }[] | null }>(
  row: T,
): Omit<T, "suppliers"> & { supplier_name: string | null } {
  const { suppliers, ...rest } = row;
  const supplier = Array.isArray(suppliers) ? suppliers[0] : suppliers;
  return { ...rest, supplier_name: supplier?.name ?? null };
}

/**
 * Returns a company's recurring-service cost pools (RLS-scoped),
 * newest period first, each flagged with whether it's already been
 * allocated (see allocate_recurring_service_cost_pool -- allocations
 * are an insert-only snapshot, so "any row exists" is definitive,
 * fetched once for every pool rather than per-row to avoid N+1).
 */
export const getRecurringServiceCostPools = cache(async (
  companyId: string,
): Promise<RecurringServiceCostPoolListRow[]> => {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("recurring_service_cost_pools")
    .select(`${COST_POOL_COLUMNS}, suppliers(name)`)
    .eq("company_id", companyId)
    .order("period", { ascending: false });

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  const poolIds = data.map((row) => row.id);
  const allocatedPoolIds = new Set<string>();

  if (poolIds.length > 0) {
    const { data: allocations, error: allocationsError } = await selectAll(supabase
      .from("recurring_service_cost_allocations")
      .select("cost_pool_id")
      .in("cost_pool_id", poolIds));

    if (allocationsError) {
      console.error(allocationsError);
    } else {
      for (const row of allocations ?? []) {
        allocatedPoolIds.add(row.cost_pool_id);
      }
    }
  }

  return data.map((row) => ({
    ...mapCostPoolRow(row),
    is_allocated: allocatedPoolIds.has(row.id),
  }));
});

/**
 * What the cost forms need to warn that a document would be "cubierto por
 * pool" (point 5 of docs/verificacion-contable-2026-10-04.md): the company's
 * MS licenses pools and its MS licenses areas, the same ones the database
 * rule uses (ms_licenses_area_ids). When a query fails the lists come back
 * empty and `failed` says so: the form then says it could not check, instead
 * of looking like there is nothing to warn about. The database still marks
 * the document either way.
 */
export async function getMsLicenseCoverageContext(
  companyId: string,
): Promise<{ pools: MsLicensePool[]; msLicenseAreaIds: string[]; failed: boolean }> {
  const user = await getSession();

  if (!user) {
    return { pools: [], msLicenseAreaIds: [], failed: false };
  }

  const supabase = await createClient();
  const [poolsResult, areasResult] = await Promise.all([
    supabase
      .from("recurring_service_cost_pools")
      .select("id, period, supplier_id, cost_document_id, suppliers(name)")
      .eq("company_id", companyId)
      .eq("service_type", "ms_licenses"),
    supabase.rpc("ms_licenses_area_ids", { p_company_id: companyId }),
  ]);

  if (poolsResult.error) console.error(poolsResult.error);
  if (areasResult.error) console.error(areasResult.error);

  const pools: MsLicensePool[] = (poolsResult.data ?? []).map((row) => {
    const supplier = Array.isArray(row.suppliers) ? row.suppliers[0] : row.suppliers;
    return {
      id: row.id,
      period: row.period,
      supplierId: row.supplier_id,
      supplierName: supplier?.name ?? null,
      costDocumentId: row.cost_document_id ?? null,
    };
  });
  const msLicenseAreaIds = ((areasResult.data ?? []) as unknown[]).map((value) =>
    typeof value === "string" ? value : String((value as Record<string, unknown>).ms_licenses_area_ids),
  );

  return {
    pools,
    msLicenseAreaIds,
    failed: Boolean(poolsResult.error || areasResult.error),
  };
}

/**
 * Returns a single cost pool scoped to a company (RLS-scoped), or null
 * if not found / caller isn't a member. Used by the detail page, which
 * relies entirely on RLS to reject non-members.
 */
export async function getRecurringServiceCostPoolForDetail(
  companyId: string,
  costPoolId: string,
): Promise<RecurringServiceCostPoolWithSupplier | null> {
  const user = await getSession();

  if (!user) {
    return null;
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("recurring_service_cost_pools")
    .select(`${COST_POOL_COLUMNS}, suppliers(name)`)
    .eq("company_id", companyId)
    .eq("id", costPoolId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  return mapCostPoolRow(data);
}

export type RecurringServiceCostAllocationRow = {
  id: string;
  occurrence_id: string;
  allocated_amount: number;
  currency: string;
  /** The period's billed amount, or its expected amount while nothing is billed (see `basis`). */
  occurrence_amount: number;
  basis: "billed" | "expected";
  service_name: string;
  client_name: string | null;
};

/**
 * Returns the allocation rows for a cost pool (RLS-scoped via the
 * pool -> company_memberships join, 20260922010000), joined with the
 * client/service each occurrence belongs to for display. Ordered by
 * allocated amount descending -- the biggest shares are what a person
 * checking the split cares about first.
 */
export async function getRecurringServiceCostAllocations(
  costPoolId: string,
): Promise<RecurringServiceCostAllocationRow[]> {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await selectAll(supabase
    .from("recurring_service_cost_allocations")
    .select(
      "id, occurrence_id, allocated_amount, currency, recurring_service_occurrences!inner(amount, recurring_services(name, clients(name)))",
    )
    .eq("cost_pool_id", costPoolId)
    .order("allocated_amount", { ascending: false }));

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  const rows: RecurringServiceCostAllocationRow[] = data.map((row) => {
    type EmbeddedOccurrence = {
      amount: number;
      recurring_services:
        | { name: string; clients: { name: string } | { name: string }[] | null }
        | { name: string; clients: { name: string } | { name: string }[] | null }[]
        | null;
    };
    const { recurring_service_occurrences, ...rest } = row as typeof row & {
      recurring_service_occurrences: EmbeddedOccurrence | EmbeddedOccurrence[];
    };
    const occurrence = Array.isArray(recurring_service_occurrences)
      ? recurring_service_occurrences[0]
      : recurring_service_occurrences;
    const service = occurrence
      ? Array.isArray(occurrence.recurring_services)
        ? occurrence.recurring_services[0]
        : occurrence.recurring_services
      : null;
    const client = service
      ? Array.isArray(service.clients)
        ? service.clients[0]
        : service.clients
      : null;

    return {
      ...rest,
      occurrence_amount: occurrence?.amount ?? 0,
      basis: "expected" as const,
      service_name: service?.name ?? "Servicio desconocido",
      client_name: client?.name ?? null,
    };
  });

  // The split weighs what each period actually billed (its expected amount
  // while nothing is billed, 20261016010000): show that same base.
  const occurrenceIds = rows.map((row) => row.occurrence_id);
  if (occurrenceIds.length > 0) {
    const { data: summaries, error: summaryError } = await supabase
      .from("recurring_service_period_summary")
      .select("recurring_service_period_id, billed_amount")
      .in("recurring_service_period_id", occurrenceIds);
    if (summaryError) console.error(summaryError);
    const billed = new Map(
      (summaries ?? []).map((row) => [row.recurring_service_period_id as string, Number(row.billed_amount)]),
    );
    for (const row of rows) {
      const amount = billed.get(row.occurrence_id) ?? 0;
      if (amount > 0) {
        row.occurrence_amount = amount;
        row.basis = "billed";
      }
    }
  }

  return rows;
}

/**
 * The MS licenses supplier's documents from 2026-01 (ms_license_invoices,
 * migration 20261109010000): which are licenses invoices with their split,
 * and the suggested licenses invoice of each supplier-month that has none.
 * `failed` when the query did not answer, so a screen never reads "nothing to
 * split" from an error. Cached per request: the list, the banner and the
 * document page read it once.
 */
export const getMsLicenseInvoices = cache(async (
  companyId: string,
): Promise<{ invoices: MsLicenseInvoice[]; failed: boolean }> => {
  const user = await getSession();
  if (!user) return { invoices: [], failed: false };

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("ms_license_invoices", { p_company_id: companyId });
  if (error) {
    console.error(error);
    return { invoices: [], failed: true };
  }
  type Row = {
    cost_document_id: string;
    period: string;
    currency: string;
    supplier_id: string;
    supplier_name: string;
    document_type: string;
    document_number: string | null;
    document_date: string;
    net_amount: number | string;
    assigned: boolean;
    pool_id: string | null;
    pool_total: number | string | null;
    pool_allocated: boolean;
    legacy_pool_id: string | null;
    reference_net: number | string | null;
    suggested: boolean;
  };
  return {
    invoices: ((data ?? []) as Row[]).map((row) => ({
      documentId: row.cost_document_id,
      period: String(row.period).slice(0, 10),
      currency: row.currency,
      supplierId: row.supplier_id,
      supplierName: row.supplier_name,
      documentType: row.document_type,
      documentNumber: row.document_number,
      documentDate: String(row.document_date).slice(0, 10),
      netAmount: Number(row.net_amount),
      assigned: Boolean(row.assigned),
      poolId: row.pool_id,
      poolTotal: row.pool_total === null ? null : Number(row.pool_total),
      poolAllocated: Boolean(row.pool_allocated),
      legacyPoolId: row.legacy_pool_id,
      referenceNet: row.reference_net === null ? null : Number(row.reference_net),
      suggested: Boolean(row.suggested),
    })),
    failed: false,
  };
});

/**
 * The split of one licenses invoice before saving it: its net among the MS
 * clients of its month, with the same query the database saves with
 * (recurring_service_cost_pool_shares). The month's cycles of the pooled
 * services are created first (prepare_recurring_service_cost_pool_cycles,
 * idempotent, like the cron), so the preview and the split see the same
 * cycles. `unpooledServices`: MS licenses services that do not use the pool
 * and so take no part (Uruguay's Trimant/grupoAM until switched).
 * `otherInvoices`: licenses invoices already split for the same supplier and
 * month (marking this one too needs a confirmation).
 */
export async function getMsLicenseInvoiceProposal(
  companyId: string,
  costDocumentId: string,
): Promise<{
  invoice: MsLicenseInvoice | null;
  otherInvoices: MsLicenseInvoice[];
  shares: PoolShareProposal[];
  unpooledServices: string[];
  error: string | null;
}> {
  const empty = { invoice: null, otherInvoices: [], shares: [], unpooledServices: [], error: null };
  const user = await getSession();
  if (!user) return empty;

  const { invoices, failed } = await getMsLicenseInvoices(companyId);
  if (failed) return { ...empty, error: "No se pudieron leer las facturas del proveedor de licencias." };
  const invoice = invoices.find((row) => row.documentId === costDocumentId) ?? null;
  if (!invoice) return empty;
  const otherInvoices = otherLicenseInvoicesOfMonth(invoices, invoice);
  const month = { period: invoice.period, currency: invoice.currency, netTotal: invoice.netAmount };
  const period = invoice.period;
  if (invoice.poolId || invoice.netAmount <= 0) return { ...empty, invoice, otherInvoices };

  const supabase = await createClient();
  const prepared = await supabase.rpc("prepare_recurring_service_cost_pool_cycles", {
    p_company_id: companyId,
    p_service_type: "ms_licenses",
    p_period: period,
  });
  if (prepared.error) {
    console.error(prepared.error);
    return { ...empty, invoice, otherInvoices, error: "No se pudieron preparar los ciclos del mes." };
  }

  const [sharesResult, servicesResult] = await Promise.all([
    supabase.rpc("recurring_service_cost_pool_shares", {
      p_company_id: companyId,
      p_service_type: "ms_licenses",
      p_period: period,
      p_currency: month.currency,
      p_total: month.netTotal,
    }),
    supabase
      .from("recurring_services")
      .select("name, uses_cost_pool, status")
      .eq("company_id", companyId)
      .eq("service_type", "ms_licenses")
      .eq("status", "active"),
  ]);
  if (sharesResult.error || servicesResult.error) {
    console.error(sharesResult.error ?? servicesResult.error);
    return { ...empty, invoice, otherInvoices, error: "No se pudo calcular el reparto propuesto." };
  }

  type ShareRow = { occurrence_id: string; weight: number | string; basis: string; share: number | string };
  const shareRows = (sharesResult.data ?? []) as ShareRow[];
  const names = new Map<string, { serviceName: string; clientName: string | null }>();
  if (shareRows.length > 0) {
    type Service = { name: string; clients: { name: string } | { name: string }[] | null };
    const { data, error } = await supabase
      .from("recurring_service_occurrences")
      .select("id, recurring_services(name, clients(name))")
      .in("id", shareRows.map((row) => row.occurrence_id));
    if (error) console.error(error);
    for (const row of (data ?? []) as unknown as { id: string; recurring_services: Service | Service[] | null }[]) {
      const service = Array.isArray(row.recurring_services) ? row.recurring_services[0] : row.recurring_services;
      const client = service ? (Array.isArray(service.clients) ? service.clients[0] : service.clients) : null;
      names.set(row.id, { serviceName: service?.name ?? "Servicio", clientName: client?.name ?? null });
    }
  }

  return {
    invoice,
    otherInvoices,
    shares: shareRows
      .map((row) => ({
        occurrenceId: row.occurrence_id,
        serviceName: names.get(row.occurrence_id)?.serviceName ?? "Servicio",
        clientName: names.get(row.occurrence_id)?.clientName ?? null,
        weight: Number(row.weight),
        basis: (row.basis === "billed" ? "billed" : "expected") as "billed" | "expected",
        share: Number(row.share),
      }))
      .sort((a, b) => b.share - a.share),
    unpooledServices: ((servicesResult.data ?? []) as { name: string; uses_cost_pool: boolean }[])
      .filter((service) => !service.uses_cost_pool)
      .map((service) => service.name),
    error: null,
  };
}

/**
 * The cycles a pool is split among: same company, service type, month and
 * currency as allocate_recurring_service_cost_pool, voided ones included so
 * the page can tell a share left on a voided cycle (lib/msLicensePool.ts,
 * poolCoverageGaps). `failed` when the query did not answer: the page then
 * says it could not check instead of showing no warning.
 */
export async function getCostPoolCohort(pool: {
  company_id: string;
  service_type: string;
  period: string;
  currency: string;
}): Promise<{ cycles: PoolCohortCycle[]; failed: boolean }> {
  const user = await getSession();

  if (!user) {
    return { cycles: [], failed: false };
  }

  const supabase = await createClient();
  const { data, error } = await selectAll(supabase
    .from("recurring_service_occurrences")
    .select("id, status, amount, recurring_services!inner(name, company_id, service_type, uses_cost_pool, clients(name))")
    .eq("recurring_services.company_id", pool.company_id)
    .eq("recurring_services.service_type", pool.service_type)
    // Only the services that use the pool take part (20261108020000).
    .eq("recurring_services.uses_cost_pool", true)
    .eq("period", pool.period)
    .eq("currency", pool.currency)
    .order("id"));

  if (error) {
    console.error(error);
    return { cycles: [], failed: true };
  }

  type Service = { name: string; clients: { name: string } | { name: string }[] | null };
  const cycles = ((data ?? []) as unknown as {
    id: string;
    status: string;
    amount: number | string;
    recurring_services: Service | Service[] | null;
  }[]).map((row) => {
    const service = Array.isArray(row.recurring_services) ? row.recurring_services[0] : row.recurring_services;
    const client = service ? (Array.isArray(service.clients) ? service.clients[0] : service.clients) : null;
    return {
      occurrenceId: row.id,
      status: row.status,
      serviceName: service?.name ?? "Servicio desconocido",
      clientName: client?.name ?? null,
      amount: Number(row.amount),
    };
  });

  return { cycles, failed: false };
}

export type BusinessArea = {
  id: string;
  company_id: string;
  name: string;
  active: boolean;
};

/**
 * Returns the business areas for a company, RLS-scoped (no client-side
 * filtering). Empty array covers "no session", "not a member", and
 * "member with zero areas" alike -- callers that need to distinguish
 * "not a member" for a redirect should gate with getCompanyForEdit
 * first, as the areas list page does.
 */
export const getBusinessAreas = cache(async (
  companyId: string,
): Promise<BusinessArea[]> => {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("business_areas")
    .select("id, company_id, name, active")
    .eq("company_id", companyId)
    .order("name");

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data;
});

/**
 * Returns a single business area scoped to a company (RLS-scoped), or
 * null if not found / caller isn't a member of that company. Used by
 * the edit page, which relies entirely on RLS to reject non-members.
 */
export async function getBusinessAreaForEdit(
  companyId: string,
  areaId: string,
): Promise<BusinessArea | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data, error } = await supabase
    .from("business_areas")
    .select("id, company_id, name, active")
    .eq("company_id", companyId)
    .eq("id", areaId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  return data;
}

export type Supplier = {
  id: string;
  company_id: string;
  name: string;
  tax_id: string | null;
  country: string | null;
  notes: string | null;
  active: boolean;
};

/**
 * Returns the suppliers for a company, RLS-scoped (no client-side
 * filtering). Empty array covers "no session", "not a member", and
 * "member with zero suppliers" alike -- callers that need to
 * distinguish "not a member" for a redirect should gate with
 * getCompanyForEdit first, as the suppliers list page does.
 */
export const getSuppliers = cache(async (companyId: string): Promise<Supplier[]> => {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("suppliers")
    .select("id, company_id, name, tax_id, country, notes, active")
    .eq("company_id", companyId)
    .order("name");

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data;
});

/**
 * Returns a single supplier scoped to a company (RLS-scoped), or null
 * if not found / caller isn't a member of that company. Used by the
 * edit page, which relies entirely on RLS to reject non-members.
 */
export async function getSupplierForEdit(
  companyId: string,
  supplierId: string,
): Promise<Supplier | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data, error } = await supabase
    .from("suppliers")
    .select("id, company_id, name, tax_id, country, notes, active")
    .eq("company_id", companyId)
    .eq("id", supplierId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  return data;
}

/**
 * Case-insensitive substring match against existing supplier names in a
 * company -- powers the non-blocking near-duplicate-name warning on
 * create. Not a data-integrity rule: a UX warning only (see Story 1.3
 * Design Notes, reused here per Story 1.4).
 *
 * Checked both directions (does the new name contain an existing one,
 * or vice versa) so e.g. "Acme Corp" vs "Acme Corporation" catches each
 * other regardless of which was entered first -- a single-direction
 * `ilike` would miss the case where the new name is the longer one.
 */
export async function findSimilarSuppliers(
  companyId: string,
  name: string,
): Promise<Pick<Supplier, "id" | "name">[]> {
  const user = await getSession();
  const supabase = await createClient();

  const trimmed = name.trim();

  if (!user || !trimmed) {
    return [];
  }

  const { data, error } = await supabase
    .from("suppliers")
    .select("id, name")
    .eq("company_id", companyId);

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  const needle = trimmed.replace(/\s+/g, " ").toLowerCase();

  return data.filter(({ name: existingName }) => {
    const haystack = existingName.replace(/\s+/g, " ").toLowerCase();
    return haystack.includes(needle) || needle.includes(haystack);
  });
}

export type ProjectStatus =
  | "por_cotizar"
  | "en_ejecucion"
  | "en_espera"
  | "finalizado"
  | "cerrado"
  | "cancelado";

export type Project = {
  id: string;
  company_id: string;
  client_id: string;
  business_area_id: string;
  name: string;
  start_date: string | null;
  end_date: string | null;
  status: ProjectStatus;
  /** The quote: net sale amount (balance still to invoice in Nubox). */
  quoted_amount: number | null;
  /** Cost budget: what "Vs. presupuesto" compares accumulated costs with. */
  cost_budget: number | null;
  /** The job's currency: quoted_amount and cost_budget are in it. */
  currency: string;
  responsible: string | null;
  invoiceable: boolean;
  hold_reason: string | null;
};

export type ProjectWithRelations = Project & {
  client_name: string | null;
  business_area_name: string | null;
  client_monthly: boolean;
};

export type ProjectQuote = {
  id: string;
  project_id: string;
  company_id: string;
  quote_number: string;
  created_at: string;
  /**
   * What this quote is for, net. A job with real quotes has quoted_amount =
   * the sum of theirs (trigger, 20261206010000).
   */
  quoted_amount: number | null;
  /** Created by the system so a job without a quote number can receive invoices. */
  placeholder: boolean;
};

const PROJECT_WITH_RELATIONS_COLUMNS =
  "id, company_id, client_id, business_area_id, name, start_date, end_date, status, quoted_amount, cost_budget, currency, responsible, invoiceable, hold_reason, clients (name, monthly), business_areas (name)";

type ProjectRowWithRelations = Project & {
  clients: { name: string; monthly: boolean } | { name: string; monthly: boolean }[] | null;
  business_areas: { name: string } | { name: string }[] | null;
};

function toProjectWithRelations(row: ProjectRowWithRelations): ProjectWithRelations {
  const client = Array.isArray(row.clients) ? row.clients[0] : row.clients;
  const businessArea = Array.isArray(row.business_areas)
    ? row.business_areas[0]
    : row.business_areas;

  return {
    id: row.id,
    company_id: row.company_id,
    client_id: row.client_id,
    business_area_id: row.business_area_id,
    name: row.name,
    start_date: row.start_date,
    end_date: row.end_date,
    status: row.status,
    quoted_amount: row.quoted_amount,
    cost_budget: row.cost_budget,
    currency: row.currency,
    responsible: row.responsible,
    invoiceable: row.invoiceable,
    hold_reason: row.hold_reason,
    client_name: client?.name ?? null,
    client_monthly: client?.monthly ?? false,
    business_area_name: businessArea?.name ?? null,
  };
}

/**
 * Returns the projects for a company, RLS-scoped (no client-side
 * filtering), joined with client/area names for display. Empty array
 * covers "no session", "not a member", and "member with zero projects"
 * alike -- callers that need to distinguish "not a member" for a
 * redirect should gate with getCompanyForEdit first, as the projects
 * list page does.
 */
export const getProjects = cache(async (
  companyId: string,
): Promise<ProjectWithRelations[]> => {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("projects")
    .select(PROJECT_WITH_RELATIONS_COLUMNS)
    .eq("company_id", companyId)
    .order("name");

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return (data as ProjectRowWithRelations[]).map(toProjectWithRelations);
});

/**
 * One project of a company by id, same shape as getProjects -- for pages
 * about a single job, which used to read every project of the company to
 * find it. RLS-scoped, plus the explicit company filter (a project id from
 * another company finds nothing). Null covers "no session", "not found /
 * not visible" and a failed read (logged), like getProjects' empty list.
 */
export const getProject = cache(async (
  companyId: string,
  projectId: string,
): Promise<ProjectWithRelations | null> => {
  const user = await getSession();

  if (!user) {
    return null;
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("projects")
    .select(PROJECT_WITH_RELATIONS_COLUMNS)
    .eq("company_id", companyId)
    .eq("id", projectId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  return toProjectWithRelations(data as ProjectRowWithRelations);
});

/**
 * Returns the quotes for a single project, oldest first -- a job can
 * carry more than one Nubox quote number over its life (e.g. 1674 then
 * 1691), and the kanban card/detail page show every one of them.
 */
export const getProjectQuotes = cache(async (
  companyId: string,
  projectId: string,
): Promise<ProjectQuote[]> => {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("project_quotes")
    .select("id, project_id, company_id, quote_number, created_at, quoted_amount, placeholder")
    .eq("company_id", companyId)
    .eq("project_id", projectId)
    // A placeholder (internal quote of a job without a quote number) is
    // never listed as a quote.
    .eq("placeholder", false)
    .order("created_at");

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data;
});

export type ProjectChecklistItem = {
  id: string;
  text: string;
  is_done: boolean;
  done_at: string | null;
  position: number;
  created_at: string;
};

export type ProjectNoteKind = "note" | "status_change";

export type ProjectNote = {
  id: string;
  kind: ProjectNoteKind;
  body: string;
  /** null for system events (status changes). */
  author_id: string | null;
  created_at: string;
  edited_at: string | null;
};

/**
 * The job's checklist in display order (migration 20261006020000).
 * Throws on a failed read, so the page can say so instead of showing an
 * empty list.
 */
export async function getProjectChecklist(
  companyId: string,
  projectId: string,
): Promise<ProjectChecklistItem[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("project_checklist_items")
    .select("id, text, is_done, done_at, position, created_at")
    .eq("company_id", companyId)
    .eq("project_id", projectId)
    .order("position")
    .order("created_at")
    .order("id");

  if (error) {
    throw new Error(`No se pudo leer el checklist: ${error.message}`);
  }

  return data ?? [];
}

/**
 * The job's notes timeline, newest first: members' notes and the
 * status_change events the projects trigger writes. Throws on a failed
 * read.
 */
export async function getProjectNotes(
  companyId: string,
  projectId: string,
): Promise<ProjectNote[]> {
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("project_notes")
    .select("id, kind, body, author_id, created_at, edited_at")
    .eq("company_id", companyId)
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false });

  if (error) {
    throw new Error(`No se pudieron leer las notas: ${error.message}`);
  }

  return (data ?? []) as ProjectNote[];
}

/**
 * Display name of every member of the company, by user id (the
 * company_member_names RPC: auth metadata name, else e-mail). Its size is
 * the company's member count. Empty when the read fails.
 */
export const getCompanyMemberNames = cache(async (
  companyId: string,
): Promise<Map<string, string>> => {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("company_member_names", {
    p_company_id: companyId,
  });

  if (error) {
    console.error(error);
    return new Map();
  }

  return new Map(
    ((data ?? []) as { user_id: string; display_name: string }[]).map((row) => [
      row.user_id,
      row.display_name,
    ]),
  );
});

/**
 * Checklist progress of the given jobs, by project id. Jobs without
 * items are left out. Empty when the read fails (the list just shows no
 * progress).
 */
export async function getProjectChecklistProgress(
  companyId: string,
  projectIds: string[],
): Promise<Map<string, { done: number; total: number }>> {
  const result = new Map<string, { done: number; total: number }>();

  if (projectIds.length === 0) {
    return result;
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("project_checklist_progress", {
    p_company_id: companyId,
    p_project_ids: projectIds,
  });

  if (error) {
    console.error(error);
    return result;
  }

  for (const row of (data ?? []) as { project_id: string; done_count: number; total_count: number }[]) {
    result.set(row.project_id, { done: Number(row.done_count), total: Number(row.total_count) });
  }

  return result;
}

/**
 * Returns every project quote for a company, grouped by project_id --
 * powers the kanban board, which needs each card's quote numbers
 * without an N+1 query per card.
 */
export async function getProjectQuotesByProject(
  companyId: string,
  projectIds: string[],
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>();

  if (projectIds.length === 0) {
    return result;
  }

  const user = await getSession();

  if (!user) {
    return result;
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("project_quotes")
    .select("project_id, quote_number")
    .eq("company_id", companyId)
    .eq("placeholder", false)
    .in("project_id", projectIds)
    .order("created_at");

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return result;
  }

  for (const row of data) {
    const existing = result.get(row.project_id) ?? [];
    existing.push(row.quote_number);
    result.set(row.project_id, existing);
  }

  return result;
}

export type ProjectRefsValidationResult =
  | { error: null }
  | { error: "client"; detail: unknown }
  | { error: "business_area"; detail: unknown }
  | { error: "lookup_failed"; detail: unknown };

/**
 * Cross-company validation for a project's client_id/business_area_id:
 * both must exist AND belong to companyId. This is a friendly UI
 * check only, done in parallel with (not instead of) the DB-level
 * `projects_validate_company_refs` trigger, which is the real
 * guarantee against a tampered/raw request. Shared by the create and
 * edit Server Actions to avoid duplicating the lookup logic.
 */
export async function validateProjectRefs(
  companyId: string,
  clientId: string,
  businessAreaId: string,
): Promise<ProjectRefsValidationResult> {
  const supabase = await createClient();

  const [{ data: client, error: clientError }, { data: area, error: areaError }] =
    await Promise.all([
      supabase
        .from("clients")
        .select("id")
        .eq("id", clientId)
        .eq("company_id", companyId)
        .maybeSingle(),
      supabase
        .from("business_areas")
        .select("id")
        .eq("id", businessAreaId)
        .eq("company_id", companyId)
        .maybeSingle(),
    ]);

  if (clientError || areaError) {
    return { error: "lookup_failed", detail: { clientError, areaError } };
  }

  if (!client) {
    return { error: "client", detail: null };
  }

  if (!area) {
    return { error: "business_area", detail: null };
  }

  return { error: null };
}

/**
 * Returns a single project scoped to a company (RLS-scoped), or null if
 * not found / caller isn't a member of that company. Used by the edit
 * page, which relies entirely on RLS to reject non-members.
 */
export async function getProjectForEdit(
  companyId: string,
  projectId: string,
): Promise<Project | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data, error } = await supabase
    .from("projects")
    .select(
      "id, company_id, client_id, business_area_id, name, start_date, end_date, status, quoted_amount, cost_budget, currency, responsible, invoiceable, hold_reason",
    )
    .eq("company_id", companyId)
    .eq("id", projectId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  return data;
}

/**
 * Whether the job already has something recorded against it (sales, costs,
 * technician charges, payroll): its currency can no longer change
 * (trigger projects_set_currency). False on a failed read (logged): the
 * database refuses the change anyway.
 */
export async function projectHasMovements(projectId: string): Promise<boolean> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("project_has_movements", { p_project_id: projectId });
  if (error) {
    console.error(error);
    return false;
  }
  return data === true;
}

export type SalesDocumentType =
  | "invoice"
  | "receipt"
  | "credit_note"
  | "manual";

export type SalesDocument = {
  id: string;
  company_id: string;
  client_id: string;
  project_id: string | null;
  document_type: SalesDocumentType;
  document_date: string;
  currency: string;
  net_amount: number;
  tax_amount: number;
  total_amount: number;
  created_at: string;
  updated_at: string;
  voided: boolean;
  voided_at: string | null;
  source: "manual" | "import";
  import_row_id: string | null;
  // Story 6.6: null (the default) means this document's effective
  // reporting period is still its own document_date's month --
  // recognized_period_set_by/_at are only ever set together with
  // recognized_period, by reassign_sales_document_period().
  recognized_period: string | null;
  recognized_period_set_by: string | null;
  recognized_period_set_at: string | null;
};

export type SalesDocumentWithRelations = SalesDocument & {
  client_name: string | null;
};

export type SalesLine = {
  id: string;
  sales_document_id: string;
  description: string | null;
  amount: number;
};

export type SalesDocumentWithLines = SalesDocument & {
  lines: SalesLine[];
};

/**
 * Story 6.4: optional filters for getSalesDocuments -- mirrors exactly
 * the query shapes computeMonthlyResult/computeClientProfitability/
 * computeAreaProfitability already use (non-voided, date range,
 * client/project/area tag), so a drill-down link's filtered list sum
 * reconciles with the report figure it came from. All fields optional;
 * omitting a field means "don't filter on it" (not "filter to null").
 */
export type SalesDocumentFilters = {
  from?: string;
  to?: string;
  clientId?: string;
  projectId?: string;
  businessAreaId?: string;
  // Every reporting figure that sums sales_documents excludes voided
  // ones (Story 6.1/6.2) -- report drill-down links pass this so the
  // filtered list's sum reconciles with the figure. Left undefined for
  // plain (non-drill-down) browsing of the sales list, which still
  // shows voided documents with their badge.
  excludeVoided?: boolean;
  // Defaults to date desc (most recent first), matching every existing
  // caller (reports, drill-downs) that never passed a sort before.
  sortBy?: "date" | "total";
  sortDirection?: "asc" | "desc";
};

/**
 * Returns the sales documents for a company, RLS-scoped (no
 * client-side filtering), joined with the client name for display.
 * Empty array covers "no session", "not a member", and "member with
 * zero documents" alike -- callers that need to distinguish "not a
 * member" for a redirect should gate with getCompanyForEdit first, as
 * the sales list page does.
 *
 * `filters` (Story 6.4) narrows the same base query via additional
 * `.eq()`/`.gte()`/`.lt()` calls -- `to` is exclusive (matches the
 * reporting engine's `monthRange` convention: end is the first day of
 * the following period), so a report's `from`/`to` pair can be passed
 * straight through.
 */
export const getSalesDocuments = cache(async (
  companyId: string,
  filters?: SalesDocumentFilters,
): Promise<SalesDocumentWithRelations[]> => {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return [];
  }

  let query = supabase
    .from("sales_documents")
    .select(
      "id, company_id, client_id, project_id, document_type, document_date, currency, net_amount, tax_amount, total_amount, created_at, updated_at, voided, voided_at, source, import_row_id, recognized_period, recognized_period_set_by, recognized_period_set_at, clients (name)",
    )
    .eq("company_id", companyId);

  if (filters?.from) {
    query = query.gte("document_date", filters.from);
  }
  if (filters?.to) {
    query = query.lt("document_date", filters.to);
  }
  if (filters?.clientId) {
    query = query.eq("client_id", filters.clientId);
  }
  if (filters?.projectId) {
    query = query.eq("project_id", filters.projectId);
  }
  if (filters?.businessAreaId) {
    query = query.eq("business_area_id", filters.businessAreaId);
  }
  if (filters?.excludeVoided) {
    query = query.eq("voided", false);
  }

  const sortColumn = filters?.sortBy === "total" ? "total_amount" : "document_date";
  const ascending = filters?.sortDirection === "asc";
  const { data, error } = await selectAll(query.order(sortColumn, { ascending }));

  if (error) {
    // Surfaced to the screen (or to the assistant), which say it: an empty list
    // would read as "there are no las ventas".
    throw new Error(`No se pudieron leer las ventas: ${error.message}`);
  }
  if (!data) {
    return [];
  }

  return data.map((row) => {
    const client = Array.isArray(row.clients) ? row.clients[0] : row.clients;

    return {
      id: row.id,
      company_id: row.company_id,
      client_id: row.client_id,
      project_id: row.project_id,
      document_type: row.document_type,
      document_date: row.document_date,
      currency: row.currency,
      net_amount: row.net_amount,
      tax_amount: row.tax_amount,
      total_amount: row.total_amount,
      created_at: row.created_at,
      updated_at: row.updated_at,
      voided: row.voided,
      voided_at: row.voided_at,
      source: row.source,
      import_row_id: row.import_row_id,
      recognized_period: row.recognized_period,
      recognized_period_set_by: row.recognized_period_set_by,
      recognized_period_set_at: row.recognized_period_set_at,
      client_name: client?.name ?? null,
    };
  });
});

// Payment status of a sale: two states, "impago" by default (migration
// 20261014010000). An import that carries a status overwrites it.
export type PaymentStatus = "pagado" | "impago";

export type RecurringFilter = "recurring" | "non_recurring";

export type SalesListFilters = Omit<SalesDocumentFilters, "sortBy"> & {
  sortBy?: "date" | "total" | "net";
  paymentStatus?: PaymentStatus;
  recurring?: RecurringFilter;
  /** Only these documents: the page a search found (searchSalesDocuments). */
  ids?: string[];
};

/**
 * A row of the sales list. Kept apart from getSalesDocuments on purpose:
 * that one feeds every report and drill-down and must keep working on
 * databases that have not run the Nubox migration yet; only the sales
 * list itself needs the extra columns.
 */
export type SalesListRow = SalesDocumentWithRelations & {
  document_number: string | null;
  due_date: string | null;
  payment_status: PaymentStatus | null;
  paid_at: string | null;
  payment_method: string | null;
  /** Units of the company's currency per unit of `currency` on the document's date. */
  exchange_rate: number | null;
  annulled_by_document_id: string | null;
  annuls_document_id: string | null;
  /** Folio of the credit note / invoice this one is paired with. */
  annulment_partner_number: string | null;
  /** The document's own area (sales_documents.business_area_id). */
  business_area_id: string | null;
  business_area_name: string | null;
  /**
   * The area the list shows: where the parts land (the reports' rule), the
   * literal "Varias" when they land in more than one, or the document's own
   * area when nothing is allocated. An unallocated rest with no area does
   * not count as a second area.
   */
  area_label: string | null;
  area_multiple: boolean;
  project_name: string | null;
  client_monthly: boolean;
  /** Generated by a service, a monthly client, or paying a service period (allocation). */
  is_recurring: boolean;
  recurring_service_id: string | null;
  /** Recurring services whose periods the document pays (confirmed allocations), largest first. */
  linked_services: LinkedService[];
  /**
   * Where the document's net lands by job and area, from its confirmed
   * allocations (lib/salesAttribution.ts); amounts in its own currency,
   * unsigned like net_amount. A document split between two jobs has a part
   * on each; project_id only names the largest one.
   */
  parts: SalePart[];
  /** With a job or area filter: the part of the net that lands there; null without one. */
  attributed_net: number | null;
};

export const getSalesListRows = cache(async (
  companyId: string,
  filters?: SalesListFilters,
): Promise<SalesListRow[]> => {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return [];
  }

  let query = supabase
    .from("sales_documents")
    .select(
      "id, company_id, client_id, project_id, business_area_id, document_type, document_number, document_date, due_date, currency, net_amount, tax_amount, total_amount, payment_status, paid_at, payment_method, exchange_rate, annulled_by_document_id, annuls_document_id, created_at, updated_at, voided, voided_at, source, import_row_id, recognized_period, recognized_period_set_by, recognized_period_set_at, recurring_service_id, clients (name, monthly), business_areas (name), projects (name)",
    )
    .eq("company_id", companyId);

  if (filters?.from) query = query.gte("document_date", filters.from);
  if (filters?.to) query = query.lt("document_date", filters.to);
  if (filters?.clientId) query = query.eq("client_id", filters.clientId);
  if (filters?.ids) query = query.in("id", filters.ids);
  // Job and area are not filtered here: a document split among jobs and
  // services lands on each of them for its share (by allocation), which
  // project_id / business_area_id cannot say. They are applied below.
  if (filters?.excludeVoided) query = query.eq("voided", false);
  if (filters?.paymentStatus) {
    // A credit note carries no payment status (it is stored as the default
    // 'impago', or 'pagado' from Nubox's "no aplica"): it is in neither list.
    query = query.eq("payment_status", filters.paymentStatus).neq("document_type", "credit_note");
  }

  const sortColumn =
    filters?.sortBy === "total"
      ? "total_amount"
      : filters?.sortBy === "net"
        ? "net_amount"
        : "document_date";
  const ascending = filters?.sortDirection === "asc";
  const ordered = query.order(sortColumn, { ascending }).order("id");
  const { data, error } = await fetchAllPages((from, to) => ordered.range(from, to));

  if (error) {
    // Surfaced to the page (which shows it) instead of an empty list that
    // would read as "no sales".
    throw new Error(`No se pudo leer el listado de ventas: ${error.message}`);
  }

  const partnerIds = Array.from(
    new Set(
      (data ?? []).flatMap((row) =>
        [row.annulled_by_document_id, row.annuls_document_id].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    ),
  );
  const partnerNumbers = new Map<string, string | null>();

  // The ids travel in the URL: in chunks, so a long list cannot exceed its length limit.
  for (const ids of chunk(partnerIds)) {
    const { data: partners, error: partnersError } = await supabase
      .from("sales_documents")
      .select("id, document_number")
      .in("id", ids);

    if (partnersError) {
      throw new Error(`No se pudieron leer las notas de crédito: ${partnersError.message}`);
    }
    for (const partner of partners ?? []) {
      partnerNumbers.set(partner.id, partner.document_number);
    }
  }

  const one = <T,>(value: T | T[] | null): T | null =>
    Array.isArray(value) ? (value[0] ?? null) : value;

  const rows: SalesListRow[] = (data ?? []).map((row) => {
    const partnerId = row.annulled_by_document_id ?? row.annuls_document_id;
    const client = one(row.clients);
    const clientMonthly = Boolean(client?.monthly);
    const isRecurring = Boolean(
      row.recurring_service_id || row.source === "recurring" || clientMonthly,
    );

    return {
      id: row.id,
      company_id: row.company_id,
      client_id: row.client_id,
      project_id: row.project_id,
      document_type: row.document_type,
      document_number: row.document_number,
      document_date: row.document_date,
      due_date: row.due_date,
      currency: row.currency,
      net_amount: Number(row.net_amount),
      tax_amount: Number(row.tax_amount),
      total_amount: Number(row.total_amount),
      payment_status: row.payment_status,
      paid_at: row.paid_at,
      payment_method: row.payment_method,
      exchange_rate: row.exchange_rate === null || row.exchange_rate === undefined ? null : Number(row.exchange_rate),
      annulled_by_document_id: row.annulled_by_document_id,
      annuls_document_id: row.annuls_document_id,
      annulment_partner_number: partnerId ? (partnerNumbers.get(partnerId) ?? null) : null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      voided: row.voided,
      voided_at: row.voided_at,
      source: row.source,
      import_row_id: row.import_row_id,
      recognized_period: row.recognized_period,
      recognized_period_set_by: row.recognized_period_set_by,
      recognized_period_set_at: row.recognized_period_set_at,
      client_name: client?.name ?? null,
      client_monthly: clientMonthly,
      is_recurring: isRecurring,
      recurring_service_id: row.recurring_service_id ?? null,
      business_area_id: row.business_area_id,
      business_area_name: one(row.business_areas)?.name ?? null,
      area_label: one(row.business_areas)?.name ?? null,
      area_multiple: false,
      project_name: one(row.projects)?.name ?? null,
      linked_services: [],
      parts: [],
      attributed_net: null,
    };
  });

  // Split of each document by job and area (the same rule as the reports).
  const [attribution, projects, areas] = await Promise.all([
    // A long list reads the company's allocations at once instead of by id.
    loadAttributionAllocations(supabase, companyId, rows.length > 600 ? undefined : rows.map((row) => row.id)),
    getProjects(companyId),
    getBusinessAreas(companyId),
  ]);
  if (attribution.error) {
    throw new Error(`No se pudieron leer las asignaciones de las ventas: ${attribution.error.message}`);
  }
  const projectAreaById = new Map(projects.map((project) => [project.id, project.business_area_id]));
  const areaNameById = new Map(areas.map((area) => [area.id, area.name]));
  for (const row of rows) {
    const allocations = attribution.byDocument.get(row.id) ?? [];
    row.parts = row.voided
      ? []
      : attributeSale(
          {
            amount: row.net_amount,
            documentType: row.document_type,
            projectId: row.project_id,
            businessAreaId: row.business_area_id,
          },
          allocations,
          projectAreaById,
        );
    // The links the list shows come from the same parts: a document paying a
    // service period is recurring, in the service's area, with no job.
    const links = describeSaleLinks(row.business_area_id, row.parts, allocations);
    row.is_recurring = row.is_recurring || links.periodLinked;
    row.linked_services = links.services;
    row.area_multiple = links.multipleAreas;
    row.area_label = links.multipleAreas
      ? MULTIPLE_AREAS_LABEL
      : links.areaId === row.business_area_id
        ? row.business_area_name
        : links.areaId
          ? (areaNameById.get(links.areaId) ?? null)
          : null;
  }

  let result = rows;
  if (filters?.projectId || filters?.businessAreaId) {
    const entity = { projectId: filters.projectId ?? null, areaId: filters.businessAreaId ?? null };
    result = rows
      .map((row) => {
        // A voided document has no parts; it still belongs to the job / area it is tagged with.
        const attributed = row.voided
          ? (!entity.projectId || row.project_id === entity.projectId) &&
            (!entity.areaId || row.business_area_id === entity.areaId)
            ? row.net_amount
            : 0
          : attributedTo(row.parts, entity);
        return { ...row, attributed_net: attributed };
      })
      .filter((row) => row.attributed_net !== 0);
  }

  if (filters?.recurring === "recurring") {
    return result.filter((r) => r.is_recurring);
  }
  if (filters?.recurring === "non_recurring") {
    return result.filter((r) => !r.is_recurring);
  }
  return result;
});

/**
 * Returns a single sales document (header + lines) scoped to a company
 * (RLS-scoped), or null if not found / caller isn't a member of that
 * company. Used by the edit page, following getClientForEdit's shape.
 * Whether the document is voided is not checked here -- the caller
 * (the edit page/action) decides what to do with a voided document;
 * this just returns the data.
 */
export async function getSalesDocumentForEdit(
  companyId: string,
  salesDocumentId: string,
): Promise<SalesDocumentWithLines | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data: document, error: documentError } = await supabase
    .from("sales_documents")
    .select(
      "id, company_id, client_id, project_id, document_type, document_date, currency, net_amount, tax_amount, total_amount, created_at, updated_at, voided, voided_at, source, import_row_id, recognized_period, recognized_period_set_by, recognized_period_set_at",
    )
    .eq("company_id", companyId)
    .eq("id", salesDocumentId)
    .maybeSingle();

  if (documentError || !document) {
    if (documentError) {
      console.error(documentError);
    }
    return null;
  }

  const { data: lines, error: linesError } = await selectAll(supabase
    .from("sales_lines")
    .select("id, sales_document_id, description, amount")
    .eq("sales_document_id", salesDocumentId)
    .order("created_at"));

  if (linesError || !lines) {
    if (linesError) {
      console.error(linesError);
    }
    return null;
  }

  return { ...document, lines };
}

export type CostClassification = "direct" | "general";

export type CostCategory =
  | "equipment"
  | "materials"
  | "transport"
  | "labor"
  | "other";

export type CostStatus = "provisional" | "confirmed";

export type CostDocument = {
  id: string;
  company_id: string;
  supplier_id: string | null;
  project_id: string | null;
  classification: CostClassification;
  category: CostCategory | null;
  status: CostStatus;
  document_date: string;
  currency: string;
  net_amount: number;
  tax_amount: number;
  total_amount: number;
  created_at: string;
  updated_at: string;
  // Story 6.6: see the matching comment on SalesDocument.
  recognized_period: string | null;
  recognized_period_set_by: string | null;
  recognized_period_set_at: string | null;
  /**
   * The MS licenses pool that already carries this cost (computed column,
   * migration 20261004050000): reports leave the document out. Null when none.
   */
  covered_by_cost_pool_id: string | null;
  /**
   * invoice or credit_note (20261024050000): a credit note has every amount
   * negative, so it subtracts wherever net_amount is added. Detail query only.
   */
  document_type?: "invoice" | "credit_note";
  /** The file's type code and number ("N/C-EL", "77"), when it had them. */
  source_document_type?: string | null;
  document_number?: string | null;
  /** The exempt part of net_amount, and taxes other than IVA (part of total_amount). Detail query only. */
  exempt_amount?: number;
  other_taxes?: number;
  /** Boletas: the retención and the líquido; net_amount is the bruto (20261031030000). Detail query only. */
  withholding_amount?: number;
  liquid_amount?: number | null;
  /** Units of the company's currency per unit of `currency` on the document's date (list query only). */
  exchange_rate?: number | null;
  /**
   * Net allocated to recurring service cost periods (confirmed
   * cost_service_allocations, computed column, 20261020010000), in the
   * document's currency. That part is the services' cost, never also a
   * general one.
   */
  service_allocated_amount?: number;
  /**
   * What the technician charges this factura / boleta backs carry
   * (computed column, 20261028010000): those costs count in each charge's
   * job and month, so this part is never also a general cost.
   */
  technician_linked_amount?: number;
  /**
   * The net of a purchase invoice linked to a recurring expense period
   * (computed column, 20261219010000): that period counts it, so it is never
   * also a loose general cost.
   */
  recurring_expense_linked_amount?: number;
};

export type CostDocumentWithRelations = CostDocument & {
  supplier_name: string | null;
  project_name: string | null;
  is_allocated: boolean;
  /** Has cost_allocations rows ("Dividir"), with or without services as well. */
  is_split: boolean;
  has_attachment: boolean;
};

/**
 * Story 6.4: optional filters for getCostDocuments -- mirrors the query
 * shapes computeMonthlyResult/computeClientProfitability/
 * computeProjectProfitability already use (date range,
 * project/classification), so a drill-down link's filtered list sum
 * reconciles with the report figure it came from. All fields optional.
 */
export type CostDocumentFilters = {
  from?: string;
  to?: string;
  projectId?: string;
  // For a client/area's profitability drill-down, where the figure
  // rolls up several projects' direct costs at once (see
  // reporting.ts's computeClientProfitability/computeAreaProfitability)
  // -- mutually exclusive with `projectId` in practice, but both are
  // applied if both are somehow passed.
  projectIds?: string[];
  classification?: CostClassification;
  // Defaults to date desc (most recent first), matching every existing
  // caller (reports, drill-downs) that never passed a sort before.
  sortBy?: "date" | "total";
  sortDirection?: "asc" | "desc";
  /** Only these documents: the page a search found (searchCostDocuments). */
  ids?: string[];
};

export type DocumentSearchPage = { ids: string[]; total: number };

type DocumentSearchOptions = {
  sort: string;
  ascending: boolean;
  limit: number;
  offset: number;
};

/**
 * One page of a document search over the whole history, run in Postgres
 * (search_cost_documents / search_sales_documents, 20261031040000): the app
 * then reads only these rows. A failed read throws, so the screen says it
 * instead of "no results".
 */
async function searchDocuments(
  rpc: "search_cost_documents" | "search_sales_documents",
  companyId: string,
  query: string,
  options: DocumentSearchOptions,
): Promise<DocumentSearchPage> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc(rpc, {
    p_company_id: companyId,
    p_query: query,
    p_sort: options.sort,
    p_ascending: options.ascending,
    p_limit: options.limit,
    p_offset: options.offset,
  });
  if (error) throw new Error(`No se pudo hacer la búsqueda: ${error.message}`);
  const rows = (data ?? []) as { id: string; total_count: number | string }[];
  return { ids: rows.map((row) => row.id), total: rows.length > 0 ? Number(rows[0].total_count) : 0 };
}

export function searchCostDocuments(companyId: string, query: string, options: DocumentSearchOptions) {
  return searchDocuments("search_cost_documents", companyId, query, options);
}

export function searchSalesDocuments(companyId: string, query: string, options: DocumentSearchOptions) {
  return searchDocuments("search_sales_documents", companyId, query, options);
}

/**
 * Returns the cost documents for a company, RLS-scoped (no client-side
 * filtering), joined with the supplier/project name for display.
 * Mirrors getSalesDocuments. Empty array covers "no session", "not a
 * member", and "member with zero documents" alike -- callers that need
 * to distinguish "not a member" for a redirect should gate with
 * getCompanyForEdit first, as the costs list page does.
 *
 * `filters` (Story 6.4) narrows the same base query via additional
 * `.eq()`/`.gte()`/`.lt()` calls -- `to` is exclusive, matching
 * `getSalesDocuments`'s convention.
 */
export const getCostDocuments = cache(async (
  companyId: string,
  filters?: CostDocumentFilters,
): Promise<CostDocumentWithRelations[]> => {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return [];
  }

  let query = supabase
    .from("cost_documents")
    .select(
      "id, company_id, supplier_id, project_id, classification, category, status, document_date, currency, net_amount, tax_amount, total_amount, source_document_type, document_number, created_at, updated_at, recognized_period, recognized_period_set_by, recognized_period_set_at, covered_by_cost_pool_id, service_allocated_amount, technician_linked_amount, recurring_expense_linked_amount, exchange_rate, suppliers (name), projects (name)",
    )
    .eq("company_id", companyId);

  if (filters?.from) {
    query = query.gte("document_date", filters.from);
  }
  if (filters?.to) {
    query = query.lt("document_date", filters.to);
  }
  if (filters?.projectId) {
    query = query.eq("project_id", filters.projectId);
  }
  if (filters?.projectIds && filters.projectIds.length > 0) {
    query = query.in("project_id", filters.projectIds);
  }
  if (filters?.classification) {
    query = query.eq("classification", filters.classification);
  }
  if (filters?.ids) {
    query = query.in("id", filters.ids);
  }

  const sortColumn = filters?.sortBy === "total" ? "total_amount" : "document_date";
  const ascending = filters?.sortDirection === "asc";
  const { data, error } = await selectAll(query.order(sortColumn, { ascending }));

  if (error) {
    // Surfaced to the screen (or to the assistant), which say it: an empty list
    // would read as "there are no los costos".
    throw new Error(`No se pudieron leer los costos: ${error.message}`);
  }
  if (!data) {
    return [];
  }

  // Batched follow-up query for allocation counts, rather than a
  // per-row round trip -- one query returning the cost_document_id of
  // every allocation row for this company's documents, then counted in
  // memory. Fine at this scale (small internal tool, per Design Notes);
  // a dedicated count subselect would need a Postgres view/RPC this
  // schema doesn't have yet.
  const documentIds = data.map((row) => row.id);
  const allocationCounts = new Map<string, number>();
  const attachmentCounts = new Map<string, number>();

  if (documentIds.length > 0) {
    // The ids travel in the URL: in chunks, so a long list (now complete, not
    // cut at 1000) cannot exceed the URL length limit.
    const chunks = await Promise.all(
      chunk(documentIds).map((ids) =>
        Promise.all([
          selectAll(
            supabase.from("cost_allocations").select("cost_document_id").in("cost_document_id", ids),
          ),
          supabase.from("cost_document_attachments").select("cost_document_id").in("cost_document_id", ids),
        ]),
      ),
    );

    for (const [allocations, attachments] of chunks) {
      if (allocations.error) {
        throw new Error(`No se pudieron leer las asignaciones de los costos: ${allocations.error.message}`);
      } else {
        for (const row of allocations.data) {
          allocationCounts.set(
            row.cost_document_id,
            (allocationCounts.get(row.cost_document_id) ?? 0) + 1,
          );
        }
      }

      if (attachments.error) {
        console.error(attachments.error);
      } else if (attachments.data) {
        for (const row of attachments.data) {
          attachmentCounts.set(
            row.cost_document_id,
            (attachmentCounts.get(row.cost_document_id) ?? 0) + 1,
          );
        }
      }
    }
  }

  return data.map((row) => {
    const supplier = Array.isArray(row.suppliers)
      ? row.suppliers[0]
      : row.suppliers;
    const project = Array.isArray(row.projects) ? row.projects[0] : row.projects;

    return {
      id: row.id,
      company_id: row.company_id,
      supplier_id: row.supplier_id,
      project_id: row.project_id,
      classification: row.classification,
      category: row.category,
      status: row.status,
      document_date: row.document_date,
      currency: row.currency,
      net_amount: row.net_amount,
      tax_amount: row.tax_amount,
      total_amount: row.total_amount,
      source_document_type: row.source_document_type,
      document_number: row.document_number,
      exchange_rate: row.exchange_rate === null || row.exchange_rate === undefined ? null : Number(row.exchange_rate),
      created_at: row.created_at,
      updated_at: row.updated_at,
      recognized_period: row.recognized_period,
      recognized_period_set_by: row.recognized_period_set_by,
      recognized_period_set_at: row.recognized_period_set_at,
      covered_by_cost_pool_id: row.covered_by_cost_pool_id ?? null,
      service_allocated_amount: Number(row.service_allocated_amount ?? 0),
      technician_linked_amount: Number(row.technician_linked_amount ?? 0),
      recurring_expense_linked_amount: Number(row.recurring_expense_linked_amount ?? 0),
      supplier_name: supplier?.name ?? null,
      project_name: project?.name ?? null,
      // Split with cost_allocations, allocated to recurring services, or the
      // backing of technician charges: no longer a "general cost without allocation".
      is_allocated:
        (allocationCounts.get(row.id) ?? 0) > 0 ||
        Number(row.service_allocated_amount ?? 0) > 0 ||
        Number(row.technician_linked_amount ?? 0) > 0 ||
        Number(row.recurring_expense_linked_amount ?? 0) > 0,
      is_split: (allocationCounts.get(row.id) ?? 0) > 0,
      has_attachment: (attachmentCounts.get(row.id) ?? 0) > 0,
    };
  });
});

/** "FAC-EL 7001", or null for a document without type code or number (one typed by hand). */
export function costDocumentLabel(document: {
  source_document_type?: string | null;
  document_number?: string | null;
}): string | null {
  return [document.source_document_type, document.document_number].filter(Boolean).join(" ") || null;
}

export type ProjectCostRow = {
  id: string;
  document_date: string;
  currency: string;
  amount: number;
  /** The whole document's total (what "Eliminar" deletes); equals `amount` for a direct cost. */
  document_total: number;
  description: string | null;
  supplier_name: string | null;
  /** "FAC-EL 7001": the document's type code and number, when it has them. */
  document_label: string | null;
  category: CostCategory | null;
  status: CostStatus;
  has_attachment: boolean;
  is_allocated_share: boolean;
  /** The document's stored rate (company currency per unit of `currency`): converts it in the job's summary. */
  exchange_rate: number | null;
};

/**
 * A project's ("Trabajo") own cost list, for the project detail page.
 * Two sources feed it, matching exactly what computeProjectProfitability
 * (reporting.ts) already counts as that project's cost -- otherwise the
 * "Costos" figure and the list of gastos below it disagree:
 *
 * 1. Its own `direct` cost_documents (project_id = this project).
 * 2. Its computed share of any `general` cost_documents allocated to it
 *    via cost_allocations -- a real expense for this Trabajo even
 *    though the document itself isn't imputed to a single project.
 *
 * `amount` is the cost, without IVA like the "Costos" figure: the document's
 * net for a direct cost, or the computed share of its net
 * (percentage/fixed_amount) for an allocated one -- never the allocated
 * document's own total, which could span several other targets too.
 */
export async function getProjectCosts(
  companyId: string,
  projectId: string,
): Promise<ProjectCostRow[]> {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();

  const [direct, allocated] = await Promise.all([
    getCostDocuments(companyId, { projectId, classification: "direct" }),
    selectAll(supabase
      .from("cost_allocations")
      .select(
        "method, percentage, amount, cost_documents!inner(id, company_id, document_date, currency, exchange_rate, category, status, net_amount, total_amount, source_document_type, document_number, suppliers (name))",
      )
      .eq("project_id", projectId)
      .eq("cost_documents.company_id", companyId)),
  ]);

  const directRows: (ProjectCostRow & { costDocumentId: string })[] = direct.map((doc) => ({
    id: doc.id,
    costDocumentId: doc.id,
    document_date: doc.document_date,
    currency: doc.currency,
    amount: doc.net_amount,
    document_total: doc.total_amount,
    description: null,
    supplier_name: doc.supplier_name,
    document_label: costDocumentLabel(doc),
    category: doc.category,
    status: doc.status,
    has_attachment: doc.has_attachment,
    is_allocated_share: false,
    exchange_rate: doc.exchange_rate ?? null,
  }));

  // A failed read of the shares must never pass for "no shares": the job's
  // total would come out lower without a word. The page says it instead.
  if (allocated.error) {
    throw new Error(`No se pudieron leer los repartos de costos del trabajo: ${allocated.error.message}`);
  }

  const allocatedRows: (ProjectCostRow & { costDocumentId: string })[] = (
    allocated.data ?? []
  ).map((row) => {
    const document = Array.isArray(row.cost_documents)
      ? row.cost_documents[0]
      : row.cost_documents;
    const supplier = document
      ? Array.isArray(document.suppliers)
        ? document.suppliers[0]
        : document.suppliers
      : null;
    const total = Number(document?.total_amount ?? 0);
    const share = costAllocationShare({
      method: row.method,
      percentage: row.percentage,
      amount: row.amount,
      documentNet: document?.net_amount ?? 0,
    });

    return {
      id: document?.id ?? "",
      costDocumentId: document?.id ?? "",
      document_date: document?.document_date ?? "",
      currency: document?.currency ?? "",
      amount: share,
      document_total: total,
      description: null,
      supplier_name: supplier?.name ?? null,
      document_label: document ? costDocumentLabel(document) : null,
      category: document?.category ?? null,
      status: document?.status ?? "confirmed",
      has_attachment: false,
      is_allocated_share: true,
      exchange_rate:
        document?.exchange_rate === null || document?.exchange_rate === undefined ? null : Number(document.exchange_rate),
    };
  });

  const rows = [...directRows, ...allocatedRows];
  const documentIds = [...new Set(rows.map((row) => row.costDocumentId).filter(Boolean))];

  if (documentIds.length > 0) {
    const { data: lineRows, error: lineError } = await selectAll(supabase
      .from("cost_lines")
      .select("cost_document_id, description")
      .in("cost_document_id", documentIds));

    if (lineError) {
      console.error(lineError);
    } else if (lineRows) {
      const descriptionsByDocumentId = new Map<string, string[]>();
      for (const line of lineRows) {
        if (!line.description) continue;
        const existing = descriptionsByDocumentId.get(line.cost_document_id) ?? [];
        existing.push(line.description);
        descriptionsByDocumentId.set(line.cost_document_id, existing);
      }
      for (const row of rows) {
        const descriptions = descriptionsByDocumentId.get(row.costDocumentId);
        row.description = descriptions ? descriptions.join(", ") : null;
      }
    }
  }

  return rows
    .map(({ costDocumentId: _costDocumentId, ...row }) => row)
    .sort((a, b) =>
      a.document_date < b.document_date ? 1 : a.document_date > b.document_date ? -1 : 0,
    );
}

export type ProvisionalCostDocument = {
  id: string;
  document_date: string;
  currency: string;
  total_amount: number;
  project_name: string | null;
};

/**
 * Fase D: candidates for "vincular a un gasto existente" during
 * purchase-invoice import -- every `provisional` cost document not yet
 * linked to an import row. Linking updates one of these in place
 * (amount/date/currency/status) instead of creating a duplicate
 * cost_documents row for the same real-world expense.
 */
export const getProvisionalCostDocuments = cache(async (
  companyId: string,
): Promise<ProvisionalCostDocument[]> => {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await selectAll(supabase
    .from("cost_documents")
    .select("id, document_date, currency, total_amount, projects (name)")
    .eq("company_id", companyId)
    .eq("status", "provisional")
    .is("import_row_id", null)
    .order("document_date", { ascending: false }));

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data.map((row) => {
    const project = Array.isArray(row.projects) ? row.projects[0] : row.projects;
    return {
      id: row.id,
      document_date: row.document_date,
      currency: row.currency,
      total_amount: row.total_amount,
      project_name: project?.name ?? null,
    };
  });
});

/**
 * Returns a single cost document scoped to a company (RLS-scoped), or
 * null if not found / caller isn't a member of that company. Used by
 * the allocate page to gate access and prefill the form.
 */
export async function getCostDocumentForEdit(
  companyId: string,
  costDocumentId: string,
): Promise<CostDocument | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data, error } = await supabase
    .from("cost_documents")
    .select(
      "id, company_id, supplier_id, project_id, classification, category, status, document_date, currency, net_amount, tax_amount, total_amount, created_at, updated_at, recognized_period, recognized_period_set_by, recognized_period_set_at, covered_by_cost_pool_id",
    )
    .eq("company_id", companyId)
    .eq("id", costDocumentId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  return data;
}

export type PotentialDuplicateCost = {
  id: string;
  document_date: string;
  classification: CostClassification;
  currency: string;
  total_amount: number;
};

/**
 * Story 3.4: looks for an existing cost document on the same company
 * with the same supplier, document date, and total amount -- the same
 * four fields a human would glance at to recognize "this looks like
 * the same invoice." Skipped entirely when `supplierId` is null, since
 * two undated-supplier costs sharing a date/amount is not suspicious
 * enough to warn on.
 */
export async function findPotentialDuplicateCost(
  companyId: string,
  supplierId: string | null,
  documentDate: string,
  totalAmount: number,
): Promise<PotentialDuplicateCost | null> {
  if (!supplierId) {
    return null;
  }

  const supabase = await createClient();

  const { data, error } = await supabase
    .from("cost_documents")
    .select("id, document_date, classification, currency, total_amount")
    .eq("company_id", companyId)
    .eq("supplier_id", supplierId)
    .eq("document_date", documentDate)
    .eq("total_amount", totalAmount)
    .limit(1)
    .maybeSingle();

  if (error) {
    console.error(error);
    return null;
  }

  return data;
}

export type CostLine = {
  id: string;
  cost_document_id: string;
  description: string | null;
  amount: number;
};

export type CostDocumentDetail = CostDocument & {
  supplier_name: string | null;
  project_name: string | null;
  lines: CostLine[];
};

/**
 * Story 6.4: read-only detail lookup for the new cost document detail
 * page -- mirrors getSalesDocumentForEdit's shape (header + lines,
 * RLS-scoped, null when not found/not a member) but also joins the
 * supplier/project name for display, since this page has no form to
 * fall back on for that context.
 */
export async function getCostDocumentDetail(
  companyId: string,
  costDocumentId: string,
): Promise<CostDocumentDetail | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data: document, error: documentError } = await supabase
    .from("cost_documents")
    .select(
      "id, company_id, supplier_id, project_id, classification, category, status, document_date, currency, net_amount, tax_amount, total_amount, document_type, source_document_type, document_number, exempt_amount, other_taxes, withholding_amount, liquid_amount, created_at, updated_at, recognized_period, recognized_period_set_by, recognized_period_set_at, covered_by_cost_pool_id, service_allocated_amount, technician_linked_amount, suppliers (name), projects (name)",
    )
    .eq("company_id", companyId)
    .eq("id", costDocumentId)
    .maybeSingle();

  if (documentError || !document) {
    if (documentError) {
      console.error(documentError);
    }
    return null;
  }

  const { data: lines, error: linesError } = await selectAll(supabase
    .from("cost_lines")
    .select("id, cost_document_id, description, amount")
    .eq("cost_document_id", costDocumentId)
    .order("created_at"));

  if (linesError || !lines) {
    if (linesError) {
      console.error(linesError);
    }
    return null;
  }

  const supplier = Array.isArray(document.suppliers)
    ? document.suppliers[0]
    : document.suppliers;
  const project = Array.isArray(document.projects)
    ? document.projects[0]
    : document.projects;
  const { suppliers: _suppliers, projects: _projects, ...rest } = document;

  return {
    ...rest,
    service_allocated_amount: Number(rest.service_allocated_amount ?? 0),
    technician_linked_amount: Number(rest.technician_linked_amount ?? 0),
    supplier_name: supplier?.name ?? null,
    project_name: project?.name ?? null,
    lines,
  };
}

export type CostAllocationTargetType = "project" | "client" | "business_area";
export type CostAllocationMethod = "percentage" | "fixed_amount";

export type CostAllocation = {
  id: string;
  cost_document_id: string;
  project_id: string | null;
  client_id: string | null;
  business_area_id: string | null;
  method: CostAllocationMethod;
  percentage: number | null;
  amount: number | null;
  /** Row order in "Editar asignación", shared with the service rows. */
  position: number;
};

export type CostAllocationWithTargetName = CostAllocation & {
  target_type: CostAllocationTargetType;
  target_id: string;
  target_name: string | null;
};

/**
 * Returns the existing allocation rows for a cost document, RLS-scoped,
 * joined with whichever target's name applies to each row. Used by the
 * allocate page to prefill the form with the current allocation set.
 */
export async function getCostAllocations(
  costDocumentId: string,
): Promise<CostAllocationWithTargetName[]> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return [];
  }

  const { data, error } = await selectAll(supabase
    .from("cost_allocations")
    .select(
      "id, cost_document_id, project_id, client_id, business_area_id, method, percentage, amount, position, projects (name), clients (name), business_areas (name)",
    )
    .eq("cost_document_id", costDocumentId)
    // The form's row order: rows saved together share created_at.
    .order("position"));

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data.map((row) => {
    const project = Array.isArray(row.projects) ? row.projects[0] : row.projects;
    const client = Array.isArray(row.clients) ? row.clients[0] : row.clients;
    const businessArea = Array.isArray(row.business_areas)
      ? row.business_areas[0]
      : row.business_areas;

    let target_type: CostAllocationTargetType;
    let target_id: string;
    let target_name: string | null;

    if (row.project_id) {
      target_type = "project";
      target_id = row.project_id;
      target_name = project?.name ?? null;
    } else if (row.client_id) {
      target_type = "client";
      target_id = row.client_id;
      target_name = client?.name ?? null;
    } else {
      target_type = "business_area";
      target_id = row.business_area_id as string;
      target_name = businessArea?.name ?? null;
    }

    return {
      id: row.id,
      cost_document_id: row.cost_document_id,
      project_id: row.project_id,
      client_id: row.client_id,
      business_area_id: row.business_area_id,
      method: row.method,
      percentage: row.percentage,
      amount: row.amount,
      position: row.position,
      target_type,
      target_id,
      target_name,
    };
  });
}

export type ProjectCostStatus = "has_costs" | "confirmed_zero" | "pending";

export type ProjectWithCostStatus = ProjectWithRelations & {
  cost_status: ProjectCostStatus;
};

/**
 * Returns each active project for a company with a computed
 * `cost_status` for the given period ('has_costs' | 'confirmed_zero' |
 * 'pending'). period is any date within the target month -- it's
 * normalized here to the month's [start, end) range for the
 * cost_documents query and to the first-of-month for the confirmations
 * lookup, matching how `project_cost_confirmations.period` is stored.
 *
 * The three states are computed at read time, never stored redundantly
 * -- cost_documents remains the single source of truth for "has
 * costs" (per spec Boundaries). Only active projects are included,
 * matching the epic's autonomous decision to scope this to the
 * projects list's normal working set.
 */
export async function getProjectCostStatus(
  companyId: string,
  period: string,
): Promise<ProjectWithCostStatus[]> {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const projects = await getProjects(companyId);
  // "active" -> "en_ejecucion" (direct migration, docs/cambios-flujo-v2.md
  // 4.1): this view tracks month-to-date cost completeness, a narrower
  // question than "is this job open" -- the kanban board (all 6
  // statuses) is where the full job lifecycle lives.
  const activeProjects = projects.filter(
    (project) => project.status === "en_ejecucion",
  );

  return withProjectCostStatus(activeProjects, period);
}

/**
 * Adds getProjectCostStatus's `cost_status` for `period` to the given
 * projects (no status filter here -- the caller picks which ones). Throws
 * when the costs or confirmations can't be read.
 */
export async function withProjectCostStatus<T extends { id: string }>(
  activeProjects: T[],
  period: string,
): Promise<(T & { cost_status: ProjectCostStatus })[]> {
  const supabase = await createClient();
  const periodDate = new Date(period);
  const monthStart = new Date(
    Date.UTC(periodDate.getUTCFullYear(), periodDate.getUTCMonth(), 1),
  );
  const monthEnd = new Date(
    Date.UTC(periodDate.getUTCFullYear(), periodDate.getUTCMonth() + 1, 1),
  );
  const monthStartStr = monthStart.toISOString().slice(0, 10);
  const monthEndStr = monthEnd.toISOString().slice(0, 10);

  if (activeProjects.length === 0) {
    return [];
  }

  const projectIds = activeProjects.map((project) => project.id);

  const [{ data: costRows, error: costError }, { data: confirmationRows, error: confirmationError }] =
    await Promise.all([
      selectAll(supabase
        .from("cost_documents")
        .select("project_id")
        .in("project_id", projectIds)
        .gte("document_date", monthStartStr)
        .lt("document_date", monthEndStr)),
      supabase
        .from("project_cost_confirmations")
        .select("project_id")
        .in("project_id", projectIds)
        .eq("period", monthStartStr),
    ]);

  // A failed read must not turn every project into "sin costo registrado".
  if (costError) {
    throw new Error(`No se pudieron leer los costos de los proyectos: ${costError.message}`);
  }
  if (confirmationError) {
    throw new Error(`No se pudieron leer las confirmaciones de costo cero: ${confirmationError.message}`);
  }

  const projectsWithCosts = new Set(
    (costRows ?? [])
      .map((row) => row.project_id)
      .filter((id): id is string => id != null),
  );
  const projectsConfirmedZero = new Set(
    (confirmationRows ?? [])
      .map((row) => row.project_id)
      .filter((id): id is string => id != null),
  );

  return activeProjects.map((project) => {
    let cost_status: ProjectCostStatus;
    if (projectsWithCosts.has(project.id)) {
      cost_status = "has_costs";
    } else if (projectsConfirmedZero.has(project.id)) {
      cost_status = "confirmed_zero";
    } else {
      cost_status = "pending";
    }

    return { ...project, cost_status };
  });
}

/** Tabs of the projects list (`?estado=`). */
export type ProjectListScope = "activos" | "finalizados" | "todos";

export type ProjectListRow = ProjectWithRelations & {
  /** When the job entered a terminal status; null while active. */
  closed_at: string | null;
};

/**
 * One page of the projects list, via the list_projects RPC (RLS-scoped).
 * A non-blank `query` searches every status (job, client, client alias,
 * quote number, number of an invoice, receipt or manual sale -- not credit
 * notes nor annulled documents; case- and accent-insensitive) and ignores
 * `scope`/`year`. `limit` undefined = every row. Throws on a failed read,
 * so the page can say so instead of showing an empty list. The rows still
 * lack their currency and quote column (withProjectListDetails).
 */
export async function listProjectRows(
  companyId: string,
  options: {
    scope: ProjectListScope;
    query?: string;
    year?: number | null;
    limit?: number;
    offset?: number;
    /** Only this client's jobs; combines with scope, year and query. */
    clientId?: string | null;
  },
): Promise<{ rows: ProjectListRow[]; total: number }> {
  const user = await getSession();

  if (!user) {
    return { rows: [], total: 0 };
  }

  const supabase = await createClient();
  const args = {
    p_company_id: companyId,
    p_scope: options.scope,
    p_query: options.query?.trim() || null,
    p_year: options.year ?? null,
  };

  let data: unknown[] | null;
  let error: { message: string } | null;
  let filteredTotal: number | null = null;
  if (options.clientId) {
    // The client filter runs in Postgres too, on the RPC's result (PostgREST
    // filters a set-returning function like a table): the RPC's own
    // limit/total_count would count every client, so the page and the total
    // come from PostgREST here, in the RPC's order (actives by name, then
    // closed newest first).
    let request = supabase
      .rpc("list_projects", { ...args, p_limit: null, p_offset: 0 }, { count: "exact" })
      .eq("client_id", options.clientId)
      .order("closed_at", { ascending: false, nullsFirst: true })
      .order("name")
      .order("id");
    if (options.limit !== undefined) {
      const from = options.offset ?? 0;
      request = request.range(from, from + options.limit - 1);
    }
    const result = await request;
    data = result.data as unknown[] | null;
    error = result.error;
    filteredTotal = result.count ?? 0;
  } else {
    const result = await supabase.rpc("list_projects", {
      ...args,
      p_limit: options.limit ?? null,
      p_offset: options.offset ?? 0,
    });
    data = result.data as unknown[] | null;
    error = result.error;
  }

  if (error) {
    throw new Error(`No se pudieron leer los proyectos: ${error.message}`);
  }

  const rows = (data ?? []) as (ProjectListRow & { total_count: number })[];

  return {
    rows,
    total: filteredTotal ?? (rows.length > 0 ? Number(rows[0].total_count) : 0),
  };
}

/**
 * listProjectRows + withProjectListDetails: one page of the list, complete.
 * The projects page runs the two steps itself, so the details are read
 * together with the rest of what the rows need.
 */
export async function listProjects(
  companyId: string,
  options: Parameters<typeof listProjectRows>[1],
): Promise<{ rows: ProjectListRow[]; total: number }> {
  const list = await listProjectRows(companyId, options);
  return { rows: await withProjectListDetails(companyId, list.rows), total: list.total };
}

/**
 * What list_projects does not return, for the given rows: projects.currency
 * and the quote column. The quote column is in each job's own currency and is
 * the detail's "Total cotizado" (quotedTotal over
 * project_quote_billing_summary, the job's quoted_amount when no quote has
 * one), so the list and the detail never disagree. Both are read at once.
 * Throws on a failed read.
 */
export async function withProjectListDetails(
  companyId: string,
  rows: ProjectListRow[],
): Promise<ProjectListRow[]> {
  if (rows.length === 0) return rows;
  const supabase = await createClient();
  const byId = new Map<string, string>();
  const quotesById = new Map<string, { quoted_amount: number | string | null }[]>();
  const ids = rows.map((row) => row.id);
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += 150) chunks.push(ids.slice(i, i + 150));
  const reads = await Promise.all(
    chunks.map((chunk) =>
      Promise.all([
        supabase.from("projects").select("id, currency").eq("company_id", companyId).in("id", chunk),
        supabase
          .from("project_quote_billing_summary")
          .select("project_id, quoted_amount")
          .eq("company_id", companyId)
          .in("project_id", chunk),
      ]),
    ),
  );
  for (const [currencies, quotes] of reads) {
    const readFailed = currencies.error ?? quotes.error;
    if (readFailed) {
      throw new Error(`No se pudieron leer los proyectos: ${readFailed.message}`);
    }
    for (const row of currencies.data ?? []) byId.set(row.id as string, row.currency as string);
    for (const row of quotes.data ?? []) {
      const list = quotesById.get(row.project_id as string) ?? [];
      list.push({ quoted_amount: row.quoted_amount as number | string | null });
      quotesById.set(row.project_id as string, list);
    }
  }
  for (const row of rows) {
    row.currency = byId.get(row.id) ?? row.currency;
    const projectQuoted = row.quoted_amount === null || row.quoted_amount === undefined ? null : Number(row.quoted_amount);
    row.quoted_amount = quotedTotal(quotesById.get(row.id) ?? [], projectQuoted);
  }

  return rows;
}

/** Years (company time zone) with finished jobs, newest first. */
export async function getProjectClosedYears(companyId: string): Promise<number[]> {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("project_closed_years", {
    p_company_id: companyId,
  });

  if (error) {
    console.error(error);
    return [];
  }

  return ((data ?? []) as unknown[]).map((value) =>
    typeof value === "number"
      ? value
      : Number((value as Record<string, unknown>).project_closed_years),
  );
}

export type ImportRowStatus =
  | "imported"
  | "error"
  | "duplicate"
  | "updated"
  | "unchanged"
  | "review";

export type ImportBatch = {
  id: string;
  company_id: string;
  file_name: string;
  total_rows: number;
  imported_rows: number;
  error_rows: number;
  duplicate_rows: number;
  // Nubox upserts (docs/cambios-flujo-v2.md 4.2): the generic importer
  // leaves these at 0.
  updated_rows: number;
  unchanged_rows: number;
  review_rows: number;
  oldest_document_date: string | null;
  imported_by: string | null;
  imported_at: string;
};

const IMPORT_BATCH_COLUMNS =
  "id, company_id, file_name, total_rows, imported_rows, error_rows, duplicate_rows, updated_rows, unchanged_rows, review_rows, oldest_document_date, imported_by, imported_at";

/**
 * Returns the import batches for a company, RLS-scoped (no
 * client-side filtering), newest first. Empty array covers "no
 * session", "not a member", and "member with zero batches" alike --
 * mirrors getSalesDocuments's shape. Read-only, per Story 4.3.
 */
export async function getImportBatches(
  companyId: string,
): Promise<ImportBatch[]> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return [];
  }

  const { data, error } = await supabase
    .from("import_batches")
    .select(
      IMPORT_BATCH_COLUMNS,
    )
    .eq("company_id", companyId)
    .order("imported_at", { ascending: false });

  if (error) {
    // Thrown, not swallowed: an empty history would read as "nothing was
    // ever imported" when the query itself failed.
    throw new Error(`No se pudo leer el historial de importación: ${error.message}`);
  }

  return data ?? [];
}

export type ImportRow = {
  id: string;
  import_batch_id: string;
  row_number: number;
  raw_data: unknown;
  status: ImportRowStatus;
  error_message: string | null;
  sales_document_id: string | null;
  created_at: string;
};

export type ImportBatchDetail = {
  batch: ImportBatch;
  rows: ImportRow[];
};

/**
 * Returns a single import batch (header + its rows, ordered by
 * row_number) scoped to a company (RLS-scoped), or null if not found /
 * caller isn't a member of that company. Mirrors
 * getSalesDocumentForEdit's shape. Read-only, per Story 4.3.
 */
export async function getImportBatchDetail(
  companyId: string,
  batchId: string,
): Promise<ImportBatchDetail | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data: batch, error: batchError } = await supabase
    .from("import_batches")
    .select(
      IMPORT_BATCH_COLUMNS,
    )
    .eq("company_id", companyId)
    .eq("id", batchId)
    .maybeSingle();

  if (batchError || !batch) {
    if (batchError) {
      console.error(batchError);
    }
    return null;
  }

  const orderedRows = supabase
    .from("import_rows")
    .select(
      "id, import_batch_id, row_number, raw_data, status, error_message, sales_document_id, created_at",
    )
    .eq("import_batch_id", batchId)
    .order("row_number")
    .order("id");
  // A historical import has thousands of rows: the API alone would return
  // the first 1000 and silently drop the rest (including their errors).
  const { data: rows, error: rowsError } = await fetchAllPages((from, to) => orderedRows.range(from, to));

  if (rowsError || !rows) {
    if (rowsError) {
      console.error(rowsError);
    }
    return null;
  }

  return { batch, rows };
}

export type ImportRowBatchInfo = {
  import_batch_id: string;
  row_number: number;
  file_name: string;
};

/**
 * Returns the batch id, row number, and source file name for a given
 * import row, for the provenance line/link on the sales document edit
 * page (RLS-scoped via import_rows' membership-join policy -- returns
 * null for a row the caller can't see, same as every other *ForEdit
 * lookup here). file_name is joined in from import_batches since the
 * provenance line needs to name the file, not just link to it.
 */
export async function getImportRowBatchInfo(
  importRowId: string,
): Promise<ImportRowBatchInfo | null> {
  const user = await getSession();
  const supabase = await createClient();

  if (!user) {
    return null;
  }

  const { data, error } = await supabase
    .from("import_rows")
    .select("import_batch_id, row_number, import_batches (file_name)")
    .eq("id", importRowId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  const batch = Array.isArray(data.import_batches)
    ? data.import_batches[0]
    : data.import_batches;

  if (!batch) {
    return null;
  }

  return {
    import_batch_id: data.import_batch_id,
    row_number: data.row_number,
    file_name: batch.file_name,
  };
}

export type AiProvider = "anthropic" | "openai" | "gemini";

export type AiSettings = {
  provider: AiProvider;
  model: string;
  hasApiKey: boolean;
};

/**
 * Returns the current user's AI assistant configuration for display in
 * the settings UI -- never the api_key, which is stored encrypted and
 * only decrypted server-side (see lib/ai/settings.ts for
 * the server-only variant that includes it, used solely by the
 * assistant's route handler). null covers "no session" and "not
 * configured yet" alike.
 */
export const getAiSettings = cache(async (): Promise<AiSettings | null> => {
  const user = await getSession();

  if (!user) {
    return null;
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("user_ai_settings")
    .select("provider, model, api_key")
    .eq("user_id", user.id)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  return {
    provider: data.provider,
    model: data.model,
    hasApiKey: Boolean(data.api_key),
  };
});

export type McpAccessToken = {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

/**
 * The user's own MCP personal access tokens -- RLS-scoped (owner
 * only), never the plaintext value (mcp_access_tokens only ever stores
 * a hash -- see migration 20260916010000_mcp_access.sql). Used by the
 * settings/mcp page to list/revoke tokens; the MCP route itself
 * authenticates through a separate, service-role path
 * (lib/mcp/auth.ts), not this function.
 */
export const getMcpAccessTokens = cache(async (): Promise<McpAccessToken[]> => {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("mcp_access_tokens")
    .select("id, label, created_at, last_used_at, revoked_at")
    .order("created_at", { ascending: false });

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return [];
  }

  return data;
});

// ---------------------------------------------------------------------
// Nubox sales import support (docs/cambios-flujo-v2.md 4.2)
// ---------------------------------------------------------------------
// These reads throw on a database error instead of returning [] like the
// older functions above: the import screens show the message, and an
// empty list would read as "nothing exists yet" and let a re-import
// create what is actually already there.

const IN_CHUNK_SIZE = 150;

function chunk<T>(items: T[], size = IN_CHUNK_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

/** Stored documents matching the given folios (any type), for the upsert preview. */
export async function getExistingDocumentsByNumber(
  companyId: string,
  numbers: string[],
): Promise<ExistingDocument[]> {
  const user = await getSession();

  if (!user || numbers.length === 0) {
    return [];
  }

  const supabase = await createClient();
  const result: ExistingDocument[] = [];

  for (const part of chunk(Array.from(new Set(numbers)))) {
    const { data, error } = await selectAll(supabase
      .from("sales_documents")
      .select(
        "id, document_type, document_number, client_id, net_amount, total_amount, payment_status, due_date, document_date, voided, annulled_by_document_id, annuls_document_id, project_id",
      )
      .eq("company_id", companyId)
      .in("document_number", part));

    if (error) {
      throw new Error(`No se pudieron leer los documentos existentes: ${error.message}`);
    }

    for (const row of data ?? []) {
      result.push({
        id: row.id,
        documentType: row.document_type,
        documentNumber: row.document_number,
        clientId: row.client_id,
        netAmount: Number(row.net_amount),
        totalAmount: Number(row.total_amount),
        paymentStatus: row.payment_status,
        dueDate: row.due_date,
        documentDate: row.document_date,
        voided: row.voided,
        annulledByDocumentId: row.annulled_by_document_id,
        annulsDocumentId: row.annuls_document_id,
        projectId: row.project_id,
      });
    }
  }

  return result;
}

/**
 * Sales already in the ERP without a folio (CSV importer, manual entry):
 * what a first Nubox import has to reconcile with instead of duplicating.
 * Narrowed to the given clients and dates so it never reads the whole ledger.
 */
export async function getUnnumberedSales(
  companyId: string,
  clientIds: string[],
  fromDate: string,
  toDate: string,
): Promise<LegacyDocument[]> {
  const user = await getSession();

  if (!user || clientIds.length === 0) {
    return [];
  }

  const supabase = await createClient();
  const result: LegacyDocument[] = [];

  for (const part of chunk(clientIds)) {
    const { data, error } = await selectAll(supabase
      .from("sales_documents")
      .select("id, client_id, document_date, net_amount, total_amount, document_type, created_at")
      .eq("company_id", companyId)
      .is("document_number", null)
      .eq("voided", false)
      .in("document_type", ["invoice", "manual", "receipt"])
      .in("client_id", part)
      .gte("document_date", fromDate)
      .lte("document_date", toDate));

    if (error) {
      throw new Error(`No se pudieron leer las ventas ya cargadas: ${error.message}`);
    }

    for (const row of data ?? []) {
      result.push({
        id: row.id,
        clientId: row.client_id,
        documentDate: row.document_date,
        netAmount: Number(row.net_amount),
        totalAmount: Number(row.total_amount),
        documentType: row.document_type,
        createdAt: row.created_at,
      });
    }
  }

  return result;
}

export type PairableInvoice = {
  id: string;
  documentNumber: string;
  clientId: string;
  netAmount: number;
  documentDate: string;
};

/** Stored invoices that no credit note has annulled, for the given clients. */
export async function getPairableInvoices(
  companyId: string,
  clientIds: string[],
): Promise<PairableInvoice[]> {
  const user = await getSession();

  if (!user || clientIds.length === 0) {
    return [];
  }

  const supabase = await createClient();
  const result: PairableInvoice[] = [];

  for (const part of chunk(Array.from(new Set(clientIds)))) {
    const ordered = supabase
      .from("sales_documents")
      .select("id, document_number, client_id, net_amount, document_date")
      .eq("company_id", companyId)
      .eq("document_type", "invoice")
      .eq("voided", false)
      .is("annulled_by_document_id", null)
      .not("document_number", "is", null)
      .in("client_id", part)
      .order("id");
    // A client with years of invoices can exceed one API page.
    const { data, error } = await fetchAllPages((from, to) => ordered.range(from, to));

    if (error) {
      throw new Error(`No se pudieron leer las facturas a emparejar: ${error.message}`);
    }

    for (const row of data ?? []) {
      result.push({
        id: row.id,
        documentNumber: row.document_number as string,
        clientId: row.client_id,
        netAmount: Number(row.net_amount),
        documentDate: row.document_date,
      });
    }
  }

  return result;
}

/**
 * Balance still to invoice per job: quoted amount (projects.quoted_amount) minus
 * what is already allocated to its quotes (invoices, receipts and ventas sin
 * factura; confirmed or suggested) -- a job already sold without invoice must not be
 * suggested again for the invoice of that same sale
 * (docs/verificacion-contable-2026-10-04.md, point 1). Closed and
 * cancelled jobs are left out (both spellings of the status enum, so this
 * keeps working across the 4.1 status change) -- they must not steal an
 * exact-amount match from the job that is really being invoiced.
 */
export async function getProjectBillingBalances(companyId: string): Promise<JobBalance[]> {
  const user = await getSession();

  if (!user) {
    return [];
  }

  const supabase = await createClient();
  const [projectsResult, invoicesResult] = await Promise.all([
    supabase
      .from("projects")
      .select("id, name, client_id, quoted_amount")
      .eq("company_id", companyId)
      .not("status", "in", "(closed,cerrado,cancelado)"),
    // What each job already has, by allocation (sales_allocations, the
    // source of truth): a document split between two jobs counts on each
    // for its share, never whole on the one in project_id. Suggested
    // allocations count too, so a job is not offered twice for the same
    // invoice. Voided / annulled documents have no allocations.
    (() => {
      const ordered = supabase
        .from("project_quote_billing_summary")
        .select("project_id, billed_amount, suggested_amount")
        .eq("company_id", companyId)
        .order("project_quote_id");
      return fetchAllPages((from, to) => ordered.range(from, to));
    })(),
  ]);

  if (projectsResult.error) {
    throw new Error(`No se pudieron leer los trabajos: ${projectsResult.error.message}`);
  }
  if (invoicesResult.error) {
    throw new Error(`No se pudieron leer las facturas vinculadas: ${invoicesResult.error.message}`);
  }

  const invoiced = new Map<string, number>();
  for (const row of invoicesResult.data ?? []) {
    const projectId = row.project_id as string;
    invoiced.set(
      projectId,
      (invoiced.get(projectId) ?? 0) + Number(row.billed_amount) + Number(row.suggested_amount),
    );
  }

  return (projectsResult.data ?? []).map((project) => ({
    projectId: project.id,
    name: project.name,
    clientId: project.client_id,
    quotedAmount: project.quoted_amount === null ? null : Number(project.quoted_amount),
    invoicedAmount: invoiced.get(project.id) ?? 0,
  }));
}

export type PendingSalesRow = {
  id: string;
  documentNumber: string | null;
  documentType: SalesDocumentType;
  clientId: string;
  clientName: string | null;
  documentDate: string;
  dueDate: string | null;
  paymentStatus: PaymentStatus | null;
  netAmount: number;
  totalAmount: number;
};

export type PendingCreditNote = PendingSalesRow & {
  /** Invoices it could annul: same client and net, not later, not yet annulled. */
  candidates: { id: string; documentNumber: string; documentDate: string }[];
};

/** What the "gestionar desde" date hides: pending-type documents older than it. */
export type OutsideManagement = {
  total: number;
  creditNotes: number;
  invoices: number;
  manualSales: number;
};

export type SalesPending = {
  /** The company's "gestionar desde" date the lists are cut at (null = no limit). */
  managementStartDate: string | null;
  unpairedCreditNotes: PendingCreditNote[];
  unlinkedInvoices: PendingSalesRow[];
  /** Impagas overdue for more than STALE_OVERDUE_DAYS: the payment should be checked. */
  staleUnpaidInvoices: PendingSalesRow[];
  unpaidManualSales: PendingSalesRow[];
  outsideManagement: OutsideManagement;
};

const PENDING_COLUMNS =
  "id, document_number, document_type, client_id, document_date, due_date, payment_status, net_amount, total_amount, clients (name)";

type PendingRowRecord = {
  id: string;
  document_number: string | null;
  document_type: SalesDocumentType;
  client_id: string;
  document_date: string;
  due_date: string | null;
  payment_status: PaymentStatus | null;
  net_amount: number | string;
  total_amount: number | string;
  clients: { name: string } | { name: string }[] | null;
};

function toPendingRow(row: PendingRowRecord): PendingSalesRow {
  const client = Array.isArray(row.clients) ? row.clients[0] : row.clients;

  return {
    id: row.id,
    documentNumber: row.document_number,
    documentType: row.document_type,
    clientId: row.client_id,
    clientName: client?.name ?? null,
    documentDate: row.document_date,
    dueDate: row.due_date,
    paymentStatus: row.payment_status,
    netAmount: Number(row.net_amount),
    totalAmount: Number(row.total_amount),
  };
}

/**
 * The company's "gestionar desde" date (docs/plan-sistema-v3.md, B1): Pendientes
 * only shows documents from this date on. Null = no limit. Read on its own (not
 * added to getCompanyForEdit) so a database that has not run the migration only
 * breaks the screens that use it, and says why.
 */
export async function getManagementStartDate(companyId: string): Promise<string | null> {
  const user = await getSession();

  if (!user) {
    return null;
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("companies")
    .select("management_start_date")
    .eq("id", companyId)
    .maybeSingle();

  if (error) {
    const hint = /management_start_date|column/i.test(error.message)
      ? " (¿falta aplicar la migración 20260921010000_companies_management_start_date.sql?)"
      : "";
    throw new Error(`No se pudo leer la fecha de gestión de la empresa: ${error.message}${hint}`);
  }

  return (data?.management_start_date as string | null | undefined) ?? null;
}

/**
 * The lists the month close will need (docs 4.2 / 4.4), until that wizard
 * exists: credit notes still unpaired, invoices with no job, overdue
 * invoices to re-check and manual sales awaiting cobro. Every list is cut at
 * the company's "gestionar desde" date; what the cut hides is only counted.
 */
export async function getSalesPending(
  companyId: string,
  today: Date = new Date(),
): Promise<SalesPending> {
  const user = await getSession();
  const empty: SalesPending = {
    managementStartDate: null,
    unpairedCreditNotes: [],
    unlinkedInvoices: [],
    staleUnpaidInvoices: [],
    unpaidManualSales: [],
    outsideManagement: { total: 0, creditNotes: 0, invoices: 0, manualSales: 0 },
  };

  if (!user) {
    return empty;
  }

  const supabase = await createClient();
  const managementStartDate = await getManagementStartDate(companyId);
  const overdueBefore = staleDueCutoff(today);

  // Each list is cut at the company's start date when it has one (plain
  // conditional filters: PostgREST's builder types get too deep for generics).
  const from = managementStartDate;

  let notesQuery = supabase
    .from("sales_documents")
    .select(PENDING_COLUMNS)
    .eq("company_id", companyId)
    .eq("document_type", "credit_note")
    .eq("voided", false)
    .is("annuls_document_id", null)
    .not("document_number", "is", null);
  if (from) notesQuery = notesQuery.gte("document_date", from);

  let unlinkedQuery = supabase
    .from("sales_documents")
    .select(PENDING_COLUMNS)
    .eq("company_id", companyId)
    .eq("document_type", "invoice")
    .eq("voided", false)
    .is("project_id", null);
  if (from) unlinkedQuery = unlinkedQuery.gte("document_date", from);

  let staleQuery = supabase
    .from("sales_documents")
    .select(PENDING_COLUMNS)
    .eq("company_id", companyId)
    .eq("document_type", "invoice")
    .eq("voided", false)
    .eq("payment_status", "impago")
    .lt("due_date", overdueBefore);
  if (from) staleQuery = staleQuery.gte("document_date", from);

  let manualQuery = supabase
    .from("sales_documents")
    .select(PENDING_COLUMNS)
    .eq("company_id", companyId)
    .eq("document_type", "manual")
    .eq("voided", false)
    .eq("payment_status", "impago");
  if (from) manualQuery = manualQuery.gte("document_date", from);

  // What the cut hides: the same filters as the first three lists, counted on
  // the dates before the start. Without a start date nothing is hidden.
  const none = Promise.resolve({ count: 0 as number | null, error: null });

  let outsideNotesQuery = supabase
    .from("sales_documents")
    .select("id", { count: "exact", head: true })
    .eq("company_id", companyId)
    .eq("document_type", "credit_note")
    .eq("voided", false)
    .is("annuls_document_id", null)
    .not("document_number", "is", null);
  if (from) outsideNotesQuery = outsideNotesQuery.lt("document_date", from);

  let outsideInvoicesQuery = supabase
    .from("sales_documents")
    .select("id", { count: "exact", head: true })
    .eq("company_id", companyId)
    .eq("document_type", "invoice")
    .eq("voided", false)
    .is("project_id", null);
  if (from) outsideInvoicesQuery = outsideInvoicesQuery.lt("document_date", from);

  let outsideManualQuery = supabase
    .from("sales_documents")
    .select("id", { count: "exact", head: true })
    .eq("company_id", companyId)
    .eq("document_type", "manual")
    .eq("voided", false)
    .eq("payment_status", "impago");
  if (from) outsideManualQuery = outsideManualQuery.lt("document_date", from);

  const [notesResult, unlinkedResult, staleResult, manualResult, outsideNotes, outsideInvoices, outsideManual] =
    await Promise.all([
      notesQuery.order("document_date", { ascending: false }),
      unlinkedQuery.order("document_date", { ascending: false }),
      staleQuery.order("due_date", { ascending: true }),
      manualQuery.order("document_date", { ascending: false }),
      from ? outsideNotesQuery : none,
      from ? outsideInvoicesQuery : none,
      from ? outsideManualQuery : none,
    ]);

  for (const [label, result] of [
    ["las notas de crédito", notesResult],
    ["las facturas sin trabajo", unlinkedResult],
    ["las facturas vencidas", staleResult],
    ["las ventas sin factura", manualResult],
    ["las notas de crédito anteriores a la gestión", outsideNotes],
    ["las facturas anteriores a la gestión", outsideInvoices],
    ["las ventas sin factura anteriores a la gestión", outsideManual],
  ] as const) {
    if (result.error) {
      throw new Error(`No se pudieron leer ${label}: ${result.error.message}`);
    }
  }

  const notes = ((notesResult.data ?? []) as PendingRowRecord[]).map(toPendingRow);
  const invoices = await getPairableInvoices(
    companyId,
    notes.map((note) => note.clientId),
  );

  const outside = {
    creditNotes: outsideNotes.count ?? 0,
    invoices: outsideInvoices.count ?? 0,
    manualSales: outsideManual.count ?? 0,
  };

  return {
    managementStartDate,
    unpairedCreditNotes: notes.map((note) => ({
      ...note,
      candidates: invoices
        .filter(
          (invoice) =>
            invoice.clientId === note.clientId &&
            invoice.netAmount === note.netAmount &&
            invoice.documentDate <= note.documentDate,
        )
        .map((invoice) => ({
          id: invoice.id,
          documentNumber: invoice.documentNumber,
          documentDate: invoice.documentDate,
        })),
    })),
    unlinkedInvoices: ((unlinkedResult.data ?? []) as PendingRowRecord[]).map(toPendingRow),
    staleUnpaidInvoices: ((staleResult.data ?? []) as PendingRowRecord[]).map(toPendingRow),
    unpaidManualSales: ((manualResult.data ?? []) as PendingRowRecord[]).map(toPendingRow),
    outsideManagement: {
      ...outside,
      total: outside.creditNotes + outside.invoices + outside.manualSales,
    },
  };
}

export type SalesDocumentBilling = {
  document_number: string | null;
  due_date: string | null;
  payment_status: PaymentStatus | null;
  paid_at: string | null;
  payment_method: string | null;
  nubox_send_number: string | null;
  /** Folio of the credit note that annulled this invoice, if any. */
  annulled_by_number: string | null;
  /** Folio of the invoice this credit note annuls, if any. */
  annuls_number: string | null;
};

/**
 * Folio, cobro and credit-note link of one sale -- read on its own (not
 * added to getSalesDocumentForEdit) so the edit page keeps working on a
 * database that has not run the Nubox migration. Never throws: on any
 * error the caller simply shows no billing block.
 */
export async function getSalesDocumentBilling(
  companyId: string,
  salesDocumentId: string,
): Promise<SalesDocumentBilling | null> {
  const user = await getSession();

  if (!user) {
    return null;
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("sales_documents")
    .select(
      "document_number, due_date, payment_status, paid_at, payment_method, nubox_send_number, annulled_by_document_id, annuls_document_id",
    )
    .eq("company_id", companyId)
    .eq("id", salesDocumentId)
    .maybeSingle();

  if (error || !data) {
    if (error) {
      console.error(error);
    }
    return null;
  }

  const partnerIds = [data.annulled_by_document_id, data.annuls_document_id].filter(
    (id): id is string => Boolean(id),
  );
  const numbers = new Map<string, string | null>();

  for (const ids of chunk(partnerIds)) {
    const { data: partners } = await supabase
      .from("sales_documents")
      .select("id, document_number")
      .in("id", ids);

    for (const partner of partners ?? []) {
      numbers.set(partner.id, partner.document_number);
    }
  }

  return {
    document_number: data.document_number,
    due_date: data.due_date,
    payment_status: data.payment_status,
    paid_at: data.paid_at,
    payment_method: data.payment_method,
    nubox_send_number: data.nubox_send_number,
    annulled_by_number: data.annulled_by_document_id
      ? (numbers.get(data.annulled_by_document_id) ?? null)
      : null,
    annuls_number: data.annuls_document_id ? (numbers.get(data.annuls_document_id) ?? null) : null,
  };
}
