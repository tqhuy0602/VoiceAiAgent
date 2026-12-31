import assert from "node:assert/strict";
import { test } from "node:test";
import { callTool, toolDescriptions } from "../src/tools/index.ts";
import type { Call } from "../src/tools/tool.ts";
import { fakeDatabase } from "./fake-database.ts";

const SOUP = { items: [{ menu_item_id: "beef_noodle_soup", quantity: 2 }], allergies: [] as string[] };

function startCall() {
  const database = fakeDatabase();
  const call: Call = { db: database.db, turn: 1 };
  const use = async (name: string, input: object = {}): Promise<any> => callTool(name, input, call);
  const checkIn = () => use("check_guest", { room_number: "1208", last_name: "carter" });
  /** Reads the order back, lets the caller say yes, and saves it. */
  const order = async (details: object = SOUP) => {
    await use("create_order", { ...details, confirmed: false });
    call.turn += 1;
    return use("create_order", { ...details, confirmed: true });
  };
  return { ...database, call, use, checkIn, order };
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

test("ordering and canceling need a checked guest", async () => {
  const { use, tables } = startCall();
  assert.match((await use("create_order", { ...SOUP, confirmed: false })).error, /check_guest/);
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

test("bad input and unknown tools come back as errors", async () => {
  const { use } = startCall();
  assert.match((await use("check_guest", { room_number: 1208 })).error, /Invalid input/);
  assert.match((await use("fly_to_moon")).error, /no tool/);
});

test("every tool is described to the LLM", () => {
  assert.deepEqual(toolDescriptions.map((t) => t.name), ["get_menu", "check_guest", "create_order", "cancel_order"]);
  for (const tool of toolDescriptions) assert.equal(tool.input_schema.type, "object");
});
