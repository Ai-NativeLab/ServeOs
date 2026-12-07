/**
 * How a shipping area is compared: case- and space-insensitive, so "Cairo" and
 * " cairo " are one place. Pure, and in its own file so ordering can use it
 * without importing the zone service (which imports ordering's `money`).
 */
export function areaKey(area: string): string {
  return area.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}
