# Storefront Sections and Pages — Design and Plan

**Date:** 2026-12-08
**Issue:** #238 (S3, part of #214)
**Branch:** `feat/238-sections-pages` (stacked on `feat/196-theme-engine`)
**Status:** decided — every default below is a decision, not an open question.

## 1. Scope

The theme engine (#196) made the storefront's *look* editable. This stage makes its
*structure* editable: the home page becomes an ordered list of typed sections, and
the store gains policy pages (about, returns, delivery, privacy, terms) and custom
pages built from the same sections. A store that never opens the editor renders
byte-for-byte as before.

## 2. Section model (`src/server/pages/sections.ts`, pure, client-safe)

```ts
type Section = { id: string; type: SectionType; hidden: boolean; settings: <per type> };
type PageDocument = { v: 1; titleEn: string; titleAr: string; sections: Section[] };
```

`parsePageDocument(input, kind)` is the only way in: every section's settings are
parsed by that type's schema (closed shape, unknown keys dropped, wrong types
refused with the field path). Stored JSON is re-parsed on every read; an unparseable
published document is ignored (the store renders as before) rather than rendered.

| type | settings | renders |
|---|---|---|
| `hero` | heading, subheading (en/ar), `imageUrl`, CTA label (en/ar), `ctaHref` | full-width banner with an optional button |
| `banners` | — | the store's existing active banners (`src/server/banners`), as today |
| `category_tiles` | heading (en/ar), `categoryIds` (≤ 12; empty = every category) | tiles linking to `/#category-<id>` |
| `product_grid` | heading (en/ar), `source: "category" \| "picked"`, `categoryId`, `productIds` (≤ 24), `limit` 1–24 | cards linking to `/?product=<id>` (opens the product sheet) |
| `featured_product` | heading, blurb (en/ar), `productId` | one large product card |
| `faq` | heading (en/ar), `items[]` (≤ 20) of question/answer (en/ar) | native `<details>` list |
| `text_image` | heading, body (en/ar), `imageUrl` (optional), `imagePosition: "start" \| "end"` | text with an image beside it |
| `video` | heading (en/ar), `url` | privacy-mode embed from an allow-listed host |
| `store_info` | heading (en/ar), `showHours`, `showMap`, `mapUrl` (optional) | address, phone, opening hours, map link |
| `catalog` | — | the template's own menu / shop browser (home page only, at most one) |

