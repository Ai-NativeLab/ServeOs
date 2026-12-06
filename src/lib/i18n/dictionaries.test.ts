import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { en } from "./en";
import { ar } from "./ar";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("storefront message dictionaries", () => {
  const enKeys = Object.keys(en).sort();
  const arKeys = Object.keys(ar).sort();

  it("every English key has an Arabic translation", () => {
    expect(enKeys.filter((k) => !(k in ar))).toEqual([]);
  });

  it("every Arabic key exists in English", () => {
    expect(arKeys.filter((k) => !(k in en))).toEqual([]);
  });

  it("no message is empty in either language", () => {
    const empty = (d: Record<string, string>) => Object.entries(d).filter(([, v]) => !v.trim()).map(([k]) => k);
    expect(empty(en)).toEqual([]);
    expect(empty(ar)).toEqual([]);
  });

  it("each translation uses the same placeholders as its English message", () => {
    const mismatched = enKeys.filter(
      (k) => k in ar && placeholders(en[k as keyof typeof en]).join() !== placeholders((ar as Record<string, string>)[k]).join(),
    );
    expect(mismatched).toEqual([]);
  });

  it("every plural message has both forms", () => {
    const stems = new Set(enKeys.filter((k) => /_(one|other)$/.test(k)).map((k) => k.replace(/_(one|other)$/, "")));
    for (const stem of stems) {
      expect(enKeys, stem).toContain(`${stem}_one`);
      expect(enKeys, stem).toContain(`${stem}_other`);
    }
  });

  it("Arabic messages are written in Arabic", () => {
    // A value copied across untranslated is the failure this catches. A few
    // messages are legitimately script-neutral (pure placeholders, an email
    // placeholder) or are the switch's own label, which names the OTHER language.
    const neutral = new Set(["order.paymentLine", "cart.total", "checkout.emailPlaceholder", "lang.switchLabel", "lang.switchAria"]);
    const untranslated = arKeys.filter((k) => !neutral.has(k) && !/[؀-ۿ]/.test((ar as Record<string, string>)[k]));
    expect(untranslated).toEqual([]);
  });
});

/** Every `t("…")` / `tn("…")` literal in the storefront must be a real key —
 *  `MessageKey` already makes that a type error, this names the file when a
 *  key is built from a template the compiler cannot see through. */
describe("message keys used by the storefront", () => {
  const roots = ["src/app/_components", "src/app/checkout", "src/app/account", "src/app/order", "src/app/page.tsx"];
  const files: string[] = [];
  const walk = (p: string) => {
    if (statSync(p).isDirectory()) readdirSync(p).forEach((f) => walk(path.join(p, f)));
    else if (/\.tsx?$/.test(p) && !/\.test\.ts$/.test(p)) files.push(p);
  };
  roots.forEach(walk);

  it("are all defined", () => {
    const unknown: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      for (const m of src.matchAll(/\btn?\(\s*"([a-zA-Z0-9_.]+)"/g)) {
        const key = m[1];
        if (!(key in en) && !(`${key}_one` in en)) unknown.push(`${f}: ${key}`);
      }
    }
    expect(unknown).toEqual([]);
  });
});
