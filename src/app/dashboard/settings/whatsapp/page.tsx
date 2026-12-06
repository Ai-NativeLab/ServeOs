import Link from "next/link";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import { getWhatsappNumber } from "@/server/tenancy/settings";
import { getWhatsappConnectState, type ConnectedNumber } from "@/server/whatsapp/connect";
import { can } from "@/server/rbac/authorize";
import { whatsappChatLink, buildOrderWhatsappMessage } from "@/lib/whatsapp";
import { setWhatsappNumberAction, disconnectWhatsappAction, setDefaultWhatsappAction, refreshWhatsappTemplatesAction } from "./actions";
import { WhatsAppConnectButton } from "./WhatsAppConnectButton";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const STATUS_LABEL: Record<ConnectedNumber["status"], string> = {
  active: "Connected",
  disconnected: "Disconnected",
  suspended: "Suspended",
};

const EVENT_LABEL: Record<string, string> = {
  confirmed: "Confirmed",
  ready: "Ready",
  out_for_delivery: "Out for delivery",
};

/** Why the connect button is not shown, in words a merchant can act on. */
function BlockedNotice({ reason, limit }: { reason: "plan" | "not_configured" | "quota"; limit: number | null }) {
  if (reason === "plan") {
    return (
      <p className="text-sm text-muted-foreground">
        WhatsApp ordering isn&apos;t included in your current plan.{" "}
        <Link href="/dashboard/settings/billing" className="text-primary underline">See plans</Link>
      </p>
    );
  }
  if (reason === "not_configured") {
    return (
      <p className="text-sm text-muted-foreground">
        Connecting a WhatsApp number isn&apos;t available yet — we&apos;re finishing our setup with Meta.
        Nothing is wrong with your store, and the click-to-chat number below keeps working in the meantime.
      </p>
    );
  }
  return (
    <p className="text-sm text-muted-foreground">
      Your plan includes {limit ?? "a limited number of"} WhatsApp number{limit === 1 ? "" : "s"} and
      {limit === 1 ? " it is" : " they are"} in use. Disconnect one, or{" "}
      <Link href="/dashboard/settings/billing" className="text-primary underline">upgrade your plan</Link>{" "}
      to connect another.
    </p>
  );
}

