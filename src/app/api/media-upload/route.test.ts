import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";
import * as auth from "@/server/auth/dashboard-context";

/** Minimal authorised-context stub typed against the real signature (#164 added `tenant`). */
const mockCtx = () =>
  ({
    user: { id: "u1", email: "user@test.com" },
    tenantId: "t1",
    tenant: { id: "t1", status: "active" },
    roleKeys: ["owner"],
  }) as unknown as Awaited<ReturnType<typeof auth.requireDashboardUser>>;

describe("POST /api/media-upload", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("returns 401 when user is unauthenticated", async () => {
    vi.spyOn(auth, "requireDashboardUser").mockRejectedValue(new Error("Unauthorized"));

    const req = new NextRequest("http://localhost:3000/api/media-upload", {
      method: "POST",
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });

  it("returns 501 naming missing config when storage env vars are absent", async () => {
    vi.spyOn(auth, "requireDashboardUser").mockResolvedValue(mockCtx());

    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    const file = new File(["fake-image-content"], "test.png", { type: "image/png" });
    const form = new FormData();
    form.set("type", "product");
    form.set("file", file);

    const req = new NextRequest("http://localhost:3000/api/media-upload", {
      method: "POST",
      body: form,
    });

    const res = await POST(req);
    expect(res.status).toBe(501);

    const body = await res.json();
    expect(body.error).toContain("Image storage is not configured");
    expect(body.error).toContain("SUPABASE_URL");
    expect(body.error).toContain("SUPABASE_SERVICE_ROLE_KEY");
  });

  it("identifies specifically which env var is missing", async () => {
    vi.spyOn(auth, "requireDashboardUser").mockResolvedValue(mockCtx());

    vi.stubEnv("SUPABASE_URL", "https://xyz.supabase.co");
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;

    const file = new File(["fake-image-content"], "test.png", { type: "image/png" });
    const form = new FormData();
    form.set("type", "product");
    form.set("file", file);

    const req = new NextRequest("http://localhost:3000/api/media-upload", {
      method: "POST",
      body: form,
    });

    const res = await POST(req);
    expect(res.status).toBe(501);

    const body = await res.json();
    expect(body.error).toContain("SUPABASE_SERVICE_ROLE_KEY");
    expect(body.error).not.toContain("SUPABASE_URL,");
  });
});

describe("POST /api/media-upload — section images (#238)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("accepts the section type and stores it under the store's own folder", async () => {
    vi.spyOn(auth, "requireDashboardUser").mockResolvedValue(mockCtx());
    vi.stubEnv("SUPABASE_URL", "https://abc.supabase.co");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }));
    const form = new FormData();
    form.set("type", "section");
    form.set("file", new File(["img"], "a.png", { type: "image/png" }));
    const res = await POST(new NextRequest("http://localhost:3000/api/media-upload", { method: "POST", body: form }));
    expect(res.status).toBe(200);
    const { url } = await res.json();
    expect(url).toMatch(/^https:\/\/abc\.supabase\.co\/storage\/v1\/object\/public\/media\/t1\/section\/[0-9a-f-]+\.png$/);
    expect(String(fetchMock.mock.calls[0][0])).toContain("/media/t1/section/");
  });
});
