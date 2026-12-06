import { describe, it, expect, vi, afterEach } from "vitest";
import { uploadPrescriptionImage, RX_MAX_BYTES } from "./storage";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const file = (type: string, size = 10) => new File([new Uint8Array(size) as BlobPart], "rx", { type });

describe("uploadPrescriptionImage refusals carry a code the storefront can translate", () => {
  it("names an unsupported type and an oversize file", async () => {
    expect(await uploadPrescriptionImage("t", "c", file("image/gif"))).toMatchObject({ code: "rx_unsupported_type", status: 400 });
    expect(await uploadPrescriptionImage("t", "c", file("image/png", RX_MAX_BYTES + 1))).toMatchObject({ code: "rx_too_large", status: 400 });
  });

  it("names a storage failure, configured or not", async () => {
    vi.stubEnv("SUPABASE_URL", "");
    expect(await uploadPrescriptionImage("t", "c", file("image/png"))).toMatchObject({ code: "rx_storage_failed" });
    vi.stubEnv("SUPABASE_URL", "https://proj.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "k");
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 500 })));
    expect(await uploadPrescriptionImage("t", "c", file("image/png"))).toMatchObject({ code: "rx_storage_failed", status: 502 });
  });
});
