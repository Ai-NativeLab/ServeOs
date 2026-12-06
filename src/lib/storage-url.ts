/**
 * True when `url` is a public object on THIS deployment's storage (the host in
 * SUPABASE_URL) — i.e. something uploaded through the app, not an arbitrary
 * address typed into a form.
 */
export function isOwnStorageUrl(
  url: string | null | undefined,
  configuredStorageUrl: string | undefined = process.env.SUPABASE_URL,
): boolean {
  const base = configuredStorageUrl?.trim().replace(/\/+$/, "");
  if (!base || !url) return false;
  try {
    const candidate = new URL(url);
    const own = new URL(base);
    return candidate.origin === own.origin && candidate.pathname.startsWith("/storage/v1/object/public/");
  } catch {
    return false;
  }
}
