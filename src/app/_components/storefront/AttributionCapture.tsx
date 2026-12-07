"use client";
import { useEffect } from "react";
import { rememberAttribution } from "@/lib/tracking/attribution";

/** G1: records the session's first page (campaign, click ids, referrer). */
export function AttributionCapture() {
  useEffect(() => {
    rememberAttribution();
  }, []);
  return null;
}
