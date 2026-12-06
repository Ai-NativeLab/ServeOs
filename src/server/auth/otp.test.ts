import { describe, it, expect } from "vitest";
import { FakeEmailProvider } from "@/server/email";
import { FakeWhatsAppProvider } from "@/server/whatsapp/fake-provider";
import type { WhatsappAccount } from "@/server/whatsapp/schema";
import {
  generateOtpCode, hashOtpCode, verifyOtpCode, configuredOtpChannel,
  EmailOtpProvider, WhatsAppOtpProvider, OTP_TTL_MS, type OtpMessage,
} from "./otp";

const message = (over: Partial<OtpMessage> = {}): OtpMessage => ({
  to: "ahmed@x.com", code: "042917", locale: "en", storeName: "Roma Pizza", ttlMs: OTP_TTL_MS, idempotencyKey: "otp-1", ...over,
});

describe("one-time codes", () => {
  it("are always six digits, leading zeros included", () => {
    for (let i = 0; i < 500; i++) expect(generateOtpCode()).toMatch(/^\d{6}$/);
  });

  it("verify against their hash, and only the right code does", async () => {
    const hash = await hashOtpCode("042917");
    expect(await verifyOtpCode("042917", hash)).toBe(true);
    expect(await verifyOtpCode("042918", hash)).toBe(false);
    expect(await verifyOtpCode("", hash)).toBe(false);
  });

  it("are stored salted, so the hash neither contains the code nor repeats for the same code", async () => {
    const [a, b] = await Promise.all([hashOtpCode("042917"), hashOtpCode("042917")]);
    expect(a).not.toContain("042917");
    expect(a).not.toBe(b);
  });
});

describe("EmailOtpProvider", () => {
  it("emails the code to the address, in the customer's language", async () => {
    const mail = new FakeEmailProvider();
    const provider = new EmailOtpProvider(mail);
    expect(provider.channel).toBe("email");

    await provider.send(message());
    expect(mail.sent[0].to).toBe("ahmed@x.com");
    expect(mail.sent[0].subject).toBe("Your Roma Pizza verification code");
    expect(mail.sent[0].html).toContain("042917");
    expect(mail.sent[0].html).toContain("10 minutes");
    expect(mail.sent[0].idempotencyKey).toBe("otp-1");

    await provider.send(message({ locale: "ar", idempotencyKey: "otp-2" }));
    expect(mail.sent[1].subject).toBe("رمز التحقق الخاص بك في Roma Pizza");
    expect(mail.sent[1].html).toContain('dir="rtl"');
    expect(mail.sent[1].html).toContain("042917");
  });
});

describe("WhatsAppOtpProvider", () => {
  const sender = { id: "acc-1", tenantId: "t-1", phoneNumberId: "pn-1", status: "active" } as WhatsappAccount;

  it("sends the code as a text through the WhatsApp provider, from the given sender", async () => {
    const whatsapp = new FakeWhatsAppProvider();
    const provider = new WhatsAppOtpProvider(whatsapp, sender);
    expect(provider.channel).toBe("whatsapp");

    await provider.send(message({ to: "201012345678" }));
    expect(whatsapp.sent).toEqual([{
      waId: "201012345678",
      msg: { kind: "text", body: "Roma Pizza: your verification code is 042917. It expires in 10 minutes. Never share it with anyone." },
    }]);
  });

  it("writes the message in Arabic for an Arabic reader", async () => {
    const whatsapp = new FakeWhatsAppProvider();
    await new WhatsAppOtpProvider(whatsapp, sender).send(message({ to: "201012345678", locale: "ar" }));
    const sent = whatsapp.sent[0].msg;
    expect(sent.kind === "text" && sent.body).toContain("رمز التحقق الخاص بك هو 042917");
  });
});

describe("configuredOtpChannel", () => {
  it("is email unless WhatsApp is switched on explicitly", () => {
    expect(configuredOtpChannel({})).toBe("email");
    expect(configuredOtpChannel({ OTP_CHANNEL: "" })).toBe("email");
    expect(configuredOtpChannel({ OTP_CHANNEL: "sms" })).toBe("email");
    expect(configuredOtpChannel({ OTP_CHANNEL: "whatsapp" })).toBe("whatsapp");
  });
});
