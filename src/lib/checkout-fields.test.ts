import { describe, it, expect } from "vitest";
import {
  resolveCheckoutFields, validateCheckoutAnswers, normalizeFieldConfig, checkoutFieldLabel, taxReceiptEmail, sanitizeCapturedAnswers,
  CHECKOUT_FIELD_LIMITS, type CheckoutFieldRow,
} from "./checkout-fields";

const row = (over: Partial<CheckoutFieldRow> & Pick<CheckoutFieldRow, "key">): CheckoutFieldRow => ({
  labelEn: null, labelAr: null, placeholderEn: null, placeholderAr: null, required: false, active: true, position: 10, ...over,
});

describe("resolveCheckoutFields", () => {
  it("gives a store with no configuration name, phone and notes, in that order", () => {
    const fields = resolveCheckoutFields([], "EG");
    expect(fields.filter((f) => f.active).map((f) => [f.key, f.required])).toEqual([
      ["name", true], ["phone", true], ["notes", false],
    ]);
  });

  it("never lets name or phone be switched off or made optional", () => {
    const fields = resolveCheckoutFields([row({ key: "phone", active: false, required: false }), row({ key: "name", active: false })], "EG");
    const phone = fields.find((f) => f.key === "phone")!;
    const name = fields.find((f) => f.key === "name")!;
    expect([phone.active, phone.required, phone.locked]).toEqual([true, true, true]);
    expect([name.active, name.required]).toEqual([true, true]);
  });

  it("orders active fields by position, the merchant's rows overriding defaults", () => {
    const fields = resolveCheckoutFields([
      row({ key: "phone2", active: true, required: true, position: 0 }),
      row({ key: "notes", position: 5 }),
    ], "EG").filter((f) => f.active);
    expect(fields.map((f) => f.key)).toEqual(["phone2", "name", "phone", "notes"]);
  });

  it("offers the national address to Saudi stores only", () => {
    const eg = resolveCheckoutFields([row({ key: "national_address", active: true })], "EG");
    const sa = resolveCheckoutFields([row({ key: "national_address", active: true })], "SA");
    expect(eg.some((f) => f.key === "national_address")).toBe(false);
    expect(sa.find((f) => f.key === "national_address")?.active).toBe(true);
  });

  it("keeps a custom field off until it has both labels", () => {
    const fields = resolveCheckoutFields([
      row({ key: "custom_1", active: true, labelEn: "Floor" }),
      row({ key: "custom_2", active: true, labelEn: "Gate code", labelAr: "رمز البوابة" }),
    ], "EG");
    expect(fields.find((f) => f.key === "custom_1")?.active).toBe(false);
    expect(fields.find((f) => f.key === "custom_2")?.active).toBe(true);
  });
});

describe("the tax-receipt email (spec §2)", () => {
  const answers = { email: "gift@friend.co" };
  it("never comes from the store's email field unless the merchant designated it the receipt email", () => {
    const relabelled = resolveCheckoutFields([row({ key: "email", active: true, labelEn: "Gift recipient's email", labelAr: "بريد المستلم" })], "EG");
    expect(taxReceiptEmail(relabelled, answers, "me@shopper.co")).toEqual({ source: "fixed", value: "me@shopper.co" });
  });
  it("comes from the store's email field when designated and shown", () => {
    const designated = resolveCheckoutFields([row({ key: "email", active: true, receiptEmail: true })], "EG");
    expect(taxReceiptEmail(designated, answers, "ignored@x.co")).toEqual({ source: "registry", value: "gift@friend.co" });
    const hidden = resolveCheckoutFields([row({ key: "email", active: false, receiptEmail: true })], "EG");
    expect(taxReceiptEmail(hidden, answers, "me@shopper.co")).toEqual({ source: "fixed", value: "me@shopper.co" });
  });
  it("can only be designated on the email field", () => {
    expect(() => normalizeFieldConfig({ key: "custom_1", active: true, labelEn: "A", labelAr: "ب", receiptEmail: true }, "EG")).toThrow(/email field/);
    expect(normalizeFieldConfig({ key: "email", active: true, receiptEmail: true }, "EG").receiptEmail).toBe(true);
    expect(normalizeFieldConfig({ key: "email", active: true }, "EG").receiptEmail).toBe(false);
  });
});

describe("checkoutFieldLabel", () => {
  it("uses the merchant's label, else the built-in one, in the shopper's language", () => {
    const [f] = resolveCheckoutFields([row({ key: "phone2", labelEn: "Other number", labelAr: null })], "EG").filter((x) => x.key === "phone2");
    expect(checkoutFieldLabel(f, "en")).toBe("Other number");
    expect(checkoutFieldLabel(f, "ar")).toMatch(/[؀-ۿ]/);
  });
});

describe("normalizeFieldConfig", () => {
  it("refuses switching phone or name off, and over-long labels", () => {
    expect(() => normalizeFieldConfig({ key: "phone", active: false, required: true }, "EG")).toThrow(/always/);
    expect(() => normalizeFieldConfig({ key: "name", required: false }, "EG")).toThrow(/always/);
    expect(() => normalizeFieldConfig({ key: "notes", labelEn: "x".repeat(61) }, "EG")).toThrow(/60/);
  });
  it("refuses an unknown key, and the national address outside Saudi Arabia", () => {
    expect(() => normalizeFieldConfig({ key: "favourite_colour" }, "EG")).toThrow(/field/);
    expect(() => normalizeFieldConfig({ key: "national_address", active: true }, "EG")).toThrow(/Saudi/);
  });
  it("refuses activating a custom field without both labels", () => {
    expect(() => normalizeFieldConfig({ key: "custom_1", active: true, labelEn: "Floor" }, "EG")).toThrow(/Arabic/);
    expect(normalizeFieldConfig({ key: "custom_1", active: true, labelEn: " Floor ", labelAr: "الدور" }, "EG").labelEn).toBe("Floor");
  });
  it("stores blank labels as null so the built-in label is used", () => {
    expect(normalizeFieldConfig({ key: "notes", labelEn: "  ", labelAr: "" }, "EG")).toMatchObject({ labelEn: null, labelAr: null });
  });
});

