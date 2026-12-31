import { createClient } from "@supabase/supabase-js";

type Row = Record<string, any>;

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
  };
  /** Name a table here to make inserts into it fail. */
  const broken = new Set<string>();
  let nextId = 1001;

  const reply = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const answer: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const name = url.pathname.split("/").at(-1)!;
    const filters = [...url.searchParams].filter(([, value]) => value.startsWith("eq."));
    const matches = (row: Row) => filters.every(([column, value]) => String(row[column]) === value.slice(3));
    let rows = tables[name]!.filter(matches);

    if (init?.method === "POST") {
      if (broken.has(name)) return reply(500, { message: `${name} is broken` });
      const body = JSON.parse(String(init.body));
      rows = [body].flat().map((row: Row) => ({ id: nextId++, ...(name === "orders" && { status: "received" }), ...row }));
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
  return { db, tables, broken };
}
