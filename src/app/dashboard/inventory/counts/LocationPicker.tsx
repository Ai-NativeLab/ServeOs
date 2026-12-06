import type { CountLocation } from "@/server/inventory/read";

const selectCls = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm";

/**
 * Where to count. Grouped by branch, and each option names its branch as well:
 * every branch's default location is called "Kitchen", and once the picker is
 * closed the group heading is no longer on screen — only the option text is.
 */
export function LocationPicker({ locations }: { locations: CountLocation[] }) {
  const byBranch = new Map<string, { branchName: string; locations: CountLocation[] }>();
  for (const location of locations) {
    const group = byBranch.get(location.branchId) ?? { branchName: location.branchName, locations: [] };
    group.locations.push(location);
    byBranch.set(location.branchId, group);
  }
  return (
    <select id="locationId" name="locationId" className={selectCls} defaultValue={locations[0]?.id}>
      {[...byBranch.entries()].map(([branchId, group]) => (
        <optgroup key={branchId} label={group.branchName}>
          {group.locations.map((l) => (
            <option key={l.id} value={l.id}>{`${group.branchName} — ${l.name} · ${l.kind.replace(/_/g, " ")}`}</option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
