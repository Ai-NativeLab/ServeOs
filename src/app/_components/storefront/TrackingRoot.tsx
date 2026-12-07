"use client";
import { useEffect, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import Script from "next/script";
import { ConsentNotice } from "./ConsentNotice";
import { consentCookieString, consentFromCookieHeader, type ConsentChoice } from "@/lib/tracking/consent";
import { TRACK_EVENT, drainQueuedEvents, emitStorefrontEvent } from "@/lib/tracking/events";
import { runVendorCalls, vendorCalls } from "@/lib/tracking/dispatch";
import { installVendorStubs, vendorScripts } from "@/lib/tracking/loaders";
import type { PublicTrackingConfig } from "@/lib/tracking/ids";

const CONSENT_CHANGED = "serveos-consent-changed";

function subscribeConsent(onChange: () => void) {
  window.addEventListener(CONSENT_CHANGED, onChange);
  return () => window.removeEventListener(CONSENT_CHANGED, onChange);
}
const readConsent = () => consentFromCookieHeader(document.cookie);
// Server render: undecided-but-unknown. Nothing loads and no notice flashes
// before hydration reads the real cookie.
const serverConsent = () => "unknown" as const;

/**
 * The storefront's tracking surface (G1). Mounted by the root layout only on
 * the storefront and only when the store has at least one valid tag.
 *
 * Until the shopper accepts, it renders the consent notice and NOTHING else: no
 * vendor global, no script, and queued events are kept only for this page load.
 * On accept the vendor stubs are installed, `next/script` loads each configured
 * vendor with the default `afterInteractive` strategy, and queued plus future
 * events are dispatched. On decline the queue is discarded.
 */
export function TrackingRoot({ config, currency }: { config: PublicTrackingConfig; currency: string }) {
  const consent = useSyncExternalStore<ConsentChoice | null | "unknown">(subscribeConsent, readConsent, serverConsent);
  const granted = consent === "granted";
  const pathname = usePathname();
  const [stubsReady, setStubsReady] = useState(false);

  // A page view per navigation. Emitted regardless of consent: it waits in the
  // page-load queue and is sent only if the shopper accepts on this page.
  useEffect(() => {
    emitStorefrontEvent({ name: "page_view" });
  }, [pathname]);

  useEffect(() => {
    if (consent === "denied") {
      drainQueuedEvents();
      return;
    }
    if (!granted) return;
    installVendorStubs(window, config);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- scripts render only after the globals they expect exist
    setStubsReady(true);
    const flush = () => {
      for (const event of drainQueuedEvents()) runVendorCalls(vendorCalls(event, config, currency));
    };
    flush();
    window.addEventListener(TRACK_EVENT, flush);
    return () => window.removeEventListener(TRACK_EVENT, flush);
  }, [consent, granted, config, currency]);

  function choose(choice: ConsentChoice) {
    document.cookie = consentCookieString(choice, window.location.protocol === "https:");
    window.dispatchEvent(new Event(CONSENT_CHANGED));
  }

  if (consent === "unknown") return null;
  if (consent === null) return <ConsentNotice onChoose={choose} />;
  if (!granted || !stubsReady) return null;
  return (
    <>
      {vendorScripts(config).map((s) => (
        <Script key={s.id} id={s.id} src={s.src} strategy="afterInteractive" />
      ))}
    </>
  );
}
