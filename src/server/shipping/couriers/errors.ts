import { DomainError, type Locale } from "@/shared/errors";

/**
 * Courier errors. NONE of them may carry a credential, a request header or a
 * request body: they reach toasts, logs and audit metadata. The courier's own
 * error message is kept (it is what the merchant needs), cut to 200 chars.
 */
export class CourierError extends DomainError {
  readonly code: string = "courier_error";
  constructor(message: string) {
    super(message);
    this.name = "CourierError";
  }
  messageFor(_locale: Locale): string {
    return this.message;
  }
}

export class CourierNotConfiguredError extends CourierError {
  override readonly code = "courier_not_configured";
  constructor() {
    super("Courier integrations are not configured on this server (COURIER_CREDENTIALS_KEY is missing)");
    this.name = "CourierNotConfiguredError";
  }
}

export class CourierNotConnectedError extends CourierError {
  override readonly code = "courier_not_connected";
  constructor(courier: string) {
    super(`${courier} is not connected — connect it in Settings → Couriers`);
    this.name = "CourierNotConnectedError";
  }
}

export class CourierUnavailableError extends CourierError {
  override readonly code = "courier_unavailable";
  constructor(courier: string) {
    super(`${courier} is not available`);
    this.name = "CourierUnavailableError";
  }
}

export class InvalidCourierCredentialsError extends CourierError {
  override readonly code = "invalid_courier_credentials";
  constructor(detail: string) {
    super(`Invalid courier credentials: ${detail}`);
    this.name = "InvalidCourierCredentialsError";
  }
}

/** The courier refused the credentials (401/403 or its documented signature error). */
export class CourierAuthError extends CourierError {
  override readonly code = "courier_auth_failed";
  constructor(courier: string) {
    super(`${courier} refused the credentials`);
    this.name = "CourierAuthError";
  }
}

/** The courier answered with an error we can show; `courierCode` is its own error code if any. */
export class CourierRequestError extends CourierError {
  override readonly code = "courier_request_failed";
  constructor(courier: string, public readonly httpStatus: number, courierMessage: string | null, public readonly courierCode?: string) {
    super(`${courier} refused the request (HTTP ${httpStatus})${courierMessage ? `: ${courierMessage.slice(0, 200)}` : ""}`);
    this.name = "CourierRequestError";
  }
}

/** The courier answered with something its documentation does not describe. */
export class CourierProtocolError extends CourierError {
  override readonly code = "courier_protocol_error";
  constructor(courier: string, detail: string) {
    super(`${courier} sent an unexpected response: ${detail.slice(0, 200)}`);
    this.name = "CourierProtocolError";
  }
}

export class CourierAddressUnsupportedError extends CourierError {
  override readonly code = "courier_address_unsupported";
  constructor(courier: string, governorate: string) {
    super(`${courier} does not list the governorate "${governorate}"`);
    this.name = "CourierAddressUnsupportedError";
  }
}

export class CourierLabelUnavailableError extends CourierError {
  override readonly code = "courier_label_unavailable";
  constructor(courier: string) {
    super(`${courier} did not return a printable label`);
    this.name = "CourierLabelUnavailableError";
  }
}

/** The order cannot be sent: `reason` is a stable code, the message is for the merchant. */
export class ShipmentRefusedError extends CourierError {
  override readonly code = "shipment_refused";
  constructor(public readonly reason: string, message: string) {
    super(message);
    this.name = "ShipmentRefusedError";
  }
}

/**
 * The courier has no tracking for this shipment yet (a fresh J&T waybill with
 * no scans). Not a failure: the poller counts it as not ready and logs nothing.
 */
export class CourierTrackingNotReadyError extends CourierError {
  override readonly code = "courier_tracking_not_ready";
  constructor(courier: string) {
    super(`${courier} has no tracking events for this shipment yet`);
    this.name = "CourierTrackingNotReadyError";
  }
}
