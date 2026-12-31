// Plays one phone call without an LLM: this script picks the tools, as the LLM will do later.
// It saves a real order in Supabase, then cancels it.
import { connectDatabase } from "./tools/database.ts";
import { callTool } from "./tools/index.ts";
import type { Call } from "./tools/tool.ts";

const call: Call = { db: connectDatabase(), turn: 0 };

function callerSays(words: string) {
  call.turn += 1;
  console.log(`\nCaller: ${words}`);
}

async function use(name: string, input: object): Promise<any> {
  console.log(`  -> ${name}`, JSON.stringify(input));
  const answer = await callTool(name, input, call);
  console.log("  <-", JSON.stringify(answer));
  if (!answer.ok) process.exit(1);
  return answer.result;
}

callerSays("This is Carter, room 1208. What main dishes do you have?");
await use("check_guest", { room_number: "1208", last_name: "Carter" });
await use("get_menu", { category: "main" });

callerSays("Two beef noodle soups, please. I'm allergic to peanuts.");
const order = {
  items: [{ menu_item_id: "beef_noodle_soup", quantity: 2 }],
  allergies: ["peanuts"],
};
await use("create_order", { ...order, confirmed: false });

callerSays("Yes, that's right.");
const { order_number } = await use("create_order", { ...order, confirmed: true });

callerSays("Sorry, please cancel it.");
await use("cancel_order", { order_number });
