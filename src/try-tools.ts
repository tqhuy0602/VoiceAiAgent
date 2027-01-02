// Plays one phone call without an LLM: this script picks the tools, as the LLM will do later.
// It saves a real food order and room booking in Supabase, updates the order, then cancels both.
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

function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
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

callerSays("Can you check my order and change it to one soup in 45 minutes?");
await use("get_orders", {});
const update = {
  order_number,
  items: [{ menu_item_id: "beef_noodle_soup", quantity: 1 }],
  deliver_in_minutes: 45,
};
await use("update_order", { ...update, confirmed: false });

callerSays("Yes, go ahead with the change.");
await use("update_order", { ...update, confirmed: true });

callerSays("Actually, please cancel that food order.");
await use("cancel_order", { order_number });

const checkIn = daysFromNow(7);
const checkOut = daysFromNow(9);
callerSays(`Do you have a room for 2 guests from ${checkIn} to ${checkOut}?`);
const { rooms } = await use("check_rooms", { check_in: checkIn, check_out: checkOut, num_guests: 2 });
const room = rooms[0];
if (!room) throw new Error("No room is available for the sample call.");

callerSays(`Please hold the ${room.name} under Alex Carter, +1 555-010-2027.`);
const booking = {
  room_type_id: room.id,
  check_in: checkIn,
  check_out: checkOut,
  num_guests: 2,
  guest_name: "Alex Carter",
  phone_number: "+1 555-010-2027",
};
await use("create_booking", { ...booking, confirmed: false });

callerSays("Yes, please hold it.");
const { booking_number } = await use("create_booking", { ...booking, confirmed: true });

callerSays("Can you check my booking and cancel it for this test?");
const owner = { phone_number: "555-010-2027", guest_name: "Alex Carter" };
await use("get_bookings", owner);
await use("cancel_booking", { booking_number, ...owner, confirmed: false });

callerSays("Yes, cancel it.");
await use("cancel_booking", { booking_number, ...owner, confirmed: true });