export default async function WhatsAppSettingsPage() {
  const ctx = await requireFulfillmentPermission();
  const { tenantId } = ctx;
  const [number, connect] = await Promise.all([getWhatsappNumber(tenantId), getWhatsappConnectState(tenantId)]);
  // Connecting and disconnecting are owner decisions (tenant:manage); managers
  // can see what is connected but not change it. The actions re-check.
  const canManage = can(ctx.roleKeys, "tenant:manage");
  const previewLink = number
    ? whatsappChatLink(
        number,
        buildOrderWhatsappMessage({
          orderNumber: 1024, fulfillmentType: "pickup",
          items: [{ quantity: 2, nameEn: "Margherita" }], total: "178.00",
        }),
      )
    : null;

  return (
    <>
      <PageHeader
        title="WhatsApp"
        description="Take orders and send order updates on your own WhatsApp number."
      />

      <Card className="p-5 max-w-2xl mb-6">
        <h2 className="eyebrow text-primary mb-1">WhatsApp ordering</h2>
        <p className="text-sm text-muted-foreground mb-4">
          Connect your business number and customers can order by chatting with it. They also get a message
          when their order is confirmed, ready, or out for delivery — for orders placed on your website
          too, when they tick the box at checkout.
        </p>

        {connect.accounts.length > 0 && (
          <ul className="mb-4 divide-y divide-border rounded-lg border border-border">
            {connect.accounts.map((a) => (
              <li key={a.id} className="p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-mono text-sm font-medium">{a.displayPhoneNumber}</span>{" "}
                    {a.needsReconnect ? (
                      <Badge variant="destructive">Needs reconnecting</Badge>
                    ) : (
                      <Badge variant={a.status === "active" ? "default" : "outline"}>{STATUS_LABEL[a.status]}</Badge>
                    )}
                    {a.isDefault && connect.activeCount > 1 && <> <Badge variant="secondary">Default for order updates</Badge></>}
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {a.status === "active"
                        ? `Connected ${a.linkedAt.toLocaleDateString()}`
                        : `Disconnected ${(a.disconnectedAt ?? a.linkedAt).toLocaleDateString()}`}
                    </p>
                  </div>
                  {a.status === "active" && canManage && (
                    <div className="flex flex-wrap items-center gap-1">
                      {a.needsReconnect && connect.config.available && (
                        <WhatsAppConnectButton
                          appId={connect.config.appId}
                          configId={connect.config.configId}
                          graphVersion={connect.config.graphVersion}
                          label="Reconnect"
                        />
                      )}
                      {!a.isDefault && connect.activeCount > 1 && (
                        <ToastForm action={setDefaultWhatsappAction.bind(null, a.id)} successMessage="Default number updated">
                          <SubmitButton size="sm" variant="ghost">Make default</SubmitButton>
                        </ToastForm>
                      )}
                      <ConfirmActionButton
                        action={disconnectWhatsappAction.bind(null, a.id)}
                        label="Disconnect"
                        size="sm"
                        variant="ghost"
                        title={`Disconnect ${a.displayPhoneNumber}?`}
                        description="Customers will no longer be able to order by messaging this number, and order updates will stop. You can connect it again later."
                        successMessage="WhatsApp number disconnected"
                      />
                    </div>
                  )}
                </div>
                {a.needsReconnect && (
                  <p className="text-xs text-destructive mt-2">
                    We can no longer send from this number, so customers are not getting replies or order updates
                    from it. {canManage ? "Reconnect it to restore them." : "Ask the store owner to reconnect it."}
                  </p>
                )}
                {a.status === "active" && (
                  <div className="mt-2 flex flex-wrap items-start justify-between gap-2">
                    <p className="text-xs text-muted-foreground max-w-prose">
                      Order updates reach anyone who messaged this number in the last 24 hours. Later than that,
                      WhatsApp only allows pre-approved templates:{" "}
                      {a.templates.map((t, i) => (
                        <span key={t.event}>
                          {i > 0 && " · "}
                          {EVENT_LABEL[t.event] ?? t.event} — {t.status === "approved" ? "approved" : t.status ? `not usable (${t.status})` : "not approved yet"}
                        </span>
                      ))}
                      .
                    </p>
                    <ToastForm action={refreshWhatsappTemplatesAction.bind(null, a.id)} successMessage="Template status refreshed">
                      <SubmitButton size="sm" variant="outline">Refresh</SubmitButton>
                    </ToastForm>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        {connect.activeCount > 1 && (
          <p className="text-xs text-muted-foreground mb-4">
            With more than one number, a reply always comes from the number the customer messaged. Updates sent
            later than 24 hours come from the default number.
          </p>
        )}

        {connect.blockedBy ? (
          <BlockedNotice reason={connect.blockedBy} limit={connect.numbersLimit} />
        ) : !canManage ? (
          <p className="text-sm text-muted-foreground">Only the store owner can connect a WhatsApp number.</p>
        ) : connect.config.available ? (
          <>
            <WhatsAppConnectButton
              appId={connect.config.appId}
              configId={connect.config.configId}
              graphVersion={connect.config.graphVersion}
            />
            <p className="text-xs text-muted-foreground mt-2">
              You&apos;ll sign in with Facebook and choose your WhatsApp Business number. You keep using the
              WhatsApp Business app on your phone as usual.
            </p>
          </>
        ) : null}
      </Card>

      <Card className="p-5 max-w-lg">
        <h2 className="eyebrow text-primary mb-1">Click-to-chat number</h2>
        <p className="text-sm text-muted-foreground mb-3">
          Shown on your storefront. Customers get a pre-filled WhatsApp message to send you after checkout.
        </p>
        <ToastForm action={setWhatsappNumberAction} successMessage="WhatsApp number saved" className="space-y-3">
          <div className="grid gap-1.5">
            <Label htmlFor="whatsappNumber">WhatsApp number</Label>
            <Input
              id="whatsappNumber" name="whatsappNumber" placeholder="+201234567890"
              defaultValue={number ?? ""} className="font-mono"
            />
            <p className="text-xs text-muted-foreground">
              International format — e.g. +20 for Egypt, +966 for Saudi Arabia. Leave blank to disable.
            </p>
          </div>
          <SubmitButton>Save</SubmitButton>
        </ToastForm>
        {previewLink && (
          <a
            href={previewLink} target="_blank" rel="noopener noreferrer"
            className="mt-4 inline-block text-sm text-primary underline"
          >
            Send test message →
          </a>
        )}
      </Card>
    </>
  );
}
