"use client";
import { useEffect } from "react";
import { previewStyleFromMessage, PREVIEW_READY } from "@/server/themes/render";

/**
 * Rendered only on a storefront request carrying the store's valid preview
 * token (the customizer's iframe). It tells the dashboard it is ready, then
 * applies the unsaved token edits the dashboard posts — but only from the
 * dashboard's origin and the parent window, and only after re-validating and
 * re-compiling them with the same code the server renders with.
 */
export function ThemePreviewBridge({ dashboardOrigins, label }: { dashboardOrigins: string[]; label: string }) {
  useEffect(() => {
    if (window.parent === window) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const style = previewStyleFromMessage(event.data, event.origin, dashboardOrigins);
      if (!style) return;
      const targets = [document.body, ...document.querySelectorAll<HTMLElement>("[data-sf-theme-root]")];
      for (const el of targets) {
        for (const [name, value] of Object.entries(style)) {
          if (name === "colorScheme") el.style.colorScheme = value;
          else el.style.setProperty(name, value);
        }
      }
    };
    window.addEventListener("message", onMessage);
    // The parent's origin is not readable cross-origin, so "ready" goes to
    // each allowed dashboard origin; the browser drops the ones that are not it.
    for (const origin of dashboardOrigins) window.parent.postMessage({ type: PREVIEW_READY }, origin);
    return () => window.removeEventListener("message", onMessage);
  }, [dashboardOrigins]);

  return (
    <div role="status" className="sticky top-0 z-50 bg-ink px-4 py-2 text-center text-xs font-medium text-background">
      {label}
    </div>
  );
}
