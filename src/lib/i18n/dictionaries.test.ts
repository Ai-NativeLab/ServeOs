import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { en } from "./en";
import { ar } from "./ar";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

const EN_FORMS = ["one", "other"];
/** Arabic's six CLDR plural categories — `Intl.PluralRules("ar")` can return any of them. */
const AR_FORMS = ["zero", "one", "two", "few", "many", "other"];
const FORM_RE = /_(zero|one|two|few|many|other)$/;
const stemOf = (k: string) => k.replace(FORM_RE, "");

describe("storefront message dictionaries", () => {
  const enKeys = Object.keys(en).sort();
  const arKeys = Object.keys(ar).sort();
  const enSimple = enKeys.filter((k) => !FORM_RE.test(k));
  const arSimple = arKeys.filter((k) => !FORM_RE.test(k));
  const enStems = [...new Set(enKeys.filter((k) => FORM_RE.test(k)).map(stemOf))].sort();
  const arStems = [...new Set(arKeys.filter((k) => FORM_RE.test(k)).map(stemOf))].sort();

  it("every English key has an Arabic translation", () => {
    expect(enSimple.filter((k) => !(k in ar))).toEqual([]);
    expect(enStems.filter((s) => !arStems.includes(s))).toEqual([]);
  });

  it("every Arabic key exists in English", () => {
    expect(arSimple.filter((k) => !(k in en))).toEqual([]);
    expect(arStems.filter((s) => !enStems.includes(s))).toEqual([]);
  });

  it("no message is empty in either language", () => {
    const empty = (d: Record<string, string>) => Object.entries(d).filter(([, v]) => !v.trim()).map(([k]) => k);
    expect(empty(en)).toEqual([]);
    expect(empty(ar)).toEqual([]);
  });

  it("every English plural has exactly its two forms", () => {
    for (const stem of enStems) {
      expect(enKeys.filter((k) => stemOf(k) === stem && FORM_RE.test(k)).sort(), stem)
        .toEqual(EN_FORMS.map((f) => `${stem}_${f}`).sort());
    }
  });

  // Arabic counts differently for 0, 1, 2, 3–10, 11–99 and 100+. A plural with
  // a form missing prints the raw key the first time a count lands on it.
  it("every Arabic plural has all six CLDR forms", () => {
    for (const stem of arStems) {
      expect(arKeys.filter((k) => stemOf(k) === stem && FORM_RE.test(k)).sort(), stem)
        .toEqual(AR_FORMS.map((f) => `${stem}_${f}`).sort());
    }
  });

  it("each translation uses the same placeholders as its English message", () => {
    const mismatched = enSimple.filter(
      (k) => k in ar && placeholders(en[k as keyof typeof en]).join() !== placeholders((ar as Record<string, string>)[k]).join(),
    );
    expect(mismatched).toEqual([]);
  });

  // A plural form may spell its number out ("صنفان" needs no {count}), but it
  // may not ask for a placeholder the English message never receives.
  it("no plural form uses a placeholder its English message does not have", () => {
    const strays: string[] = [];
    for (const stem of enStems) {
      const allowed = new Set(EN_FORMS.flatMap((f) => placeholders((en as Record<string, string>)[`${stem}_${f}`])));
      for (const f of AR_FORMS) {
        for (const p of placeholders((ar as Record<string, string>)[`${stem}_${f}`] ?? "")) {
          if (!allowed.has(p)) strays.push(`${stem}_${f}: {${p}}`);
        }
      }
    }
    expect(strays).toEqual([]);
  });

  it("Arabic messages are written in Arabic", () => {
    // A value copied across untranslated is the failure this catches. A few
    // messages are legitimately script-neutral (pure placeholders, an email
    // placeholder) or are the switch's own label, which names the OTHER language.
    const neutral = new Set([
      "order.paymentLine", "cart.total", "checkout.emailPlaceholder", "lang.switchLabel", "lang.switchAria", "time.approx", "whatsapp.line",
    ]);
    const untranslated = arKeys.filter((k) => !neutral.has(k) && !/[\u0600-\u06FF]/.test((ar as Record<string, string>)[k]));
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
