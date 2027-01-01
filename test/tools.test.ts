import assert from "node:assert/strict";
import { test } from "node:test";
import { callTool, toolDescriptions } from "../src/tools/index.ts";
import type { Call, SmsSender } from "../src/tools/tool.ts";
import { fakeDatabase } from "./fake-database.ts";

const FIXED_NOW = new Date("2027-01-10T15:00:00Z"); // 2027-01-10 10:00 America/New_York
const SOUP = { items: [{ menu_item_id: "beef_noodle_soup", quantity: 2 }], allergies: [] as string[] };
const BOOKING = {
  room_type_id: "premier_sea_view",
  check_in: "2027-01-15",
  check_out: "2027-01-17",
  num_guests: 2,
  guest_name: "Alex Carter",
  phone_number: "+1 (555) 010-2027",
};

function startCall(options?: { sendSms?: SmsSender }) {
  const database = fakeDatabase();
  const call: Call = {
    db: database.db,
    turn: 1,
    now: () => FIXED_NOW,
    ...(options?.sendSms && { sendSms: options.sendSms }),
  };
  const use = async (name: string, input: object = {}): Promise<any> => callTool(name, input, call);
  const checkIn = () => use("check_guest", { room_number: "1208", last_name: "carter" });
  /** Reads the order back, lets the caller say yes, and saves it. */
  const order = async (details: object = SOUP) => {
    await use("create_order", { ...details, confirmed: false });
    call.turn += 1;
    return use("create_order", { ...details, confirmed: true });
  };
  /** Reads the booking back, lets the caller say yes, and holds it. */
  const book = async (details: object = BOOKING) => {
    await use("create_booking", { ...details, confirmed: false });
    call.turn += 1;
    return use("create_booking", { ...details, confirmed: true });
  };
  return { ...database, call, use, checkIn, order, book };
}

test("the menu leaves out sold-out dishes", async () => {
  const { use } = startCall();
  const { result } = await use("get_menu", { category: "main" });
  assert.deepEqual(result.map((dish: any) => dish.id), ["beef_noodle_soup", "pad_thai"]);
});

test("a wrong name and an empty room get the same answer", async () => {
  const { use } = startCall();
  const wrongName = await use("check_guest", { room_number: "1208", last_name: "Smith" });
  const emptyRoom = await use("check_guest", { room_number: "9999", last_name: "Smith" });
  assert.equal(wrongName.ok, false);
  assert.deepEqual(wrongName, emptyRoom);
});

test("ordering, checking, updating, and canceling food orders need a checked guest", async () => {
  const { use, tables } = startCall();
  assert.match((await use("create_order", { ...SOUP, confirmed: false })).error, /check_guest/);
  assert.match((await use("get_orders", {})).error, /check_guest/);
  assert.match((await use("update_order", { order_number: 1001, deliver_in_minutes: 45, confirmed: false })).error, /check_guest/);
  assert.match((await use("cancel_order", { order_number: 1001 })).error, /check_guest/);
  assert.equal(tables.orders!.length, 0);
});

test("an order is saved after the caller says yes, with prices from the menu", async () => {
  const { checkIn, order, tables } = startCall();
  await checkIn();
  const { result } = await order();
  assert.equal(result.saved, true);
  assert.equal(result.total_usd, 36);
  assert.equal(tables.orders!.length, 1);
  assert.equal(tables.orders![0]!.guest_id, 1);
  assert.equal(tables.order_items![0]!.order_id, result.order_number);
  assert.equal(tables.order_items![0]!.unit_price_usd, 18);
});

test("an order is not saved before the caller answers, or without a summary", async () => {
  const { checkIn, use, tables } = startCall();
  await checkIn();
  assert.equal((await use("create_order", { ...SOUP, confirmed: true })).result.saved, false);
  assert.match((await use("create_order", { ...SOUP, confirmed: true })).error, /not answered/);
  assert.equal(tables.orders!.length, 0);
});

