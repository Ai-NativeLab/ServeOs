# Storefront Theme Engine and Customizer — Design

**Date:** 2026-12-08
**Issues:** #196 (theme engine), #197 (dashboard customizer)
**Branch:** `feat/196-theme-engine` (stacked on `feat/260-customer-accounts`)
**Status:** decided — defaults below are decisions, not open questions.

## 1. Context and what this reverses

The 2026-07-13 vertical-templates spec chose "one curated template per vertical with
branding knobs (logo, colours, cover, tagline)" and ruled out a section editor. The
transformation programme reverses that in stages. **This stage is themes and a
customizer only**: the storefront's look becomes a typed, validated token set the
merchant can pick and adjust. Layout, sections and component structure stay exactly
as they are; the catalog layout modes from #194/#195 (PRs #202/#203, stored as
`catalogDisplayMode` / `itemsPerPage` in `tenant_settings.data`) are orthogonal and
untouched — themes live in their own table and never write `tenant_settings`.

Today the storefront look is: the fixed tokens in `globals.css` (`--background
#fbf7f2`, `--foreground #3a332c`, `--card #fffdfb`, …), the vertical accent from the
registry scoped onto `--primary` by `StorefrontShell`, and an optional merchant
`tenants.primary_color` resolved by `src/lib/brand-color.ts` (with a contrast-checked
`--primary-ink`). `tenants.theme` (text, default `"default"`) exists but is unread.
The `custom_theme` plan feature exists in every plan's JSON but is never checked.

## 2. Token set (`src/server/themes/tokens.ts`, pure, client-safe)

```ts
type ThemeTokens = {
  background: Hex;   // page surface
  surface: Hex;      // cards, sheets, popovers
  text: Hex;         // body text
  mutedText: Hex;    // secondary text
  primary: Hex;      // brand fill: buttons, badges, cart bar
  accent: Hex;       // soft highlight fill: soft badges, hover tints
  border: Hex;       // hairlines
  fontPairing: "grotesk" | "editorial" | "clean" | "friendly";
  radius: "sm" | "md" | "lg" | "xl";
  density: "compact" | "comfortable" | "spacious";
  buttonStyle: "pill" | "rounded" | "square";
};
type StoredTheme = { v: 1; preset: PresetId; tokens: ThemeTokens };
```

Hex is exactly `#rrggbb` (3-digit input is normalised). Every enum is a closed list;
anything else is rejected by `parseThemeTokens`, which is the only way in.

**Derived ("ink") values** are computed, never stored:

| CSS variable | From |
|---|---|
| `--background`, `--card`, `--popover` | background, surface |
| `--foreground`, `--card-foreground`, `--popover-foreground` | text, corrected to ≥ 4.5:1 on BOTH background and surface |
| `--muted-foreground` | mutedText, corrected to ≥ 4.5:1 on both |
| `--ink` (headings) | text pushed further from the background |
| `--primary` | primary; if no label colour reaches 4.5:1 on it, the fill is shaded until one does |
| `--primary-foreground` | white or the ink, whichever reads on the fill |
| `--primary-ink`, `--ring` | primary as text on the background, corrected to ≥ 4.5:1 (darkens on light, lightens on dark) |
| `--accent`, `--accent-foreground`, `--sf-badge-soft-fg` | accent; label = primary-ink corrected on the accent |
| `--secondary`, `--muted` | background mixed 5 % toward text |
| `--border`, `--input` | border; input mixed toward text |
| `--radius` | sm .375rem · md .75rem (today) · lg 1rem · xl 1.25rem |
| `--spacing` | compact .225rem · comfortable .25rem (today) · spacious .275rem — scales every Tailwind spacing utility inside the storefront |
| `--sf-button-radius` | pill 9999px · rounded `var(--radius)` · square .25rem |
| `--sf-font-*` | from the font pairing (below) |
| `color-scheme` | `dark` when the background is dark, else `light` |

**Contrast is enforced, not refused.** `compileTheme` returns `{ vars, corrections }`;
each correction names the token, the colour asked for, the colour used and the ratio
reached. The customizer shows them as a visible note ("Body text darkened to #… so it
reads on your card colour"). Correction is monotone (mix toward black or white by
binary search), so it always terminates with AA.

**Font pairings** — curated, all `next/font/google` (self-hosted, `display: swap`,
metric-adjusted fallbacks so the swap does not shift layout). The current three
families stay preloaded; the added ones are `preload: false` and their variable
classes are put on `<html>` only on the storefront surface, so dashboard, admin and
marketing download nothing new.

| id | Latin display | Latin body | Arabic |
|---|---|---|---|
| `grotesk` (today) | Bricolage Grotesque | Space Grotesk | IBM Plex Sans Arabic |
| `editorial` | Playfair Display | DM Sans | Noto Naskh Arabic |
| `clean` | DM Sans | DM Sans | Cairo |
| `friendly` | Rubik | Rubik | Tajawal |

Fonts reach the page through `--sf-font-sans`, `--sf-font-display`,
`--sf-font-display-rtl` and `--sf-font-arabic`, read by storefront-scoped rules in
`globals.css` whose fallbacks are today's exact stacks.

## 3. Injection and safety

- One pure compiler produces the variable map; the storefront page passes it to
  `StorefrontShell` (`<main data-sf-theme-root style=…>`) and the root layout puts the
  same map on `<body>` for the storefront surface only, so checkout, order and account
  pages are themed too. Server-rendered: no flash.
- **No CSS injection:** values reach a style attribute only from the compiler, which
  only emits `#rrggbb`, fixed rem/px literals, or `var(--font-…)` references from a
  fixed table. A test feeds hostile input (`red;}body{…`, `url(…)`, `expression(…)`)
  through parse and compile and asserts it never appears; a second test asserts
  every emitted value matches the allowed value grammar. Stored JSON is re-parsed on
  every read; an unparseable stored theme is ignored (store renders as before) rather
  than rendered.
