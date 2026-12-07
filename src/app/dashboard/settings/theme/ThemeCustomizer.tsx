"use client";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter,
  AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { lookChanges, type LookChange, type RenderedLook } from "@/server/themes/look";
import { compileTheme } from "@/server/themes/compile";
import { customizedTokens, FREE_TOKENS } from "@/server/themes/gating";
import type { VerticalId } from "@/server/verticals";
import { PREVIEW_EXPIRED, PREVIEW_MESSAGE, PREVIEW_READY } from "@/server/themes/render";
import { renewalDelay } from "./preview-session";
import {
  BUTTON_STYLES, COLOR_TOKENS, DENSITIES, FONT_PAIRINGS, RADII, normalizeHex,
  type ColorToken, type PresetId, type ThemeTokens,
} from "@/server/themes/tokens";
import {
  saveThemeDraftAction, publishThemeAction, discardThemeDraftAction, revertThemeAction, issueThemePreviewLinkAction,
  restoreOriginalLookAction, renewThemePreviewLinkAction, type ThemeActionResult,
} from "./actions";
import {
  BUTTON_LABELS, COLOR_LABELS, DENSITY_LABELS, FONT_LABELS, RADIUS_LABELS, correctionNote, isDirty, lookChangeNote,
  type EditorTheme,
} from "./theme-copy";

export type PresetCard = { id: PresetId; name: string; description: string; tokens: ThemeTokens };

type Props = {
  presets: PresetCard[];
  vertical: VerticalId;
  /** The plan includes custom_theme (from entitlements, server-side). */
  canCustomize: boolean;
  /** The saved draft, else the published theme, else the store's current look. */
  initial: EditorTheme;
  draftSaved: boolean;
  published: { name: string; at: string | null } | null;
  revert: { label: string } | null;
  /** What shoppers see right now, value by value (the published theme, or the original look). */
  live: RenderedLook;
  /** The store's original, pre-theme rendering — what "Return to original look" publishes. */
  original: RenderedLook;
};

/** A change to the live storefront waiting for the merchant to confirm it. */
type Pending = { kind: "publish" | "original"; changes: LookChange[] };

const segment =
  "rounded-md border px-3 py-1.5 text-sm transition-colors data-[active=true]:border-primary data-[active=true]:bg-primary data-[active=true]:text-primary-foreground";

