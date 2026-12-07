# Order protection — plan (G6, issue #236)

Spec: `docs/moai/specs/2026-12-08-order-protection-design.md`. Branch
`feat/236-order-protection`, stacked on `feat/228-missed-orders`. Test-first; one commit
per item; push after each item whose tests pass.

## Item 1 — spec and plan
- [x] This plan and the spec.

## Item 2 — blocklist
- [x] `src/server/risk/schema.ts` (`blocked_phones`), `db:generate`, hand-appended RLS,
      `missed_order_reason` new values; isolation test.
- [x] `blockPhone`, `unblockPhone`, `listBlockedPhones`, `isPhoneBlocked` (audited).
- [x] `placeOrder`: refuse a blocked shopper phone (web, WhatsApp; never POS or staff).
- [x] `/api/orders`: neutral `order_not_accepted`, capture `blocked_phone`.
- [x] Order page Block/Unblock; blocklist screen; strings in both languages.

## Item 3 — per-phone daily limit
- [x] Settings `orderProtection.maxOrdersPerPhonePerDay` (service, audited).
- [x] `placeOrder`: count under the tenant lock; `phone_order_limit`; capture `phone_limit`.

## Item 4 — phone confirmation
- [x] `checkout_phone_codes` table, RLS, isolation test; sender resolution (WhatsApp only).
- [x] `/api/orders` flow (required → code → confirm), limits, capture `phone_unconfirmed`.
- [x] Checkout code box; strings in both languages.

## Item 5 — bot checks
- [x] Honeypot, token required, minimum time on page; capture `bot_suspected`.

## Item 6 — customer history
- [x] `customerHistory`, `classifyOrderOutcome`, bands; order page card.

## Item 7 — shared score design
- [x] Spec §8 (written in item 1); nothing cross-tenant collected.

## Item 8 — settings page
- [x] `/dashboard/settings/protection` (`customers:manage`), all settings, audited.

## Verification
- [x] `npx tsc --noEmit`, `npx eslint`, targeted tests per item; full `npm run test` (301 files, 2,766 tests);
      Playwright spec `tests/e2e/order-protection.spec.ts` written but NOT run: port 3000 was held by another worktree's dev server.

## Review fixes (security review, 2026-12-08)
- [x] Items 1–10 of the review; see spec §11.

## Notes for the PR description
- **The daily-limit refusal has its own message by design.** A block is neutral
  ("We could not place this order. Please contact the store.") so it reveals nothing; the
  limit tells the shopper they reached the store's daily limit for the number, because it
  is a published store rule they can act on and it only confirms what they already know.
- **Country and anonymiser (VPN/proxy) blocking are deferred**: no IP-intelligence source on
  this base and the checkout stores no addresses.
- **Deploy (migration 0071):** plain `CREATE INDEX` on `orders` and `order_status_events`
  (the migration runner wraps each file in a transaction, so `CONCURRENTLY` is impossible):
  apply in a quiet window, or pre-build the two indexes `CONCURRENTLY` by hand.
- **Set `CHECKOUT_TOKEN_SECRET`** in every deployment that turns the bot check on; the
  settings page warns when it is missing.

