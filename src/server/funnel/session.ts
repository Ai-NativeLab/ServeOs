/**
 * The funnel session (G14, spec A4): a random uuid in a host-only, HttpOnly
 * first-party cookie that lives 30 minutes past the shopper's last beacon.
 * The order route reads it so `order_placed` joins its session.
 */
export const FUNNEL_SESSION_COOKIE = "serveos_fsid";
export const FUNNEL_SESSION_SECONDS = 30 * 60;

export function sessionCookieOptions(secure: boolean) {
  return { path: "/", maxAge: FUNNEL_SESSION_SECONDS, httpOnly: true, sameSite: "lax" as const, secure };
}
