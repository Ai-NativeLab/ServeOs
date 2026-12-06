/**
 * The limits on a shopper's payment receipt, shared by the browser (which
 * shrinks the image to fit) and the server (which enforces them).
 *
 * 4 MB, not the 5 MB first advertised: the hosting platform refuses any
 * request body over 4.5 MB before it reaches the route, so a 5 MB limit could
 * never be reached — an upload between the two died with a bare platform
 * error. 4 MB leaves room for the multipart framing around the file.
 */
export const PROOF_MAX_BYTES = 4 * 1024 * 1024;

export const PROOF_CONTENT_TYPES = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" } as const;
export type ProofContentType = keyof typeof PROOF_CONTENT_TYPES;

/** Receipts one client address may upload to one store per hour. */
export const PROOF_IP_HOURLY_LIMIT = 6;
/** Receipts one store accepts per hour from everyone together. */
export const PROOF_TENANT_HOURLY_LIMIT = 120;
/** How long an uploaded receipt may wait to be attached to an order. */
export const PROOF_UNATTACHED_TTL_MS = 24 * 60 * 60 * 1000;
