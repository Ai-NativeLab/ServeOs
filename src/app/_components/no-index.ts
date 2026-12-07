import type { Metadata } from "next";

/** G2: pages that must never be indexed, even when linked from elsewhere
 *  (robots.txt alone does not keep a linked URL out of the index). */
export const NO_INDEX: Metadata = { robots: { index: false, follow: false } };
