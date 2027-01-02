import assert from "node:assert/strict";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { test, type TestContext } from "node:test";
import type { Content } from "@google/genai";
import { WebSocket } from "ws";
import type { AskLlm, AskLlmStream, LlmStreamChunk } from "../src/agent/llm.ts";
import type { Database } from "../src/tools/database.ts";
import { createVoiceServer, type VoiceServerOptions } from "../src/twilio/server.ts";
import { computeTwilioSignature, resolvePublicUrl, verifyTwilioSignature } from "../src/twilio/signature.ts";
import { conversationRelayTwiml, escapeXml, handoffTwiml, loadSpeechHints } from "../src/twilio/twiml.ts";
import { fakeDatabase } from "./fake-database.ts";

const FIXED_NOW = new Date("2027-01-10T15:00:00Z");
const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

async function startServer(t: TestContext, overrides: Partial<VoiceServerOptions> = {}) {
  const { db, tables } = fakeDatabase();
  const defaultAskLlm: AskLlm = async () => ({ role: "model", parts: [{ text: "Hello from Harbor Grand." }] });
  const voiceServer = createVoiceServer({
    db,
    askLlm: defaultAskLlm,
    now: () => FIXED_NOW,
    logger: silentLogger,
    ...overrides,
  });
  voiceServer.server.listen(0, "127.0.0.1");
  await once(voiceServer.server, "listening");
  t.after(() => voiceServer.close());

  const address = voiceServer.server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const wsUrl = `ws://127.0.0.1:${address.port}/ws/conversation`;
  return { baseUrl, wsUrl, db, tables, ...voiceServer };
}

class WsClient {
  readonly ws: WebSocket;
  readonly #queue: Record<string, unknown>[] = [];
  readonly #waiters: Array<(msg: Record<string, unknown>) => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
      const waiter = this.#waiters.shift();
      if (waiter) {
        waiter(msg);
      } else {
        this.#queue.push(msg);
      }
    });
  }

  static async connect(url: string, t: TestContext): Promise<WsClient> {
    const ws = new WebSocket(url);
    await once(ws, "open");
    t.after(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    });
    return new WsClient(ws);
  }

  send(payload: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(payload));
  }

  nextMessage(timeoutMs = 3000): Promise<Record<string, unknown>> {
    const queued = this.#queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.#waiters.indexOf(onMessage);
        if (idx >= 0) this.#waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
      }, timeoutMs);
      const onMessage = (msg: Record<string, unknown>) => {
        clearTimeout(timer);
        resolve(msg);
      };
      this.#waiters.push(onMessage);
    });
  }

  async collectUntil(predicate: (msg: Record<string, unknown>) => boolean, timeoutMs = 3000): Promise<Record<string, unknown>[]> {
    const collected: Record<string, unknown>[] = [];
    while (true) {
      const msg = await this.nextMessage(timeoutMs);
      collected.push(msg);
      if (predicate(msg)) return collected;
    }
  }
}

test("signature: computes and verifies Twilio HMAC-SHA1 signatures against official test vector", () => {
  // Twilio documented webhook validation test vector:
  // https://www.twilio.com/docs/usage/webhooks/webhooks-security
  const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
  const authToken = "12345";
  const params = {
    CallSid: "CA1234567890ABCDE",
    Caller: "+14158675309",
    Digits: "1234",
    From: "+14158675309",
    To: "+18005551212",
  };
  const expected = "RSOYDt4T1cUTdK1PDd93/VVr8B8=";

  assert.equal(computeTwilioSignature(url, params, authToken), expected);
  assert.equal(verifyTwilioSignature(url, params, expected, authToken), true);
  assert.equal(verifyTwilioSignature(url, new URLSearchParams(params), expected, authToken), true);
  assert.equal(verifyTwilioSignature(url, { ...params, Digits: "9999" }, expected, authToken), false);
  assert.equal(verifyTwilioSignature(url, params, "bad-signature", authToken), false);
  assert.equal(verifyTwilioSignature(url, params, undefined, authToken), false);
  assert.equal(verifyTwilioSignature(url, params, expected, ""), false);
});

