# Order protection — plan (G6, issue #236)

Spec: `docs/moai/specs/2026-12-08-order-protection-design.md`. Branch
`feat/236-order-protection`, stacked on `feat/228-missed-orders`. Test-first; one commit
per item; push after each item whose tests pass.

## Item 1 — spec and plan
- [ ] This plan and the spec.

## Item 2 — blocklist
- [ ] `src/server/risk/schema.ts` (`blocked_phones`), `db:generate`, hand-appended RLS,
      `missed_order_reason` new values; isolation test.
- [ ] `blockPhone`, `unblockPhone`, `listBlockedPhones`, `isPhoneBlocked` (audited).
- [ ] `placeOrder`: refuse a blocked shopper phone (web, WhatsApp; never POS or staff).
- [ ] `/api/orders`: neutral `order_not_accepted`, capture `blocked_phone`.
- [ ] Order page Block/Unblock; blocklist screen; strings in both languages.

## Item 3 — per-phone daily limit
- [ ] Settings `orderProtection.maxOrdersPerPhonePerDay` (service, audited).
- [ ] `placeOrder`: count under the tenant lock; `phone_order_limit`; capture `phone_limit`.

## Item 4 — phone confirmation
- [ ] `checkout_phone_codes` table, RLS, isolation test; sender resolution (WhatsApp only).
- [ ] `/api/orders` flow (required → code → confirm), limits, capture `phone_unconfirmed`.
- [ ] Checkout code box; strings in both languages.

## Item 5 — bot checks
- [ ] Honeypot, token required, minimum time on page; capture `bot_suspected`.

## Item 6 — customer history
- [ ] `customerHistory`, `classifyOrderOutcome`, bands; order page card.

## Item 7 — shared score design
- [ ] Spec §8 (written in item 1); nothing cross-tenant collected.

## Item 8 — settings page
- [ ] `/dashboard/settings/protection` (`customers:manage`), all settings, audited.

## Verification
- [ ] `npx tsc --noEmit`, `npx eslint`, targeted tests per item; full `npm run test`;
      Playwright for a blocked phone and a per-phone limit if the e2e suite runs.
