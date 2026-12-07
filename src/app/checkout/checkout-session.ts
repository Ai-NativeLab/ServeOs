/**
 * The checkout page's side of the checkout token (G6, #236 review fix). The
 * token lives two hours and is bound to this browser's checkout cookie; while
 * the page stays open it is renewed silently, keeping the session. `restart`
 * asks for a new session instead — what a page reload would do — after the
 * server said this one is used up or gone.
 */
export const CHECKOUT_TOKEN_RENEW_EVERY_MS = 25 * 60 * 1000;

export async function renewCheckoutToken(slug: string, token: string | null, restart = false): Promise<string | null> {
  try {
    const res = await fetch("/api/checkout-session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug, checkoutToken: token ?? undefined, restart: restart || undefined }),
    });
    if (!res.ok) return null;
    const data: unknown = await res.json();
    const next = (data as { checkoutToken?: unknown }).checkoutToken;
    return typeof next === "string" ? next : null;
  } catch {
    return null;
  }
}
