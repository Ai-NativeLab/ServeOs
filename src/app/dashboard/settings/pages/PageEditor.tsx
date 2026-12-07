"use client";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ArrowDown, ArrowUp, Eye, EyeOff, Trash2 } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { sectionChanges, storePagePath, type DocumentKind, type PageDocument, type Section, type SectionType } from "@/server/pages/sections";
import { PAGES_PREVIEW_FOCUS } from "@/server/pages/preview";
import { PREVIEW_EXPIRED } from "@/server/themes/render";
import { renewalDelay } from "../theme/preview-session";
import { renewThemePreviewLinkAction } from "../theme/actions";
import {
  savePageDraftAction, publishPageAction, discardPageDraftAction, revertPageAction, unpublishPageAction,
  issuePagePreviewLinkAction, type PageActionResult,
} from "./actions";
import {
  addSection, addableTypes, describeChange, moveKeyDelta, moveSection, positionAnnouncement, removeSection,
  sectionLabel, toggleHidden, updateSettings, SECTION_LABELS,
} from "./editor-state";
import { SectionSettingsForm, type CatalogOption } from "./SectionSettingsForm";

type Confirm = "publish" | "unpublish" | null;

/** The server actions behind the editor — store pages by default; landing pages pass their own (#239). */
export type EditorActions = {
  save: (id: string, doc: unknown) => Promise<PageActionResult>;
  publish: (id: string, doc: unknown) => Promise<PageActionResult>;
  discard?: (id: string) => Promise<PageActionResult>;
  revert: (id: string) => Promise<PageActionResult>;
  unpublish: (id: string) => Promise<PageActionResult>;
  issuePreview: (id: string) => Promise<{ url: string; origin: string; expiresAt: string }>;
};

const PAGE_ACTIONS: EditorActions = {
  save: savePageDraftAction, publish: publishPageAction, discard: discardPageDraftAction,
  revert: revertPageAction, unpublish: unpublishPageAction, issuePreview: issuePagePreviewLinkAction,
};