test("a changed order needs a new yes", async () => {
  const { checkIn, use, call, tables } = startCall();
  await checkIn();
  await use("create_order", { ...SOUP, confirmed: false });
  call.turn += 1;
  const changed = { ...SOUP, items: [{ menu_item_id: "fruit_plate", quantity: 1 }] };
  assert.equal((await use("create_order", { ...changed, confirmed: true })).result.saved, false);
  assert.equal(tables.orders!.length, 0);
});

test("one yes saves one order", async () => {
  const { checkIn, order, use, tables } = startCall();
  await checkIn();
  await order();
  await use("create_order", { ...SOUP, confirmed: true });
  assert.equal(tables.orders!.length, 1);
});

test("sold-out and unknown dishes are refused, and allergens get a warning", async () => {
  const { checkIn, use } = startCall();
  await checkIn();
  const ask = (id: string) =>
    use("create_order", { items: [{ menu_item_id: id, quantity: 1 }], allergies: ["peanuts"], confirmed: false });
  assert.match((await ask("lobster_pasta")).error, /sold out/);
  assert.match((await ask("pizza")).error, /not on the menu/);
  assert.deepEqual((await ask("pad_thai")).result.allergy_warnings, ["Pad thai with prawns contains peanuts."]);
});

test("a failed save leaves no half order behind", async (t) => {
  t.mock.method(console, "error", () => {});
  const { checkIn, order, broken, tables } = startCall();
  await checkIn();
  broken.add("order_items");
  assert.equal((await order()).ok, false);
  assert.equal(tables.orders!.length, 0);
});

test("an order can be canceled until the kitchen starts it", async () => {
  const { checkIn, order, use, tables } = startCall();
  await checkIn();
  const first = (await order()).result.order_number;
  assert.equal((await use("cancel_order", { order_number: first })).result.canceled, true);
  assert.equal(tables.orders![0]!.status, "canceled");

  const second = (await order()).result.order_number;
  tables.orders![1]!.status = "preparing";
  assert.match((await use("cancel_order", { order_number: second })).error, /preparing/);
});

test("guests cannot cancel another room's order", async () => {
  const { checkIn, order, use, tables } = startCall();
  await checkIn();
  const { order_number } = (await order()).result;
  await use("check_guest", { room_number: "1510", last_name: "Nguyen" });
  assert.match((await use("cancel_order", { order_number })).error, /no order/);
  assert.equal(tables.orders![0]!.status, "received");
});

test("get_orders lists a room's orders with totals and hides canceled orders by default", async () => {
  const { checkIn, order, use, tables } = startCall();
  await checkIn();
  const first = (await order()).result.order_number;
  const second = (await order({ items: [{ menu_item_id: "fruit_plate", quantity: 1 }], allergies: [] })).result.order_number;
  await use("cancel_order", { order_number: first });
  tables.orders![1]!.status = "preparing";

  const active = (await use("get_orders", {})).result;
  assert.equal(active.room, "1208");
  assert.equal(active.orders.length, 1);
  assert.equal(active.orders[0].order_number, second);
  assert.equal(active.orders[0].total_usd, 13);
  assert.equal(active.orders[0].can_modify, false);
  assert.equal(active.orders[0].items[0].name, "Tropical fruit plate");

  const byId = (await use("get_orders", { order_number: first })).result;
  assert.equal(byId.orders[0].status, "canceled");

  const all = (await use("get_orders", { include_canceled: true })).result;
  assert.equal(all.orders.length, 2);

  // Another room cannot inspect room 1208's orders.
  await use("check_guest", { room_number: "1510", last_name: "Nguyen" });
  assert.equal((await use("get_orders", {})).result.orders.length, 0);
  assert.match((await use("get_orders", { order_number: second })).error, /no order/);
});

