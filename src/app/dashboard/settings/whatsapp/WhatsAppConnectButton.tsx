"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { connectWhatsappAction } from "./actions";

/** The slice of Meta's JavaScript SDK this component uses. */
type FacebookSdk = {
  init(options: { appId: string; autoLogAppEvents: boolean; xfbml: boolean; version: string }): void;
  login(
    callback: (response: { authResponse?: { code?: string } | null }) => void,
    options: Record<string, unknown>,
  ): void;
};

declare global {
  interface Window {
    FB?: FacebookSdk;
    fbAsyncInit?: () => void;
  }
}

const SDK_SRC = "https://connect.facebook.net/en_US/sdk.js";
let sdk: Promise<FacebookSdk> | null = null;

/** Loads Meta's SDK once per page. Rejects if it is blocked or never arrives. */
function loadSdk(appId: string, version: string): Promise<FacebookSdk> {
  sdk ??= new Promise<FacebookSdk>((resolve, reject) => {
    const fail = () => { sdk = null; reject(new Error("Meta SDK did not load")); };
    const timer = window.setTimeout(fail, 15_000);
    window.fbAsyncInit = () => {
      window.clearTimeout(timer);
      if (!window.FB) return fail();
      window.FB.init({ appId, autoLogAppEvents: true, xfbml: false, version });
      resolve(window.FB);
    };
    const script = document.createElement("script");
    script.src = SDK_SRC;
    script.async = true;
    script.defer = true;
    script.crossOrigin = "anonymous";
    script.onerror = () => { window.clearTimeout(timer); fail(); };
    document.body.appendChild(script);
  });
  return sdk;
}

/** What the popup reports the merchant picked. Sent to the server as a hint
 *  only: it chooses among what the signup covers and is never trusted alone. */
type Selection = { wabaId?: string; phoneNumberId?: string };

/** Reads Meta's `WA_EMBEDDED_SIGNUP` session message, or null for anything else. */
function readSelection(event: MessageEvent): Selection | null {
  let host: string;
  try {
    host = new URL(event.origin).hostname;
  } catch {
    return null;
  }
  if (host !== "facebook.com" && !host.endsWith(".facebook.com")) return null;
  try {
    const data = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
    if (data?.type !== "WA_EMBEDDED_SIGNUP" || typeof data.data !== "object" || data.data === null) return null;
    const id = (v: unknown) => (typeof v === "string" && /^\d{1,32}$/.test(v) ? v : undefined);
    return { wabaId: id(data.data.waba_id), phoneNumberId: id(data.data.phone_number_id) };
  } catch {
    return null;
  }
}

/**
 * Launches Meta's Embedded Signup popup and hands the server the one-time code
 * it returns, plus which business account and number the popup says the
 * merchant picked. The server reads the real identifiers back from Meta (see
 * `exchangeCode`); the selection only tells it WHICH of them to link when the
 * account has several.
 *
 * The SDK is loaded when this button mounts rather than on click, because
 * `FB.login` must run inside the click itself or browsers block the popup. It
 * mounts only for an owner on a plan and deployment that can actually connect.
 *
 * `featureType: whatsapp_business_app_onboarding` is coexistence (design D2):
 * the merchant keeps using the WhatsApp Business app on the same number.
 */
export function WhatsAppConnectButton({
  appId, configId, graphVersion, label = "Connect WhatsApp number", variant,
}: {
  appId: string; configId: string; graphVersion: string;
  label?: string;
  variant?: React.ComponentProps<typeof Button>["variant"];
}) {
  const selection = useRef<Selection>({});
  const [fb, setFb] = useState<FacebookSdk | null>(null);
  const [sdkFailed, setSdkFailed] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    let live = true;
    loadSdk(appId, graphVersion)
      .then((loaded) => { if (live) setFb(() => loaded); })
      .catch(() => { if (live) setSdkFailed(true); });
    return () => { live = false; };
  }, [appId, graphVersion]);

  // The popup posts the merchant's selection to this window while it is open.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const picked = readSelection(event);
      if (picked) selection.current = { ...selection.current, ...picked };
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  function launch() {
    if (!fb) return;
    selection.current = {};
    setWaiting(true);
    // Meta's SDK requires a plain (non-async) callback here.
    fb.login(
      (response) => {
        setWaiting(false);
        const code = response.authResponse?.code;
        if (!code) {
          toast.message("WhatsApp connection was cancelled.");
          return;
        }
        // The code expires in about 30 seconds — exchange it straight away.
        startTransition(async () => {
          try {
            const result = await connectWhatsappAction(code, selection.current);
            if (result?.error) toast.error(result.error);
            else toast.success("WhatsApp number connected");
          } catch {
            toast.error("Something went wrong. Please try again.");
          }
        });
      },
      {
        config_id: configId,
        response_type: "code",
        override_default_response_type: true,
        extras: { setup: {}, featureType: "whatsapp_business_app_onboarding", sessionInfoVersion: "3" },
      },
    );
  }

  if (sdkFailed) {
    return (
      <p className="text-sm text-muted-foreground">
        We couldn&apos;t load Meta&apos;s sign-in. Turn off any ad or tracker blocker for this page, then reload and try again.
      </p>
    );
  }

  const busy = waiting || pending;
  return (
    <Button type="button" variant={variant} onClick={launch} disabled={!fb || busy}>
      {pending ? "Connecting…" : waiting ? "Waiting for Meta…" : !fb ? "Loading…" : label}
    </Button>
  );
}
