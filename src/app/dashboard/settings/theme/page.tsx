import { requireStorefrontDesignPermission } from "../theme-permission";
import { getThemeState, originalLook, presetsFor, presetTokens, themeLook, PRESETS } from "@/server/themes";
import { getVerticalDescriptor, type VerticalId } from "@/server/verticals";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ThemeCustomizer, type PresetCard } from "./ThemeCustomizer";

export default async function ThemeSettingsPage() {
  const { tenantId, tenant } = await requireStorefrontDesignPermission();
  const vertical = tenant.vertical as VerticalId;
  const state = await getThemeState(tenantId);

  const presets: PresetCard[] = presetsFor(vertical).map((p) => ({
    id: p.id, name: p.name, description: p.description, tokens: presetTokens(p.id, vertical),
  }));
  // What shoppers see today, value by value — the customizer compares every
  // draft against it, and "Return to original look" against `original`.
  const original = originalLook(tenant.primaryColor, getVerticalDescriptor(vertical).accent);
  const live = state.published ? themeLook(state.published.tokens) : original;
  const fmt = (d: Date) =>
    d.toLocaleString("en-GB", { timeZone: tenant.timezone, dateStyle: "medium", timeStyle: "short" });

  return (
    <>
      <PageHeader
        title="Theme"
        description="Pick a look for your storefront, adjust it, preview it on your real store, then publish."
      />
      <ThemeCustomizer
        presets={presets}
        vertical={vertical}
        canCustomize={state.canCustomize}
        initial={{ preset: state.draft.preset, tokens: state.draft.tokens }}
        draftSaved={state.draftSaved}
        published={state.published ? { name: PRESETS[state.published.preset].name, at: state.publishedAt ? fmt(state.publishedAt) : null } : null}
        live={live}
        original={original}
        revert={state.canRevert ? { label: state.revertTarget ? PRESETS[state.revertTarget.preset].name : "your original look" } : null}
      />
    </>
  );
}
