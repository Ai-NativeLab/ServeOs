import { describe, it, expect } from "vitest";
import { absolutizeMenuImages } from "./menu-images";

const BASE = "https://shop.serveos.app";

describe("absolutizeMenuImages", () => {
  it("resolves root-relative image paths against the server, so the till (file:// renderer) can load them", () => {
    const menu = {
      categories: [{
        id: "c", imageUrl: "/marketing/demo/cat.jpg",
        products: [
          { id: "p1", imageUrl: "/marketing/demo/chips.jpg", images: ["/marketing/demo/chips.jpg", "https://cdn.example.com/b.jpg"] },
          { id: "p2", imageUrl: "https://cdn.example.com/a.jpg" },
          { id: "p3", imageUrl: null },
        ],
      }],
    };
    const out = absolutizeMenuImages(menu, `${BASE}/`) as typeof menu;
    expect(out.categories[0].imageUrl).toBe(`${BASE}/marketing/demo/cat.jpg`);
    expect(out.categories[0].products[0]).toMatchObject({
      imageUrl: `${BASE}/marketing/demo/chips.jpg`,
      images: [`${BASE}/marketing/demo/chips.jpg`, "https://cdn.example.com/b.jpg"],
    });
    expect(out.categories[0].products[1].imageUrl).toBe("https://cdn.example.com/a.jpg");
    expect(out.categories[0].products[2].imageUrl).toBeNull();
  });

  it("drops anything that does not resolve to http(s)", () => {
    const menu = { categories: [{ id: "c", imageUrl: "javascript:alert(1)", products: [{ id: "p", imageUrl: "data:image/png;base64,AA", images: ["file:///etc/passwd"] }] }] };
    const out = absolutizeMenuImages(menu, BASE) as typeof menu;
    expect(out.categories[0].imageUrl).toBeNull();
    expect(out.categories[0].products[0].imageUrl).toBeNull();
    expect(out.categories[0].products[0].images).toEqual([]);
  });

  it("passes through a menu it does not recognise", () => {
    expect(absolutizeMenuImages(null, BASE)).toBeNull();
    expect(absolutizeMenuImages({ other: 1 }, BASE)).toEqual({ other: 1 });
  });
});
