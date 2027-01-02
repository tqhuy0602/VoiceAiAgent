import assert from "node:assert/strict";
import { test } from "node:test";
import type { Content, Part } from "@google/genai";
import { Agent } from "../src/agent/agent.ts";
import type { AskLlmStream, LlmStreamChunk } from "../src/agent/llm.ts";
import { fakeDatabase } from "./fake-database.ts";

const FIXED_NOW = new Date("2027-01-10T15:00:00Z");

/** An agent whose LLM follows a script, one step for each time it is asked. */
function scripted(...steps: Part[][]) {
  const { db, tables } = fakeDatabase();
  const seen: Content[][] = [];
  const agent = new Agent({
    db,
    now: () => FIXED_NOW,
    askLlm: async (_prompt, conversation) => {
      seen.push(structuredClone(conversation));
      return { role: "model", parts: steps.shift() ?? [] };
    },
  });
  return { agent, seen, tables };
}

const say = (text: string): Part[] => [{ text }];
const use = (name: string, args: Record<string, unknown>): Part[] => [{ functionCall: { name, args } }];
const SOUP = { items: [{ menu_item_id: "beef_noodle_soup", quantity: 2 }], allergies: [] };
const ROOM_BOOKING = {
  room_type_id: "premier_sea_view",
  check_in: "2027-01-15",
  check_out: "2027-01-17",
  num_guests: 2,
  guest_name: "Alex Carter",
  phone_number: "+15550102027",
};

test("the agent runs the tool the LLM asks for and gives it the result", async () => {
  const { agent, seen } = scripted(use("get_menu", { category: "dessert" }), say("We have a fruit plate."));
  assert.equal(await agent.reply("Any desserts?"), "We have a fruit plate.");
  const response: any = seen[1]!.at(-1)!.parts![0]!.functionResponse;
  assert.equal(response.name, "get_menu");
  assert.equal(response.response.result[0].id, "fruit_plate");
});

test("an order is saved over a whole conversation", async () => {
  const { agent, tables } = scripted(
    use("check_guest", { room_number: "1208", last_name: "Carter" }),
    use("create_order", { ...SOUP, confirmed: false }),
    say("Two soups, thirty-six dollars. Shall I order?"),
    use("create_order", { ...SOUP, confirmed: true }),
    say("Your order is placed."),
  );
  await agent.reply("Carter, room 1208. Two beef noodle soups, no allergies.");
  assert.equal(tables.orders!.length, 0);
  await agent.reply("Yes.");
  assert.equal(tables.orders!.length, 1);
});

test("a guest can check and update an existing order over a conversation", async () => {
  const updated = {
    order_number: 1001,
    items: [{ menu_item_id: "beef_noodle_soup", quantity: 1 }],
    deliver_in_minutes: 45,
  };
  const { agent, tables } = scripted(
    use("check_guest", { room_number: "1208", last_name: "Carter" }),
    use("create_order", { ...SOUP, confirmed: false }),
    say("Two soups, thirty-six dollars. Shall I order?"),
    use("create_order", { ...SOUP, confirmed: true }),
    say("Order 1001 is placed."),
    use("get_orders", {}),
    use("update_order", { ...updated, confirmed: false }),
    say("I can change order 1001 to one soup in forty-five minutes for eighteen dollars. Shall I update it?"),
    use("update_order", { ...updated, confirmed: true }),
    say("Order 1001 is updated."),
  );

  await agent.reply("Carter, room 1208. Two beef noodle soups, no allergies.");
  await agent.reply("Yes.");
  assert.equal(tables.order_items![0]!.quantity, 2);

  await agent.reply("Actually, check my order and change it to one soup in forty-five minutes.");
  assert.equal(tables.order_items![0]!.quantity, 2);

  await agent.reply("Yes, please update it.");
  const items = tables.order_items!.filter((row) => row.order_id === 1001);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.quantity, 1);
});