describe("validateCheckoutAnswers", () => {
  const fields = resolveCheckoutFields([
    row({ key: "phone2", active: true, required: true, position: 3 }),
    row({ key: "email", active: true, position: 4 }),
    row({ key: "custom_1", active: true, labelEn: "Floor", labelAr: "الدور", position: 5 }),
  ], "EG");
  const base = { name: "Mona", phone: "01012345678", phone2: "01112345678" };

  it("accepts a complete form and returns the answers to store with their labels", () => {
    const r = validateCheckoutAnswers(fields, { ...base, email: " a@b.co ", custom_1: "3rd" }, "EG");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.answers).toEqual([
      { key: "phone2", labelEn: "Second phone", labelAr: expect.any(String), value: "01112345678" },
      { key: "email", labelEn: "Email", labelAr: expect.any(String), value: "a@b.co" },
      { key: "custom_1", labelEn: "Floor", labelAr: "الدور", value: "3rd" },
    ]);
  });

  it("refuses a missing required field, naming it", () => {
    expect(validateCheckoutAnswers(fields, { name: "Mona", phone: "01012345678" }, "EG"))
      .toEqual({ ok: false, key: "phone2", reason: "required" });
    expect(validateCheckoutAnswers(fields, { ...base, name: "  " }, "EG"))
      .toEqual({ ok: false, key: "name", reason: "required" });
  });

  it("refuses a malformed second phone, email or over-long answer", () => {
    expect(validateCheckoutAnswers(fields, { ...base, phone2: "123" }, "EG")).toMatchObject({ ok: false, key: "phone2", reason: "invalid" });
    expect(validateCheckoutAnswers(fields, { ...base, email: "nope" }, "EG")).toMatchObject({ ok: false, key: "email", reason: "invalid" });
    expect(validateCheckoutAnswers(fields, { ...base, custom_1: "x".repeat(CHECKOUT_FIELD_LIMITS.text + 1) }, "EG"))
      .toMatchObject({ ok: false, key: "custom_1", reason: "too_long" });
    expect(validateCheckoutAnswers(fields, { ...base, name: "x".repeat(CHECKOUT_FIELD_LIMITS.name + 1) }, "EG"))
      .toMatchObject({ ok: false, key: "name", reason: "too_long" });
  });

  it("drops answers to fields that are switched off and ignores non-string values", () => {
    const r = validateCheckoutAnswers(fields, { ...base, custom_2: "sneaky", email: 42 }, "EG");
    expect(r.ok && r.answers.map((a) => a.key)).toEqual(["phone2"]);
  });

  it("stores the second phone normalised the way the main phone is (spaces, dashes, Arabic digits)", () => {
    const r = validateCheckoutAnswers(fields, { ...base, phone2: "٠١١ ١٢٣٤-٥٦٧٨" }, "EG");
    expect(r.ok && r.answers.find((a) => a.key === "phone2")?.value).toBe("01112345678");
    expect(r.ok && r.values.phone2).toBe("01112345678");
  });

  it("checks the Saudi national address shape and stores it upper-cased", () => {
    const sa = resolveCheckoutFields([row({ key: "national_address", active: true })], "SA");
    const ok = validateCheckoutAnswers(sa, { name: "A", phone: "0512345678", national_address: "rrrd 2929" }, "SA");
    expect(ok.ok && ok.answers[0].value).toBe("RRRD2929");
    expect(validateCheckoutAnswers(sa, { name: "A", phone: "0512345678", national_address: "12" }, "SA"))
      .toMatchObject({ ok: false, key: "national_address", reason: "invalid" });
  });
});

describe("sanitizeCapturedAnswers (missed orders)", () => {
  const fields = resolveCheckoutFields([
    row({ key: "phone2", active: true, labelEn: "Other number", labelAr: "رقم آخر", position: 3 }),
    row({ key: "custom_1", active: true, labelEn: "Floor", labelAr: "الدور", position: 4 }),
    row({ key: "notes", active: false }),
  ], "EG");

  it("keeps only answers to fields switched on now, once each, valid and within length, with today's labels", () => {
    const out = sanitizeCapturedAnswers(fields, {
      answers: [
        { key: "phone2", labelEn: "Shopper-sent label", labelAr: "x", value: "011 1234 5678" },
        { key: "phone2", labelEn: "dup", labelAr: "dup", value: "01212345678" },
        { key: "custom_1", labelEn: "Floor", labelAr: "الدور", value: "x".repeat(CHECKOUT_FIELD_LIMITS.text + 1) },
        { key: "email", labelEn: "Email", labelAr: "e", value: "a@b.co" },
        { key: "name", labelEn: "Name", labelAr: "n", value: "Smuggled" },
      ],
      notes: "ring twice",
    }, "EG");
    expect(out).toEqual({ answers: [{ key: "phone2", labelEn: "Other number", labelAr: "رقم آخر", value: "01112345678" }], notes: null });
  });

  it("keeps the notes only while the notes field is on, and within its length", () => {
    const on = resolveCheckoutFields([], "EG");
    expect(sanitizeCapturedAnswers(on, { answers: [], notes: " ring twice " }, "EG").notes).toBe("ring twice");
    expect(sanitizeCapturedAnswers(on, { answers: [], notes: "x".repeat(CHECKOUT_FIELD_LIMITS.notes + 1) }, "EG").notes).toBeNull();
  });
});
