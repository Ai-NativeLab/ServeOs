import type { AuditActorInput } from "@/server/audit/service";
import {
  ZatcaInputError, createEgsUnit, onboardEgsUnit, renewEgsUnit, retireEgsUnit, runComplianceChecks, saveZatcaRegistration,
  setDefaultEgsUnit,
  type OnboardingDeps, type OnboardingResult, type ZatcaRegistrationInput,
} from "@/server/fiscal/zatca/zatca-onboarding";
import { enqueueCorrectedZatcaDocument, requeueZatcaSubmission } from "@/server/fiscal/zatca/zatca-enqueue";
import { fieldErrors, type FormState } from "./view-model";

export type { FormState } from "./view-model";

/**
 * What each ZATCA dashboard action DOES, without the Next.js wrapper: form in,
 * form state out. `./actions` adds the permission check, the audit actor and
 * the revalidation; this file is what the tests drive, with a fake ZATCA.
 *
 * THE ONE-TIME PASSWORD is read from the form, handed to the service, and
 * nothing else: it is never part of a returned state, a message or a log line.
 */
const text = (form: FormData, name: string): string => String(form.get(name) ?? "").trim();
const done = (message: string): FormState => ({ ok: true, message, fields: {} });
const refused = (message: string): FormState => ({ ok: false, message, fields: {} });

/** The service names address parts `address.street`; the form field is `street`. */
const formField = (path: string) => path.replace(/^address\./, "");

async function guarded(run: () => Promise<FormState>): Promise<FormState> {
  try {
    return await run();
  } catch (err) {
    if (!(err instanceof ZatcaInputError)) throw err;
    const errors = fieldErrors(err.issues.map((issue) => ({ ...issue, path: formField(issue.path) })));
    return { ok: false, message: errors.form ?? "Check the highlighted fields.", fields: errors.fields };
  }
}

const fromOnboarding = (result: OnboardingResult, success: string): FormState =>
  result.ok ? done(success) : refused(result.message);

export function saveRegistration(tenantId: string, form: FormData, audit: AuditActorInput): Promise<FormState> {
  return guarded(async () => {
    const input: ZatcaRegistrationInput = {
      vatNumber: text(form, "vatNumber"),
      sellerNameAr: text(form, "sellerNameAr"),
      sellerNameEn: text(form, "sellerNameEn") || undefined,
      sellerIdScheme: (text(form, "sellerIdScheme") || "CRN") as ZatcaRegistrationInput["sellerIdScheme"],
      sellerId: text(form, "sellerId"),
      address: {
        street: text(form, "street"),
        additionalStreet: text(form, "additionalStreet") || undefined,
        buildingNumber: text(form, "buildingNumber"),
        district: text(form, "district"),
        city: text(form, "city"),
        postalCode: text(form, "postalCode"),
      },
      environment: (text(form, "environment") || "sandbox") as ZatcaRegistrationInput["environment"],
      deliveryFeeVat: (text(form, "deliveryFeeVat") || "standard_inclusive") as ZatcaRegistrationInput["deliveryFeeVat"],
    };
    await saveZatcaRegistration(tenantId, input, audit);
    return done("Tax registration saved");
  });
}

export function addDevice(tenantId: string, form: FormData, audit: AuditActorInput): Promise<FormState> {
  return guarded(async () => {
    await createEgsUnit(tenantId, { name: text(form, "name"), location: text(form, "location"), industry: text(form, "industry") }, audit);
    return done("Device added — connect it to ZATCA next");
  });
}

export function onboardDevice(
  tenantId: string, form: FormData, audit: AuditActorInput, deps: OnboardingDeps = {},
): Promise<FormState> {
  return guarded(async () => {
    const otp = text(form, "otp");
    return fromOnboarding(
      await onboardEgsUnit(tenantId, text(form, "unitId"), otp ? { otp } : {}, deps, audit),
      "Device connected to ZATCA — tax invoices are now issued from it",
    );
  });
}

export function rerunChecks(
  tenantId: string, unitId: string, audit: AuditActorInput, deps: OnboardingDeps = {},
): Promise<FormState> {
  return guarded(async () => {
    const checks = await runComplianceChecks(tenantId, unitId, deps, audit);
    if (!checks.ok) return refused(checks.message);
    // Checks passed: finish the job rather than leave the owner one click short.
    return fromOnboarding(await onboardEgsUnit(tenantId, unitId, {}, deps, audit), "Compliance checks passed — device connected to ZATCA");
  });
}

export function renewDevice(
  tenantId: string, form: FormData, audit: AuditActorInput, deps: OnboardingDeps = {},
): Promise<FormState> {
  return guarded(async () => fromOnboarding(
    await renewEgsUnit(tenantId, text(form, "unitId"), { otp: text(form, "otp") }, deps, audit),
    "Certificate renewed",
  ));
}

export function retireDevice(tenantId: string, unitId: string, audit: AuditActorInput): Promise<FormState> {
  return guarded(async () => {
    await retireEgsUnit(tenantId, unitId, audit);
    return done("Device retired. Revoke its certificate in the Fatoora portal only after every invoice it issued shows as reported.");
  });
}

export function makeDefaultDevice(tenantId: string, unitId: string, audit: AuditActorInput): Promise<FormState> {
  return guarded(async () => {
    await setDefaultEgsUnit(tenantId, unitId, audit);
    return done("Default device changed");
  });
}

export async function requeueSubmission(tenantId: string, submissionId: string, audit: AuditActorInput): Promise<FormState> {
  return (await requeueZatcaSubmission({ tenantId }, submissionId, audit))
    ? done("Queued — it will be tried again on the next pass")
    : refused("This document is not waiting or failed, so there is nothing to retry.");
}

export async function correctSubmission(tenantId: string, submissionId: string, audit: AuditActorInput): Promise<FormState> {
  try {
    return (await enqueueCorrectedZatcaDocument({ tenantId }, submissionId, audit))
      ? done("Corrected document queued — it gets a new number and counter")
      : refused("A replacement for this document is already in progress.");
  } catch {
    // The service refuses anything that is not a rejected document.
    return refused("Only a document ZATCA rejected can be replaced by a corrected one.");
  }
}
