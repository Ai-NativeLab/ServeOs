import { describe, it, expect } from "vitest";
import { serializeJsonLd, productJsonLd, productOfferData, businessJsonLd, breadcrumbJsonLd } from "./json-ld";

describe("serializeJsonLd", () => {
  it("cannot be broken out of by tenant text", () => {
    const out = serializeJsonLd({ name: "</script><script>alert(1)</script> & \u2028" });
    expect(out).not.toContain("<");
    expect(out).not.toContain(">");
    expect(out).not.toContain("&");
    expect(out).not.toContain("\u2028");
    expect(JSON.parse(out)).toEqual({ name: "</script><script>alert(1)</script> & \u2028" });
  });
});

describe("productJsonLd", () => {
  it("describes the product with an offer", () => {
    expect(productJsonLd({
      name: "Koshary", description: "Rice, lentils, pasta", url: "https://s.x/p/koshary", image: "https://img/k.jpg",
      price: 50, currency: "EGP", inStock: false, brand: null, sku: "K1", storeName: "Abu Tarek",
    })).toEqual({
      "@context": "https://schema.org", "@type": "Product", name: "Koshary", description: "Rice, lentils, pasta",
      image: ["https://img/k.jpg"], sku: "K1", url: "https://s.x/p/koshary",
      offers: {
        "@type": "Offer", url: "https://s.x/p/koshary", price: "50.00", priceCurrency: "EGP",
        availability: "https://schema.org/OutOfStock", seller: { "@type": "Organization", name: "Abu Tarek" },
      },
    });
  });
});

describe("businessJsonLd", () => {
  const base = {
    name: "Abu Tarek", description: "Koshary since 1950", url: "https://abu.x/", logo: "https://img/l.png", image: null,
    telephone: "+20123", address: "16 Champollion St", country: "EG", cuisine: "Egyptian", currency: "EGP",
    openingHours: [{ day: 5, open: "10:00", close: "23:00", closed: false }, { day: 6, open: "", close: "", closed: true }],
  };
  it("is a Restaurant with a menu, address and hours for the restaurant vertical", () => {
    expect(businessJsonLd({ ...base, vertical: "restaurant" })).toMatchObject({
      "@type": "Restaurant", hasMenu: "https://abu.x/", servesCuisine: "Egyptian",
      address: { "@type": "PostalAddress", streetAddress: "16 Champollion St", addressCountry: "EG" },
      openingHoursSpecification: [{ "@type": "OpeningHoursSpecification", dayOfWeek: "https://schema.org/Friday", opens: "10:00", closes: "23:00" }],
    });
  });
  it("is a Store, without a menu, for other verticals", () => {
    const shop = businessJsonLd({ ...base, vertical: "retail" });
    expect(shop["@type"]).toBe("Store");
    expect(shop).not.toHaveProperty("hasMenu");
  });
});

describe("breadcrumbJsonLd", () => {
  it("numbers the trail from 1", () => {
    expect(breadcrumbJsonLd([{ name: "Store", url: "https://s/" }, { name: "Pizza", url: "https://s/c/pizza" }])).toEqual({
      "@context": "https://schema.org", "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Store", item: "https://s/" },
        { "@type": "ListItem", position: 2, name: "Pizza", item: "https://s/c/pizza" },
      ],
    });
  });
});

describe("productOfferData", () => {
  const p = {
    name: "Amoxicillin", description: null, url: "https://s.x/p/amox", image: null,
    price: 60, currency: "EGP", inStock: true, brand: null, sku: null, storeName: "Pharma",
  };
  it("gives an ordinary product its Product / Offer data", () => {
    expect(productOfferData({ ...p, requiresPrescription: false })).toEqual(productJsonLd(p));
  });
  it("gives a prescription-only medicine none", () => {
    expect(productOfferData({ ...p, requiresPrescription: true })).toBeNull();
  });
});
