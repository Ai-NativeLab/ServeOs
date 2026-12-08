import { describe, it, expect } from "vitest";
import {
  feedHeader, feedFooter, renderItem, feedPrice, xmlText, csvField, cut, FEED_FILES, vendorForFile, FEED_LIMITS,
  type FeedItem,
} from "./format";

const item: FeedItem = {
  id: "p1", title: "Margherita", description: "Tomato & mozzarella <b>", available: true,
  price: "100.00 EGP", salePrice: null, link: "https://roma.serveos.tech/p/margherita?lang=ar",
  imageLink: "https://cdn.example/m.jpg", brand: "Roma", productType: "Pizza", itemGroupId: null,
};

describe("feed format", () => {
  it("names one file per vendor and maps it back", () => {
    expect(FEED_FILES).toEqual({ meta: "meta.xml", google: "google.xml", tiktok: "tiktok.csv" });
    expect(vendorForFile("meta.xml")).toBe("meta");
    expect(vendorForFile("tiktok.csv")).toBe("tiktok");
    expect(vendorForFile("meta.csv")).toBeNull();
    expect(vendorForFile("../x")).toBeNull();
  });

  it("formats a price as amount with two decimals, a space and the ISO currency", () => {
    expect(feedPrice(100, "EGP")).toBe("100.00 EGP");
    expect(feedPrice(12.5, "sar")).toBe("12.50 SAR");
    expect(feedPrice(0.005, "EGP")).toBe("0.01 EGP");
  });

  it("formats a price with the currency's own number of decimals", () => {
    expect(feedPrice(1500, "JPY")).toBe("1500 JPY");
    expect(feedPrice(1.2344, "KWD")).toBe("1.234 KWD");
    expect(feedPrice(12.5, "EGP")).toBe("12.50 EGP");
  });

  it("drops non-characters and unpaired surrogates XML 1.0 forbids", () => {
    expect(xmlText("a\uFFFEb\uFFFFc")).toBe("abc");
    expect(xmlText("x\uD800y\uDC00z")).toBe("xyz");
    expect(xmlText("ok \u{1F600}")).toBe("ok \u{1F600}");
  });

  it("neutralises a CSV field a spreadsheet would run as a formula", () => {
    expect(csvField("=HYPERLINK(\"https://evil\")")).toBe(`"'=HYPERLINK(""https://evil"")"`);
    for (const lead of ["+", "-", "@", "\t", "\r"]) expect(csvField(`${lead}1`).replace(/^"/, "")).toMatch(/^'/);
    expect(csvField("Shirt - Large")).toBe("Shirt - Large");
  });

  it("strips control characters from CSV fields", () => {
    expect(csvField("a\u0000b\u0007c\u001Fd\u007Fe")).toBe("abcde");
    expect(csvField("x\uFFFEy")).toBe("xy");
  });

  it("escapes XML and drops characters XML 1.0 forbids", () => {
    expect(xmlText(`a & <b> "c" 'd'`)).toBe("a &amp; &lt;b&gt; &quot;c&quot; &apos;d&apos;");
    expect(xmlText("x\u0000y\u0008z\u000Bw\tv")).toBe("xyzw\tv");
  });

  it("quotes CSV fields that need it", () => {
    expect(csvField("plain")).toBe("plain");
    expect(csvField('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvField("two\nlines")).toBe('"two\nlines"');
  });

  it("cuts by code point, never splitting a character", () => {
    expect(cut("abcdef", 3)).toBe("abc");
    expect(cut("😀😀😀", 2)).toBe("😀😀");
    expect(cut("ok", 10)).toBe("ok");
  });

  it("renders a Meta / Google RSS item with g: fields in the vendor's vocabulary", () => {
    const meta = renderItem("meta", item);
    expect(meta).toContain("<g:id>p1</g:id>");
    expect(meta).toContain("<g:availability>in stock</g:availability>");
    expect(meta).toContain("<g:condition>new</g:condition>");
    expect(meta).toContain("<g:price>100.00 EGP</g:price>");
    expect(meta).toContain("<g:description>Tomato &amp; mozzarella &lt;b&gt;</g:description>");
    expect(meta).toContain("<g:link>https://roma.serveos.tech/p/margherita?lang=ar</g:link>");
    expect(meta).not.toContain("item_group_id");
    expect(meta).not.toContain("sale_price");
    const google = renderItem("google", { ...item, available: false, itemGroupId: "g1", salePrice: "80.00 EGP" });
    expect(google).toContain("<g:availability>out_of_stock</g:availability>");
    expect(google).toContain("<g:item_group_id>g1</g:item_group_id>");
    expect(google).toContain("<g:sale_price>80.00 EGP</g:sale_price>");
  });

  it("renders a TikTok CSV row in header order", () => {
    const header = feedHeader("tiktok", { title: "Roma", link: "https://roma.serveos.tech" });
    expect(header).toBe("sku_id,title,description,availability,condition,price,link,image_link,brand,item_group_id,sale_price,product_type\n");
    expect(renderItem("tiktok", { ...item, available: false })).toBe(
      "p1,Margherita,Tomato & mozzarella <b>,out of stock,new,100.00 EGP,https://roma.serveos.tech/p/margherita?lang=ar,https://cdn.example/m.jpg,Roma,,,Pizza\n",
    );
    expect(feedFooter("tiktok")).toBe("");
  });

  it("wraps RSS items in a channel with the Google namespace", () => {
    const head = feedHeader("meta", { title: "Roma & Co", link: "https://roma.serveos.tech" });
    expect(head).toContain('<rss xmlns:g="http://base.google.com/ns/1.0" version="2.0">');
    expect(head).toContain("<title>Roma &amp; Co</title>");
    expect(feedFooter("google")).toBe("</channel>\n</rss>\n");
  });

  it("keeps the strictest documented limits", () => {
    expect(FEED_LIMITS).toMatchObject({ title: 150, description: 5000, brand: 70, id: 50 });
  });
});
