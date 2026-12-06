import { test, expect } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { deflateSync, crc32 } from "node:zlib";
import { randomFillSync } from "node:crypto";
import { config as loadEnv } from "dotenv";
// Static imports only — see offline-payment.spec.ts.
import { getTenantBySlug } from "@/server/tenancy";
import { upsertOfflineMethod } from "@/server/payments/offline/methods";
import { getOrderByToken } from "@/server/ordering/service";

loadEnv({ path: ".env.local" });

/**
 * R4 — a wallet payment with a screenshot, confirmed by the merchant from the
 * image alone.
 *
 * Receipts are written to object storage, which neither a dev machine nor CI
 * has. So this spec stands a tiny stand-in for the storage API on a loopback
 * port and needs the APP to be pointed at it:
 *
 *   SUPABASE_URL=http://127.0.0.1:54399 SUPABASE_SERVICE_ROLE_KEY=e2e \
 *     npm run dev          # (and the same two variables for `npm run test:e2e`)
 *
 * Without a loopback SUPABASE_URL it skips rather than fail — it must never
 * be pointed at a real storage project.
 */
const STORAGE = process.env.SUPABASE_URL ?? "";
const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d+)\/?$/.exec(STORAGE);

const SLUG = "roma";
const STORE = `http://${SLUG}.serveos.localhost:3000`;
const METHOD_LABEL = "Wallet (e2e receipt)";
const CUSTOMER = `E2E Receipt Payer ${Date.now()}`;
const BUCKET = "payment-proofs";

/**
 * A real, valid RGB PNG of the given size: a gradient with sensor-like grain in
 * the low bits. The grain keeps the PNG large (it cannot be deflated away),
 * the way a camera photo is, while staying an ordinary picture to a JPEG encoder.
 */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body) >>> 0, body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8-bit, truecolour
  const row = 1 + width * 3;
  const raw = randomFillSync(Buffer.alloc(row * height));
  for (let y = 0; y < height; y++) {
    raw[y * row] = 0; // filter byte 0 at the start of each scanline
    for (let x = 0; x < width * 3; x++) {
      const i = y * row + 1 + x;
      raw[i] = 96 + Math.floor((x / (width * 3)) * 96) + Math.floor((y / height) * 32) + (raw[i] & 7);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0)),
  ]);
}

let storage: Server | null = null;
const objects = new Map<string, { type: string; body: Buffer }>();
let tenantId = "";

test.skip(!loopback, "SUPABASE_URL is not a loopback address — see the note at the top of this file");
test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  if (!loopback) return;
  // The three calls the app makes: write an object, sign it, and (the browser) fetch the signed URL.
  storage = createServer((req, res) => {
    const [pathname, query = ""] = (req.url ?? "").split("?");
    const write = new RegExp(`^/storage/v1/object/${BUCKET}/(.+)$`).exec(pathname);
    const sign = new RegExp(`^/storage/v1/object/sign/${BUCKET}/(.+)$`).exec(pathname);
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "POST" && sign) {
        if (!objects.has(sign[1])) return void res.writeHead(404).end("{}");
        return void res.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ signedURL: `/object/sign/${BUCKET}/${sign[1]}?token=e2e-signed` }));
      }
      if (req.method === "GET" && sign) {
        const found = objects.get(sign[1]);
        // Private bucket: no token, no object.
        if (!found || !query.includes("token=e2e-signed")) return void res.writeHead(400).end();
        return void res.writeHead(200, { "content-type": found.type }).end(found.body);
      }
      if (req.method === "POST" && write) {
        objects.set(write[1], { type: String(req.headers["content-type"]), body: Buffer.concat(chunks) });
        return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ Key: `${BUCKET}/${write[1]}` }));
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => storage!.listen(Number(loopback[1]), "127.0.0.1", resolve));

  const tenant = await getTenantBySlug(SLUG);
  if (!tenant) throw new Error(`Tenant "${SLUG}" not found — run \`npm run db:seed\` first.`);
  tenantId = tenant.id;
  await upsertOfflineMethod(tenantId, { type: "mobile_wallet", label: METHOD_LABEL, payToDetail: "01012345678", enabled: true });
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => (storage ? storage.close(() => resolve()) : resolve()));
});

let statusToken = "";

test("the upload endpoint refuses what is not a same-site image", async ({ request }) => {
  const url = `${STORE}/api/payment-proof`;
  const real = { name: "receipt.png", mimeType: "image/png", buffer: png(4, 4) };

  // A script with no Origin, and a page on another site.
  expect((await request.post(url, { multipart: { file: real } })).status()).toBe(403);
  expect((await request.post(url, { multipart: { file: real }, headers: { origin: "https://evil.example" } })).status()).toBe(403);

  // Something that only claims to be an image.
  const fake = await request.post(url, {
    multipart: { file: { name: "not-really.png", mimeType: "image/png", buffer: Buffer.from("<svg onload=alert(1)>") } },
    headers: { origin: STORE },
  });
  expect(fake.status()).toBe(415);
  expect((await fake.json()).code).toBe("unsupported_type");
  expect(objects.size).toBe(0);
});

