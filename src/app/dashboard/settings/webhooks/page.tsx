import Link from "next/link";
import { requireIntegrationsPermission } from "../../integrations-permission";
import { listWebhookEndpoints } from "@/server/webhooks/endpoints";
import { WEBHOOK_EVENT_TYPES, ALWAYS_SENT_PERSONAL_FIELDS, CONTACT_FIELDS, PERSONAL_FIELD_LABELS, eventCarriesPersonalData } from "@/server/webhooks/outbox";
import { CreateEndpointForm } from "./CreateEndpointForm";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export default async function WebhooksPage() {
  const { tenantId } = await requireIntegrationsPermission();
  const endpoints = await listWebhookEndpoints(tenantId);
  const personalData = Object.fromEntries(WEBHOOK_EVENT_TYPES.map((e) => [e, eventCarriesPersonalData(e)
    ? { always: ALWAYS_SENT_PERSONAL_FIELDS.map((f) => PERSONAL_FIELD_LABELS[f]), contact: CONTACT_FIELDS.map((f) => PERSONAL_FIELD_LABELS[f]) }
    : { always: [], contact: [] }]));

  return (
    <>
      <PageHeader
        title="Webhooks"
        description="ServeOS POSTs signed events to your https endpoint when orders and products change. Verify each delivery with the signing secret (docs/api/public-v1.md)."
      />
      <Card className="p-5 max-w-xl mb-6">
        <h2 className="eyebrow text-primary mb-3">Add an endpoint</h2>
        <CreateEndpointForm events={[...WEBHOOK_EVENT_TYPES]} personalData={personalData} />
      </Card>

      <h2 className="eyebrow text-muted-foreground mb-3">Endpoints</h2>
      {endpoints.length === 0 ? (
        <EmptyState title="No webhook endpoints" description="Add an endpoint above to start receiving events." />
      ) : (
        <Card className="p-0 overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>URL</TableHead>
                <TableHead>Events</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Details</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {endpoints.map((e) => (
                <TableRow key={e.id}>
                  <TableCell className="font-mono text-xs break-all">{e.url}</TableCell>
                  <TableCell className="text-xs">{e.events.join(", ")}</TableCell>
                  <TableCell>{e.status === "active" ? "Active" : <span className="text-destructive">Disabled</span>}</TableCell>
                  <TableCell className="text-right">
                    <Link className="text-primary text-sm underline-offset-4 hover:underline" href={`/dashboard/settings/webhooks/${e.id}`}>Deliveries</Link>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </>
  );
}
