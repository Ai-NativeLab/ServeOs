import { requireIntegrationsPermission } from "../../integrations-permission";
import { listApiKeys } from "@/server/public-api/keys";
import { API_SCOPES, SCOPE_DESCRIPTIONS } from "@/server/public-api/scopes";
import { revokeApiKeyAction } from "./actions";
import { CreateKeyForm } from "./CreateKeyForm";
import { RotateKeyButton } from "./RotateKeyButton";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export default async function ApiKeysPage() {
  const { tenantId } = await requireIntegrationsPermission();
  const keys = await listApiKeys(tenantId);

  return (
    <>
      <PageHeader
        title="API keys"
        description="Keys let your own systems use the ServeOS public API (docs/api/public-v1.md). Give each integration its own key with only the scopes it needs."
      />
      <Card className="p-5 max-w-xl mb-6">
        <h2 className="eyebrow text-primary mb-3">Create a key</h2>
        <CreateKeyForm scopes={API_SCOPES.map((s) => ({ value: s, description: SCOPE_DESCRIPTIONS[s] }))} />
      </Card>

      <h2 className="eyebrow text-muted-foreground mb-3">Keys</h2>
      {keys.length === 0 ? (
        <EmptyState title="No API keys" description="Create a key above to connect an integration." />
      ) : (
        <Card className="p-0 overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Key</TableHead>
                <TableHead>Scopes</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {keys.map((k) => (
                <TableRow key={k.id}>
                  <TableCell className="font-medium">{k.name}</TableCell>
                  <TableCell className="font-mono text-xs">sos_{k.prefix}_…</TableCell>
                  <TableCell className="text-xs">{k.scopes.join(", ")}</TableCell>
                  <TableCell className="text-muted-foreground">{k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : "Never"}</TableCell>
                  <TableCell>{k.revokedAt ? <span className="text-muted-foreground">Revoked</span> : "Active"}</TableCell>
                  <TableCell className="text-right whitespace-nowrap">
                    {!k.revokedAt && (
                      <>
                        <RotateKeyButton keyId={k.id} name={k.name} />
                        <ConfirmActionButton
                          action={revokeApiKeyAction.bind(null, k.id)}
                          label="Revoke" size="sm" variant="ghost"
                          title={`Revoke ${k.name}?`}
                          description="Requests with this key will be refused immediately. This cannot be undone."
                          successMessage="Key revoked"
                        />
                      </>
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
