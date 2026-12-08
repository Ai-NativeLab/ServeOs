import { describe, it, expect } from "vitest";
import { classifyHost, isCustomDomainCandidate, customDomainPathAllowed } from "./middleware-routing";

const root = "serveos.localhost";

describe("classifyHost", () => {
  it("routes app host to dashboard", () => {
    expect(classifyHost("app.serveos.localhost", root)).toEqual({ surface: "dashboard" });
  });
  it("routes admin host to admin", () => {
    expect(classifyHost("admin.serveos.localhost", root)).toEqual({ surface: "admin" });
  });
  it("routes a subdomain to storefront with the slug", () => {
    expect(classifyHost("roma.serveos.localhost", root)).toEqual({ surface: "storefront", slug: "roma" });
  });
  it("routes the bare root to marketing", () => {
    expect(classifyHost("serveos.localhost", root)).toEqual({ surface: "marketing" });
  });
  it("routes the www host to marketing", () => {
    expect(classifyHost("www.serveos.localhost", root)).toEqual({ surface: "marketing" });
  });
  it("strips a port before classifying", () => {
    expect(classifyHost("app.serveos.localhost:3000", root)).toEqual({ surface: "dashboard" });
  });
  it("classifies a multi-label host as marketing", () => {
    expect(classifyHost("a.b.serveos.localhost", root)).toEqual({ surface: "marketing" });
  });
  it("is case-insensitive on the host", () => {
    expect(classifyHost("ROMA.serveos.localhost", root)).toEqual({ surface: "storefront", slug: "roma" });
  });
});

describe("isCustomDomainCandidate", () => {
  const prod = "serveos.tech";
  it.each([
    "www.mystore.com", "mystore.com", "shop.mystore.com.eg", "WWW.MYSTORE.COM:443", "www.mystore.com.",
  ])("treats %s as a possible custom domain", (host) => {
    expect(isCustomDomainCandidate(host, prod)).toBe(true);
  });
  it.each([
    "serveos.tech", "www.serveos.tech", "app.serveos.tech", "roma.serveos.tech", "a.b.serveos.tech",
    "localhost", "localhost:3000", "roma.serveos.localhost:3000", "127.0.0.1:3000", "[::1]:3000",
    "serve-os-abc.vercel.app", "intranet",
  ])("keeps %s on today's routing (no lookup)", (host) => {
    expect(isCustomDomainCandidate(host, prod)).toBe(false);
  });
});

describe("customDomainPathAllowed", () => {
  it.each([
    "/", "/checkout", "/order/abc123", "/account", "/account/forgot", "/account/reset",
    "/api/orders", "/api/orders/tok/status", "/api/orders/tok/cancel", "/api/payment-proof",
    "/api/prescriptions", "/api/delivery-areas", "/api/menu", "/api/health",
    "/manifest.webmanifest", "/apple-icon", "/icon.svg", "/_next/data/x.json", "/icons/icon-192.png",
  ])("serves storefront path %s", (p) => {
    expect(customDomainPathAllowed(p)).toBe(true);
  });
  it.each([
    "/dashboard", "/dashboard/settings", "/admin", "/admin/login", "/login", "/register", "/subscribe",
    "/en", "/en/pricing", "/pricing", "/api/dashboard/x", "/api/pos/v1/sales", "/api/demo/login",
    "/api/media-upload", "/api/notifications/worker", "/api/fiscal/worker", "/api/whatsapp/webhook",
    "/api/audit", "/api/inventory/items", "/order", "/accounting", "/checkoutx",
  ])("refuses platform path %s", (p) => {
    expect(customDomainPathAllowed(p)).toBe(false);
  });
});
