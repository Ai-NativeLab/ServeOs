import { describe, it, expect, vi, beforeEach } from "vitest";
import { UnauthorizedError } from "@/server/rbac/authorize";

/**
 * The wrapper only: that nothing happens without `fiscal:manage`, that the
 * tenant comes from the session, and that the page is revalidated. What each
 * operation does is covered in `operations.test.ts`.
 */
const permission = vi.hoisted(() => ({ requireFiscalPermission: vi.fn() }));
const operations = vi.hoisted(() => ({
  saveRegistration: vi.fn(), addDevice: vi.fn(), onboardDevice: vi.fn(), renewDevice: vi.fn(), rerunChecks: vi.fn(),
  retireDevice: vi.fn(), requeueSubmission: vi.fn(), correctSubmission: vi.fn(), makeDefaultDevice: vi.fn(),
}));
const cache = vi.hoisted(() => ({ revalidatePath: vi.fn() }));

vi.mock("../../fiscal-permission", () => permission);
vi.mock("./operations", () => operations);
vi.mock("next/cache", () => cache);
vi.mock("@/server/audit/action-context", () => ({ actionAudit: vi.fn(async () => ({ actorUserId: "owner-1" })) }));

import {
  addDeviceAction, correctSubmissionAction, makeDefaultDeviceAction, onboardDeviceAction, renewDeviceAction, requeueSubmissionAction,
  rerunChecksAction, retireDeviceAction, saveRegistrationAction,
} from "./actions";
import { IDLE } from "./view-model";

const form = (values: Record<string, string> = {}) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(values)) data.set(name, value);
  return data;
};

beforeEach(() => {
  vi.clearAllMocks();
  permission.requireFiscalPermission.mockResolvedValue({ tenantId: "tenant-from-session" });
  for (const operation of Object.values(operations)) operation.mockResolvedValue({ ok: true, message: "done", fields: {} });
});

describe("ZATCA dashboard actions", () => {
  it.each([
    ["saveRegistrationAction", () => saveRegistrationAction(IDLE, form())],
    ["addDeviceAction", () => addDeviceAction(IDLE, form())],
    ["onboardDeviceAction", () => onboardDeviceAction(IDLE, form({ otp: "123345" }))],
    ["renewDeviceAction", () => renewDeviceAction(IDLE, form({ otp: "123345" }))],
    ["rerunChecksAction", () => rerunChecksAction(form())],
    ["retireDeviceAction", () => retireDeviceAction(form())],
    ["makeDefaultDeviceAction", () => makeDefaultDeviceAction(form())],
    ["requeueSubmissionAction", () => requeueSubmissionAction(form())],
    ["correctSubmissionAction", () => correctSubmissionAction(form())],
  ])("%s does nothing without fiscal:manage", async (_name, call) => {
    permission.requireFiscalPermission.mockRejectedValue(new UnauthorizedError("fiscal:manage"));
    await expect(call()).rejects.toBeInstanceOf(UnauthorizedError);
    for (const operation of Object.values(operations)) expect(operation).not.toHaveBeenCalled();
    expect(cache.revalidatePath).not.toHaveBeenCalled();
  });

  it("acts on the session's tenant, never one named by the form, and revalidates the page", async () => {
    await onboardDeviceAction(IDLE, form({ tenantId: "someone-else", unitId: "u-1", otp: "123345" }));
    expect(operations.onboardDevice.mock.calls[0][0]).toBe("tenant-from-session");
    expect(cache.revalidatePath).toHaveBeenCalledWith("/dashboard/fiscal");
  });

  it("returns the operation's state to a stateful form and a toast error to a button", async () => {
    operations.saveRegistration.mockResolvedValue({ ok: false, message: "Check the highlighted fields.", fields: { vatNumber: "bad" } });
    expect(await saveRegistrationAction(IDLE, form())).toEqual({ ok: false, message: "Check the highlighted fields.", fields: { vatNumber: "bad" } });
    operations.requeueSubmission.mockResolvedValue({ ok: false, message: "nothing to retry", fields: {} });
    expect(await requeueSubmissionAction(form({ submissionId: "s-1" }))).toEqual({ error: "nothing to retry" });
    expect(operations.requeueSubmission).toHaveBeenCalledWith("tenant-from-session", "s-1", expect.anything());
    expect(await retireDeviceAction(form({ unitId: "u-1" }))).toBeUndefined();
  });
});