test("signature: resolvePublicUrl supports configured URL, PUBLIC_URL, and proxy headers", () => {
  const fakeReq = (headers: Record<string, string>) =>
    ({ headers, socket: {} }) as unknown as IncomingMessage;

  assert.equal(
    resolvePublicUrl(fakeReq({ host: "localhost:3000" }), "https://harbor.up.railway.app/"),
    "https://harbor.up.railway.app",
  );
  assert.equal(
    resolvePublicUrl(
      fakeReq({
        host: "internal:3000",
        "x-forwarded-proto": "https, http",
        "x-forwarded-host": "voice.harborgrand.example, proxy.internal",
      }),
      "",
    ),
    "https://voice.harborgrand.example",
  );
  assert.equal(resolvePublicUrl(fakeReq({ host: "127.0.0.1:3000" }), ""), "http://127.0.0.1:3000");

  const prevPublicUrl = process.env.PUBLIC_URL;
  try {
    process.env.PUBLIC_URL = "https://env.harbor.example/";
    assert.equal(resolvePublicUrl(fakeReq({ host: "127.0.0.1:3000" })), "https://env.harbor.example");
  } finally {
    if (prevPublicUrl === undefined) {
      delete process.env.PUBLIC_URL;
    } else {
      process.env.PUBLIC_URL = prevPublicUrl;
    }
  }
});

test("twiml: escapes XML, builds hints with fail-soft DB fallback, and renders handoff TwiML", async () => {
  assert.equal(escapeXml(`A & B <"C"> 'D'`), "A &amp; B &lt;&quot;C&quot;&gt; &apos;D&apos;");

  const { db } = fakeDatabase();
  const hints = await loadSpeechHints(db);
  assert.match(hints, /The Harbor Grand/);
  assert.match(hints, /Beef noodle soup/);
  assert.match(hints, /Premier Sea View Room/);
  assert.doesNotMatch(hints, /Lobster pasta/);
  assert.doesNotMatch(hints, /Penthouse/);

  const brokenDb = {
    from: () => {
      throw new Error("DB unreachable");
    },
  } as unknown as Database;
  assert.equal(await loadSpeechHints(brokenDb), "The Harbor Grand");

  const relayXml = conversationRelayTwiml({
    wsUrl: "wss://example.com/ws/conversation",
    actionUrl: "https://example.com/voice/handoff",
    hints: `The Harbor Grand, "Special" & Room`,
  });
  assert.match(relayXml, /<Connect action="https:\/\/example\.com\/voice\/handoff">/);
  assert.match(relayXml, /url="wss:\/\/example\.com\/ws\/conversation"/);
  assert.match(relayXml, /dtmfDetection="true"/);
  assert.match(relayXml, /interruptible="true"/);
  assert.match(relayXml, /hints="The Harbor Grand, &quot;Special&quot; &amp; Room"/);

  const logged: unknown[] = [];
  const dialXml = handoffTwiml({
    handoffDataRaw: JSON.stringify({ reason: "VIP request", summary: "Needs late checkout", roomNumber: "1208", guestName: "Carter" }),
    frontDeskPhone: "+15550199999",
    onLog: (entry) => logged.push(entry),
  });
  assert.match(dialXml, /<Say>Connecting you to the front desk now\.<\/Say>/);
  assert.match(dialXml, /<Dial><Number>\+15550199999<\/Number><\/Dial>/);
  assert.equal(logged.length, 1);

  const fallbackXml = handoffTwiml({ handoffDataRaw: "not-valid-json" });
  assert.match(fallbackXml, /<Hangup\/>/);
  assert.match(fallbackXml, /noted your request for the front desk/);
});

test("HTTP endpoints: /health, /voice signature & dynamic hints, /voice/handoff, and Live Board isolation", async (t) => {
  const authToken = "test-twilio-auth-token";
  const { baseUrl } = await startServer(t, {
    authToken,
    frontDeskPhone: "+15550199999",
  });

  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { ok: true, service: "hotel-voice-agent" });

  // Live Board is never exposed on the voice server.
  assert.equal((await fetch(`${baseUrl}/board`)).status, 404);
  assert.equal((await fetch(`${baseUrl}/board/data`)).status, 404);

  // POST /voice without valid signature -> 403
  const voiceParams = new URLSearchParams({ CallSid: "CA123", From: "+15550101111" });
  const badRes = await fetch(`${baseUrl}/voice`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": "invalid" },
    body: voiceParams.toString(),
  });
  assert.equal(badRes.status, 403);

  // POST /voice with valid signature -> 200 TwiML with ws:// URL, action URL, and DB hints
  const voiceUrl = `${baseUrl}/voice`;
  const validSig = computeTwilioSignature(voiceUrl, voiceParams, authToken);
  const okRes = await fetch(voiceUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": validSig },
    body: voiceParams.toString(),
  });
  assert.equal(okRes.status, 200);
  assert.match(okRes.headers.get("content-type") ?? "", /text\/xml/);
  const xml = await okRes.text();
  assert.match(xml, new RegExp(`url="${baseUrl.replace("http://", "ws://")}/ws/conversation"`));
  assert.match(xml, new RegExp(`action="${baseUrl}/voice/handoff"`));
  assert.match(xml, /Beef noodle soup/);
  assert.match(xml, /Premier Sea View Room/);
  assert.doesNotMatch(xml, /Lobster pasta/);

  // POST /voice/handoff with valid signature and HandoffData
  const handoffUrl = `${baseUrl}/voice/handoff`;
  const handoffParams = new URLSearchParams({
    CallSid: "CA123",
    HandoffData: JSON.stringify({ reason: "Special request", summary: "Caller asked for extra pillows.", roomNumber: "1208" }),
  });
  const handoffSig = computeTwilioSignature(handoffUrl, handoffParams, authToken);
  const handoffRes = await fetch(handoffUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": handoffSig },
    body: handoffParams.toString(),
  });
  assert.equal(handoffRes.status, 200);
  const handoffXml = await handoffRes.text();
  assert.match(handoffXml, /<Dial><Number>\+15550199999<\/Number><\/Dial>/);

  // POST /voice/handoff with bad signature -> 403
  const badHandoffRes = await fetch(handoffUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Twilio-Signature": "wrong" },
    body: handoffParams.toString(),
  });
  assert.equal(badHandoffRes.status, 403);
});