- `sf-badge-soft`'s hard-coded `#a2331c` becomes `var(--sf-badge-soft-fg, #a2331c)`;
  key CTAs (cart bar, cart drawer checkout, product sheet add, quick add) take
  `var(--sf-button-radius, <their current radius>)`. Unset = today's pixels.

## 4. How existing stores are preserved

**No data migration.** A store with no `storefront_themes.published` renders through
the existing code path unchanged (the shell's `--primary`/`--primary-ink`/brandStyle
expression and the layout's merchant-colour body style are kept verbatim). A test
pins that the legacy output is byte-identical.

`primaryColor` is migrated **lazily, on first use**: the customizer's first draft is
the `classic` preset (today's palette) with `primary` = the merchant's colour if they
chose one, else the vertical accent. Nothing changes for shoppers until the merchant
presses Publish. While a theme is published, the theme's primary is the store colour
(storefront, layout, PWA manifest); the Business Profile colour field shows a note
pointing to Theme. Rewriting `tenants` was rejected: it would touch every row for no
visual gain and could not be rolled back per store.

## 5. Presets (`src/server/themes/presets.ts`)

Tagged by vertical style (`menu` = restaurant; `shop` = retail, pharmacy, timber; no
separate online-store template exists on this base). Every preset is offered to
every store; the store's own style is listed first.

- menu: `classic`, `dark_luxe`, `warm_bistro`, `fresh_cafe`, `street_food`
- shop: `classic`, `modern_clean`, `vibrant_market`, `earthy_minimal`, `midnight_store`, `care_clinic`

`classic` is today's palette with the vertical accent as primary. A test requires
every preset to compile with **zero** contrast corrections, both palettes to be
pairwise distinct, and each style to carry ≥ 5 presets including a dark one. Presets
carry no directional values (no left/right), so LTR and RTL differ only in fonts; an
RTL render test checks the Arabic stacks.

## 6. Storage (`storefront_themes`, FORCE RLS)

One row per tenant: `tenant_id` (pk, fk cascade), `draft jsonb`, `published jsonb`,
`previous jsonb`, `published_at`, `published_by`, `preview_token_hash`,
`preview_expires_at`, `updated_at`. New, small table — no rewrite or long lock of an
existing one. RLS hand-appended (`ENABLE` + `FORCE` + isolation policy) with a test.

## 7. Service (`src/server/themes/index.ts`)

| Function | Effect | Audit action |
|---|---|---|
| `getThemeState` / `getPublishedTheme` | read | — |
| `saveThemeDraft(tenant, {preset, tokens})` | validate, gate, store draft | `theme.draft_saved` |
| `discardThemeDraft` | draft := published | `theme.draft_discarded` |
| `publishTheme` | previous := published; published := draft | `theme.published` |
| `revertPublishedTheme` | published := previous (null = the original look); previous := null | `theme.reverted` |
| `issueThemePreviewToken` | new random token, sha-256 stored, 60 min | `theme.preview_link_issued` |
| `getThemeForPreview(tenant, token)` | timing-safe check → draft (read) | — |

All writes run in `withTenant`, emit in the same transaction, and the file is in
`AUDITED_SERVICE_FILES`.

## 8. Plan gating (decided rule)

Checked only through `hasFeature(tenantId, "custom_theme")` from
`src/server/entitlements`.

- **Every plan:** choose any preset, change the brand colour (`primary` — already
  free on every plan through Business Profile, so gating it would take something
  away), preview, publish, discard, revert to a theme that is itself "preset + brand
  colour".
- **`custom_theme` required:** any other token differing from its preset (surface,
  text, muted, accent, border colours; fonts; radius; density; button style). Saving,
  publishing or reverting to such a theme without the feature throws
  `FeatureNotAvailableError`.
- **Losing the feature:** the published theme keeps rendering unchanged. The merchant
  cannot edit it (the custom fields are locked and saves are refused) but can switch
  to a preset; reverting back into a customised theme, or publishing a custom draft
  saved before the downgrade, is refused.
- The rule lives in `src/server/themes/gating.ts` (pure); the customizer mirrors it
  to lock fields, the service enforces it.

## 9. Customizer (`/dashboard/settings/theme`, permission `storefront:design`)

Preset cards with swatches; token controls (colour pickers + hex, font pairing,
radius, density, button style) with per-token contrast notes; a live preview of the
**real storefront** in an iframe on the store's own host
(`/?themePreview=<token>`). The preview page renders the saved draft server-side and a
small bridge applies unsaved edits sent by `postMessage` (origin-checked both ways —
the bridge accepts only `app.<root>`, plus plain localhost when the root domain is
itself local — and re-validated with the same parser). Buttons: Save draft, Reset to preset, Discard
changes, Publish, Revert to previous. A banner on the preview (i18n, both languages)
says it is unpublished. `storefront:design` is a new permission held by owner and
manager (the issue gives the page to both; `tenant:manage` is owner-only); the Theme
tab is appended last so no role's settings landing tab changes. Server actions
re-check `storefront:design`, pass `actionAudit`,
map `FeatureNotAvailableError`/validation errors to messages, and `revalidatePath`.

## 10. Out of scope

Section editor or layout changes; per-component overrides; custom font upload or
arbitrary Google fonts; custom CSS; theming the POS, dashboard, admin, marketing,
emails or receipt images; dark variants of the fixed order-status badge palette;
scheduled publishing and multi-level history (one-step revert only); per-branch
themes; changing `tenants.theme`/`primary_color` columns (left as is).
