import { notFound } from "next/navigation";
import { requireIntegrationsPermission } from "../../../integrations-permission";
import { getWebhookEndpoint, listDeliveries, deliveryErrorLabel, WebhookNotFoundError } from "@/server/webhooks/endpoints";
import { isUuid } from "@/lib/uuid";
import { deleteEndpointAction, retryDeliveryAction, sendTestEventAction, setEndpointContactAction, setEndpointEnabledAction } from "../actions";
import { DeliveryActionButton } from "../DeliveryButtons";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export default async function WebhookEndpointPage({ params }: { params: Promise<{ id: string }> }) {
  const { tenantId } = await requireIntegrationsPermission();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const endpoint = await getWebhookEndpoint(tenantId, id).catch((e) => {
    if (e instanceof WebhookNotFoundError) notFound();
    throw e;
  });
  const deliveries = await listDeliveries(tenantId, id);
  const active = endpoint.status === "active";

  return (
    <>
      <PageHeader title="Webhook endpoint" description={endpoint.url} />
      <Card className="p-5 mb-6 grid gap-3">
        <p className="text-sm"><span className="text-muted-foreground">Events:</span> {endpoint.events.join(", ")}</p>
        <p className="text-sm">
          <span className="text-muted-foreground">Status:</span> {active ? "Active" : "Disabled"}
          {endpoint.disabledReason ? <span className="text-muted-foreground"> — {endpoint.disabledReason}</span> : null}
          {active && endpoint.slowSince ? <span className="text-destructive"> — throttled: the receiver is responding slowly, so events are sent at most once a minute</span> : null}
        </p>
        <p className="text-sm">
          <span className="text-muted-foreground">Customer contact details (name, phone, email, address):</span>{" "}
          {endpoint.includeCustomerContact ? "included" : "not included"}
        </p>
        <div className="flex flex-wrap gap-2">
          {active && <DeliveryActionButton action={sendTestEventAction.bind(null, id)} label="Send test event" />}
          <ConfirmActionButton
            action={setEndpointEnabledAction.bind(null, id, !active)}
            label={active ? "Disable" : "Re-enable"} size="sm" variant="outline"
            title={active ? "Disable this endpoint?" : "Re-enable this endpoint?"}
            description={active ? "No new events are queued while disabled." : "Queued deliveries resume on the next worker run."}
            successMessage={active ? "Endpoint disabled" : "Endpoint re-enabled"}
          />
          <ConfirmActionButton
            action={setEndpointContactAction.bind(null, id, !endpoint.includeCustomerContact)}
            label={endpoint.includeCustomerContact ? "Stop sending contact details" : "Send contact details"} size="sm" variant="outline"
            title={endpoint.includeCustomerContact ? "Stop sending customer contact details?" : "Send customer contact details to this endpoint?"}
            description={endpoint.includeCustomerContact
              ? "Order events will carry the customer's name, phone, email and delivery address as empty values."
              : "Every order event will send the customer's name, phone number, email address and delivery address to this receiver, outside ServeOS. Confirm only if it needs them and your customers have been told."}
            successMessage="Saved"
          />
          <ConfirmActionButton
            action={deleteEndpointAction.bind(null, id)}
            label="Delete" size="sm"
            title="Delete this endpoint?"
            description="Its delivery history is deleted too. This cannot be undone."
          />
        </div>
      </Card>

      <h2 className="eyebrow text-muted-foreground mb-3">Recent deliveries</h2>
      {deliveries.length === 0 ? (
        <EmptyState title="No deliveries yet" description="Events appear here as soon as they are queued." />
      ) : (
        <Card className="p-0 overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Event</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Attempts</TableHead>
                <TableHead>Last response</TableHead>
                <TableHead>Last attempt</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {deliveries.map((d) => (
                <TableRow key={d.id}>
                  <TableCell className="font-mono text-xs">{d.eventType}</TableCell>
                  <TableCell>{d.status}</TableCell>
                  <TableCell>{d.attempts}</TableCell>
                  <TableCell className="text-xs">{d.lastStatusCode !== null ? `HTTP ${d.lastStatusCode}` : d.lastError ? deliveryErrorLabel(d.lastError) : "—"}</TableCell>
                  <TableCell className="text-muted-foreground">{d.lastAttemptAt ? new Date(d.lastAttemptAt).toLocaleString() : "—"}</TableCell>
                  <TableCell className="text-right">
                    {active && (d.status === "failed" || d.status === "dead") && (
                      <DeliveryActionButton action={retryDeliveryAction.bind(null, id, d.id)} label="Retry" />
                    )}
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
