import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import { createBranch } from "@/server/branches/service";
import { listCountLocations } from "@/server/inventory/read";
import { seedInventoryTenant, seedLocation } from "@/server/inventory/test-helpers";
import { LocationPicker } from "./LocationPicker";

const visible = (html: string) => html.replace(/<!-- -->/g, "");

describe("stock count location picker", () => {
  it("lists a tenant's countable locations with the branch each belongs to, branch by branch", async () => {
    const { tenantId, branchId } = await seedInventoryTenant();
    const second = await createBranch(tenantId, { name: "Airport" });
    // Every branch's default is called "Kitchen": the name alone cannot tell them apart.
    const mainKitchen = await seedLocation(tenantId, branchId, "kitchen");
    const airportKitchen = await seedLocation(tenantId, second.id, "kitchen");
    const airportShelf = await seedLocation(tenantId, second.id, "retail");
    const other = await seedInventoryTenant();
    await seedLocation(other.tenantId, other.branchId, "kitchen");

    expect(await listCountLocations(tenantId)).toEqual([
      { id: airportShelf, name: "Front Shelf", kind: "retail", branchId: second.id, branchName: "Airport" },
      { id: airportKitchen, name: "Kitchen", kind: "kitchen", branchId: second.id, branchName: "Airport" },
      { id: mainKitchen, name: "Kitchen", kind: "kitchen", branchId, branchName: "Main" },
    ]);
  });

  it("groups the options by branch and names the branch in each option, so the closed picker still says which Kitchen", () => {
    const html = visible(renderToString(React.createElement(LocationPicker, {
      locations: [
        { id: "a1", name: "Front Shelf", kind: "retail", branchId: "a", branchName: "Airport" },
        { id: "a2", name: "Kitchen", kind: "kitchen", branchId: "a", branchName: "Airport" },
        { id: "m1", name: "Kitchen", kind: "back_of_house", branchId: "m", branchName: "Main" },
      ],
    })));

    expect(html.match(/<optgroup label="[^"]+"/g)).toEqual(['<optgroup label="Airport"', '<optgroup label="Main"']);
    expect(html).toContain('<option value="a2">Airport — Kitchen · kitchen</option>');
    expect(html).toContain('<option value="m1">Main — Kitchen · back of house</option>');
    expect(html).toMatch(/<select[^>]*name="locationId"/);
  });
});