test("update_order keeps the same order number, enforces two-step confirmation, and updates items", async () => {
  const { checkIn, order, use, call, tables } = startCall();
  await checkIn();
  const { order_number } = (await order()).result;

  const change = {
    order_number,
    items: [
      { menu_item_id: "beef_noodle_soup", quantity: 1 },
      { menu_item_id: "fruit_plate", quantity: 2, note: "extra mango" },
    ],
    deliver_in_minutes: 60,
  };

  // Same-turn confirmation is rejected.
  assert.equal((await use("update_order", { ...change, confirmed: true })).result.updated, false);
  assert.match((await use("update_order", { ...change, confirmed: true })).error, /not answered/);

  // Next turn confirms the exact summary.
  call.turn += 1;
  const saved = (await use("update_order", { ...change, confirmed: true })).result;
  assert.equal(saved.updated, true);
  assert.equal(saved.order_number, order_number);
  assert.equal(saved.total_usd, 18 + 26);

  const itemsForOrder = tables.order_items!.filter((row) => row.order_id === order_number);
  assert.equal(itemsForOrder.length, 2);
  assert.equal(tables.orders!.length, 1);
});

test("update_order checks allergens even when dishes are unchanged, and refuses once preparing or wrong room", async () => {
  const { checkIn, order, use, call, tables } = startCall();
  await checkIn();
  const { order_number } = (await order({ items: [{ menu_item_id: "pad_thai", quantity: 1 }], allergies: [] })).result;

  const preview = (await use("update_order", { order_number, allergies: ["peanuts"], confirmed: false })).result;
  assert.equal(preview.updated, false);
  assert.deepEqual(preview.allergy_warnings, ["Pad thai with prawns contains peanuts."]);

  // Another room cannot modify this order.
  await use("check_guest", { room_number: "1510", last_name: "Nguyen" });
  assert.match((await use("update_order", { order_number, deliver_in_minutes: 45, confirmed: false })).error, /no order/);

  // Once the kitchen starts preparing, updates are refused.
  await checkIn();
  tables.orders![0]!.status = "preparing";
  call.turn += 1;
  assert.match((await use("update_order", { order_number, deliver_in_minutes: 45, confirmed: false })).error, /preparing/);
});

test("update_order keeps original items intact if inserting new items fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { checkIn, order, use, call, broken, tables } = startCall();
  await checkIn();
  const { order_number } = (await order()).result;

  const change = { order_number, items: [{ menu_item_id: "fruit_plate", quantity: 1 }] };
  await use("update_order", { ...change, confirmed: false });
  call.turn += 1;
  broken.add("order_items");

  assert.equal((await use("update_order", { ...change, confirmed: true })).ok, false);
  const items = tables.order_items!.filter((row) => row.order_id === order_number);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.menu_item_id, "beef_noodle_soup");
  assert.equal(items[0]!.quantity, 2);
});

test("check_rooms works without check_guest, validates dates, and computes per-night peak occupancy", async () => {
  const { use, tables } = startCall();

  // Invalid dates are refused.
  assert.match((await use("check_rooms", { check_in: "2027-01-09", check_out: "2027-01-11", num_guests: 2 })).error, /past/);
  assert.match((await use("check_rooms", { check_in: "2027-01-15", check_out: "2027-01-15", num_guests: 2 })).error, /after/);
  assert.match((await use("check_rooms", { check_in: "2027-02-30", check_out: "2027-03-02", num_guests: 2 })).error, /real calendar date/);
  assert.match((await use("check_rooms", { check_in: "2027-01-15", check_out: "2027-02-20", num_guests: 2 })).error, /30 nights/);

  // Back-to-back bookings in [15, 19) occupy at most 1 room on any single night (total_rooms = 2 -> 1 left).
  tables.bookings!.push(
    { id: 1, room_type_id: "premier_sea_view", check_in: "2027-01-15", check_out: "2027-01-17", status: "held" },
    { id: 2, room_type_id: "premier_sea_view", check_in: "2027-01-17", check_out: "2027-01-19", status: "held" },
    // Canceled booking must not reduce availability.
    { id: 3, room_type_id: "premier_sea_view", check_in: "2027-01-15", check_out: "2027-01-19", status: "canceled" },
  );

  const res = (await use("check_rooms", { check_in: "2027-01-15", check_out: "2027-01-19", num_guests: 3 })).result;
  assert.equal(res.nights, 4);
  // deluxe_city (max 2) and penthouse_closed (unavailable) are excluded.
  assert.deepEqual(res.rooms.map((r: any) => r.id), ["premier_sea_view", "harbor_suite"]);
  assert.equal(res.rooms[0].available_rooms, 1);
  assert.equal(res.rooms[0].total_usd, 340 * 4);
});

