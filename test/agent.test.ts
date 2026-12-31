import assert from "node:assert/strict";
import { test } from "node:test";
import type { Content, Part } from "@google/genai";
import { Agent } from "../src/agent/agent.ts";
import { fakeDatabase } from "./fake-database.ts";

/** An agent whose LLM follows a script, one step for each time it is asked. */
function scripted(...steps: Part[][]) {
  const { db, tables } = fakeDatabase();
  const seen: Content[][] = [];
  const agent = new Agent({
    db,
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
