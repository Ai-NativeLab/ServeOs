"use client";
import { useEffect, useState, useTransition } from "react";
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

/**
 * Launches Meta's Embedded Signup popup and hands the one-time code it returns
 * to the server. Nothing else from the popup is trusted or sent: which business
 * account and phone number the code stands for is read back from Meta on the
 * server (see `exchangeCode`).
 *
 * The SDK is loaded when this button mounts rather than on click, because
 * `FB.login` must run inside the click itself or browsers block the popup. It
 * mounts only for an owner on a plan and deployment that can actually connect.
 *
 * `featureType: whatsapp_business_app_onboarding` is coexistence (design D2):
 * the merchant keeps using the WhatsApp Business app on the same number.
 */
export function WhatsAppConnectButton({
  appId, configId, graphVersion,
}: { appId: string; configId: string; graphVersion: string }) {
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

  function launch() {
    if (!fb) return;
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
            const result = await connectWhatsappAction(code);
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
    <Button type="button" onClick={launch} disabled={!fb || busy}>
      {pending ? "Connecting…" : waiting ? "Waiting for Meta…" : !fb ? "Loading…" : "Connect WhatsApp number"}
    </Button>
  );
}
