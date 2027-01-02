import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "../src/agent/agent.ts";
import { systemPrompt } from "../src/agent/prompt.ts";
import { callTool } from "../src/tools/index.ts";
import { deliverSms, formatBookingSms, sendTwilioSms } from "../src/tools/sms.ts";
import type { Call, SmsSender } from "../src/tools/tool.ts";
import { fakeDatabase } from "./fake-database.ts";

const FIXED_NOW = new Date("2027-01-10T15:00:00Z");
const BOOKING = {
  room_type_id: "premier_sea_view",
  check_in: "2027-01-15",
  check_out: "2027-01-17",
  num_guests: 2,
  guest_name: "Alex Carter",
  phone_number: "+1 (555) 010-2027",
};

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  return fn().finally(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

test("transfer_call validates input, stores transferRequest with guest context, and returns guidance", async () => {
  const { db } = fakeDatabase();
  const call: Call = { db, turn: 1, now: () => FIXED_NOW };

  // Invalid short inputs are refused by schema validation.
  const tooShort = await callTool("transfer_call", { reason: "x", summary: "ok" }, call);
  assert.equal(tooShort.ok, false);
  assert.match(tooShort.error, /Invalid input/);
  assert.equal(call.transferRequest, undefined);

  // Without a verified guest, explicit guest_name is stored.
  const res1 = await callTool(
    "transfer_call",
    { reason: "billing question", summary: "Caller has a question about a charge on their invoice.", guest_name: "Alex Carter" },
    call,
  );
  assert.equal(res1.ok, true);
  assert.deepEqual(res1.result, {
    transferring: true,
    reason: "billing question",
    summary: "Caller has a question about a charge on their invoice.",
    next: "Tell the caller briefly that you are connecting them to the front desk now.",
  });
  assert.deepEqual(call.transferRequest, {
    reason: "billing question",
    summary: "Caller has a question about a charge on their invoice.",
    guestName: "Alex Carter",
  });

  // With a verified guest and no explicit guest_name, falls back to call.guest.
  await callTool("check_guest", { room_number: "1208", last_name: "Carter" }, call);
  const res2 = await callTool(
    "transfer_call",
    { reason: "late checkout", summary: "Guest in room 1208 is requesting a 3 PM late checkout." },
    call,
  );
  assert.equal(res2.ok, true);
  assert.deepEqual(call.transferRequest, {
    reason: "late checkout",
    summary: "Guest in room 1208 is requesting a 3 PM late checkout.",
    guestName: "Carter",
    roomNumber: "1208",
  });
});

test("formatBookingSms formats singular and plural nights clearly", () => {
  const oneNight = formatBookingSms({
    bookingNumber: 1001,
    roomTypeName: "Deluxe City Room",
    checkIn: "2027-01-15",
    checkOut: "2027-01-16",
    nights: 1,
    totalUsd: 220,
  });
  assert.match(oneNight, /#1001/);
  assert.match(oneNight, /Deluxe City Room/);
  assert.match(oneNight, /2027-01-15 to 2027-01-16/);
  assert.match(oneNight, /1 night\b/);
  assert.match(oneNight, /\$220/);

  const twoNights = formatBookingSms({
    bookingNumber: 1002,
    roomTypeName: "Premier Sea View Room",
    checkIn: "2027-01-15",
    checkOut: "2027-01-17",
    nights: 2,
    totalUsd: 680,
  });
  assert.match(twoNights, /2 nights\b/);
  assert.match(twoNights, /\$680/);
});

test("sendTwilioSms returns unconfigured when env vars are missing without calling fetch", async () => {
  let called = false;
  const mockFetch: typeof fetch = async () => {
    called = true;
    return new Response("ok", { status: 200 });
  };

  const result = await withEnv(
    { TWILIO_ACCOUNT_SID: undefined, TWILIO_AUTH_TOKEN: undefined, TWILIO_PHONE_NUMBER: undefined },
    () => sendTwilioSms("+15550102027", "Hello", mockFetch),
  );
  assert.deepEqual(result, { sent: false, configured: false });
  assert.equal(called, false);
});

test("sendTwilioSms sends Basic Auth form POST on success and handles HTTP and network failures", async (t) => {
  t.mock.method(console, "error", () => {});

  const env = {
    TWILIO_ACCOUNT_SID: "AC123456",
    TWILIO_AUTH_TOKEN: "secret_token",
    TWILIO_PHONE_NUMBER: "+15550001111",
  };

  // Success path (201 Created)
  let capturedUrl = "";
  let capturedInit: RequestInit | undefined;
  const okFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedInit = init;
    return new Response(JSON.stringify({ sid: "SM999" }), { status: 201 });
  };

  const okResult = await withEnv(env, () => sendTwilioSms("+15550102027", "Booking #1001 held", okFetch));
  assert.deepEqual(okResult, { sent: true, configured: true });
  assert.equal(capturedUrl, "https://api.twilio.com/2010-04-01/Accounts/AC123456/Messages.json");
  assert.equal(capturedInit?.method, "POST");
  const headers = new Headers(capturedInit?.headers);
  assert.equal(headers.get("authorization"), `Basic ${Buffer.from("AC123456:secret_token").toString("base64")}`);
  assert.equal(headers.get("content-type"), "application/x-www-form-urlencoded");
  assert.ok(capturedInit?.signal instanceof AbortSignal);
  const bodyParams = new URLSearchParams(String(capturedInit?.body));
  assert.equal(bodyParams.get("From"), "+15550001111");
  assert.equal(bodyParams.get("To"), "+15550102027");
  assert.equal(bodyParams.get("Body"), "Booking #1001 held");

  // Non-2xx failure path
  const badFetch: typeof fetch = async () => new Response("Invalid To number", { status: 400 });
  const badResult = await withEnv(env, () => sendTwilioSms("+15550102027", "Test", badFetch));
  assert.equal(badResult.sent, false);
  assert.equal(badResult.configured, true);
  assert.match(badResult.error ?? "", /400/);
  assert.match(badResult.error ?? "", /Invalid To number/);

  // Network error path
  const throwingFetch: typeof fetch = async () => {
    throw new Error("socket hang up");
  };
  const errResult = await withEnv(env, () => sendTwilioSms("+15550102027", "Test", throwingFetch));
  assert.equal(errResult.sent, false);
  assert.equal(errResult.configured, true);
  assert.match(errResult.error ?? "", /socket hang up/);
});

test("deliverSms never throws even when custom sendSms rejects", async (t) => {
  t.mock.method(console, "error", () => {});
  const { db } = fakeDatabase();
  const call: Call = {
    db,
    turn: 1,
    sendSms: async () => {
      throw new Error("provider down");
    },
  };
  const res = await deliverSms(call, "+15550102027", "Hello");
  assert.equal(res.sent, false);
  assert.equal(res.configured, true);
  assert.match(res.error ?? "", /provider down/);
});

test("create_booking sends SMS on confirmed hold, reports sms_sent, and never loses a booking on SMS failure", async (t) => {
  t.mock.method(console, "error", () => {});
  const sentMessages: Array<{ to: string; body: string }> = [];
  const sendSms: SmsSender = async (to, body) => {
    sentMessages.push({ to, body });
    return { sent: true, configured: true };
  };

  const { db, tables } = fakeDatabase();
  const call: Call = { db, turn: 1, now: () => FIXED_NOW, sendSms };

  // Preview step must not send SMS.
  const preview: any = await callTool("create_booking", { ...BOOKING, confirmed: false }, call);
  assert.equal(preview.ok, true);
  assert.equal(preview.result.saved, false);
  assert.equal(sentMessages.length, 0);

  // Confirmed hold sends SMS and returns sms_sent: true.
  call.turn += 1;
  const saved: any = await callTool("create_booking", { ...BOOKING, confirmed: true }, call);
  assert.equal(saved.ok, true);
  assert.equal(saved.result.saved, true);
  assert.equal(saved.result.sms_sent, true);
  assert.equal(tables.bookings!.length, 1);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0]!.to, "+15550102027");
  assert.match(sentMessages[0]!.body, /Premier Sea View Room/);
  assert.match(sentMessages[0]!.body, /\$680/);

  // Even when SMS throws, the booking still succeeds with sms_sent: false.
  call.sendSms = async () => {
    throw new Error("SMS timeout");
  };
  const secondBooking = { ...BOOKING, guest_name: "Sam Lee", phone_number: "+15550109999" };
  await callTool("create_booking", { ...secondBooking, confirmed: false }, call);
  call.turn += 1;
  const savedDespiteSmsError: any = await callTool("create_booking", { ...secondBooking, confirmed: true }, call);
  assert.equal(savedDespiteSmsError.ok, true);
  assert.equal(savedDespiteSmsError.result.saved, true);
  assert.equal(savedDespiteSmsError.result.sms_sent, false);
  assert.equal(tables.bookings!.length, 2);
});

