"use server";

import { revalidatePath } from "next/cache";
import { requireFiscalPermission } from "../../fiscal-permission";
import { actionAudit } from "@/server/audit/action-context";
import {
  addDevice, correctSubmission, makeDefaultDevice, onboardDevice, renewDevice, requeueSubmission, rerunChecks, retireDevice,
  saveRegistration,
} from "./operations";
import type { FormState } from "./view-model";

/**
 * The ZATCA dashboard's server actions. Each is the same three lines around an
 * operation from `./operations`: the permission check FIRST (`fiscal:manage`,
 * owner only), the audit actor from the request, and a revalidation after.
 *
 * The tenant id comes from the session and nowhere else — no action reads one
 * from its form. These actions use the real ZATCA transport; the operations are
 * tested against a fake.
 */
const PATH = "/dashboard/fiscal";

type ToastResult = void | { error: string };
const toast = (state: FormState): ToastResult => (state.ok ? undefined : { error: state.message ?? "That did not work." });
const id = (formData: FormData, name: string) => String(formData.get(name) ?? "");

async function run(operation: (tenantId: string, audit: Awaited<ReturnType<typeof actionAudit>>) => Promise<FormState>): Promise<FormState> {
  const ctx = await requireFiscalPermission();
  const state = await operation(ctx.tenantId, await actionAudit(ctx));
  revalidatePath(PATH);
  return state;
}

export async function saveRegistrationAction(_previous: FormState, formData: FormData): Promise<FormState> {
  return run((tenantId, audit) => saveRegistration(tenantId, formData, audit));
}

export async function addDeviceAction(_previous: FormState, formData: FormData): Promise<FormState> {
  return run((tenantId, audit) => addDevice(tenantId, formData, audit));
}

export async function onboardDeviceAction(_previous: FormState, formData: FormData): Promise<FormState> {
  return run((tenantId, audit) => onboardDevice(tenantId, formData, audit));
}

export async function renewDeviceAction(_previous: FormState, formData: FormData): Promise<FormState> {
  return run((tenantId, audit) => renewDevice(tenantId, formData, audit));
}

export async function rerunChecksAction(formData: FormData): Promise<ToastResult> {
  return toast(await run((tenantId, audit) => rerunChecks(tenantId, id(formData, "unitId"), audit)));
}

export async function retireDeviceAction(formData: FormData): Promise<ToastResult> {
  return toast(await run((tenantId, audit) => retireDevice(tenantId, id(formData, "unitId"), audit)));
}

export async function makeDefaultDeviceAction(formData: FormData): Promise<ToastResult> {
  return toast(await run((tenantId, audit) => makeDefaultDevice(tenantId, id(formData, "unitId"), audit)));
}

export async function requeueSubmissionAction(formData: FormData): Promise<ToastResult> {
  return toast(await run((tenantId, audit) => requeueSubmission(tenantId, id(formData, "submissionId"), audit)));
}

export async function correctSubmissionAction(formData: FormData): Promise<ToastResult> {
  return toast(await run((tenantId, audit) => correctSubmission(tenantId, id(formData, "submissionId"), audit)));
}