export function PageEditor({
  id, kind, slug, initial, published, canRevert, catalog, extraActions, actions = PAGE_ACTIONS,
}: {
  id: string;
  kind: DocumentKind;
  slug: string;
  initial: PageDocument;
  published: PageDocument | null;
  canRevert: boolean;
  catalog: CatalogOption[];
  /** Page-kind specific controls (delete a custom page). */
  extraActions?: React.ReactNode;
  actions?: EditorActions;
}) {
  const router = useRouter();
  const [doc, setDoc] = useState<PageDocument>(initial);
  const [selected, setSelected] = useState<string | null>(initial.sections[0]?.id ?? null);
  const [announcement, setAnnouncement] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Confirm>(null);
  const [pending, startTransition] = useTransition();
  const [preview, setPreview] = useState<{ url: string; origin: string; token: string; expiresAt: string } | null>(null);
  const [previewExpired, setPreviewExpired] = useState(false);
  const [previewSession, setPreviewSession] = useState(0);
  const [previewReload, setPreviewReload] = useState(0);
  const [newType, setNewType] = useState<SectionType | "">("");
  const frame = useRef<HTMLIFrameElement>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const focusAfterMove = useRef<string | null>(null);

  // A new server state (after save/publish/discard/revert re-renders the page)
  // resets the editor — adjusted during render, not in an effect.
  const [seen, setSeen] = useState(initial);
  if (seen !== initial) {
    setSeen(initial);
    setDoc(initial);
  }

  const dirty = JSON.stringify(doc) !== JSON.stringify(initial);
  const changes = useMemo(() => sectionChanges(published, doc), [published, doc]);
  const current = doc.sections.find((s) => s.id === selected) ?? null;

  // One preview link per editor session, on the store's own host.
  useEffect(() => {
    let live = true;
    actions.issuePreview(id)
      .then((link) => {
        if (!live) return;
        setPreview({ ...link, token: new URL(link.url).searchParams.get("themePreview") ?? "" });
        setPreviewExpired(false);
      })
      .catch(() => toast.error("Could not open the storefront preview."));
    return () => {
      live = false;
    };
    // One link per editor session: a re-rendered page hands in a new `actions`
    // object (same server actions), which must not issue another link.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, previewSession]);

  // Renewed before it expires while the editor stays open (as the theme customizer does).
  useEffect(() => {
    if (!preview || previewExpired) return;
    const { token } = preview;
    const timer = setTimeout(() => {
      renewThemePreviewLinkAction(token)
        .catch(() => ({ expired: true as const }))
        .then((res) => {
          if ("expiresAt" in res) setPreview((p) => (p && p.token === token ? { ...p, expiresAt: res.expiresAt } : p));
          else setPreviewExpired(true);
        });
    }, renewalDelay(preview.expiresAt));
    return () => clearTimeout(timer);
  }, [preview, previewExpired]);

  useEffect(() => {
    if (!preview) return;
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== preview.origin || e.source !== frame.current?.contentWindow) return;
      if ((e.data as { type?: unknown } | null)?.type === PREVIEW_EXPIRED) setPreviewExpired(true);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [preview]);

  // Keyboard focus follows a moved row.
  useEffect(() => {
    const target = focusAfterMove.current;
    if (!target) return;
    focusAfterMove.current = null;
    rows.current.get(target)?.focus();
  }, [doc.sections]);

  const focusInPreview = (sectionId: string) => {
    if (!preview) return;
    frame.current?.contentWindow?.postMessage({ type: PAGES_PREVIEW_FOCUS, sectionId }, preview.origin);
  };

  const setSections = (sections: Section[]) => setDoc((d) => ({ ...d, sections }));

  const move = (index: number, delta: -1 | 1) => {
    const next = moveSection(doc.sections, index, delta);
    if (next === doc.sections) return;
    const moved = doc.sections[index];
    focusAfterMove.current = moved.id;
    setSections(next);
    setAnnouncement(positionAnnouncement(moved, index + delta, next.length));
  };

  const act = (fn: () => Promise<PageActionResult>, done: string, after?: () => void) =>
    startTransition(async () => {
      const res = await fn();
      if ("error" in res) {
        setError(res.error);
        toast.error(res.error);
        return;
      }
      setError(null);
      toast.success(done);
      after?.();
      setPreviewReload((n) => n + 1);
      router.refresh();
    });

  const save = () => act(() => actions.save(id, doc), "Draft saved — the preview shows it now.");
  const publish = () => act(() => actions.publish(id, doc), "Published — shoppers see it now.", () => setConfirming(null));
  const discardAction = actions.discard;
  const discard = discardAction ? () => act(() => discardAction(id), "Unpublished changes discarded.") : null;
  const revert = () => act(() => actions.revert(id), "Reverted to the previous version.");
  const unpublish = () => act(() => actions.unpublish(id), kind === "home" ? "Your home page is back to its original layout." : "Page taken off your store.", () => setConfirming(null));

  const summary = (d: PageDocument | null) =>
    d ? d.sections.map((s) => `${sectionLabel(s)}${s.hidden ? " (hidden)" : ""}`) : [];

  return (
    <div className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="grid content-start gap-4">
        {kind !== "home" && (
          <Card className="grid gap-3 p-4">
            <div className="grid gap-2 sm:grid-cols-2">
              <div className="grid gap-1">
                <Label htmlFor="page-title-en">Page title (English)</Label>
                <Input id="page-title-en" maxLength={80} value={doc.titleEn} onChange={(e) => setDoc((d) => ({ ...d, titleEn: e.target.value }))} />
              </div>
              <div className="grid gap-1">
                <Label htmlFor="page-title-ar">Page title (Arabic)</Label>
                <Input id="page-title-ar" dir="rtl" maxLength={80} value={doc.titleAr} onChange={(e) => setDoc((d) => ({ ...d, titleAr: e.target.value }))} />
              </div>
            </div>
            <p className="text-xs text-muted-foreground" dir="ltr">Address: {kind === "landing" ? `/lp/${slug}` : storePagePath(slug)}</p>
          </Card>
        )}

        <Card className="grid gap-3 p-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Sections</h2>
            <p className="text-xs text-muted-foreground">Tip: focus a row and press Alt + ↑ / ↓ to move it.</p>
          </div>
          <ol className="grid gap-2" aria-label="Sections, in page order" data-testid="section-list">
            {doc.sections.map((s, i) => (
              <li
                key={s.id}
                ref={(el) => {
                  if (el) rows.current.set(s.id, el);
                  else rows.current.delete(s.id);
                }}
                tabIndex={0}
                aria-label={`${sectionLabel(s)}, position ${i + 1} of ${doc.sections.length}${s.hidden ? ", hidden" : ""}`}
                aria-current={selected === s.id ? "true" : undefined}
                data-section-type={s.type}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  const delta = moveKeyDelta(e);
                  if (delta) {
                    e.preventDefault();
                    move(i, delta);
                  } else if (e.key === "Enter") {
                    setSelected(s.id);
                    focusInPreview(s.id);
                  }
                }}
                className="flex items-center gap-2 rounded-md border bg-background p-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring data-[current=true]:border-primary"
                data-current={selected === s.id}
              >
                <button
                  type="button"
                  className="flex-1 truncate text-start font-medium"
                  onClick={() => {
                    setSelected(s.id);
                    focusInPreview(s.id);
                  }}
                >
                  <span className={s.hidden ? "text-muted-foreground line-through" : ""}>{sectionLabel(s)}</span>
                </button>
                <Button type="button" variant="ghost" size="icon" aria-label={`Move ${SECTION_LABELS[s.type]} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                  <ArrowUp className="size-4" />
                </Button>
                <Button type="button" variant="ghost" size="icon" aria-label={`Move ${SECTION_LABELS[s.type]} down`} disabled={i === doc.sections.length - 1} onClick={() => move(i, 1)}>
                  <ArrowDown className="size-4" />
                </Button>
                {s.type !== "catalog" && (
                  <Button
                    type="button" variant="ghost" size="icon"
                    aria-label={`${s.hidden ? "Show" : "Hide"} ${SECTION_LABELS[s.type]}`} aria-pressed={s.hidden}
                    onClick={() => setSections(toggleHidden(doc.sections, s.id))}
                  >
                    {s.hidden ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                  </Button>
                )}
                {s.type !== "catalog" && (
                  <Button
                    type="button" variant="ghost" size="icon" aria-label={`Remove ${SECTION_LABELS[s.type]}`}
                    onClick={() => {
                      setSections(removeSection(doc.sections, s.id));
                      if (selected === s.id) setSelected(null);
                      setAnnouncement(`${SECTION_LABELS[s.type]} removed`);
                    }}
                  >
                    <Trash2 className="size-4" />
                  </Button>
                )}
              </li>
            ))}
          </ol>
          <p aria-live="polite" className="sr-only">{announcement}</p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="grid gap-1">
              <Label htmlFor="add-section">Add a section</Label>
              <select
                id="add-section"
                className="h-9 rounded-md border bg-background px-2 text-sm"
                value={newType}
                onChange={(e) => setNewType(e.target.value as SectionType | "")}
              >
                <option value="">Choose a type…</option>
                {addableTypes(kind, doc.sections).map((t) => <option key={t} value={t}>{SECTION_LABELS[t]}</option>)}
              </select>
            </div>
            <Button
              type="button" variant="outline" disabled={!newType}
              onClick={() => {
                if (!newType) return;
                const next = addSection(doc.sections, newType);
                setSections(next);
                setSelected(next[next.length - 1].id);
                setAnnouncement(`${SECTION_LABELS[newType]} added at the end`);
                setNewType("");
              }}
            >
              Add
            </Button>
          </div>
        </Card>

        {current && (
          <Card className="grid gap-3 p-4" data-testid="section-settings">
            <h2 className="text-sm font-semibold">{SECTION_LABELS[current.type]} settings</h2>
            <SectionSettingsForm
              key={current.id}
              section={current}
              catalog={catalog}
              onChange={(settings) => setSections(updateSettings(doc.sections, current.id, settings))}
            />
          </Card>
        )}

        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={pending} onClick={save}>Save draft</Button>
          <Button type="button" disabled={pending} onClick={() => setConfirming("publish")}>Publish</Button>
          {discard && <Button type="button" variant="ghost" disabled={pending} onClick={discard}>Discard changes</Button>}
          {canRevert && <Button type="button" variant="ghost" disabled={pending} onClick={revert}>Revert to previous</Button>}
          {published && (
            <Button type="button" variant="ghost" disabled={pending} onClick={() => setConfirming("unpublish")}>
              {kind === "home" ? "Return to original layout" : "Unpublish"}
            </Button>
          )}
          {extraActions}
        </div>
        {dirty && <p className="text-xs text-muted-foreground">You have unsaved changes. Save the draft to see them in the preview.</p>}
      </div>

      <div className="grid content-start gap-2">
        <h2 className="text-sm font-semibold">Preview — your real storefront, saved draft</h2>
        <div className="grid justify-items-center rounded-xl border bg-muted p-3">
          {previewExpired ? (
            <div role="alert" data-testid="preview-expired" className="grid max-w-sm justify-items-center gap-3 p-10 text-center text-sm">
              <p className="font-medium">Preview expired</p>
              <Button type="button" size="sm" onClick={() => { setPreview(null); setPreviewSession((n) => n + 1); }}>Refresh preview</Button>
            </div>
          ) : preview ? (
            <iframe
              key={`${preview.url}#${previewReload}`}
              ref={frame}
              src={preview.url}
              title="Storefront preview"
              data-testid="page-preview"
              className="h-[75vh] w-full max-w-[420px] rounded-lg border bg-background"
            />
          ) : (
            <p className="p-10 text-sm text-muted-foreground">Opening your storefront…</p>
          )}
        </div>
      </div>

      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent data-testid="publish-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirming === "unpublish"
                ? (kind === "home" ? "Return your home page to its original layout?" : "Take this page off your store?")
                : "Publish these changes to your store?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirming === "unpublish"
                ? "Shoppers stop seeing this version right away. You can revert this afterwards."
                : changes.length === 0 ? "Nothing changes for shoppers." : "Shoppers will see this right away. Before → after:"}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirming === "publish" && (
            <div className="grid gap-3 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <p className="font-medium">Before</p>
                  {published ? (
                    <ol className="list-decimal ps-5 text-muted-foreground" data-testid="before-list">
                      {summary(published).map((l, i) => <li key={i}>{l}</li>)}
                    </ol>
                  ) : <p className="text-muted-foreground">{kind === "home" ? "Your original home page" : "Not published"}</p>}
                </div>
                <div>
                  <p className="font-medium">After</p>
                  <ol className="list-decimal ps-5" data-testid="after-list">
                    {summary(doc).map((l, i) => <li key={i}>{l}</li>)}
                  </ol>
                </div>
              </div>
              {changes.length > 0 && (
                <ul className="list-disc ps-5" data-testid="change-list">
                  {changes.map((c, i) => <li key={i}>{describeChange(c)}</li>)}
                </ul>
              )}
            </div>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={pending}
              onClick={(e) => {
                e.preventDefault();
                if (confirming === "unpublish") unpublish();
                else publish();
              }}
            >
              {confirming === "unpublish" ? "Yes, take it off" : "Publish"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