export function ThemeCustomizer({ presets, vertical, canCustomize, initial, draftSaved, published, revert, live, original }: Props) {
  const [theme, setTheme] = useState<EditorTheme>(initial);
  const [saved, setSaved] = useState<EditorTheme>(initial);
  const [pending, startTransition] = useTransition();
  const [preview, setPreview] = useState<{ url: string; origin: string; token: string; expiresAt: string } | null>(null);
  // The iframe was given an expired or unknown link: say so, never let it
  // pass the live look off as the draft.
  const [previewExpired, setPreviewExpired] = useState(false);
  // Bumped by "Refresh preview" to open a new preview session.
  const [previewSession, setPreviewSession] = useState(0);
  const [device, setDevice] = useState<"mobile" | "desktop">("mobile");
  const frame = useRef<HTMLIFrameElement>(null);
  const [confirming, setConfirming] = useState<Pending | null>(null);

  // A new server state (after save/publish/discard/revert re-renders the
  // page) resets the editor — adjusted during render, not in an effect.
  const [seen, setSeen] = useState(initial);
  if (seen !== initial) {
    setSeen(initial);
    setTheme(initial);
    setSaved(initial);
  }

  const compiled = useMemo(() => compileTheme(theme.tokens), [theme.tokens]);
  const dirty = isDirty(theme, saved);
  // Everything shoppers would see differently if this draft went live —
  // button labels, headings and borders included, not only what the
  // contrast checker corrected.
  const changes = useMemo(() => lookChanges(live, compiled.vars), [live, compiled.vars]);
  const presetName = presets.find((p) => p.id === theme.preset)?.name ?? theme.preset;
  // The plan rule (src/server/themes/gating.ts), mirrored so the editor locks
  // what the server would refuse. A store that lost custom_theme and still
  // has a custom theme can switch to a preset but not save these tokens.
  const locked = (key: keyof ThemeTokens) => !canCustomize && !FREE_TOKENS.includes(key);
  const blocked = !canCustomize && customizedTokens({ v: 1, ...theme }, vertical).length > 0;

  // One preview link per customizer session (other tabs and colleagues keep
  // theirs): the iframe shows the saved draft on the store's own host, and
  // unsaved edits are posted into it below.
  useEffect(() => {
    let live = true;
    issueThemePreviewLinkAction()
      .then((link) => {
        if (!live) return;
        setPreview({ ...link, token: new URL(link.url).searchParams.get("themePreview") ?? "" });
        setPreviewExpired(false);
      })
      .catch(() => toast.error("Could not open the storefront preview."));
    return () => {
      live = false;
    };
  }, [previewSession]);

  // While the customizer stays open, the link is renewed before it expires —
  // same URL, so the iframe is not reloaded. A link that can no longer be
  // renewed (expired while the laptop slept, say) shows the expired state.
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

  const refreshPreview = () => {
    setPreview(null);
    setPreviewExpired(false);
    setPreviewSession((n) => n + 1);
  };

  // Every edit is posted into the preview (only to the storefront's origin);
  // a freshly loaded preview asks for the current tokens with PREVIEW_READY.
  useEffect(() => {
    if (!preview) return;
    const send = () =>
      frame.current?.contentWindow?.postMessage({ type: PREVIEW_MESSAGE, tokens: theme.tokens }, preview.origin);
    send();
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== preview.origin || e.source !== frame.current?.contentWindow) return;
      const type = (e.data as { type?: unknown } | null)?.type;
      if (type === PREVIEW_READY) send();
      if (type === PREVIEW_EXPIRED) setPreviewExpired(true);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [preview, theme.tokens]);

  const setToken = <K extends keyof ThemeTokens>(key: K, value: ThemeTokens[K]) =>
    setTheme((t) => ({ ...t, tokens: { ...t.tokens, [key]: value } }));

  const pickPreset = (p: PresetCard) => setTheme({ preset: p.id, tokens: { ...p.tokens } });
  const resetToPreset = () => {
    const p = presets.find((x) => x.id === theme.preset);
    if (p) pickPreset(p);
  };

  const act = (fn: () => Promise<ThemeActionResult>, success: string, after?: () => void) =>
    startTransition(async () => {
      const res = await fn();
      if ("error" in res) {
        toast.error(res.error);
        return;
      }
      toast.success(success);
      after?.();
      // The preview is NOT reloaded: it already shows the editor's tokens,
      // which the new server state re-posts into it.
    });

  const input = { preset: theme.preset, tokens: theme.tokens };
  const publish = () => act(() => publishThemeAction(input), "Theme published", () => setSaved(theme));
  const restoreOriginal = () => act(restoreOriginalLookAction, "Your storefront is back to its original look");

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]">
      <div className="grid content-start gap-4">
        <Card className="p-4">
          <p className="text-sm" data-testid="theme-status">
            {published
              ? <>Live: <strong>{published.name}</strong>{published.at ? ` · published ${published.at}` : ""}</>
              : <>Not published — your storefront shows its original look.</>}
          </p>
          <p className="mt-1 text-xs text-muted-foreground" data-testid="theme-draft-status">
            {dirty
              ? "Unsaved changes — visible only in the preview."
              : changes.length === 0
                ? "Editing your current look."
                : draftSaved
                  ? `Draft saved, not published. Publishing it would change ${changes.length} thing${changes.length === 1 ? "" : "s"} on your storefront (listed below).`
                  : `Starting from ${presetName}, the closest preset to your current look. Publishing it would change ${changes.length} thing${changes.length === 1 ? "" : "s"} on your storefront (listed below).`}
          </p>
        </Card>

        {!canCustomize && (
          <Card className="p-4 text-xs" data-testid="plan-note">
            {blocked ? (
              <p>
                Your custom theme stays live, but your current plan does not include custom branding, so it can no
                longer be edited. Pick a preset to change your look.
              </p>
            ) : (
              <p>
                Presets and your brand colour are included in every plan. Changing the other colours, fonts, corners,
                spacing and buttons needs a plan with custom branding.
              </p>
            )}
          </Card>
        )}

        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">Presets</h2>
          <div className="grid grid-cols-2 gap-2">
            {presets.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => pickPreset(p)}
                data-active={theme.preset === p.id}
                aria-pressed={theme.preset === p.id}
                title={p.description}
                className="rounded-lg border p-2 text-start text-xs transition-colors hover:bg-muted data-[active=true]:border-primary data-[active=true]:ring-2 data-[active=true]:ring-ring/40"
              >
                <span className="mb-1.5 flex gap-1" aria-hidden>
                  {[p.tokens.background, p.tokens.surface, p.tokens.primary, p.tokens.text].map((c, i) => (
                    <span key={i} className="size-4 rounded-full border" style={{ background: c }} />
                  ))}
                </span>
                <span className="font-medium">{p.name}</span>
              </button>
            ))}
          </div>
        </Card>

        <Card className="grid gap-3 p-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold">Colours</h2>
            <Button type="button" variant="ghost" size="sm" onClick={resetToPreset} disabled={pending}>
              Reset to {presetName}
            </Button>
          </div>
          {COLOR_TOKENS.map((key) => (
            <ColorField key={key} name={key} value={theme.tokens[key]} disabled={locked(key)} onChange={(v) => setToken(key, v)} />
          ))}
          {changes.length > 0 && (
            <div className="grid gap-1 rounded-md border p-3 text-xs" data-testid="look-changes" aria-live="polite">
              <p className="font-medium">Compared with your storefront today, publishing this changes:</p>
              <LookChangeList changes={changes} />
            </div>
          )}
          {compiled.corrections.length > 0 && (
            <ul className="grid gap-1 rounded-md bg-muted p-3 text-xs" data-testid="contrast-notes" aria-live="polite">
              <li className="font-medium">Adjusted automatically for readability (WCAG AA):</li>
              {compiled.corrections.map((c) => <li key={c.token}>{correctionNote(c)}</li>)}
            </ul>
          )}
        </Card>

        <Card className="grid gap-4 p-4">
          <div className="grid gap-1.5">
            <Label htmlFor="theme-font">Fonts</Label>
            <select
              id="theme-font"
              disabled={locked("fontPairing")}
              value={theme.tokens.fontPairing}
              onChange={(e) => setToken("fontPairing", e.target.value as ThemeTokens["fontPairing"])}
              className="h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm"
            >
              {FONT_PAIRINGS.map((f) => <option key={f} value={f}>{FONT_LABELS[f]}</option>)}
            </select>
          </div>
          <Segmented label="Corners" disabled={locked("radius")} values={RADII} labels={RADIUS_LABELS} value={theme.tokens.radius} onChange={(v) => setToken("radius", v)} />
          <Segmented label="Spacing" disabled={locked("density")} values={DENSITIES} labels={DENSITY_LABELS} value={theme.tokens.density} onChange={(v) => setToken("density", v)} />
          <Segmented label="Buttons" disabled={locked("buttonStyle")} values={BUTTON_STYLES} labels={BUTTON_LABELS} value={theme.tokens.buttonStyle} onChange={(v) => setToken("buttonStyle", v)} />
        </Card>

        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" disabled={pending || !dirty || blocked}
            onClick={() => act(() => saveThemeDraftAction(input), "Draft saved", () => setSaved(theme))}>
            Save draft
          </Button>
          <Button type="button" disabled={pending || blocked}
            onClick={() => (changes.length > 0 ? setConfirming({ kind: "publish", changes }) : publish())}>
            Publish
          </Button>
          {(draftSaved || dirty) && (
            <Button type="button" variant="ghost" disabled={pending}
              onClick={() => act(() => (draftSaved ? discardThemeDraftAction() : Promise.resolve({ ok: true as const })), "Changes discarded", () => setTheme(saved))}>
              Discard changes
            </Button>
          )}
          {published && (
            <Button type="button" variant="ghost" disabled={pending}
              onClick={() => setConfirming({ kind: "original", changes: lookChanges(live, original) })}>
              Return to original look
            </Button>
          )}
          {revert && (
            <Button type="button" variant="ghost" disabled={pending}
              onClick={() => act(revertThemeAction, `Reverted to ${revert.label}`)}>
              Revert to {revert.label}
            </Button>
          )}
        </div>
      </div>

      <div className="grid content-start gap-2">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">Preview — your real storefront, not yet published</h2>
          <div className="flex gap-1">
            {(["mobile", "desktop"] as const).map((d) => (
              <button key={d} type="button" data-active={device === d} className={segment} onClick={() => setDevice(d)}>
                {d === "mobile" ? "Phone" : "Desktop"}
              </button>
            ))}
          </div>
        </div>
        <div className="grid justify-items-center rounded-xl border bg-muted p-3">
          {previewExpired ? (
            <div role="alert" data-testid="preview-expired" className="grid max-w-sm justify-items-center gap-3 p-10 text-center text-sm">
              <p className="font-medium">Preview expired</p>
              <p className="text-muted-foreground">
                This preview link is no longer valid, so the preview cannot show your draft. Your edits are still here.
              </p>
              <Button type="button" size="sm" onClick={refreshPreview}>Refresh preview</Button>
            </div>
          ) : preview ? (
            <iframe
              key={preview.url}
              ref={frame}
              src={preview.url}
              title="Storefront preview"
              data-testid="theme-preview"
              className="h-[75vh] rounded-lg border bg-background"
              style={{ width: device === "mobile" ? 390 : "100%" }}
            />
          ) : (
            <p className="p-10 text-sm text-muted-foreground">Opening your storefront…</p>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Use the language switch inside the preview to check Arabic (right-to-left) and English.
        </p>
      </div>

      <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <AlertDialogContent data-testid="publish-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirming?.kind === "original" ? "Return your storefront to its original look?" : `Publish ${presetName}?`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              Shoppers will see these changes straight away. You can revert this one step afterwards.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {confirming && <LookChangeTable changes={confirming.changes} />}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const kind = confirming?.kind;
                setConfirming(null);
                if (kind === "original") restoreOriginal();
                else publish();
              }}
            >
              {confirming?.kind === "original" ? "Return to original look" : "Publish now"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function LookChangeList({ changes }: { changes: LookChange[] }) {
  return (
    <ul className="grid gap-1">
      {changes.map((c) => <li key={c.area}>{lookChangeNote(c)}</li>)}
    </ul>
  );
}

const SWATCH = /^#[0-9a-f]{6}$|^rgba\(\d+, \d+, \d+, [\d.]+\)$/;

/** Before / after, one row per area, with swatches for colours. */
function LookChangeTable({ changes }: { changes: LookChange[] }) {
  if (changes.length === 0) return <p className="text-sm">Nothing visible changes.</p>;
  const swatch = (value: string) =>
    SWATCH.test(value) ? <span aria-hidden className="inline-block size-3 rounded-full border align-middle" style={{ background: value }} /> : null;
  return (
    <div className="max-h-72 overflow-y-auto text-xs">
      <ul className="grid gap-1.5" data-testid="look-change-summary">
        {changes.map((c) => (
          <li key={c.area} className="flex items-start gap-2">
            <span className="mt-0.5 flex shrink-0 gap-1">{swatch(c.from)}{swatch(c.to)}</span>
            <span>{lookChangeNote(c)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ColorField({ name, value, disabled, onChange }: {
  name: ColorToken; value: string; disabled: boolean; onChange: (v: string) => void;
}) {
  // What is being typed, until it is a valid colour or the field is left.
  const [typing, setTyping] = useState<string | null>(null);
  const id = `theme-${name}`;
  return (
    <div className="grid grid-cols-[auto_1fr_6.5rem] items-center gap-2">
      <input
        type="color"
        disabled={disabled}
        aria-label={COLOR_LABELS[name].label}
        value={value}
        onChange={(e) => onChange(e.target.value.toLowerCase())}
        className="size-8 rounded border border-input p-0.5"
      />
      <label htmlFor={id} className="text-sm leading-tight">
        {COLOR_LABELS[name].label}
        <span className="block text-xs text-muted-foreground">{COLOR_LABELS[name].hint}</span>
      </label>
      <input
        id={id}
        disabled={disabled}
        value={typing ?? value}
        onChange={(e) => {
          setTyping(e.target.value);
          const hex = normalizeHex(e.target.value);
          if (hex) onChange(hex);
        }}
        onBlur={() => setTyping(null)}
        spellCheck={false}
        className="h-8 rounded-md border border-input bg-transparent px-2 font-mono text-xs"
      />
    </div>
  );
}

function Segmented<T extends string>({ label, values, labels, value, disabled, onChange }: {
  label: string; values: readonly T[]; labels: Record<T, string>; value: T; disabled: boolean; onChange: (v: T) => void;
}) {
  return (
    <div className="grid gap-1.5">
      <span className="text-sm font-medium">{label}</span>
      <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={label}>
        {values.map((v) => (
          <button key={v} type="button" role="radio" aria-checked={value === v} data-active={value === v} disabled={disabled} className={`${segment} disabled:opacity-50`} onClick={() => onChange(v)}>
            {labels[v]}
          </button>
        ))}
      </div>
    </div>
  );
}
