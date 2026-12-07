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
families stay preloaded; the added ones are `preload: false` and live in
`src/app/_components/storefront/theme-fonts.ts`, imported only by
`<StorefrontThemeFonts>` on the storefront's own routes (home page, checkout, order,
account). next/font ships a family's `@font-face` CSS with the routes that import it,
so dashboard, admin and marketing receive neither the rules nor the files. The
component defines the `--font-*` variables on `:root` (a hoisted `<style>`), because
`<body>` resolves the theme's stacks for checkout, account and pop-ups.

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
  pages — and pop-ups rendered into `<body>` — are themed too. Server-rendered: no
  flash. On the preview link the proxy declares the token as `x-theme-preview` (it is
  only ever taken from the URL, on a storefront host), so `<body>` carries the draft
  from the first byte; layout and page share one cached read.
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
pins that the legacy output is byte-identical, with literal expected values.

**What a publish changes is shown, not only what contrast corrected.**
`src/server/themes/look.ts` renders both sides value by value — `originalLook` (the
root tokens plus the shell's pre-theme expression) and `themeLook` (the compiled
theme) — and `lookChanges` names every area that differs, button labels included.
Classic in a vertical accent asks for nothing the compiler corrects, yet flips button
labels from white (≈ 3.5:1 on the accent, below AA) to dark ink and nudges headings,
secondary text and borders; the customizer lists that, calls a draft "your current
look" only when it renders identically, and asks for confirmation with a before/after
summary before any publish that changes something. Published, reverted and restored
events record the list.

**Return to original look** ("Reset to Default", #197): `restoreOriginalLook` makes
`published` null again — the legacy path, in the store's own brand colour — as a
publish of its own (same confirmation, revertible one step, allowed on every plan).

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
`previous jsonb`, `published_at`, `published_by`, `updated_at`. New, small table — no
rewrite or long lock of an existing one. RLS hand-appended (`ENABLE` + `FORCE` +
isolation policy) with a test.

Preview links live in `storefront_theme_preview_tokens` (`token_hash` pk — sha-256,
the token is never stored — `tenant_id`, `expires_at`, `created_at`; FORCE RLS): one
per customizer session, each with its own expiry, so a second tab or a colleague no
longer kills the first preview. Issuing clears the store's expired links and keeps at
most 10 live (oldest dropped). Migration 0062 adds it and drops the old single-token
columns from `storefront_themes`.

## 7. Service (`src/server/themes/index.ts`)

| Function | Effect | Audit action |
|---|---|---|
| `getThemeState` / `getPublishedTheme` | read | — |
| `saveThemeDraft(tenant, {preset, tokens})` | validate, gate, store draft | `theme.draft_saved` |
| `discardThemeDraft` | draft := published | `theme.draft_discarded` |
| `publishTheme(tenant, audit, input?)` | (input → validated draft, same tx) previous := published; published := draft | `theme.draft_saved` (with input), `theme.published` |
| `revertPublishedTheme` | published := previous (null = the original look); previous := null | `theme.reverted` |
| `restoreOriginalLook` | previous := published; published := null; draft := null | `theme.original_restored` |
| `issueThemePreviewToken` | new random token for one session, sha-256 stored, 60 min | — (allowlisted) |
| `renewThemePreviewToken(tenant, token)` | a live token's expiry := now + 60 min; null if expired/unknown | — (allowlisted) |
| `getThemeForPreview(tenant, token)` | lookup by sha-256 of a live token → draft (read) | — |

All writes run in `withTenant`, emit in the same transaction, and the file is in
`AUDITED_SERVICE_FILES`. Publish, revert and restore lock the theme row
(`SELECT … FOR UPDATE`, the row created empty first on a first publish) so two
concurrent publishes cannot record a stale revert target. Preview links are not audit
events — they change nothing a shopper sees — and are allowlisted with that reason;
publish, discard, revert, restore and settings changes are audited.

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
changes, Publish (confirmed with a before/after summary whenever the live look would
change), Return to original look (same confirmation), Revert to previous. A banner on
the preview (i18n, both languages) says it is unpublished. The open customizer renews
its link five minutes before it expires (same URL, no reload; saves do not reload the
iframe either). A preview request with an expired or unknown token renders an i18n
"preview expired" notice instead of the storefront and tells the customizer, which
shows "Preview expired" with a Refresh button. The preview response is `noindex` and
`no-referrer` (metadata, plus `X-Robots-Tag`/`Referrer-Policy` from the proxy). `storefront:design` is a new permission held by owner and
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
