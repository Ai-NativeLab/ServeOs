"use server";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { invalidateSession } from "@/server/auth";
import { validateSession } from "@/server/auth/session";
import { SESSION_COOKIE } from "@/server/auth/current-user";
import { recordAuthEvent } from "@/server/audit/auth-events";
import { headersFingerprint } from "@/server/audit/fingerprint";
import { removePushSubscriptionsForSession } from "@/server/order-alerts";

export async function signOutAction() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    // Resolve the actor before invalidating so auth.logout names the user.
    const session = await validateSession(token);
    if (session?.user.tenantId) {
      const fingerprint = headersFingerprint(await headers());
      // Push stops with the session: remove the subscription this session
      // registered on this device, BEFORE the session goes. Left behind, the
      // tenant's new orders would keep arriving on a browser whoever signs in
      // next — possibly another tenant's staff — now uses. Server-side and
      // keyed on the session, so it needs nothing from the browser.
      await removePushSubscriptionsForSession(session.user.tenantId, token, {
        actorUserId: session.user.id, actorType: "user", fingerprint,
      });
      await recordAuthEvent(session.user.tenantId, "auth.logout", { actorUserId: session.user.id, fingerprint });
    }
    await invalidateSession(token);
  }
  jar.delete(SESSION_COOKIE);
  redirect("/login");
}
