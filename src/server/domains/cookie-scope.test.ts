import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Spec D3: every cookie is HOST-ONLY. That is what keeps the platform's staff
 * session (set on app./admin.<root>) away from every store host, and what
 * makes a custom domain a separate site that can neither receive nor read it.
 * A `domain` option on any cookie — say `.serveos.tech` to share a session
 * across subdomains — would hand a staff session to every storefront host,
 * so it fails here, by file, before review has to notice.
 */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [p] : [];
  });
}

describe("cookie scope", () => {
  const files = sourceFiles("src");

  it("finds the cookie writers it is guarding (the scan is not vacuous)", () => {
    const writers = files.filter((f) => /cookies(?:\(\)\))?\.set\(/.test(readFileSync(f, "utf8")));
    expect(writers.length).toBeGreaterThanOrEqual(5);
  });

  it("no cookie is ever set with a Domain attribute", () => {
    const offenders: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      const re = /cookies(?:\(\)\))?\.set\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(src))) {
        const call = src.slice(m.index, src.indexOf(");", m.index) + 2);
        if (/\bdomain\s*:/i.test(call)) offenders.push(`${file}: ${call.slice(0, 80)}`);
      }
      if (/set-cookie[^\n]*domain=/i.test(src)) offenders.push(`${file}: raw Set-Cookie with Domain=`);
    }
    expect(offenders).toEqual([]);
  });
});