test("a caller can order food and hold a room in the same call", async () => {
  const { agent, tables } = scripted(
    use("check_guest", { room_number: "1208", last_name: "Carter" }),
    use("create_order", { ...SOUP, confirmed: false }),
    say("Two soups, thirty-six dollars. Shall I order?"),
    use("create_order", { ...SOUP, confirmed: true }),
    use("check_rooms", { check_in: "2027-01-15", check_out: "2027-01-17", num_guests: 2 }),
    say("Order placed. Our Premier Sea View Room is three hundred forty dollars a night. Would you like to hold it?"),
    use("create_booking", { ...ROOM_BOOKING, confirmed: false }),
    say("That is two nights in a Premier Sea View Room for six hundred eighty dollars, no card needed. Shall I hold it?"),
    use("create_booking", { ...ROOM_BOOKING, confirmed: true }),
    say("Your room is held."),
  );

  await agent.reply("Carter, 1208. Two soups, no allergies.");
  await agent.reply("Yes. And do you have a sea view room from January 15 to January 17 for two guests?");
  assert.equal(tables.orders!.length, 1);
  assert.equal(tables.bookings!.length, 0);

  await agent.reply("Yes, under Alex Carter, phone +1 555-010-2027.");
  assert.equal(tables.bookings!.length, 0);

  await agent.reply("Yes, hold it.");
  assert.equal(tables.bookings!.length, 1);
  assert.equal(tables.bookings![0]!.guest_id, 1);
  assert.equal(tables.bookings![0]!.status, "held");
});

test("the LLM cannot order before the caller answers", async () => {
  const { agent, tables, seen } = scripted(
    use("check_guest", { room_number: "1208", last_name: "Carter" }),
    use("create_order", { ...SOUP, confirmed: false }),
    use("create_order", { ...SOUP, confirmed: true }),
    say("Shall I order?"),
  );
  await agent.reply("Carter, 1208, two soups.");
  assert.equal(tables.orders!.length, 0);
  assert.match(JSON.stringify(seen[3]!.at(-1)), /not answered/);
});

test("the LLM's thoughts are not read to the caller", async () => {
  const { agent } = scripted([{ text: "The caller greets me.", thought: true }, { text: "Hello!" }]);
  assert.equal(await agent.reply("Hi"), "Hello!");
});

test("an LLM that says nothing, or never stops using tools, still gets the caller an answer", async () => {
  const silent = scripted();
  assert.match(await silent.agent.reply("Hi"), /say it again/);
  const stuck = scripted(...Array.from({ length: 20 }, () => use("get_menu", {})));
  assert.match(await stuck.agent.reply("Hi"), /say it again/);
  assert.equal(stuck.seen.length, 8);
});

test("replyStream streams non-thought tokens immediately and handles tool calls", async () => {
  const { db } = fakeDatabase();
  const seen: Content[][] = [];
  const stepStreams: LlmStreamChunk[][] = [
    [
      { text: "Let me check desserts.", thought: true },
      { functionCalls: [{ id: "call-1", name: "get_menu", args: { category: "dessert" } }] },
    ],
    [
      { text: "Formatting answer.", thought: true },
      { text: "We have " },
      { text: "a tropical " },
      { text: "fruit plate." },
    ],
  ];

  const askLlmStream: AskLlmStream = async function* (_prompt, conversation) {
    seen.push(structuredClone(conversation));
    for (const chunk of stepStreams.shift() ?? []) {
      yield chunk;
    }
  };

  const agent = new Agent({
    db,
    now: () => FIXED_NOW,
    askLlm: async () => {
      throw new Error("askLlm should not be called when askLlmStream is provided");
    },
    askLlmStream,
  });

  const tokens: string[] = [];
  const full = await agent.replyStream("Any desserts?", {
    onToken: (token) => tokens.push(token),
  });

  assert.deepEqual(tokens, ["We have ", "a tropical ", "fruit plate."]);
  assert.equal(full, "We have a tropical fruit plate.");
  assert.equal(seen.length, 2);
  const response: any = seen[1]!.at(-1)!.parts![0]!.functionResponse;
  assert.equal(response.name, "get_menu");
  assert.equal(response.response.result[0].id, "fruit_plate");
});

test("replyStream falls back to askLlm when askLlmStream is not provided", async () => {
  const { agent } = scripted(use("get_menu", { category: "dessert" }), say("We have a fruit plate."));
  const tokens: string[] = [];
  const result = await agent.replyStream("Any desserts?", {
    onToken: (token) => tokens.push(token),
  });

  assert.equal(result, "We have a fruit plate.");
  assert.deepEqual(tokens, ["We have a fruit plate."]);
});

