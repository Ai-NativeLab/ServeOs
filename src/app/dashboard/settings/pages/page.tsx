import Link from "next/link";
import { requireStorefrontDesignPermission } from "../theme-permission";
import { listPages, POLICY_SLUGS, storePagePath, type PageStatus, type PageSummary } from "@/server/pages";
import { createI18n } from "@/lib/i18n";
import { getPageEntitlements } from "@/server/entitlements";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { OpenPageButton } from "./OpenPageButton";
import { CreateCustomPageForm } from "./CreateCustomPageForm";

const STATUS: Record<PageStatus, string> = {
  draft: "Not published",
  published: "Published",
  changed: "Published · unpublished changes",
};

function Row({ title, address, page, target }: { title: string; address: string; page?: PageSummary; target?: string }) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 border-b py-3 last:border-b-0">
      <div className="grid gap-0.5">
        <span className="font-medium">{title}</span>
        <span className="text-xs text-muted-foreground" dir="ltr">{address}</span>
      </div>
      <div className="flex items-center gap-2">
        <Badge variant={page?.status === "published" ? "default" : "secondary"}>{page ? STATUS[page.status] : "Not created"}</Badge>
        {page ? (
          <Link className="text-sm font-medium underline" href={`/dashboard/settings/pages/${page.id}`}>Edit</Link>
        ) : target ? (
          <OpenPageButton target={target} label="Create" />
        ) : null}
      </div>
    </li>
  );
}

export default async function PagesSettingsPage() {
  const { tenantId } = await requireStorefrontDesignPermission();
  const [pages, entitlements] = await Promise.all([listPages(tenantId), getPageEntitlements(tenantId)]);
  const home = pages.find((p) => p.kind === "home");
  const custom = pages.filter((p) => p.kind === "custom");
  const { t } = createI18n("en");

  return (
    <>
      <PageHeader title="Pages" description="Arrange your home page from sections and publish store pages." />
      <Card className="p-4">
        <h2 className="text-sm font-semibold">Home page</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Until you publish a layout, your home page stays exactly as it is today.
        </p>
        <ul className="mt-2">
          <Row title="Home page" address="/" page={home} target="home" />
        </ul>
      </Card>

      <Card className="mt-4 p-4">
        <h2 className="text-sm font-semibold">Store policies</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Published policies are listed in your store&apos;s footer, in English and Arabic.
        </p>
        <ul className="mt-2">
          {POLICY_SLUGS.map((slug) => (
            <Row
              key={slug}
              title={t(`pages.policy.${slug}`)}
              address={storePagePath(slug)}
              page={pages.find((p) => p.kind === "policy" && p.slug === slug)}
              target={slug}
            />
          ))}
        </ul>
      </Card>

      <Card className="mt-4 p-4" data-testid="custom-pages">
        <h2 className="text-sm font-semibold">Your own pages</h2>
        {custom.length > 0 && (
          <ul className="mt-2">
            {custom.map((p) => <Row key={p.id} title={p.titleEn || p.titleAr || p.slug} address={storePagePath(p.slug)} page={p} />)}
          </ul>
        )}
        {entitlements.customPages ? (
          custom.length < entitlements.maxCustomPages ? (
            <div className="mt-4">
              <CreateCustomPageForm />
            </div>
          ) : (
            <p className="mt-2 text-sm text-muted-foreground">You have reached {entitlements.maxCustomPages} pages, the most a store can have.</p>
          )
        ) : (
          <p className="mt-2 text-sm text-muted-foreground" data-testid="custom-pages-locked">
            Pages of your own are included from the Starter plan. Your home page and store policies are included on every plan.
          </p>
        )}
      </Card>
    </>
  );
}
