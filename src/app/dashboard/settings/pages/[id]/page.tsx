import { notFound } from "next/navigation";
import { requireStorefrontDesignPermission } from "../../theme-permission";
import { getPageForEditor, PageNotFoundError, type PageEditorState } from "@/server/pages";
import { getPublishedMenu } from "@/server/catalog/service";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { PageEditor } from "../PageEditor";
import { DeleteCustomPageButton } from "../DeleteCustomPageButton";

export default async function PageEditorPage({ params }: { params: Promise<{ id: string }> }) {
  const { tenantId } = await requireStorefrontDesignPermission();
  const { id } = await params;
  let page: PageEditorState;
  try {
    page = await getPageForEditor(tenantId, id);
  } catch (e) {
    if (e instanceof PageNotFoundError) notFound();
    throw e;
  }
  const menu = await getPublishedMenu(tenantId);
  const catalog = menu.categories.map((c) => ({
    id: c.id, name: c.nameEn || c.nameAr,
    products: c.products.map((p) => ({ id: p.id, name: p.nameEn || p.nameAr })),
  }));
  const title = page.kind === "home" ? "Home page" : page.draft.titleEn || page.draft.titleAr || page.slug;

  return (
    <>
      <PageHeader
        title={title}
        description={page.kind === "home"
          ? "Arrange the sections of your store's home page, preview them on your real store, then publish."
          : "Build this page from sections in English and Arabic, preview it, then publish. It is listed in your store's footer once published."}
      />
      <PageEditor
        id={page.id}
        kind={page.kind}
        slug={page.slug}
        initial={page.draft}
        published={page.published}
        canRevert={page.canRevert}
        catalog={catalog}
        extraActions={page.kind === "custom" ? <DeleteCustomPageButton id={page.id} /> : undefined}
      />
    </>
  );
}
