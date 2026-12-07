# Theme Engine and Customizer — Plan

Spec: `docs/moai/specs/2026-12-08-theme-engine-design.md`. Test-first; one commit per
item; push after each item whose tests pass (`git push -u origin feat/196-theme-engine`).

## Item 1 — spec and plan
Commit this file and the spec.

## Item 2 — `src/server/themes` (tokens, contrast, compile, presets placeholder, storage, service)
1. Failing tests: `tokens.test.ts` (parse: valid set, 3-digit hex normalised, every
   invalid enum/hex/extra-key/hostile string rejected), `compile.test.ts` (contrast
   corrections reach AA on both surfaces, light and dark, monotone; output grammar;
   hostile input never reaches output), `legacy.test.ts` (legacy style byte-identical
   to today's shell and layout expressions).
2. Implement pure modules.
3. Schema `storefront_themes`; `npm run db:generate`; hand-append RLS; migrate test DB;
   `npm run db:check:test`; RLS test.
4. Service tests (DB): draft save/validate, publish/previous, revert to null, discard,
   preview token (valid, wrong, expired, other tenant), audit events.
5. Implement service; add to `AUDITED_SERVICE_FILES`.

## Item 3 — injection
1. Failing tests: shell renders compiled vars when given a theme and legacy style
   otherwise; layout body style helper; preview resolution in the page helper;
   globals.css storefront font rules keep today's fallbacks; no `text-primary`.
2. Fonts (`fonts.ts`, `preload: false`), storefront-only html classes; globals.css
   scoped rules; `sf-badge-soft` var; CTA button radius vars.
3. `page.tsx` + `layout.tsx` + manifest read the published theme (React `cache`).
4. Preview path: `?themePreview=` → `getThemeForPreview`; bridge client component;
   preview banner strings in `en.ts`/`ar.ts`.

## Item 4 — presets
Failing tests (≥5 per style, zero corrections, distinct, dark present, LTR/RTL font
stacks) → presets.

## Item 5 — customizer (#197)
1. Failing tests: action tests (permission, audit actor, error mapping), settings tab.
2. Page, editor client component, preview iframe, actions; Business Profile note.

## Item 6 — plan gating (service + UI)
Failing tests: `gating.test.ts` (customised keys vs preset; primary is free); service
with a plan lacking `custom_theme` (save, publish, revert refused; preset + brand
colour allowed; published kept); editor locks custom fields and says why; actions
surface `FeatureNotAvailableError`.

## Verification at the end
`npx tsc --noEmit`, `npx eslint <touched>`, full `npm run test`, Playwright
store-identity / arabic-storefront / shop + new customizer spec, `npx next build`.
