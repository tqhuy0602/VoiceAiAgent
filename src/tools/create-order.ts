import { z } from "zod";
import { allergiesSchema, orderItemSchema, validateAndPriceItems } from "./order-helpers.ts";
import { defineTool, requireGuest, ToolRefusal } from "./tool.ts";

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
    items: z.array(orderItemSchema).min(1),
    allergies: allergiesSchema.describe("Ask the caller. Empty only if they said there are none"),
    other_allergies: z.string().optional().describe("Allergies that the list does not cover"),
    deliver_in_minutes: z.number().int().min(30).max(1440).default(30),
    confirmed: z.boolean().describe("True only after the caller said yes to the summary"),
  }),

  async run({ confirmed, ...order }, call) {
    const guest = requireGuest(call);

    // Step 1: check every dish. Names and prices come from the database, never from the LLM.
    const { items, total_usd, warnings } = await validateAndPriceItems(call.db, order.items, order.allergies);

    const summary = {
      room: guest.room,
      items: items.map(({ name, quantity, note }) => ({ name, quantity, note })),
      total_usd,
      deliver_in_minutes: order.deliver_in_minutes,
      allergies: order.allergies,
      other_allergies: order.other_allergies,
      allergy_warnings: warnings,
    };

    // Step 2: save only what was read back, and only after the caller has spoken again.
    // The prices are part of the details, so a price change also needs a new yes.
    const details = JSON.stringify({ order, items });
    const pending = call.pendingOrder;
    if (!confirmed || pending?.details !== details) {
      call.pendingOrder = { details, turn: call.turn };
      return { saved: false, ...summary, next: "Read this back, including every allergy and warning, and ask for a yes." };
    }
    if (pending.turn === call.turn) {
      throw new ToolRefusal("The caller has not answered yet. Read the order back and wait for a yes.");
    }

    call.pendingOrder = undefined; // Cleared before saving, so a repeated call cannot order twice.
    const now = call.now?.() ?? new Date();
    const { data: saved } = await call.db
      .from("orders")
      .insert({
        guest_id: guest.id,
        allergies: order.allergies,
        other_allergies: order.other_allergies ?? null,
        deliver_at: new Date(now.getTime() + order.deliver_in_minutes * 60_000).toISOString(),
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