test("create_booking enforces two-step confirmation, works for outside callers, and uses mocked SMS by default", async () => {
  const { use, call, book, tables } = startCall();

  // Same-turn confirmation is blocked.
  assert.equal((await use("create_booking", { ...BOOKING, confirmed: true })).result.saved, false);
  assert.match((await use("create_booking", { ...BOOKING, confirmed: true })).error, /not answered/);
  assert.equal(tables.bookings!.length, 0);

  call.turn += 1;
  const saved = (await use("create_booking", { ...BOOKING, confirmed: true })).result;
  assert.equal(saved.saved, true);
  assert.equal(saved.status, "held");
  assert.equal(saved.nights, 2);
  assert.equal(saved.total_usd, 680);
  assert.equal(saved.phone_number, "+15550102027");
  assert.equal(saved.sms_sent, false);
  assert.equal(saved.sms_mocked, true);
  assert.equal(tables.bookings![0]!.guest_id, null);

  // Second booking fills the 2nd premier_sea_view room; a 3rd booking must be refused as sold out.
  await book({ ...BOOKING, guest_name: "Sam Lee", phone_number: "+15550109999" });
  assert.match((await use("create_booking", { ...BOOKING, guest_name: "Third Guest", confirmed: false })).error, /sold out/);
});

test("create_booking attaches guest_id when checked in and keeps booking even if SMS throws", async (t) => {
  t.mock.method(console, "error", () => {});
  const sentMessages: Array<{ to: string; body: string }> = [];
  const { checkIn, book, tables } = startCall({
    sendSms: async (to, body) => {
      sentMessages.push({ to, body });
      throw new Error("SMS gateway timeout");
    },
  });

  await checkIn();
  const { result } = await book();
  assert.equal(result.saved, true);
  assert.equal(result.sms_sent, false);
  assert.equal(result.sms_mocked, false);
  assert.equal(tables.bookings![0]!.guest_id, 1);
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0]!.body, /Premier Sea View Room/);
});

test("get_bookings and cancel_booking verify phone number and release room inventory", async () => {
  const { book, use, tables } = startCall();
  const { booking_number } = (await book()).result;

  const found = (await use("get_bookings", { phone_number: "+1 555-010-2027" })).result;
  assert.equal(found.bookings.length, 1);
  assert.equal(found.bookings[0].booking_number, booking_number);
  assert.equal(found.bookings[0].can_cancel, true);

  // Wrong phone number cannot view by ID or cancel.
  assert.match((await use("get_bookings", { phone_number: "+1 555-999-9999", booking_number })).error, /No booking matches/);
  assert.match((await use("cancel_booking", { phone_number: "+1 555-999-9999", booking_number })).error, /No booking matches/);

  // Correct phone number cancels the held booking.
  assert.equal((await use("cancel_booking", { phone_number: "+15550102027", booking_number })).result.canceled, true);
  assert.equal(tables.bookings![0]!.status, "canceled");
  assert.match((await use("cancel_booking", { phone_number: "+15550102027", booking_number })).error, /canceled/);
});

test("bad input and unknown tools come back as errors", async () => {
  const { use } = startCall();
  assert.match((await use("check_guest", { room_number: 1208 })).error, /Invalid input/);
  assert.match((await use("fly_to_moon")).error, /no tool/);
});

test("every tool is described to the LLM", () => {
  assert.deepEqual(
    toolDescriptions.map((t) => t.name),
    [
      "get_menu",
      "check_guest",
      "create_order",
      "get_orders",
      "update_order",
      "cancel_order",
      "check_rooms",
      "create_booking",
      "get_bookings",
      "cancel_booking",
    ],
  );
  for (const tool of toolDescriptions) assert.equal(tool.input_schema.type, "object");
});