test("systemPrompt includes Caller ID guidance, transfer_call instructions, and sms_sent rule", () => {
  const withoutCallerId = systemPrompt(FIXED_NOW);
  assert.doesNotMatch(withoutCallerId, /Caller ID/);
  assert.doesNotMatch(withoutCallerId, /cannot transfer calls yet/i);
  assert.match(withoutCallerId, /transfer_call/);
  assert.match(withoutCallerId, /sms_sent/);

  const withCallerId = systemPrompt(FIXED_NOW, { callerPhone: "+15550102027" });
  assert.match(withCallerId, /Caller ID/);
  assert.match(withCallerId, /2027/);
  assert.match(withCallerId, /last four digits/i);
});

test("Agent exposes callerPhone, verifiedGuest, and consumeTransfer cleanly", async () => {
  const { db } = fakeDatabase();
  const seenPrompts: string[] = [];
  const steps = [
    [{ functionCall: { name: "check_guest", args: { room_number: "1208", last_name: "Carter" } } }],
    [
      {
        functionCall: {
          name: "transfer_call",
          args: { reason: "spa appointment", summary: "Guest would like to book a spa massage for tomorrow." },
        },
      },
    ],
    [{ text: "Connecting you to the front desk now." }],
  ];
  const agent = new Agent({
    db,
    now: () => FIXED_NOW,
    callerPhone: "+15550102027",
    askLlm: async (prompt) => {
      seenPrompts.push(prompt);
      return { role: "model", parts: steps.shift() ?? [] };
    },
  });

  assert.equal(agent.callerPhone, "+15550102027");
  assert.equal(agent.verifiedGuest, undefined);
  assert.equal(agent.consumeTransfer(), undefined);

  const reply = await agent.reply("I'm Carter in 1208, please transfer me to book a spa appointment.");
  assert.equal(reply, "Connecting you to the front desk now.");
  assert.match(seenPrompts[0]!, /Caller ID/);
  assert.match(seenPrompts[0]!, /2027/);
  assert.deepEqual(agent.verifiedGuest, { id: 1, room: "1208", lastName: "Carter" });

  const transfer = agent.consumeTransfer();
  assert.deepEqual(transfer, {
    reason: "spa appointment",
    summary: "Guest would like to book a spa massage for tomorrow.",
    guestName: "Carter",
    roomNumber: "1208",
  });
  // Consuming clears the pending transfer request.
  assert.equal(agent.consumeTransfer(), undefined);
});
