"use client";
import { useEffect } from "react";
import { usePathname } from "next/navigation";
import { rememberAttribution } from "@/lib/tracking/attribution";
import { ensureVisitorId } from "@/lib/tracking/visitor";
import { sendVisitBeacon } from "@/lib/funnel/beacon";

/** G1: records the session's first page (campaign, click ids, referrer) and
 *  issues the first-party visitor id on a first visit. G14: tells the funnel
 *  beacon about every navigation — the server counts one visit per session. */
export function AttributionCapture() {
  const pathname = usePathname();
  useEffect(() => {
    ensureVisitorId();
    rememberAttribution();
  }, []);
  useEffect(() => {
    sendVisitBeacon();
  }, [pathname]);
  return null;
}
