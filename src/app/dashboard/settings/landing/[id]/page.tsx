import { notFound } from "next/navigation";
import { requireStorefrontDesignPermission } from "../../theme-permission";
import { getLandingForEditor, LandingNotFoundError, type LandingEditorState } from "@/server/landing";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { PageEditor } from "../../pages/PageEditor";
import {
  saveLandingDraftAction, publishLandingAction, revertLandingAction, unpublishLandingAction, issueLandingPreviewLinkAction,
} from "../actions";
import { DuplicateLandingButton } from "../DuplicateLandingButton";

export default async function LandingEditorPage({ params }: { params: Promise<{ id: string }> }) {
  const { tenantId } = await requireStorefrontDesignPermission();
  const { id } = await params;
  let page: LandingEditorState;
  try {
    page = await getLandingForEditor(tenantId, id);
  } catch (e) {
    if (e instanceof LandingNotFoundError) notFound();
    throw e;
  }
  return (
    <>
      <PageHeader
        title={page.draft.titleEn || page.draft.titleAr || page.slug}
        description={`${page.views} views. Arrange the blocks, preview the page on your store, then publish. The order form stays on the page.`}
      />
      <PageEditor
        id={page.id}
        kind="landing"
        slug={page.slug}
        initial={page.draft}
        published={page.published}
        canRevert={page.canRevert}
        catalog={[]}
        actions={{
          save: saveLandingDraftAction, publish: publishLandingAction, revert: revertLandingAction,
          unpublish: unpublishLandingAction, issuePreview: issueLandingPreviewLinkAction,
        }}
        extraActions={<DuplicateLandingButton id={page.id} />}
      />
    </>
  );
}
