import { z } from "zod";
import { defineTool, requireGuest, ToolRefusal } from "./tool.ts";

const ALLERGENS = ["dairy", "eggs", "fish", "gluten", "peanuts", "sesame", "shellfish", "soy", "tree nuts"] as const;

/**
 * Works in two steps, so that nothing is ordered without a yes:
 * 1. confirmed: false checks the order and returns a summary to read back.
 * 2. confirmed: true saves that same order, once the caller has answered.
 */
export const createOrder = defineTool({
  name: "create_order",
  description:
    "Order food to the guest's room. First call it with confirmed false and read the summary back. After the caller says yes, call it again with the same order and confirmed true. If anything changes, start again with confirmed false.",
  schema: z.object({
    items: z
      .array(
        z.object({
          menu_item_id: z.string().describe("An ID from get_menu"),
          quantity: z.number().int().min(1).max(20),
          note: z.string().optional().describe("Special request, such as no onions"),
        }),
      )
      .min(1),
    allergies: z.array(z.enum(ALLERGENS)).describe("Ask the caller. Empty only if they said there are none"),
    other_allergies: z.string().optional().describe("Allergies that the list does not cover"),
    deliver_in_minutes: z.number().int().min(30).max(1440).default(30),
    confirmed: z.boolean().describe("True only after the caller said yes to the summary"),
  }),

  async run({ confirmed, ...order }, call) {
    const guest = requireGuest(call);

    // Step 1: check every dish. Names and prices come from the database, never from the LLM.
    const { data: menu } = await call.db
      .from("menu_items")
      .select("id, name, price_usd, allergens, is_available")
      .throwOnError();

    const warnings: string[] = [];
    const items = order.items.map(({ menu_item_id, quantity, note }) => {
      const dish = menu.find((d) => d.id === menu_item_id);
      if (!dish) throw new ToolRefusal(`${menu_item_id} is not on the menu.`);
      if (!dish.is_available) throw new ToolRefusal(`${dish.name} is sold out.`);
      const conflicts = order.allergies.filter((allergy) => dish.allergens.includes(allergy));
      if (conflicts.length) warnings.push(`${dish.name} contains ${conflicts.join(" and ")}.`);
      return { menu_item_id, name: dish.name as string, quantity, note, unit_price_usd: Number(dish.price_usd) };
    });

    const summary = {
      room: guest.room,
      items: items.map(({ name, quantity, note }) => ({ name, quantity, note })),
      total_usd: items.reduce((total, item) => total + item.unit_price_usd * item.quantity, 0),
      deliver_in_minutes: order.deliver_in_minutes,
      allergy_warnings: warnings,
    };

    // Step 2: save only what was read back, and only after the caller has spoken again.
    // The prices are part of the details, so a price change also needs a new yes.
    const details = JSON.stringify({ order, items });
    const pending = call.pendingOrder;
    if (!confirmed || pending?.details !== details) {
      call.pendingOrder = { details, turn: call.turn };
      return { saved: false, ...summary, next: "Read this back, including any warning, and ask for a yes." };
    }
    if (pending.turn === call.turn) {
      throw new ToolRefusal("The caller has not answered yet. Read the order back and wait for a yes.");
    }

    call.pendingOrder = undefined; // Cleared before saving, so a repeated call cannot order twice.
    const { data: saved } = await call.db
      .from("orders")
      .insert({
        guest_id: guest.id,
        allergies: order.allergies,
        other_allergies: order.other_allergies ?? null,
        deliver_at: new Date(Date.now() + order.deliver_in_minutes * 60_000).toISOString(),
      })
      .select("id")
      .single()
      .throwOnError();

    const { error } = await call.db.from("order_items").insert(
      items.map(({ menu_item_id, quantity, note, unit_price_usd }) => ({
        order_id: saved.id,
        menu_item_id,
        quantity,
        note: note ?? null,
        unit_price_usd,
      })),
    );
    if (error) {
      // Do not leave an order without dishes for the kitchen.
      await call.db.from("orders").delete().eq("id", saved.id);
      throw error;
    }

    return { saved: true, order_number: saved.id, ...summary };
  },
});
