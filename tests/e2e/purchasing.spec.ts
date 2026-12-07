import { test, expect } from "@playwright/test";

// Requires seeded DB: owner@roma.com / owner1234 (slug: roma)

test.describe("Purchasing & Suppliers Dashboard Flow", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/login");
    await page.getByPlaceholder("e.g. roma").fill("roma");
    await page.locator('input[name="email"]').fill("owner@roma.com");
    await page.locator('input[name="password"]').fill("owner1234");
    await page.locator('form button[type="submit"]').click();
    await expect(page).toHaveURL(/\/dashboard/);
  });

  test("owner sees Purchasing and Suppliers in nav", async ({ page }) => {
    const aside = page.locator("aside");
    const purchasingLink = aside.getByRole("link", { name: "Purchasing", exact: true });
    const suppliersLink = aside.getByRole("link", { name: "Suppliers", exact: true });

    await expect(purchasingLink).toBeVisible();
    await expect(suppliersLink).toBeVisible();
  });

  test("can navigate to purchase orders and view list", async ({ page }) => {
    await page.goto("/dashboard/purchase-orders");
    await expect(page.getByRole("heading", { name: "Purchase orders", exact: true })).toBeVisible();

    const draftBtn = page.getByRole("link", { name: "Draft PO", exact: true });
    const reorderBtn = page.getByRole("link", { name: "Reorder rules", exact: true });

    await expect(draftBtn).toBeVisible();
    await expect(reorderBtn).toBeVisible();
  });

  test("can navigate to suppliers and view catalog", async ({ page }) => {
    await page.goto("/dashboard/suppliers");
    await expect(page.getByRole("heading", { name: "Suppliers", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add supplier" })).toBeVisible();
  });

  test("can navigate to reorder rules and trigger check", async ({ page }) => {
    await page.goto("/dashboard/purchase-orders/reorder-rules");
    await expect(page.getByRole("heading", { name: "Reorder rules", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Run check now" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add rule" })).toBeVisible();
  });

  test("can open new PO draft page with line builder", async ({ page }) => {
    await page.goto("/dashboard/purchase-orders/new");
    await expect(page.getByRole("heading", { name: "Draft purchase order", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Add item" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save draft PO" })).toBeVisible();
  });

  test("full purchasing lifecycle: create supplier, draft PO, send, receive with lot cost, invoice variance, and close", async ({ page }) => {
    const timestamp = Date.now();
    const itemName = `Test Mozzarella ${timestamp}`;
    const supplierName = `Fresh Farms ${timestamp}`;

    // 1. Create an inventory item if not already existing
    await page.goto("/dashboard/inventory/items/new");
    await page.locator("#nameEn").fill(itemName);
    await page.locator('select[name="baseUom"]').selectOption("kg");
    await page.locator('button[type="submit"]').click();
    await page.waitForURL(/\/dashboard\/inventory/);

    // 2. Create a supplier with email so PO can be sent
    await page.goto("/dashboard/suppliers");
    await page.getByPlaceholder("Acme Foods").fill(supplierName);
    await page.getByPlaceholder("supplier@acme.example").fill(`supplier.${timestamp}@test.example`);
    await page.getByRole("button", { name: "Add supplier" }).click();
    await expect(page.getByText(supplierName)).toBeVisible();

    // 3. Draft a purchase order: 10 @ 12.00 = 120.00
    await page.goto("/dashboard/purchase-orders/new");
    await page.locator("#supplierId").selectOption({ label: supplierName });
    
    // Fill line item: qty 10, unit cost 12
    const qtyInput = page.getByLabel("Quantity, line 1");
    await qtyInput.fill("10");
    const costInput = page.getByLabel("Unit cost, line 1");
    await costInput.fill("12");

    await expect(page.getByText("120.00 EGP")).toBeVisible();
    await page.getByRole("button", { name: "Save draft PO" }).click();

    // 4. Lands on PO detail page
    await expect(page).toHaveURL(/\/dashboard\/purchase-orders\/[0-9a-f-]+/);
    await expect(page.getByTestId("po-status-badge")).toHaveText("Draft");

    // 5. Send PO to supplier
    await page.getByRole("button", { name: "Send to supplier" }).click();
    await expect(page.getByTestId("po-status-badge")).toHaveText("Sent");

    // 6. Receive stock: 10 units
    await page.getByRole("button", { name: "Receive stock" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.locator('div[role="dialog"] button:has-text("Fill all remaining")').click();
    await page.locator('div[role="dialog"] button:has-text("Post receipt")').click();

    // 7. Verify status moves to Received and Variance Strip shows 120.00 received (not 0.00)
    await expect(page.getByTestId("po-status-badge")).toHaveText("Received");
    await expect(page.getByTestId("variance-received-total")).toHaveText("120.00 EGP");
    await expect(page.getByTestId("variance-ordered-total")).toHaveText("120.00 EGP");
    await expect(page.getByTestId("variance-received-delta")).toHaveText("0.00 EGP");

    // 8. Enter Invoice: 132.00 (expect +12.00 delta)
    await page.getByRole("button", { name: "Enter invoice" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.locator('div[role="dialog"] input[type="number"]').fill("132");
    await page.locator('div[role="dialog"] button:has-text("Record invoice")').click();

    // 9. Verify variance strip renders the +12.00 invoiced variance delta
    await expect(page.getByTestId("variance-invoiced-total")).toHaveText("132.00 EGP");
    await expect(page.getByTestId("variance-invoiced-delta")).toHaveText("+12.00 EGP");

    // 10. Close PO
    await page.getByRole("button", { name: "Close PO" }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await page.locator('div[role="alertdialog"] button:has-text("Close PO")').click();

    // 11. Verify PO is closed
    await expect(page.getByTestId("po-status-badge")).toHaveText("Closed");
  });

  // #160. Every other step in this file sets a field with `fill`, which assigns
  // the value in one go and so never passes through the states a person
  // produces on the way to "2.5" — above all the EMPTY field left by clearing
  // the old value, which the forms used to rewrite to 0 under the cursor (so
  // "2.5" landed as "02.5" and ".5" as "05"). This test clears and types key by
  // key, which is the only way to see whether the field survives that.
  test("decimal quantities and unit costs can be typed key by key", async ({ page }) => {
    const timestamp = Date.now();
    const supplierName = `Decimal Farms ${timestamp}`;

    /** Replaces the field's content the way a person does: clear it, then type. */
    const typeInto = async (input: import("@playwright/test").Locator, text: string) => {
      await input.click();
      await input.press("ControlOrMeta+a");
      await input.press("Backspace");
      // An emptied field stays empty; it must not be rewritten to 0 under the cursor.
      await expect(input).toHaveValue("");
      await input.pressSequentially(text);
    };

    await page.goto("/dashboard/inventory/items/new");
    await page.locator("#nameEn").fill(`Saffron ${timestamp}`);
    await page.locator('select[name="baseUom"]').selectOption("kg");
    await page.locator('button[type="submit"]').click();
    await page.waitForURL(/\/dashboard\/inventory/);

    await page.goto("/dashboard/suppliers");
    await page.getByPlaceholder("Acme Foods").fill(supplierName);
    await page.getByPlaceholder("supplier@acme.example").fill(`decimal.${timestamp}@test.example`);
    await page.getByRole("button", { name: "Add supplier" }).click();
    await expect(page.getByText(supplierName)).toBeVisible();

    await page.goto("/dashboard/purchase-orders/new");
    await page.locator("#supplierId").selectOption({ label: supplierName });
    // By label, not by input type: these are text inputs with a decimal keypad
    // now, because a number input drops Arabic-Indic digits as they are typed.
    const qtyInput = page.getByLabel("Quantity, line 1");
    const costInput = page.getByLabel("Unit cost, line 1");
    await expect(qtyInput).toHaveAttribute("inputmode", "decimal");
    await expect(costInput).toHaveAttribute("inputmode", "decimal");

    // The three values the issue names, plus a leading-dot entry (".5" used to
    // become 5: the "." alone read as empty, was rewritten to 0, and the 5 landed after it).
    for (const value of ["2.5", "0.001", "0.0035", ".5"]) {
      await typeInto(qtyInput, value);
      await expect(qtyInput).toHaveValue(value);
      await typeInto(costInput, value);
      await expect(costInput).toHaveValue(value);
    }

    // Arabic-Indic digits, the Arabic decimal separator and a comma can be
    // typed and stay as typed: ١٠ @ ١٢٫٥ = 125.00, and so does 10 @ 12,5.
    for (const [qty, cost] of [["١٠", "١٢٫٥"], ["10", "12,5"]]) {
      await typeInto(qtyInput, qty);
      await expect(qtyInput).toHaveValue(qty);
      await typeInto(costInput, cost);
      await expect(costInput).toHaveValue(cost);
      await expect(page.getByText("125.00 EGP").first()).toBeVisible();
    }

    // Exponent notation is not a quantity, and neither is one the server would
    // store as 0.000. Both are refused at submit, on the page, with the reason.
    await typeInto(qtyInput, "1e3");
    await page.getByRole("button", { name: "Save draft PO" }).click();
    await expect(page.getByText("Line 1: quantity must be a plain number, like 2.5")).toBeVisible();
    await typeInto(qtyInput, "0.0004");
    await page.getByRole("button", { name: "Save draft PO" }).click();
    await expect(page.getByText("Line 1: quantity must be at least 0.001")).toBeVisible();
    await expect(page).toHaveURL(/\/dashboard\/purchase-orders\/new/);

    // 10 @ 12.5 = 125.00, both typed.
    await typeInto(qtyInput, "10");
    await typeInto(costInput, "12.5");
    await expect(page.getByText("125.00 EGP").first()).toBeVisible();
    await page.getByRole("button", { name: "Save draft PO" }).click();
    await expect(page).toHaveURL(/\/dashboard\/purchase-orders\/[0-9a-f-]+/);
    await page.getByRole("button", { name: "Send to supplier" }).click();
    await expect(page.getByTestId("po-status-badge")).toHaveText("Sent");

    // Receive 6.6 of the 10, typed key by key into the dialog.
    await page.getByRole("button", { name: "Receive stock" }).click();
    const receiveInput = page.getByRole("dialog").getByLabel(/^Quantity received now for /).first();
    // Typed in Arabic-Indic digits first — the field keeps them — then as 6.6.
    await typeInto(receiveInput, "٦٫٦");
    await expect(receiveInput).toHaveValue("٦٫٦");
    await typeInto(receiveInput, "6.6");
    await expect(receiveInput).toHaveValue("6.6");
    await page.locator('div[role="dialog"] button:has-text("Post receipt")').click();
    await expect(page.getByTestId("po-status-badge")).toHaveText("Partially received");

    // 10 - 6.6 is 3.4000000000000004 in floating point; the prefill must say 3.4.
    await page.getByRole("button", { name: "Receive stock" }).click();
    await expect(receiveInput).toHaveValue("3.4");
    await page.locator('div[role="dialog"] button:has-text("Fill all remaining")').click();
    await expect(receiveInput).toHaveValue("3.4");
  });
});
