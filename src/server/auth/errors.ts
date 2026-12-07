import { DomainError, type Locale } from "@/shared/errors";

export class StaffContactTakenError extends DomainError {
  readonly code = "staff_contact_taken";
  constructor(public readonly contact: string) {
    super(`Email or phone already in use: ${contact}`);
    this.name = "StaffContactTakenError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "البريد الإلكتروني أو رقم الهاتف مستخدم بالفعل"
      : "That email or phone is already in use by another account";
  }
}

/** No valid session cookie — the visitor is signed out. */
export class NotSignedInError extends Error {
  readonly code = "not_signed_in";
  constructor() {
    super("Not signed in");
    this.name = "NotSignedInError";
  }
}

/** Signed in, but missing the platform role the route requires. */
export class ForbiddenError extends Error {
  readonly code = "forbidden";
  constructor(message = "Forbidden: super admin only") {
    super(message);
    this.name = "ForbiddenError";
  }
}

/** Where an admin surface should send someone after `e`, or null to rethrow. */
export const ADMIN_LOGIN_PATH = "/admin/login";
export const ADMIN_NO_ACCESS_PATH = "/admin/no-access";

/**
 * Maps the two *expected* admin auth failures to where the visitor should go.
 * Returns null for everything else — a DB outage, schema drift, a plain bug —
 * so it keeps propagating to an error boundary instead of being reinterpreted
 * as "signed out", which would send a real incident round the login redirect
 * and hide it.
 *
 * The two cases deliberately differ. Someone signed out needs the login form.
 * Someone signed in without the role does not: re-prompting for credentials
 * that are already correct renders a clean form and reads as a password
 * problem, which is precisely how the missing-role failure disguised itself.
 */
export function adminAuthRedirectPath(e: unknown): string | null {
  if (e instanceof NotSignedInError) return ADMIN_LOGIN_PATH;
  if (e instanceof ForbiddenError) return ADMIN_NO_ACCESS_PATH;
  return null;
}

/**
 * Raised when a role cannot be handed out or changed as asked. Operator
 * feedback for the staff screen — and the service's own boundary, because the
 * screen's dropdown is not one.
 */
export class StaffRoleError extends DomainError {
  readonly code = "staff_role";
  constructor(
    readonly reason: "unknown_role" | "role_exceeds_granter" | "owner_only_role" | "owner_role_fixed" | "own_role",
    /** The display name of the role concerned, where there is one. */
    readonly roleName?: string,
  ) {
    super(`Staff role change refused: ${reason}`);
    this.name = "StaffRoleError";
  }
  messageFor(locale: Locale): string {
    const ar = locale === "ar";
    switch (this.reason) {
      case "unknown_role":
        return ar ? "اختر دورًا من القائمة." : "Choose a role from the list.";
      case "role_exceeds_granter":
        return ar
          ? `لا يمكنك منح دور ${this.roleName ?? ""}: يتضمن صلاحيات لا تملكها. اطلب ذلك من مالك الحساب.`
          : `You can't assign the ${this.roleName ?? "requested"} role: it carries permissions you don't hold yourself. Ask the account owner.`;
      case "owner_only_role":
        return ar
          ? `مالك الحساب وحده يمكنه تعيين دور ${this.roleName ?? ""}.`
          : `Only the account owner can assign the ${this.roleName ?? "requested"} role.`;
      case "owner_role_fixed":
        return ar ? "لا يمكن تغيير دور المالك." : "The owner's role can't be changed.";
      case "own_role":
        return ar ? "لا يمكنك تغيير دورك." : "You can't change your own role.";
    }
  }
}
