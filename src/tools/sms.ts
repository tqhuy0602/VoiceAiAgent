import { type Call, type SmsDelivery, ToolRefusal } from "./tool.ts";

/** Normalizes a phone number and ensures it has 7 to 15 digits (optionally prefixed with '+'). */
export function normalizePhoneNumber(raw: string): string {
  const cleaned = raw.trim().replace(/[\s().-]+/g, "");
  if (!/^\+?\d{7,15}$/.test(cleaned)) {
    throw new ToolRefusal("Please ask the caller for a valid phone number with at least 7 digits for SMS confirmation.");
  }
  return cleaned;
}

/**
 * STUB / MOCK ONLY: does NOT send a real SMS yet.
 *
 * TODO(twilio-sms): Replace this mock with a real `fetch` call to the Twilio Messages REST API
 * once Twilio credentials (`TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`) are configured:
 *
 *   POST https://api.twilio.com/2010-04-01/Accounts/${TWILIO_ACCOUNT_SID}/Messages.json
 *   Authorization: Basic base64(`${TWILIO_ACCOUNT_SID}:${TWILIO_AUTH_TOKEN}`)
 *   Content-Type: application/x-www-form-urlencoded
 *   Body: URLSearchParams({ From: TWILIO_PHONE_NUMBER, To: to, Body: body })
 */
export async function mockSendSms(to: string, body: string): Promise<SmsDelivery> {
  // Stub implementation: return a structured mock result without making any network request.
  void to;
  return {
    sent: false,
    mocked: true,
    provider: "mock",
    preview: body,
  };
}

/** Sends an SMS using the call's configured sender (or the mock stub) without failing the booking on transport errors. */
export async function deliverSms(call: Call, to: string, body: string): Promise<SmsDelivery> {
  const sender = call.sendSms ?? mockSendSms;
  try {
    return await sender(to, body);
  } catch (error) {
    console.error("SMS delivery failed:", error);
    return {
      sent: false,
      mocked: false,
      provider: "error",
      preview: body,
    };
  }
}
