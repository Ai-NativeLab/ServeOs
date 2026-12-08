import type { DomainStatus } from "@/server/domains/schema";

/**
 * What the owner reads for each status (spec D7). The dashboard is English
 * (domain errors carry Arabic too, via `messageFor`); keep this plain: an
 * owner setting up a domain is usually not a DNS person.
 */
export type StatusCopy = { label: string; tone: "waiting" | "good" | "bad" | "off"; body: string };

export function domainStatusCopy(status: DomainStatus, ctx: { hostname: string; slugAddress: string }): StatusCopy {
  switch (status) {
    case "pending":
      return {
        label: "Waiting for DNS",
        tone: "waiting",
        body: `Add the records below at the company where you bought ${ctx.hostname}. Changes usually show up within minutes, but can take up to 48 hours. This page checks automatically while it is open.`,
      };
    case "verified":
      return {
        label: "Almost there",
        tone: "waiting",
        body: `We've confirmed you own ${ctx.hostname}. Now add the routing record below so the domain points to your store. A secure (HTTPS) certificate is issued automatically once it does.`,
      };
    case "certificate_issued":
      return {
        label: "Connected",
        tone: "good",
        body: `Your store is live at https://${ctx.hostname} with a secure (HTTPS) certificate. Your old address, ${ctx.slugAddress}, keeps working and tells search engines that ${ctx.hostname} is the main one.`,
      };
    case "misconfigured":
      return {
        label: "Needs attention",
        tone: "bad",
        body: `${ctx.hostname} no longer points to your store correctly — a DNS record was probably changed or removed. Put back the records below. Meanwhile your store keeps working at ${ctx.slugAddress}, and links we send use that address.`,
      };
    case "disabled":
      return {
        label: "Paused",
        tone: "off",
        body: `Your current plan doesn't include a custom domain, so ${ctx.hostname} is switched off and your store is served at ${ctx.slugAddress}. Upgrade your plan and press "Check now" to turn it back on — your DNS records can stay as they are.`,
      };
  }
}

export const RECORD_PURPOSE: Record<"ownership" | "routing", string> = {
  ownership: "Proves you own the domain",
  routing: "Points the domain to your store",
};