test("HTTP /voice/handoff without frontDeskPhone falls back to graceful hangup TwiML", async (t) => {
  const { baseUrl } = await startServer(t);
  const res = await fetch(`${baseUrl}/voice/handoff`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      HandoffData: JSON.stringify({ reason: "Billing question", summary: "Caller asked about invoice." }),
    }).toString(),
  });
  assert.equal(res.status, 200);
  const xml = await res.text();
  assert.match(xml, /<Hangup\/>/);
  assert.doesNotMatch(xml, /<Dial>/);
});

test("WebSocket /ws/conversation: Caller ID setup, streaming tokens, dead-air filler, and transfer_call handoff", async (t) => {
  const seenPrompts: string[] = [];
  let turnCall = 0;

  const askLlmStream: AskLlmStream = async function* (systemPrompt): AsyncGenerator<LlmStreamChunk> {
    seenPrompts.push(systemPrompt);
    turnCall += 1;

    if (turnCall === 1) {
      // Turn 1: stream spoken tokens in chunks.
      yield { text: "Good " };
      yield { text: "evening, " };
      yield { text: "welcome!" };
      return;
    }

    if (turnCall === 2) {
      // Turn 2 step 1: invoke get_menu (we'll delay DB response to trigger filler).
      yield { functionCalls: [{ id: "fc-1", name: "get_menu", args: { category: "dessert" } }] };
      return;
    }

    if (turnCall === 3) {
      // Turn 2 step 2: answer after tool completes.
      yield { text: "We have a tropical fruit plate." };
      return;
    }

    if (turnCall === 4) {
      // Turn 3 step 1: call transfer_call tool.
      yield {
        functionCalls: [
          {
            id: "fc-2",
            name: "transfer_call",
            args: {
              reason: "Speak with concierge",
              summary: "Caller requested local restaurant recommendations.",
              guest_name: "Alex Carter",
            },
          },
        ],
      };
      return;
    }

    // Turn 3 step 2: closing spoken line before end/handoffData.
    yield { text: "I am connecting you to the front desk now." };
  };

  // Wrap fakeDatabase with a small delay on menu_items queries so onFiller fires deterministically.
  const { db } = fakeDatabase();
  const delayChain = <T extends object>(obj: T): T =>
    new Proxy(obj, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === "then" && typeof value === "function") {
          return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            new Promise((resolve) => setTimeout(resolve, 60)).then(() => value.call(target, onFulfilled, onRejected));
        }
        if (typeof value === "function") {
          return (...args: unknown[]) => {
            const next = value.apply(target, args);
            return next && typeof next === "object" ? delayChain(next as object) : next;
          };
        }
        return value;
      },
    });
  const delayedDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "from") {
        return (...args: Parameters<typeof target.from>) => {
          const builder = target.from(...args);
          return args[0] === "menu_items" ? delayChain(builder) : builder;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const { wsUrl } = await startServer(t, {
    db: delayedDb,
    askLlmStream,
    fillerDelayMs: 15,
  });

  const client = await WsClient.connect(wsUrl, t);

  // 1. Setup with Caller ID
  client.send({ type: "setup", callSid: "CA_TEST_1", from: "+15550109876", to: "+18005550000" });

  // Invalid JSON and error event should not crash or break the session.
  client.ws.send("{not-json");
  client.send({ type: "error", description: "transient warning" });

  // 2. Streaming prompt
  client.send({ type: "prompt", voicePrompt: "Hello!", last: true });
  const turn1 = await client.collectUntil((msg) => msg.type === "text" && msg.last === true);
  assert.deepEqual(turn1, [
    { type: "text", token: "Good ", last: false },
    { type: "text", token: "evening, ", last: false },
    { type: "text", token: "welcome!", last: false },
    { type: "text", token: "", last: true },
  ]);
  assert.match(seenPrompts[0]!, /9876/);

  // 3. Slow tool triggers dead-air filler before final answer
  client.send({ type: "prompt", voicePrompt: "What desserts do you have?" });
  const turn2 = await client.collectUntil((msg) => msg.type === "text" && msg.last === true);
  assert.ok(turn2.length >= 3);
  assert.equal(turn2[0]!.type, "text");
  assert.equal(turn2[0]!.last, false);
  assert.match(String(turn2[0]!.token), /One moment .* /);
  assert.equal(turn2.at(-2)!.token, "We have a tropical fruit plate.");
  assert.deepEqual(turn2.at(-1), { type: "text", token: "", last: true });

  // 4. LLM calls transfer_call -> sends closing text, last: true, and { type: "end", handoffData }
  client.send({ type: "prompt", voicePrompt: "Can I talk to someone at reception?" });
  const turn3 = await client.collectUntil((msg) => msg.type === "end");
  const endMsg = turn3.at(-1)!;
  assert.equal(endMsg.type, "end");
  assert.deepEqual(turn3.at(-2), { type: "text", token: "", last: true });
  const handoff = JSON.parse(String(endMsg.handoffData)) as Record<string, unknown>;
  assert.equal(handoff.reason, "Speak with concierge");
  assert.equal(handoff.summary, "Caller requested local restaurant recommendations.");
  assert.equal(handoff.guestName, "Alex Carter");
});

