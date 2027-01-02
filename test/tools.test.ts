import assert from "node:assert/strict";
import { test } from "node:test";
import { callTool, toolDescriptions } from "../src/tools/index.ts";
import { isSameName } from "../src/tools/room-helpers.ts";
import type { Call } from "../src/tools/tool.ts";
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

function startCall() {
  const database = fakeDatabase();
  const call: Call = {
    db: database.db,
    turn: 1,
    now: () => FIXED_NOW,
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

test("the allergies are read back before an order is saved", async () => {
  const { checkIn, use } = startCall();
  await checkIn();
  const { result } = await use("create_order", { ...SOUP, allergies: ["soy"], other_allergies: "kiwi", confirmed: false });
  assert.deepEqual([result.allergies, result.other_allergies], [["soy"], "kiwi"]);
});

test("a guest who has left cannot order, and the next guest in that room can", async () => {
  const { checkIn, use, tables } = startCall();
  tables.guests![0]!.checked_out_at = "2027-01-09T15:00:00Z";
  assert.match((await checkIn()).error, /No guest matches/);
  tables.guests!.push({ id: 3, room_number: "1208", last_name: "Walsh" });
  assert.equal((await use("check_guest", { room_number: "1208", last_name: "Walsh" })).ok, true);
});

test("a stay that ended early frees the room", async () => {
  const { book, use, tables } = startCall();
  const stay = { check_in: BOOKING.check_in, check_out: BOOKING.check_out, num_guests: 2, room_type_id: BOOKING.room_type_id };
  await book();
  assert.equal((await use("check_rooms", stay)).result.rooms[0].available_rooms, 1);
  tables.bookings![0]!.status = "checked_out";
  assert.equal((await use("check_rooms", stay)).result.rooms[0].available_rooms, 2);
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

test("get_orders lists a room's orders with totals and hides past orders by default", async () => {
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

  const all = (await use("get_orders", { include_past: true })).result;
  assert.equal(all.orders.length, 2);

  tables.orders![1]!.status = "delivered";
  assert.equal((await use("get_orders", {})).result.orders.length, 0);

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

test("update_order changes nothing if saving fails", async (t) => {
  t.mock.method(console, "error", () => {});
  const { checkIn, order, use, call, broken, tables } = startCall();
  await checkIn();
  const { order_number } = (await order()).result;

  const change = { order_number, items: [{ menu_item_id: "fruit_plate", quantity: 1 }] };
  await use("update_order", { ...change, confirmed: false });
  call.turn += 1;
  broken.add("change_order");

  assert.equal((await use("update_order", { ...change, confirmed: true })).ok, false);
  const items = tables.order_items!.filter((row) => row.order_id === order_number);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.menu_item_id, "beef_noodle_soup");
  assert.equal(items[0]!.quantity, 2);
});

test("delivery times are given in the hotel's time, not UTC", async () => {
  const { checkIn, order, use } = startCall();
  await checkIn();
  const { order_number } = (await order()).result;
  const expected = /^Sunday, January 10\b.*10:30\sAM$/; // 15:30 UTC
  assert.match((await use("get_orders", {})).result.orders[0].deliver_at, expected);
  const change = { order_number, allergies: ["soy"], confirmed: false };
  assert.match((await use("update_order", change)).result.deliver_at, expected);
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

test("create_booking enforces two-step confirmation and works for outside callers", async () => {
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
  assert.equal(tables.bookings![0]!.guest_id, null);

  // Second booking fills the 2nd premier_sea_view room; a 3rd booking must be refused as sold out.
  await book({ ...BOOKING, guest_name: "Sam Lee", phone_number: "+15550109999" });
  assert.match((await use("create_booking", { ...BOOKING, guest_name: "Third Guest", confirmed: false })).error, /sold out/);
});

test("create_booking attaches guest_id when checked in", async () => {
  const { checkIn, book, tables } = startCall();

  await checkIn();
  const { result } = await book();
  assert.equal(result.saved, true);
  assert.equal(tables.bookings![0]!.guest_id, 1);
});

test("create_booking is refused when another call takes the last room first", async () => {
  const { book, soldOut, tables } = startCall();
  soldOut.add(BOOKING.room_type_id);
  assert.match((await book()).error, /just sold out/);
  assert.equal(tables.bookings!.length, 0);
});

test("bookings are found by phone number and full name, however the caller says them", async () => {
  const { book, use } = startCall();
  const { booking_number } = (await book()).result;

  for (const phone_number of ["+1 555-010-2027", "1 555 010 2027", "(555) 010-2027", "001 555 010 2027"]) {
    const { result } = await use("get_bookings", { phone_number, guest_name: "carter, ALEX" });
    assert.equal(result.bookings[0].booking_number, booking_number);
    assert.equal(result.bookings[0].can_cancel, true);
  }

  // A wrong phone number and a wrong name get the same answer, even with the right booking number.
  const phone_number = BOOKING.phone_number;
  const wrongPhone = await use("get_bookings", { phone_number: "+1 555-999-9999", guest_name: "Alex Carter", booking_number });
  const wrongName = await use("get_bookings", { phone_number, guest_name: "Alex", booking_number });
  assert.match(wrongPhone.error, /No booking matches/);
  assert.deepEqual(wrongPhone, wrongName);
  assert.match((await use("get_bookings", { phone_number: "010-2027", guest_name: "Alex Carter" })).error, /not complete/);
  assert.match((await use("get_bookings", { phone_number: "+1 555 010 20", guest_name: "Alex Carter" })).error, /not complete/);
});

test("names match without accents and in either order", () => {
  assert.equal(isSameName("Nguyễn Văn Đức", "duc nguyen van"), true);
  assert.equal(isSameName("Alex Carter", "Alex Carson"), false);
  assert.equal(isSameName("", "..."), false);
});

test("cancel_booking needs the right caller and a yes, and frees the room", async () => {
  const { book, call, use, tables } = startCall();
  const { booking_number } = (await book()).result;
  const owner = { booking_number, phone_number: "555-010-2027", guest_name: "Alex Carter" };

  assert.match((await use("cancel_booking", { ...owner, phone_number: "+1 555-999-9999", confirmed: false })).error, /No booking matches/);
  assert.match((await use("cancel_booking", { ...owner, guest_name: "Sam Lee", confirmed: false })).error, /No booking matches/);

  // Asking first is enforced, even if the LLM says confirmed right away.
  assert.equal((await use("cancel_booking", { ...owner, confirmed: true })).result.canceled, false);
  assert.match((await use("cancel_booking", { ...owner, confirmed: true })).error, /not answered/);
  assert.equal(tables.bookings![0]!.status, "held");

  call.turn += 1;
  assert.equal((await use("cancel_booking", { ...owner, confirmed: true })).result.canceled, true);
  assert.equal(tables.bookings![0]!.status, "canceled");
  assert.match((await use("cancel_booking", { ...owner, confirmed: false })).error, /canceled/);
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
      "transfer_call",
    ],
  );
  for (const tool of toolDescriptions) assert.equal(tool.input_schema.type, "object");
});