**Reviews are not on this base** (no reviews domain exists), so there is no reviews
section. It is deferred until a reviews module exists — an open branch (#286) adds
one; the section is a follow-up on top of it (recorded on #238).

**Text** is plain text in both languages, each field ≤ its own limit (heading 120,
body 2 000, FAQ answer 1 000). Anything that looks like markup (`<` followed by a
letter, `/` or `!`) is refused with "plain text only"; control characters other than
newline are stripped. Rendering is React text nodes only (escaped); newlines render
with `whitespace-pre-line`. Each field falls back to the other language when empty
(the storefront's existing `text()` helper).

**URLs** — every URL a merchant enters is validated:
- `imageUrl`: `https:` only, no credentials, ≤ 2 048 chars, and under this store's
  own folder of the public media bucket
  (`<SUPABASE_URL>/storage/v1/object/public/media/<tenantId>/`), i.e. an image that
  came through `/api/media-upload` (new upload type `section`). Without
  `SUPABASE_URL` there is no such folder, so **every image URL is refused** (no
  "any https" fallback). Stored image URLs are **re-checked on render**: the
  storefront loaders (`resolveHomeLayout`, `resolveStorefrontPage`) pass every
  document through `withAllowedImages(doc, mediaBaseFor(tenantId))`, which drops
  (blanks) any image outside the folder — live and in preview — and the rest of the
  section still renders. Reading a stored document (`storedPageDocument`) checks an
  image's shape only; rendering is where the folder rule is applied.
- `ctaHref`: a same-site path (`/…`, not `//…`) or an `https:` URL.
- `video.url`: YouTube (`youtube.com/watch?v=`, `/shorts/`, `/embed/`, `youtu.be/`,
  `youtube-nocookie.com/embed/`) or Vimeo (`vimeo.com/<id>`, `player.vimeo.com/video/<id>`).
  The id is extracted and checked against `[A-Za-z0-9_-]{11}` / `\d{1,12}`; the
  stored value is the provider and id. The iframe `src` is **built by us**
  (`https://www.youtube-nocookie.com/embed/<id>`, `https://player.vimeo.com/video/<id>?dnt=1`)
  with `sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"`
  (the popup flags let the player's own "Watch on YouTube / Vimeo" link open a
  normal tab; top navigation and forms stay blocked),
  `referrerpolicy="strict-origin-when-cross-origin"`, `loading="lazy"`. No other
  iframe source exists.
- `store_info.mapUrl`: optional, `https:` on `google.com/maps`, `maps.google.com`,
  `maps.app.goo.gl`, `goo.gl/maps` or `maps.apple.com`; without one the link is a
  Google Maps search for the branch address, built by us.

No merchant-supplied HTML, script, CSS or style value exists anywhere in the model.

## 3. Storage (`storefront_pages`, FORCE RLS)

One row per page: `id`, `tenant_id` (fk cascade), `kind` (`home` | `policy` |
`custom`), `slug`, `draft jsonb`, `published jsonb`, `previous jsonb`,
`published_at`, `published_by`, `created_at`, `updated_at`; unique
`(tenant_id, slug)`. The home page's slug is the reserved `home`; policy slugs are
the fixed five; custom slugs match `^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$` and may
not be a reserved word: `home`, the policy slugs, and every top-level storefront
route name, today's and the open branches' — `p` (products, SEO #224), `c`
(categories, #224), `lp` (landing pages, #239), `pages`, `checkout`, `order`,
`account`, `api`, `dashboard`, `admin`, `login`, `register`, `subscribe`, `en`,
`ar`, `sitemap`, `robots`, `manifest`, `icon`, `apple-icon`, `favicon`, `sw`,
`_next` (`RESERVED_SLUGS`). New small table: no rewrite or lock of an existing one. RLS
hand-appended (ENABLE + FORCE + isolation policy) with an isolation test.

Versioning mirrors themes: `draft` (editor), `published` (shoppers), `previous`
(one-step revert, `{ doc: PageDocument | null }`). Publish, revert and unpublish
lock the row `FOR UPDATE`.

## 4. Rendering

- **Home:** `getRequestPublishedHome(tenantId)` (React `cache`, failure → null).
  Null → `StorefrontShell` gets no `sections` prop and renders exactly the old tree
  (proved by a full-markup golden test recorded against the unmodified shell; the
  golden markup was re-recorded once afterwards, only for a fixture fix — the
  fixture's opening hours said `day: "sat"` where the type is a weekday number, now
  `6` — with no change to the shell). A
  published home replaces the shell's banner strip and catalog block with the
  rendered sections; header (`Hero` identity, open state, recent order strip,
  branch selector) and footer stay.
- **Pages:** `/pages/[slug]` on the storefront surface (404 elsewhere). Not `/p/`:
  the SEO branch (`feat/224-seo-basics`) serves products at `/p/<slug>` and
  categories at `/c/<slug>`. `storePagePath(slug)` is the one place the address is
  built (footer, editor, preview links). Published → the page; unpublished or
  missing → 404. The page title is its own title + store name.
- **Canonical and hreflang:** on this base the language is not in the URL — one
  address serves the shopper's language (their cookie, else the store's default;
  `src/proxy.ts`). So a published page declares `<link rel="canonical">` to its own
  URL on the store's host (`https://<host>/pages/<slug>`; http only on localhost or
  `x-forwarded-proto: http`; no canonical from a host header that is not a plain host
  name) and a single `hreflang="x-default"` alternate to the same URL (a
  locale-adaptive page). Per-language alternates would point at the same URL and
  say nothing. A preview carries no canonical (it is `noindex`).
- **Once the SEO branch merges:** switch `storePageAlternates` to its `?lang=`
  scheme (`languageAlternates` in `@/lib/seo/urls`: canonical `?lang=<rendered>`,
  `ar` / `en` / `x-default` alternates), and **add published policy and custom pages
  to its sitemap** (`buildStoreSitemap`), both languages, like categories.
- **Footer:** published policy and custom pages are listed in `StorefrontFooter`.
  With none, the footer's markup is unchanged (it still renders nothing for a store
  with no branch and no WhatsApp).
- **Preview:** the theme customizer's preview links are reused unchanged: the
  editor issues a link with `issueThemePreviewToken` and loads
  `/?themePreview=<token>` or `/pages/<slug>?themePreview=<token>`. With a live token the
  page renders the **draft** sections (and the draft theme, as before), the proxy
  already marks the response `noindex` / `no-referrer`, and the page's metadata says
  `noindex`. An unpublished page is reachable only this way, so it is never indexed.
  The existing `ThemePreviewBridge` gains one origin-checked message,
  `serveos:pages-preview:focus { sectionId }`, which scrolls the iframe to that
  section (`data-section-id`); the editor reloads the iframe after each save.

## 5. Service (`src/server/pages/index.ts`)

| Function | Effect | Audit |
|---|---|---|
| `listPages`, `getPageForEditor`, `getPublishedHome`, `getPublishedPage`, `listFooterPages`, `getPageDraftForPreview` | read | — |
| `ensureHomePage` / `ensurePolicyPage` | create the row on first open, draft = default sections | `page.created` |
| `createCustomPage(slug, titles)` | gated, slug checked; the slug-taken check, the count against the plan limit and the insert run in one transaction under a per-store advisory lock (`pg_advisory_xact_lock`), so two creates racing at 19 end at 20 | `page.created` |
| `savePageDraft(id, doc)` | validate, store draft | `page.draft_saved` |
| `discardPageDraft` | draft := published | `page.draft_discarded` |
| `publishPage(id, doc?)` | (doc → validated draft, same tx) previous := published; published := draft | `page.published` (with before/after summary) |
| `revertPage` | published := previous | `page.reverted` |
| `unpublishPage` | previous := published; published := null | `page.unpublished` |
| `deleteCustomPage` | custom pages only | `page.deleted` |

The file is listed in `AUDITED_SERVICE_FILES`. `sectionChanges(before, after)` (pure)
names added, removed, moved, shown, hidden and edited sections; the editor shows it
in the publish confirmation and the published event records it.

Default home draft: `[banners, catalog]` — exactly today's content, so a merchant's
first publish changes nothing until they edit. Default policy drafts: one
`text_image` section with an empty body and the page's default title in both
languages.

## 6. Editor (`/dashboard/settings/pages`, permission `storefront:design`)

A "Pages" settings tab appended after Theme (no role's landing tab changes). The
list shows Home, the five policy pages and custom pages with their status
(draft / published / changes not published). The page editor:

- sections list: add (type picker), remove, move up / down buttons on every row
  plus `Alt+↑` / `Alt+↓` on a focused row, focus follows the moved row and a live
  region announces the new position; show / hide toggle; select to edit settings.
- settings form generated from a per-type field table (text pairs en/ar, textarea
  pairs, URL, image upload via `/api/media-upload` type `section`, category /
  product pickers from the catalog, checkboxes, FAQ item list).
- preview iframe of the real storefront (link issued per session, renewed like the
  customizer's), reloaded after each save.
- Save draft, Discard changes, Publish (confirmation dialog listing before → after
  sections and the change list), Revert to previous, Unpublish (pages only),
  Delete (custom pages only).
- Server actions re-check `storefront:design`, pass `actionAudit`, map
  `DomainError` to its message and `revalidatePath`.

## 7. Plan gating (decided, through `src/server/entitlements` only)

`src/server/entitlements/pages.ts` exports `getPageEntitlements(tenantId)`:

- **Every plan (Free included):** home-page sections and the five policy pages.
  Policies are trust and legal content; paywalling them would push stores to
  publish without them.
- **Custom pages:** plans with the `custom_theme` feature (Starter, Growth,
  Professional), up to 20 per store. Mapped onto the existing feature so no plan row
  in production needs rewriting.
- **Losing it:** published custom pages keep rendering; creating, editing and
  publishing custom pages is refused with `FeatureNotAvailableError`.

## 8. Out of scope

Reviews section (no reviews domain), rich text / HTML / custom CSS, per-section
styling, scheduled publishing and multi-step history, page-level SEO fields beyond
title, menus other than the footer list, drag-and-drop (buttons and keyboard only),
section-level analytics, translating content automatically.

## 9. Plan (one commit per item, test-first)

1. `src/server/pages`: section schemas and URL/text validation (pure tests), table +
   migration + RLS, service with audit (DB tests, RLS test, coverage list),
   `sectionChanges`.
2. Home rendering: golden markup test of the unmodified shell first, then the
   `sections` prop, section components, page wiring; tests for published / none /
   invalid / preview.
3. Dashboard editor: actions (permission, audit, preview link), reorder helpers
   (pure tests), editor UI, Pages tab, upload type `section`, bridge focus message.
4. Custom and policy pages: `/pages/[slug]`, footer links, metadata (`noindex` on
   preview, canonical + `x-default`), create / delete custom pages.
5. Gating: `getPageEntitlements` with tests on Free vs Starter and downgrade.
Then: tsc, eslint, targeted tests, push; full `npm run test`, e2e if the suite runs.
