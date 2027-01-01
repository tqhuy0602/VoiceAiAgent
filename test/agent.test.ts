import assert from "node:assert/strict";
import { test } from "node:test";
import type { Content, Part } from "@google/genai";
import { Agent } from "../src/agent/agent.ts";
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
