import { describe, it, expect } from "vitest";
import { vapidConfig, vapidPublicKey, activePushProvider, usePushProvider } from "./config";
import { FakePushProvider } from "./provider";

const env = (e: Record<string, string>) => e as unknown as NodeJS.ProcessEnv;

describe("push configuration", () => {
  it("is off when either VAPID key is missing", () => {
    expect(vapidConfig(env({}))).toBeNull();
    expect(vapidConfig(env({ VAPID_PUBLIC_KEY: "pub", VAPID_SUBJECT: "mailto:a@b.c" }))).toBeNull();
    expect(vapidConfig(env({ VAPID_PRIVATE_KEY: "priv", VAPID_SUBJECT: "mailto:a@b.c" }))).toBeNull();
    expect(vapidPublicKey(env({ VAPID_PRIVATE_KEY: "priv" }))).toBeNull();
  });

  it("reads the key pair and subject, falling back to the root domain for the subject", () => {
    expect(vapidConfig(env({ VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv", VAPID_SUBJECT: "mailto:ops@x.com" })))
      .toEqual({ publicKey: "pub", privateKey: "priv", subject: "mailto:ops@x.com" });
    expect(vapidConfig(env({ VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv", ROOT_DOMAIN: "serveos.tech" }))?.subject)
      .toBe("https://serveos.tech");
    expect(vapidConfig(env({ VAPID_PUBLIC_KEY: "pub", VAPID_PRIVATE_KEY: "priv" }))).toBeNull();
  });

  it("has no provider in the test environment, and honours an override until it is released", () => {
    expect(activePushProvider()).toBeNull();
    const fake = new FakePushProvider();
    const release = usePushProvider(fake);
    expect(activePushProvider()).toBe(fake);
    release();
    expect(activePushProvider()).toBeNull();
  });
});
