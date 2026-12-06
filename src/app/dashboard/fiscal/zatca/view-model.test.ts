import { describe, it, expect } from "vitest";
import {
  certificateExpiry, certificateExpiryLabel, deviceStage, failedChecks, fieldErrors, lateReportingWarning,
  DOCUMENT_KIND_LABEL, SUBMISSION_STATUS_CHIP, UNIT_STATUS, formatInstant,
} from "./view-model";
import { zatcaDocumentKindEnum, zatcaEgsStatusEnum, zatcaSubmissionStatusEnum } from "@/server/fiscal/zatca/schema";

const NOW = new Date("2026-12-06T12:00:00Z");
const days = (n: number) => new Date(NOW.getTime() + n * 24 * 60 * 60 * 1000);
const hoursAgo = (n: number) => new Date(NOW.getTime() - n * 60 * 60 * 1000);

describe("certificateExpiry — when the owner is warned about a device certificate", () => {
  it("says nothing for a device that has no certificate yet", () => {
    expect(certificateExpiry(null, NOW)).toEqual({ state: "none" });
    expect(certificateExpiryLabel({ state: "none" })).toBe("—");
  });

  it("is quiet while more than 30 days remain", () => {
    expect(certificateExpiry(days(31), NOW)).toEqual({ state: "valid", daysLeft: 31 });
    expect(certificateExpiry(days(400), NOW).state).toBe("valid");
  });

  it("warns from 30 days out, down to the last day", () => {
    expect(certificateExpiry(days(30), NOW)).toEqual({ state: "expiring", daysLeft: 30 });
    expect(certificateExpiry(days(1), NOW)).toEqual({ state: "expiring", daysLeft: 1 });
    // Less than a day left is still not expired — it is "today".
    expect(certificateExpiry(new Date(NOW.getTime() + 60_000), NOW)).toEqual({ state: "expiring", daysLeft: 0 });
    expect(certificateExpiryLabel({ state: "expiring", daysLeft: 12 })).toBe("Expires in 12 days");
    expect(certificateExpiryLabel({ state: "expiring", daysLeft: 1 })).toBe("Expires in 1 day");
    expect(certificateExpiryLabel({ state: "expiring", daysLeft: 0 })).toBe("Expires today");
  });

  it("says expired once the date has passed, including the instant it passes", () => {
    expect(certificateExpiry(NOW, NOW)).toEqual({ state: "expired", daysAgo: 0 });
    expect(certificateExpiry(days(-3), NOW)).toEqual({ state: "expired", daysAgo: 3 });
    expect(certificateExpiryLabel({ state: "expired", daysAgo: 3 })).toBe("Expired 3 days ago");
    expect(certificateExpiryLabel({ state: "expired", daysAgo: 1 })).toBe("Expired 1 day ago");
    expect(certificateExpiryLabel({ state: "expired", daysAgo: 0 })).toBe("Expired today");
  });
});