test("WebSocket /ws/conversation: interrupt aborts active turn and records utteranceUntilInterrupt", async (t) => {
  const seenConversations: Content[][] = [];
  let abortedObserved = false;
  let step = 0;

  const askLlmStream: AskLlmStream = async function* (_prompt, conversation, opts): AsyncGenerator<LlmStreamChunk> {
    seenConversations.push(structuredClone(conversation));
    step += 1;

    if (step === 1) {
      yield { text: "We have beef noodle soup, " };
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) {
          abortedObserved = true;
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 2000);
        opts?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            abortedObserved = true;
            resolve();
          },
          { once: true },
        );
      });
      if (opts?.signal?.aborted) return;
      yield { text: "pad thai, and wagyu burger." };
      return;
    }

    yield { text: "Sure, pad thai it is." };
  };

  const { wsUrl } = await startServer(t, { askLlmStream });
  const client = await WsClient.connect(wsUrl, t);
  client.send({ type: "setup", callSid: "CA_INT_1", from: "+15550102222" });

  client.send({ type: "prompt", voicePrompt: "What mains do you have?" });
  const firstToken = await client.nextMessage();
  assert.deepEqual(firstToken, { type: "text", token: "We have beef noodle soup, ", last: false });

  // Caller interrupts mid-response, then immediately gives a new prompt.
  client.send({ type: "interrupt", utteranceUntilInterrupt: "We have beef noodle" });
  client.send({ type: "prompt", voicePrompt: "Actually just give me pad thai." });

  const turn2 = await client.collectUntil((msg) => msg.type === "text" && msg.last === true);
  assert.equal(abortedObserved, true);
  assert.deepEqual(turn2, [
    { type: "text", token: "Sure, pad thai it is.", last: false },
    { type: "text", token: "", last: true },
  ]);

  // Verify the second LLM call received the truncated model turn with [caller interrupted here].
  assert.equal(seenConversations.length, 2);
  const interruptedModelTurn = seenConversations[1]!.find((entry) => entry.role === "model");
  assert.ok(interruptedModelTurn);
  assert.match(JSON.stringify(interruptedModelTurn), /We have beef noodle \[caller interrupted here\]/);
  assert.doesNotMatch(JSON.stringify(interruptedModelTurn), /wagyu burger/);
});

