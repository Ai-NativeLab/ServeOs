"use client";
import { useEffect } from "react";
import { rememberAttribution } from "@/lib/tracking/attribution";
import { ensureVisitorId } from "@/lib/tracking/visitor";

/** G1: records the session's first page (campaign, click ids, referrer) and
 *  issues the first-party visitor id on a first visit. */
export function AttributionCapture() {
  useEffect(() => {
    ensureVisitorId();
    rememberAttribution();
  }, []);
  return null;
}
