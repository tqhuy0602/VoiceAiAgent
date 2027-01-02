import type { Call, SmsDelivery } from "./tool.ts";

const SMS_TIMEOUT_MS = 8_000;

export function formatBookingSms(details: {
  bookingNumber: number;
  roomTypeName: string;
  checkIn: string;
  checkOut: string;
  nights: number;
  totalUsd: number;
}): string {
  const nightLabel = details.nights === 1 ? "night" : "nights";
  return `The Harbor Grand: Booking #${details.bookingNumber} is held for ${details.roomTypeName}, ${details.checkIn} to ${details.checkOut} (${details.nights} ${nightLabel}), total $${details.totalUsd}. No card required.`;
}

export async function sendTwilioSms(
  to: string,
  body: string,
  fetchImpl?: typeof fetch,
): Promise<SmsDelivery> {
  const sid = process.env.TWILIO_ACCOUNT_SID?.trim();
  const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  const from = process.env.TWILIO_PHONE_NUMBER?.trim();

  if (!sid || !authToken || !from) {
    return { sent: false, configured: false };
  }

  const url = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`;
  const auth = Buffer.from(`${sid}:${authToken}`).toString("base64");
  const form = new URLSearchParams({ From: from, To: to, Body: body }).toString();
  const request = fetchImpl ?? fetch;

  try {
    const response = await request(url, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form,
      signal: AbortSignal.timeout(SMS_TIMEOUT_MS),
    });

    if (response.ok) {
      return { sent: true, configured: true };
    }

    const detail = await response.text().catch(() => "");
    const error = detail ? `Twilio SMS failed (${response.status}): ${detail}` : `Twilio SMS failed (${response.status})`;
    console.error(error);
    return { sent: false, configured: true, error };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error("Twilio SMS request failed:", err);
    return { sent: false, configured: true, error };
  }
}

export async function deliverSms(call: Call, to: string, body: string): Promise<SmsDelivery> {
  const sender = call.sendSms ?? sendTwilioSms;
  try {
    return await sender(to, body);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error("SMS delivery failed:", err);
    return { sent: false, configured: true, error };
  }
}
