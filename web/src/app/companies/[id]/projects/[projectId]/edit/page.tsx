import { redirect } from "next/navigation";
import {
  getSession,
  getCompanyForEdit,
  getProjectForEdit,
  getClients,
  getBusinessAreas,
  projectHasMovements,
  getProjectQuotes,
} from "@/lib/dal";
import { companyConfig } from "@/lib/companyConfig";
import { PROJECT_CURRENCY_LOCKED_MESSAGE, projectCurrencyChoice } from "@/lib/projectCurrency";
import { EditProjectForm } from "./form";
import { PageHeader } from "@/components/PageHeader";
import { backTarget } from "@/lib/backNavigation";
import { Card } from "@/components/Card";

export default async function EditProjectPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; projectId: string }>;
  searchParams: Promise<{ volver?: string }>;
}) {
  const { id, projectId } = await params;
  const { volver } = await searchParams;
  const user = await getSession();

  if (!user) {
    redirect("/login");
  }

  const [membership, project] = await Promise.all([
    getCompanyForEdit(id),
    getProjectForEdit(id, projectId),
  ]);

  if (!membership) {
    redirect("/companies");
  }

  if (!project) {
    redirect(`/companies/${id}/projects`);
  }

  const [clients, areas, hasMovements, quotes] = await Promise.all([
    getClients(id),
    getBusinessAreas(id),
    projectHasMovements(projectId),
    getProjectQuotes(id, projectId),
  ]);
  const currencyChoice = projectCurrencyChoice(companyConfig(membership.company), project.currency);

  // Include the currently-assigned client/area even if inactive, so the
  // select doesn't silently drop the existing selection.
  const clientOptions = clients.filter(
    (client) => client.active || client.id === project.client_id,
  );
  const areaOptions = areas.filter(
    (area) => area.active || area.id === project.business_area_id,
  );

  const back = backTarget(id, volver, { href: `/companies/${id}/projects/${projectId}`, label: "Volver al trabajo" });

  return (
    <div className="mx-auto flex w-full max-w-[520px] flex-col gap-5">
      <PageHeader eyebrow="GESTIÓN / PROYECTOS" title={`Editar ${project.name}`} back={back} />
      <Card>
        <EditProjectForm
          companyId={id}
          project={project}
          clients={clientOptions}
          areas={areaOptions}
          currencyChoice={currencyChoice}
          currencyLockedReason={hasMovements ? PROJECT_CURRENCY_LOCKED_MESSAGE : null}
          quotedFromQuotes={quotes.length > 0}
          backHref={back.href}
        />
      </Card>
    </div>
  );
}