test("WebSocket /ws/conversation: interrupting a dead-air filler during a slow tool does not overwrite the prior turn", async (t) => {
  const seenConversations: Content[][] = [];
  let step = 0;

  const askLlmStream: AskLlmStream = async function* (_prompt, conversation): AsyncGenerator<LlmStreamChunk> {
    seenConversations.push(structuredClone(conversation));
    step += 1;

    if (step === 1) {
      yield { text: "Welcome to The Harbor Grand." };
      return;
    }
    if (step === 2) {
      yield { functionCalls: [{ id: "fc-slow", name: "get_menu", args: { category: "main" } }] };
      return;
    }
    yield { text: "Of course, let's check rooms instead." };
  };

  const { db } = fakeDatabase();
  const delayChain = <T extends object>(obj: T): T =>
    new Proxy(obj, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === "then" && typeof value === "function") {
          return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            new Promise((resolve) => setTimeout(resolve, 80)).then(() => value.call(target, onFulfilled, onRejected));
        }
        if (typeof value === "function") {
          return (...args: unknown[]) => {
            const next = value.apply(target, args);
            return next && typeof next === "object" ? delayChain(next as object) : next;
          };
        }
        return value;
      },
    });
  const slowDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "from") {
        return (...args: Parameters<typeof target.from>) => delayChain(target.from(...args));
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  const { wsUrl } = await startServer(t, { db: slowDb, askLlmStream, fillerDelayMs: 10 });
  const client = await WsClient.connect(wsUrl, t);
  client.send({ type: "setup", callSid: "CA_FILLER_INT", from: "+15550103333" });

  // Turn 1 completes normally.
  client.send({ type: "prompt", voicePrompt: "Hello" });
  await client.collectUntil((msg) => msg.type === "text" && msg.last === true);

  // Turn 2 runs a slow tool and emits a dead-air filler; caller interrupts during the filler.
  client.send({ type: "prompt", voicePrompt: "What's on the menu?" });
  const fillerMsg = await client.nextMessage();
  assert.match(String(fillerMsg.token), /One moment/);

  client.send({ type: "interrupt", utteranceUntilInterrupt: "One moment while I" });
  client.send({ type: "prompt", voicePrompt: "Never mind, check rooms instead." });

  const turn3 = await client.collectUntil((msg) => msg.type === "text" && msg.last === true);
  assert.deepEqual(turn3, [
    { type: "text", token: "Of course, let's check rooms instead.", last: false },
    { type: "text", token: "", last: true },
  ]);

  // Turn 1's completed model reply must remain completely intact.
  const turn3History = seenConversations.at(-1)!;
  assert.equal(turn3History[1]?.role, "model");
  assert.deepEqual(turn3History[1]?.parts, [{ text: "Welcome to The Harbor Grand." }]);
});

test("WebSocket /ws/conversation: DTMF 0 triggers immediate front-desk transfer with verified guest and callerPhone", async (t) => {
  let step = 0;
  const askLlm: AskLlm = async () => {
    step += 1;
    if (step === 1) {
      return {
        role: "model",
        parts: [{ functionCall: { name: "check_guest", args: { room_number: "1208", last_name: "Carter" } } }],
      };
    }
    return { role: "model", parts: [{ text: "Thank you, Ms. Carter in room 1208." }] };
  };

  const { wsUrl } = await startServer(t, { askLlm });
  const client = await WsClient.connect(wsUrl, t);
  client.send({ type: "setup", callSid: "CA_DTMF_1", from: "+15550107777" });

  // Verify guest first so verifiedGuest metadata is populated.
  client.send({ type: "prompt", voicePrompt: "This is Carter in room 1208." });
  await client.collectUntil((msg) => msg.type === "text" && msg.last === true);

  // Non-zero digit is ignored; digit "0" triggers immediate transfer.
  client.send({ type: "dtmf", digit: "5" });
  client.send({ type: "dtmf", digit: "0" });

  const dtmfMsgs = await client.collectUntil((msg) => msg.type === "end");
  assert.deepEqual(dtmfMsgs[0], {
    type: "text",
    token: "Certainly, I am connecting you to the front desk now.",
    last: true,
  });
  assert.equal(dtmfMsgs[1]!.type, "end");
  const handoff = JSON.parse(String(dtmfMsgs[1]!.handoffData)) as Record<string, unknown>;
  assert.deepEqual(handoff, {
    reason: "Caller pressed 0 for front desk",
    summary: "Caller requested immediate transfer via keypad.",
    roomNumber: "1208",
    guestName: "Carter",
    callerPhone: "+15550107777",
  });
});

test("WebSocket upgrade rejects unknown paths with 404", async (t) => {
  const { baseUrl } = await startServer(t);
  const badWsUrl = `${baseUrl.replace("http://", "ws://")}/ws/unknown`;
  await assert.rejects(
    new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(badWsUrl);
      ws.on("open", () => {
        ws.terminate();
        resolve();
      });
      ws.on("error", reject);
    }),
    /404/,
  );
});
