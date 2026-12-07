"use client";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { compileTheme } from "@/server/themes/compile";
import { customizedTokens, FREE_TOKENS } from "@/server/themes/gating";
import type { VerticalId } from "@/server/verticals";
import { PREVIEW_MESSAGE, PREVIEW_READY } from "@/server/themes/render";
import {
  BUTTON_STYLES, COLOR_TOKENS, DENSITIES, FONT_PAIRINGS, RADII, normalizeHex,
  type ColorToken, type PresetId, type ThemeTokens,
} from "@/server/themes/tokens";
import {
  saveThemeDraftAction, publishThemeAction, discardThemeDraftAction, revertThemeAction, issueThemePreviewLinkAction,
  type ThemeActionResult,
} from "./actions";
import {
  BUTTON_LABELS, COLOR_LABELS, DENSITY_LABELS, FONT_LABELS, RADIUS_LABELS, correctionNote, isDirty, type EditorTheme,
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
};

const segment =
  "rounded-md border px-3 py-1.5 text-sm transition-colors data-[active=true]:border-primary data-[active=true]:bg-primary data-[active=true]:text-primary-foreground";

export function ThemeCustomizer({ presets, vertical, canCustomize, initial, draftSaved, published, revert }: Props) {
  const [theme, setTheme] = useState<EditorTheme>(initial);
  const [saved, setSaved] = useState<EditorTheme>(initial);
  const [pending, startTransition] = useTransition();
  const [preview, setPreview] = useState<{ url: string; origin: string } | null>(null);
  const [device, setDevice] = useState<"mobile" | "desktop">("mobile");
  const [reloads, setReloads] = useState(0);
  const frame = useRef<HTMLIFrameElement>(null);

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
  const presetName = presets.find((p) => p.id === theme.preset)?.name ?? theme.preset;
  // The plan rule (src/server/themes/gating.ts), mirrored so the editor locks
  // what the server would refuse. A store that lost custom_theme and still
  // has a custom theme can switch to a preset but not save these tokens.
  const locked = (key: keyof ThemeTokens) => !canCustomize && !FREE_TOKENS.includes(key);
  const blocked = !canCustomize && customizedTokens({ v: 1, ...theme }, vertical).length > 0;

  // One preview link per visit: the iframe shows the saved draft on the
  // store's own host, and unsaved edits are posted into it below.
  useEffect(() => {
    let live = true;
    issueThemePreviewLinkAction()
      .then((link) => live && setPreview(link))
      .catch(() => toast.error("Could not open the storefront preview."));
    return () => {
      live = false;
    };
  }, []);

  // Every edit is posted into the preview (only to the storefront's origin);
  // a freshly loaded preview asks for the current tokens with PREVIEW_READY.
  useEffect(() => {
    if (!preview) return;
    const send = () =>
      frame.current?.contentWindow?.postMessage({ type: PREVIEW_MESSAGE, tokens: theme.tokens }, preview.origin);
    send();
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== preview.origin || e.source !== frame.current?.contentWindow) return;
      if ((e.data as { type?: unknown } | null)?.type === PREVIEW_READY) send();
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
      // Remount the iframe: it re-renders the saved draft from the server.
      setReloads((r) => r + 1);
    });

  const input = { preset: theme.preset, tokens: theme.tokens };

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,380px)_minmax(0,1fr)]">
      <div className="grid content-start gap-4">
        <Card className="p-4">
          <p className="text-sm" data-testid="theme-status">
            {published
              ? <>Live: <strong>{published.name}</strong>{published.at ? ` · published ${published.at}` : ""}</>
              : <>Not published — your storefront shows its original look.</>}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {dirty ? "Unsaved changes — visible only in the preview." : draftSaved ? "Draft saved." : "Editing your current look."}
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
            onClick={() => act(() => publishThemeAction(input), "Theme published", () => setSaved(theme))}>
            Publish
          </Button>
          {(draftSaved || dirty) && (
            <Button type="button" variant="ghost" disabled={pending}
              onClick={() => act(() => (draftSaved ? discardThemeDraftAction() : Promise.resolve({ ok: true as const })), "Changes discarded", () => setTheme(saved))}>
              Discard changes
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
          {preview ? (
            <iframe
              key={reloads}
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
