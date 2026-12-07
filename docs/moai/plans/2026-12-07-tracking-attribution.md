# G1 — Tracking and attribution (plan)

Spec: `docs/moai/specs/2026-12-07-tracking-attribution-design.md`. Issue #223. One commit per item, test first.

1. **Tracking settings.** `src/server/tracking/{schema,secret-box,ids,settings,index}.ts`; migration with
   hand-appended FORCE RLS for `tracking_settings`; permission `tracking:manage` (owner); service
   `getTrackingSettingsView` (masked), `getStorefrontTrackingConfig` (validated ids only),
   `updateTrackingSettings` (validates, encrypts, audits `tracking.settings_updated` with changed field names);
   audit coverage list; dashboard page `/dashboard/settings/tracking` + action + tab.
   Tests: RLS isolation, round-trip encryption bound to tenant and field, masking walk, id validation, audit.
2. **Browser events.** `src/lib/tracking/{ids,events,dispatch,loaders}.ts` (client-safe), `TrackingRoot` client
   component mounted from the root layout on the storefront surface only; `next/script` loads only configured
   vendors. Events: page view (navigation), view content (product sheet), add to cart (`cart.ts`), initiate
   checkout (checkout mount), purchase (confirmation page, once per order via localStorage, only with trigger
   `placed`). Tests: dispatcher maps names and shares one id across vendors; loaders refuse invalid ids.
3. **Server relay.** `tracking_event_outbox` (+RLS), `hash.ts`, `providers.ts` (Meta, TikTok, fake),
   `relay.ts` (`enqueuePurchaseRelay` on the order tx, `drainTrackingOutbox`), `after()` in `/api/orders` and the
   dashboard status action, daily cron drain. Trigger `completed` via `transitionStatus`. Tests: payload shapes and
   hashing against the documented formats, once per order, retries/back-off, token never in payload/errors,
   `completed` trigger, POS orders never enqueued.
4. **Consent.** `ConsentNotice` (i18n en/ar), cookie helpers; no loader and no server enqueue without
   `granted`. Tests: parity, cookie parsing, enqueue refused without consent.
5. **Attribution.** `order_attribution` (+RLS); `sanitizeAttribution`, `deriveSource`; client capture on first
   view; checkout POST carries it; `placeOrder` writes it for web orders. Tests: sanitising bounds, source
   derivation, stored on placement, POS untouched.
6. **Dashboard.** Source column + `?source=` filter on orders list, attribution card on order detail.
7. **CSP.** None set by the app — documented, no change.
8. **Done-when test + e2e.** Integration test: fake Meta provider, one purchase → browser event id equals server
   event id, order detail shows campaign. Playwright: consent notice gates the pixel; purchase fires once.
