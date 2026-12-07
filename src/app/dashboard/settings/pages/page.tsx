import Link from "next/link";
import { requireStorefrontDesignPermission } from "../theme-permission";
import { listPages, type PageStatus, type PageSummary } from "@/server/pages";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { OpenPageButton } from "./OpenPageButton";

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
  const pages = await listPages(tenantId);
  const home = pages.find((p) => p.kind === "home");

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
    </>
  );
}