describe("lateReportingWarning — the 24-hour reporting banner", () => {
  const none = { count: 0, oldestIssuedAt: null };

  it("is absent when nothing is unreported", () => {
    expect(lateReportingWarning({ rows: [], unreported: none, now: NOW })).toBeNull();
  });

  it("is absent while the oldest unreported document is 20 hours old or younger", () => {
    expect(lateReportingWarning({ rows: [{ lateRisk: false }], unreported: { count: 3, oldestIssuedAt: hoursAgo(20) }, now: NOW })).toBeNull();
    expect(lateReportingWarning({ rows: [], unreported: { count: 1, oldestIssuedAt: hoursAgo(1) }, now: NOW })).toBeNull();
  });

  it("appears once the oldest unreported document is older than 20 hours, with the time left", () => {
    const warning = lateReportingWarning({ rows: [], unreported: { count: 2, oldestIssuedAt: hoursAgo(21) }, now: NOW });
    expect(warning).toMatchObject({ unreportedCount: 2, oldestHours: 21, hoursLeft: 3, pastDeadline: false });
    expect(warning!.message).toMatch(/2 tax documents/);
    expect(warning!.message).toMatch(/21 hours ago/);
    expect(warning!.message).toMatch(/about 3 hours/);
  });

  it("appears when any listed document is at late risk, even if the summary lags behind", () => {
    const warning = lateReportingWarning({ rows: [{ lateRisk: false }, { lateRisk: true }], unreported: none, now: NOW });
    expect(warning).toMatchObject({ pastDeadline: false, oldestHours: null, hoursLeft: null });
    // Never claims a count it was not given.
    expect(warning!.unreportedCount).toBe(1);
  });

  it("says the window has passed once the oldest is over 24 hours old", () => {
    const warning = lateReportingWarning({ rows: [{ lateRisk: true }], unreported: { count: 1, oldestIssuedAt: hoursAgo(30) }, now: NOW });
    expect(warning).toMatchObject({ pastDeadline: true, oldestHours: 30, hoursLeft: 0 });
    expect(warning!.message).toMatch(/1 tax document /);
    expect(warning!.message).toMatch(/past ZATCA's 24-hour/);
  });
});

describe("deviceStage — what the onboarding wizard asks for next", () => {
  it("needs the one-time password only before a compliance certificate exists", () => {
    expect(deviceStage("draft")).toBe("needs-password");
    expect(deviceStage("csr_generated")).toBe("needs-password");
  });

  it("needs no password to run, re-run or finish after that", () => {
    expect(deviceStage("compliance_csid")).toBe("checks-pending");
    expect(deviceStage("compliance_failed")).toBe("checks-failed");
    expect(deviceStage("compliance_passed")).toBe("ready-to-activate");
  });

  it("maps the settled states to themselves", () => {
    expect(deviceStage("active")).toBe("active");
    expect(deviceStage("suspended")).toBe("suspended");
    expect(deviceStage("retired")).toBe("retired");
  });
});

describe("labels cover every stored value", () => {
  it("has a label and a colour for every device status", () => {
    for (const status of zatcaEgsStatusEnum.enumValues) {
      expect(UNIT_STATUS[status].label.length).toBeGreaterThan(0);
      expect(UNIT_STATUS[status].tier).toBeTruthy();
    }
  });

  it("has a label for every document kind and a colour for every submission status", () => {
    for (const kind of zatcaDocumentKindEnum.enumValues) expect(DOCUMENT_KIND_LABEL[kind].length).toBeGreaterThan(0);
    for (const status of zatcaSubmissionStatusEnum.enumValues) expect(SUBMISSION_STATUS_CHIP[status]).toBeTruthy();
    // The two rows an owner opens the screen to find do not read as neutral.
    expect(SUBMISSION_STATUS_CHIP.rejected).toBe("red");
    expect(SUBMISSION_STATUS_CHIP.failed).toBe("amber");
  });
});

describe("fieldErrors — a service's issues, keyed for the form", () => {
  it("puts each message under its field path and a path-less one on the form", () => {
    expect(fieldErrors([
      { path: "vatNumber", message: "must be 15 digits, beginning and ending with 3" },
      { path: "address.buildingNumber", message: "must be exactly 4 digits" },
      { path: "", message: "save the tax registration before adding a device" },
    ])).toEqual({
      fields: {
        vatNumber: "must be 15 digits, beginning and ending with 3",
        "address.buildingNumber": "must be exactly 4 digits",
      },
      form: "save the tax registration before adding a device",
    });
  });

  it("keeps every message when one field has several", () => {
    expect(fieldErrors([{ path: "sellerNameAr", message: "is required" }, { path: "sellerNameAr", message: "must be written in Arabic" }]))
      .toEqual({ fields: { sellerNameAr: "is required; must be written in Arabic" }, form: null });
  });
});

describe("failedChecks — ZATCA's own reasons for a failed compliance check", () => {
  it("lists only the documents ZATCA did not accept, with its messages", () => {
    expect(failedChecks([
      { document: "simplified_invoice", icv: 1, passed: true, httpStatus: 200, messages: [] },
      { document: "simplified_credit_note", icv: 2, passed: false, httpStatus: 400, messages: ["BR-KSA-37: The seller address building number must contain 4 digits."] },
    ])).toEqual([
      { document: "Simplified credit note", messages: ["BR-KSA-37: The seller address building number must contain 4 digits."] },
    ]);
  });

  it("says so when ZATCA gave no reason, rather than showing an empty list", () => {
    expect(failedChecks([{ document: "simplified_debit_note", icv: 3, passed: false, httpStatus: 500, messages: [] }]))
      .toEqual([{ document: "Simplified debit note", messages: ["ZATCA gave no reason (HTTP 500)."] }]);
  });

  it("is empty when there is no report or every check passed", () => {
    expect(failedChecks(null)).toEqual([]);
    expect(failedChecks([{ document: "simplified_invoice", icv: 1, passed: true, httpStatus: 200, messages: [] }])).toEqual([]);
  });
});

describe("formatInstant", () => {
  it("shows a moment in the tenant's time zone, not the server's", () => {
    expect(formatInstant(new Date("2026-12-06T21:30:00.000Z"), "Asia/Riyadh")).toBe("7 Dec 2026, 00:30");
  });
});