test("a shopper pays by wallet and attaches a photo of the transfer", async ({ page }) => {
  await page.goto(`${STORE}/`);
  await page.getByRole("button", { name: "Add Garlic Bread to cart" }).click();
  await page.getByRole("button", { name: /View cart/ }).click();
  await page.getByRole("link", { name: /Checkout/ }).click();
  await expect(page.getByRole("heading", { name: /Checkout/ })).toBeVisible();

  await page.getByRole("button", { name: "Pickup" }).click();
  await page.getByPlaceholder("Name").fill(CUSTOMER);
  await page.getByLabel(/Phone/).fill("01000000000");

  await page.locator("#co-payment").selectOption({ label: METHOD_LABEL });
  await page.getByPlaceholder("Transaction reference").fill("WALLET-REF-77");

  // A file the browser cannot decode as an image never leaves the page.
  await page.locator("#co-proof").setInputFiles({ name: "not-really.png", mimeType: "image/png", buffer: Buffer.from("<svg onload=alert(1)>") });
  await expect(page.getByRole("alert").filter({ hasText: "Please upload a JPG, PNG or WebP image." })).toBeVisible();

  // A camera-sized image: 2600×1900, several megabytes as a PNG.
  const photo = png(2600, 1900);
  expect(photo.length).toBeGreaterThan(4.5 * 1024 * 1024); // bigger than the platform would accept as sent
  await page.locator("#co-proof").setInputFiles({ name: "IMG_0042.png", mimeType: "image/png", buffer: photo });
  await expect(page.getByAltText("Payment screenshot preview")).toBeVisible({ timeout: 15000 });
  await page.getByRole("button", { name: /Place order/ }).click();

  await page.waitForURL(/\/order\/.+/, { timeout: 20000 });
  // The order page names the method actually used — not "Cash".
  await expect(page.getByText("Mobile wallet · Awaiting confirmation")).toBeVisible({ timeout: 15000 });
  statusToken = new URL(page.url()).pathname.split("/").pop()!;

  // What reached storage: one object, in this tenant's folder of the PRIVATE
  // bucket, re-encoded by the browser as a JPEG small enough to upload.
  expect(objects.size).toBe(1);
  const [path, object] = [...objects.entries()][0];
  expect(path).toMatch(new RegExp(`^${tenantId}/[0-9a-f-]{36}\\.jpg$`));
  expect(object.type).toBe("image/jpeg");
  expect([...object.body.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  expect(object.body.length).toBeLessThanOrEqual(4 * 1024 * 1024);
  // Re-encoding through a canvas is what drops the original's metadata.
  expect(object.body.includes(Buffer.from("Exif"))).toBe(false);

  // The order holds the storage path — not a URL of any kind.
  const order = await getOrderByToken(tenantId, statusToken);
  expect(order?.paymentProofPath).toBe(path);
  expect(order?.paymentProofUrl).toBeNull();
  expect(order?.paymentStatus).toBe("pending_verification");
});

test("the merchant sees the receipt in the payments queue and confirms from it", async ({ page }) => {
  await page.goto("/login");
  await page.getByPlaceholder("e.g. roma").fill(SLUG);
  await page.locator('input[name="email"]').fill("owner@roma.com");
  await page.locator('input[name="password"]').fill("owner1234");
  await page.locator('form button[type="submit"]').click();
  await expect(page).toHaveURL(/\/dashboard/);

  await page.goto("/dashboard/payments");
  const row = page.locator('[data-slot="card"]').filter({ hasText: CUSTOMER });
  await expect(row).toBeVisible();
  await expect(row).toContainText("WALLET-REF-77");

  // The image itself is on the page, served through a signed URL, and loaded.
  const receipt = row.getByRole("img", { name: /Payment receipt for order #\d+/ });
  await expect(receipt).toBeVisible();
  expect(await receipt.getAttribute("src")).toMatch(/\/storage\/v1\/object\/sign\/payment-proofs\/.+\?token=/);
  await expect.poll(() => receipt.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  // The 2600-pixel photo arrived downscaled to the 2000-pixel limit.
  expect(await receipt.evaluate((img: HTMLImageElement) => Math.max(img.naturalWidth, img.naturalHeight))).toBe(2000);
  // Nowhere on the page is there a public storage URL or the raw path.
  expect(await page.content()).not.toContain("/object/public/");

  await row.getByRole("button", { name: "Confirm" }).click();
  await expect(row).toHaveCount(0);
  await expect.poll(async () => (await getOrderByToken(tenantId, statusToken))?.paymentStatus).toBe("paid");
});