function slowDatabase(delayMs: number) {
  const { db, ...rest } = fakeDatabase();
  const delayChain = <T extends object>(obj: T): T =>
    new Proxy(obj, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === "then" && typeof value === "function") {
          return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
            new Promise((resolve) => setTimeout(resolve, delayMs)).then(() => value.call(target, onFulfilled, onRejected));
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
  return { db: slowDb, ...rest };
}

test("replyStream emits filler at most once per turn when tools are slow, and skips filler when fast", async () => {
  const { db } = fakeDatabase();
  const { db: slowDb } = slowDatabase(45);

  const slowSteps: LlmStreamChunk[][] = [
    [{ functionCalls: [{ name: "get_menu", args: { category: "main" } }] }],
    [{ functionCalls: [{ name: "get_menu", args: { category: "dessert" } }] }],
    [{ text: "We have soup and fruit." }],
  ];
  const slowAgent = new Agent({
    db: slowDb,
    now: () => FIXED_NOW,
    askLlm: async () => undefined,
    askLlmStream: async function* () {
      for (const chunk of slowSteps.shift() ?? []) yield chunk;
    },
  });

  const fillers: string[] = [];
  const reply = await slowAgent.replyStream("What is on the menu?", {
    onToken: () => {},
    onFiller: (text) => fillers.push(text),
    fillerDelayMs: 15,
  });

  assert.equal(reply, "We have soup and fruit.");
  assert.equal(fillers.length, 1);
  assert.match(fillers[0]!, /moment/i);

  // Fast tool execution should not fire filler.
  const fastSteps: LlmStreamChunk[][] = [
    [{ functionCalls: [{ name: "get_menu", args: { category: "dessert" } }] }],
    [{ text: "Fruit plate." }],
  ];
  const fastAgent = new Agent({
    db,
    now: () => FIXED_NOW,
    askLlm: async () => undefined,
    askLlmStream: async function* () {
      for (const chunk of fastSteps.shift() ?? []) yield chunk;
    },
  });

  const fastFillers: string[] = [];
  const fastReply = await fastAgent.replyStream("Any desserts?", {
    onToken: () => {},
    onFiller: (text) => fastFillers.push(text),
    fillerDelayMs: 500,
  });
  assert.equal(fastReply, "Fruit plate.");
  assert.equal(fastFillers.length, 0);
});

test("replyStream stops cleanly on AbortSignal without throwing", async () => {
  const { db } = fakeDatabase();
  const controller = new AbortController();

  const agent = new Agent({
    db,
    now: () => FIXED_NOW,
    askLlm: async () => undefined,
    askLlmStream: async function* (_prompt, _conversation, opts) {
      yield { text: "First " };
      controller.abort();
      if (opts?.signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      yield { text: "Second" };
    },
  });

  const tokens: string[] = [];
  const partial = await agent.replyStream("Hello", {
    onToken: (token) => tokens.push(token),
    signal: controller.signal,
  });

  assert.deepEqual(tokens, ["First "]);
  assert.equal(partial, "First");

  // Already-aborted signal returns empty cleanly.
  const tokens2: string[] = [];
  const abortedImmediately = await agent.replyStream("Hello again", {
    onToken: (token) => tokens2.push(token),
    signal: controller.signal,
  });
  assert.deepEqual(tokens2, []);
  assert.equal(abortedImmediately, "");

  // Aborting during a slow tool suppresses filler and stops before the next LLM step.
  const { db: slowDb } = slowDatabase(45);
  const toolAbort = new AbortController();
  let llmCalls = 0;
  const slowToolAgent = new Agent({
    db: slowDb,
    now: () => FIXED_NOW,
    askLlm: async () => undefined,
    askLlmStream: async function* () {
      llmCalls += 1;
      if (llmCalls === 1) {
        setTimeout(() => toolAbort.abort(), 5);
        yield { functionCalls: [{ name: "get_menu", args: { category: "main" } }] };
      } else {
        yield { text: "Should not run after abort." };
      }
    },
  });

  const fillersAfterAbort: string[] = [];
  const tokensAfterAbort: string[] = [];
  const res = await slowToolAgent.replyStream("What's on the menu?", {
    onToken: (token) => tokensAfterAbort.push(token),
    onFiller: (text) => fillersAfterAbort.push(text),
    fillerDelayMs: 25,
    signal: toolAbort.signal,
  });
  assert.equal(res, "");
  assert.deepEqual(tokensAfterAbort, []);
  assert.deepEqual(fillersAfterAbort, []);
  assert.equal(llmCalls, 1);
});

test("recordInterrupt truncates the latest model text turn in conversation history", async () => {
  const { agent, seen } = scripted(
    [{ text: "Internal reasoning.", thought: true }, { text: "We have beef noodle soup for eighteen dollars and pad thai for twenty-four dollars." }],
    say("Sure, one beef noodle soup."),
    say("Would you like anything else?"),
    say("Got it."),
  );

  await agent.reply("What do you have?");
  agent.recordInterrupt("We have beef noodle soup for eighteen");
  await agent.reply("I'll take the beef noodle soup.");

  const historySeenOnTurn2 = seen[1]!;
  const interruptedTurn = historySeenOnTurn2[1]!;
  assert.equal(interruptedTurn.role, "model");
  assert.deepEqual(interruptedTurn.parts, [
    { text: "Internal reasoning.", thought: true },
    { text: "We have beef noodle soup for eighteen [caller interrupted here]" },
  ]);

  // Interrupting with empty string records that the caller heard nothing.
  agent.recordInterrupt("   ");
  await agent.reply("Wait, hold on.");
  const historySeenOnTurn3 = seen[2]!;
  const emptyInterruptedTurn = historySeenOnTurn3[3]!;
  assert.deepEqual(emptyInterruptedTurn.parts, [{ text: "[caller interrupted before hearing the reply]" }]);
});

test("recordInterrupt stops at the current caller turn and does not overwrite an earlier completed reply", async () => {
  const { db } = slowDatabase(40);
  const seen: Content[][] = [];
  const abortController = new AbortController();
  let streamCall = 0;

  const agent = new Agent({
    db,
    now: () => FIXED_NOW,
    askLlm: async () => undefined,
    askLlmStream: async function* (_prompt, conversation) {
      seen.push(structuredClone(conversation));
      streamCall += 1;
      if (streamCall === 1) {
        yield { text: "Good morning, how may I help you?" };
      } else if (streamCall === 2) {
        setTimeout(() => abortController.abort(), 5);
        yield { functionCalls: [{ name: "get_menu", args: { category: "main" } }] };
      } else {
        yield { text: "Of course, let me help with that." };
      }
    },
  });

  // Turn 1 completes normally.
  assert.equal(await agent.replyStream("Hello", { onToken: () => {} }), "Good morning, how may I help you?");

  // Turn 2 is aborted during a tool call before emitting any model text.
  await agent.replyStream("What is on the menu?", {
    onToken: () => {},
    signal: abortController.signal,
  });
  agent.recordInterrupt("One moment while I check");

  // Turn 3 must still see Turn 1's original completed reply intact.
  await agent.replyStream("Actually, never mind the menu.", { onToken: () => {} });
  const historyOnTurn3 = seen[2]!;
  assert.deepEqual(historyOnTurn3[1], {
    role: "model",
    parts: [{ text: "Good morning, how may I help you?" }],
  });
});

test("Agent passes sendSms to create_booking so bookings report sms_sent", async () => {
  const { db } = fakeDatabase();
  const sent: Array<{ to: string; body: string }> = [];
  const seen: Content[][] = [];
  const steps: Part[][] = [
    use("create_booking", { ...ROOM_BOOKING, confirmed: false }),
    say("Two nights in Premier Sea View for six hundred eighty dollars. Shall I hold it?"),
    use("create_booking", { ...ROOM_BOOKING, confirmed: true }),
    say("Your room is held and an SMS confirmation has been sent."),
  ];
  const agent = new Agent({
    db,
    now: () => FIXED_NOW,
    sendSms: async (to, body) => {
      sent.push({ to, body });
      return { sent: true, configured: true };
    },
    askLlm: async (_prompt, conversation) => {
      seen.push(structuredClone(conversation));
      return { role: "model", parts: steps.shift() ?? [] };
    },
  });

  await agent.reply("Hold a Premier Sea View from Jan 15 to 17 for Alex Carter.");
  await agent.reply("Yes, please hold it.");

  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.to, "+15550102027");
  const bookingResponse: any = seen[3]!.at(-1)!.parts![0]!.functionResponse;
  assert.equal(bookingResponse.name, "create_booking");
  assert.equal(bookingResponse.response.result.sms_sent, true);
});
