import type { ImportDefaultAreasResult } from "./service";

const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The dashboard toast after an area import: what was created, attached and left alone. */
export function describeAreaImport(r: ImportDefaultAreasResult): string {
  const parts = [`Imported ${n(r.areasCreated, "area", "areas")} from ${n(r.governorates, "governorate", "governorates")}.`];
  if (r.areasMatched.length > 0) {
    parts.push(`Moved ${n(r.areasMatched.length, "existing area", "existing areas")} into their governorate (fee and minimum kept): ${r.areasMatched.map((m) => m.nameEn.trim()).join(", ")}.`);
  }
  if (r.areasSkipped > 0) parts.push(`${r.areasSkipped} already there were left as they are.`);
  return parts.join(" ");
}
