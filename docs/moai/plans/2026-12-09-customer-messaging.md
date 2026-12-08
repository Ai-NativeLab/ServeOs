# G11 Customer messaging — plan (issue #229)

Spec: [`docs/moai/specs/2026-12-09-customer-messaging-design.md`](../specs/2026-12-09-customer-messaging-design.md).
Branch `feat/229-customer-messaging` off `fix/218-whatsapp-connect`. One commit
per item, test-first, pushed when its tests pass. Module: `src/server/messaging/`
behind `index.ts`; tables FORCE RLS with the hand-appended policy block.

## Item 1 — spec and plan (this commit)

## Item 2 — order emails
- Migration: `messaging_settings` (tenant_id unique; order_emails_enabled,
  marketing_enabled, quiet_start_hour 21, quiet_end_hour 9,
  frequency_cap_per_week 2). RLS + isolation test.
- `messaging/settings.ts`: `getMessagingSettings`, `updateMessagingSettings`
  (audited `messaging.settings_updated`).
- `messaging/order-emails.ts`: `enqueueOrderEmail(tx, order, event, tenant)`
  writes a `notification_outbox` row (template `order_update`) with the
  store's name, the tracking link and en/ar copy by the store's default locale.
  Called from `placeOrder` (event `placed`) and `transitionStatus`
  (confirmed, ready, out_for_delivery, cancelled, rejected). Skips: switch off,
  POS, no address.
- `notifications/worker.ts` renders `order_update`.
- `placeOrder` keeps the email for EG (unchanged) or when a switch is on.
- Checkout: email field when fiscal **or** a switch is on.
- Tests: queued with store name + tracking link; Arabic for an `ar` store;
  nothing when off / POS / no address; worker renders it; non-EG unchanged when off.

## Item 3 — marketing consent and opt-out
- Migration: `marketing_consents` (unique tenant+channel+address,
  unsubscribe_token unique).
- `messaging/consent.ts`: `recordCheckoutConsent`, `withdrawConsent`,
  `unsubscribeByToken`, `consentCounts`; all audited.
- `placeOrder` input `marketingOptIn` → consent rows on the order tx.
- STOP withdraws WhatsApp marketing consent; START does not restore it.
- Route `/unsubscribe/[token]` (GET page + POST one-click).
- Checkout box (`checkout-marketing.ts`, bilingual), dashboard counts.
- `marketing:manage` permission for owner and manager.

## Item 4 — segments
- `messaging/segments.ts`: `resolveSegment`, `countSegment` — all, repeat,
  lapsed(N), product, category. Tests incl. tenant isolation and consent-only.

## Item 5 — campaigns
- Migration: `marketing_campaigns`, `marketing_sends`; `whatsapp_templates.category`.
- `entitlements.reserveUsage` (atomic).
- `messaging/campaigns.ts`: create / preview / schedule / cancel (audited,
  `marketing:manage`).
- `messaging/campaign-worker.ts`: materialise, claim batches, re-check
  consent + opt-out, quiet hours, cap, allowance; send; record. Wired into
  `/api/notifications/worker`.
- Dashboard: Marketing page, new campaign, campaign detail.
- Tests: one per "never" rule.

## Item 6 — results
- `messaging/results.ts`: `campaignResults` (sent, delivered, failed,
  skipped by reason, opted out after, orders within 7 days). Shown on the
  campaign page.

## Verification
`npx tsc --noEmit`, `npx eslint <touched>`, targeted vitest per item,
`npm run db:check:test` after migrations, full `npm run test` at the end.
