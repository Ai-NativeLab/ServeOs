import { BostaCourier } from "./bosta";
import { FakeCourier } from "./fake";
import { JntCourier, type JntAccountSettings } from "./jnt";
import { FetchTransport } from "./transport";
import { CourierUnavailableError, InvalidCourierCredentialsError } from "./errors";
import type {
  BostaCredentials, CourierCode, CourierCredentials, CourierProvider, CourierTransport, FakeCredentials, JntCredentials, ProviderContext,
} from "./types";

export const COURIER_NAMES: Record<CourierCode, string> = { fake: "Fake courier (testing)", bosta: "Bosta", jnt: "J&T Express" };

/** The fake courier is offered outside production, or in production only when COURIER_FAKE_ENABLED=true. */
export function fakeCourierEnabled(): boolean {
  return process.env.COURIER_FAKE_ENABLED === "true" || process.env.NODE_ENV !== "production";
}

export function availableCouriers(): CourierCode[] {
  return fakeCourierEnabled() ? ["bosta", "jnt", "fake"] : ["bosta", "jnt"];
}

/** Account settings stored beside the encrypted credentials (not secret). */
export type CourierAccountSettings = { jnt?: JntAccountSettings };

/**
 * The provider for one courier account. `transport` defaults to the real one;
 * tests pass a RecordingTransport. The fake ignores it — it talks to nothing.
 */
export function courierFor(
  code: CourierCode,
  credentials: CourierCredentials,
  ctx: ProviderContext,
  settings: CourierAccountSettings = {},
  transport: CourierTransport = new FetchTransport(),
): CourierProvider {
  switch (code) {
    case "fake":
      if (!fakeCourierEnabled()) throw new CourierUnavailableError(COURIER_NAMES.fake);
      return new FakeCourier(credentials as FakeCredentials, ctx);
    case "bosta":
      return new BostaCourier(credentials as BostaCredentials, ctx, transport);
    case "jnt":
      return new JntCourier(credentials as JntCredentials, ctx, transport, settings.jnt ?? null);
  }
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** Validates what the owner typed; returns the credentials and a non-secret hint (last four characters). */
export function normaliseCredentials(code: CourierCode, raw: Record<string, unknown>): { credentials: CourierCredentials; hint: string } {
  const last4 = (s: string) => `••••${s.slice(-4)}`;
  if (code === "fake" || code === "bosta") {
    const apiKey = str(raw.apiKey);
    if (apiKey.length < 4 || apiKey.length > 500) throw new InvalidCourierCredentialsError("the API key is required");
    return { credentials: { apiKey }, hint: last4(apiKey) };
  }
  const c: JntCredentials = { apiAccount: str(raw.apiAccount), privateKey: str(raw.privateKey), customerCode: str(raw.customerCode), password: str(raw.password) };
  for (const [k, v] of Object.entries(c)) {
    if (!v || v.length > 500) throw new InvalidCourierCredentialsError(`${k} is required`);
  }
  if (!/^\d+$/.test(c.apiAccount)) throw new InvalidCourierCredentialsError("apiAccount is a number");
  return { credentials: c, hint: `${c.customerCode} · ${last4(c.apiAccount)}` };
}

/** J&T needs a sender block and a parcel weight; validated from the connect form. */
export function normaliseJntSettings(raw: Record<string, unknown>): JntAccountSettings {
  const sender = {
    name: str(raw.senderName), phone: str(raw.senderPhone),
    address: { governorate: str(raw.senderGovernorate), city: str(raw.senderCity), street: str(raw.senderStreet) },
  };
  if (!sender.name || !sender.phone || !sender.address.governorate || !sender.address.city || !sender.address.street) {
    throw new InvalidCourierCredentialsError("J&T needs the sender's name, phone, governorate, city and street");
  }
  const w = Number(str(raw.defaultWeightKg) || "1");
  if (!Number.isFinite(w) || w < 0.01 || w > 30) throw new InvalidCourierCredentialsError("parcel weight must be 0.01–30 kg");
  return { sender, defaultWeightKg: w };
}
