import { createClient } from "@supabase/supabase-js";

type Row = Record<string, any>;

function matchesFilter(rowValue: unknown, expr: string): boolean {
  const actual = rowValue === null || rowValue === undefined ? "" : String(rowValue);
  if (expr.startsWith("eq.")) return actual === expr.slice(3);
  if (expr === "is.null") return actual === "";
  if (expr.startsWith("not.")) return !matchesFilter(rowValue, expr.slice(4));
  if (expr.startsWith("neq.")) return actual !== expr.slice(4);
  if (expr.startsWith("lt.")) return actual < expr.slice(3);
  if (expr.startsWith("lte.")) return actual <= expr.slice(4);
  if (expr.startsWith("gt.")) return actual > expr.slice(3);
  if (expr.startsWith("gte.")) return actual >= expr.slice(4);
  if (expr.startsWith("in.(") && expr.endsWith(")")) {
    const inner = expr.slice(4, -1);
    if (!inner) return false;
    const values = inner.split(",").map((v) => v.replace(/^"(.*)"$/, "$1"));
    return values.includes(actual);
  }
  return true;
}

/** A small in-memory stand-in for Supabase, so the tests need no account and touch no real orders. */
export function fakeDatabase() {
  const tables: Record<string, Row[]> = {
    guests: [
      { id: 1, room_number: "1208", last_name: "Carter" },
      { id: 2, room_number: "1510", last_name: "Nguyen" },
    ],
    menu_items: [
      { id: "beef_noodle_soup", name: "Beef noodle soup", category: "main", price_usd: 18, allergens: ["fish"], is_available: true },
      { id: "pad_thai", name: "Pad thai with prawns", category: "main", price_usd: 24, allergens: ["peanuts", "shellfish"], is_available: true },
      { id: "lobster_pasta", name: "Lobster pasta", category: "main", price_usd: 42, allergens: ["shellfish"], is_available: false },
      { id: "fruit_plate", name: "Tropical fruit plate", category: "dessert", price_usd: 13, allergens: [], is_available: true },
    ],
    orders: [],
    order_items: [],
    room_types: [
      { id: "deluxe_city", name: "Deluxe City Room", description: "King bed with skyline views", max_guests: 2, price_per_night_usd: 220, total_rooms: 5, is_available: true },
      { id: "premier_sea_view", name: "Premier Sea View Room", description: "Private balcony overlooking the harbor", max_guests: 3, price_per_night_usd: 340, total_rooms: 2, is_available: true },
      { id: "harbor_suite", name: "Harbor Grand Suite", description: "Separate living room, panoramic view", max_guests: 4, price_per_night_usd: 580, total_rooms: 1, is_available: true },
      { id: "penthouse_closed", name: "Penthouse", description: "Under renovation", max_guests: 4, price_per_night_usd: 1200, total_rooms: 1, is_available: false },
    ],
    bookings: [],
  };
  /** Name a table or a function here to make inserts into it, or calls to it, fail. */
  const broken = new Set<string>();
  /** Name a room type here to make hold_room find it sold out, as when another call takes the last room. */
  const soldOut = new Set<string>();
  let nextId = 1001;

  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const answer: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const name = url.pathname.split("/").at(-1)!;
    const filters = [...url.searchParams].filter(
      ([column]) => column !== "select" && column !== "order" && column !== "limit",
    );
    const matches = (row: Row) => filters.every(([column, expr]) => matchesFilter(row[column], expr));

    // Simple versions of the functions in supabase/schema.sql.
    if (url.pathname.includes("/rpc/")) {
      const input = JSON.parse(String(init?.body));
      if (broken.has(name)) return reply(500, { message: `${name} is broken` });
      if (name === "hold_room") {
        if (soldOut.has(input.p_room_type_id)) return reply(200, null);
        const booking = Object.fromEntries(Object.entries(input).map(([key, value]) => [key.slice(2), value]));
        tables.bookings!.push({ id: nextId, status: "held", nights: (Date.parse(input.p_check_out) - Date.parse(input.p_check_in)) / 86_400_000, ...booking });
        return reply(200, nextId++);
      }
      if (name === "change_order") {
        const order = tables.orders!.find((o) => o.id === input.p_order_id && o.guest_id === input.p_guest_id && o.status === "received");
        if (!order) return reply(200, false);
        Object.assign(order, { allergies: input.p_allergies, other_allergies: input.p_other_allergies, deliver_at: input.p_deliver_at });
        if (input.p_items) {
          tables.order_items = tables.order_items!.filter((item) => item.order_id !== order.id);
          tables.order_items.push(...input.p_items.map((item: Row) => ({ id: nextId++, order_id: order.id, ...item })));
        }
        return reply(200, true);
      }
      return reply(404, { message: `There is no function ${name}` });
    }

    let rows = tables[name]!.filter(matches);

    if (init?.method === "POST") {
      if (broken.has(name)) return reply(500, { message: `${name} is broken` });
      const body = JSON.parse(String(init.body));
      rows = [body].flat().map((row: Row) => ({
        id: nextId++,
        ...(name === "orders" && { status: "received" }),
        ...row,
      }));
      tables[name]!.push(...rows);
    } else if (init?.method === "PATCH") {
      for (const row of rows) Object.assign(row, JSON.parse(String(init.body)));
    } else if (init?.method === "DELETE") {
      tables[name] = tables[name]!.filter((row) => !matches(row));
    }

    const wantsOne = new Headers(init?.headers).get("accept")?.includes("pgrst.object");
    if (!wantsOne) return reply(200, rows);
    return rows.length === 1 ? reply(200, rows[0]) : reply(406, { code: "PGRST116", details: `${rows.length} rows`, message: "Not one row" });
  };

  const db = createClient("http://fake.test", "fake-key", {
    auth: { persistSession: false },
    global: { fetch: answer },
  });
  return { db, tables, broken, soldOut };
}
