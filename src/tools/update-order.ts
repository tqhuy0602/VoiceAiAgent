import { z } from "zod";
import { allergiesSchema, orderItemSchema, type PricedOrderItem, validateAndPriceItems } from "./order-helpers.ts";
import { defineTool, requireGuest, ToolRefusal } from "./tool.ts";

/**
 * Works in two steps, like create_order, keeping the same order number:
 * 1. confirmed: false checks the updated order and returns a summary to read back.
 * 2. confirmed: true saves those changes if the kitchen has still not started the order.
 */
export const updateOrder = defineTool({
  name: "update_order",
  description:
    "Change an existing food order that the kitchen has not started yet, keeping the same order number. First call it with confirmed false and read the updated summary back. After the caller says yes, call it again with the same changes and confirmed true.",
  schema: z.object({
    order_number: z.number().int(),
    items: z.array(orderItemSchema).min(1).optional().describe("Full new list of dishes; leave out to keep current dishes"),
    allergies: allergiesSchema.optional().describe("Updated allergy list; leave out to keep current allergies"),
    other_allergies: z.string().optional().describe("Updated other allergies; pass an empty string to clear"),
    deliver_in_minutes: z
      .number()
      .int()
      .min(30)
      .max(1440)
      .optional()
      .describe("New delivery time from now in minutes; leave out to keep current time"),
    confirmed: z.boolean().describe("True only after the caller said yes to the updated summary"),
  }),

  async run({ order_number, items: requestedItems, allergies, other_allergies, deliver_in_minutes, confirmed }, call) {
    const guest = requireGuest(call);

    if (
      requestedItems === undefined &&
      allergies === undefined &&
      other_allergies === undefined &&
      deliver_in_minutes === undefined
    ) {
      throw new ToolRefusal("Specify at least one change: items, allergies, other_allergies, or deliver_in_minutes.");
    }

    const { data: existing } = await call.db
      .from("orders")
      .select("id, status, allergies, other_allergies, deliver_at")
      .eq("id", order_number)
      .eq("guest_id", guest.id)
      .maybeSingle()
      .throwOnError();

    if (!existing) throw new ToolRefusal("This room has no order with that number.");
    if (existing.status !== "received") {
      throw new ToolRefusal(`It cannot be changed. Its status is ${existing.status}.`);
    }

    const { data: existingItems } = await call.db
      .from("order_items")
      .select("id, order_id, menu_item_id, quantity, note, unit_price_usd")
      .eq("order_id", order_number)
      .throwOnError();

    const finalAllergies = allergies ?? ((existing.allergies as string[] | null) ?? []);
    const finalOtherAllergies =
      other_allergies !== undefined ? other_allergies.trim() || null : ((existing.other_allergies as string | null) ?? null);

    let finalItems: PricedOrderItem[];
    let totalUsd: number;
    let warnings: string[];

    if (requestedItems !== undefined) {
      const validated = await validateAndPriceItems(call.db, requestedItems, finalAllergies);
      finalItems = validated.items;
      totalUsd = validated.total_usd;
      warnings = validated.warnings;
    } else {
      // Keeping existing dishes: preserve their saved prices, but still check allergen warnings against the menu.
      const { data: menu } = await call.db.from("menu_items").select("id, name, allergens").throwOnError();
      warnings = [];
      finalItems = existingItems.map((row) => {
        const dish = menu.find((d) => d.id === row.menu_item_id);
        const name = (dish?.name as string | undefined) ?? (row.menu_item_id as string);
        const dishAllergens = (dish?.allergens as string[] | null) ?? [];
        const conflicts = finalAllergies.filter((allergy) => dishAllergens.includes(allergy));
        if (conflicts.length) warnings.push(`${name} contains ${conflicts.join(" and ")}.`);
        return {
          menu_item_id: row.menu_item_id as string,
          name,
          quantity: Number(row.quantity),
          note: (row.note as string | null) ?? undefined,
          unit_price_usd: Number(row.unit_price_usd),
        };
      });
      totalUsd = finalItems.reduce((sum, item) => sum + item.unit_price_usd * item.quantity, 0);
    }

    const summary = {
      order_number,
      room: guest.room,
      items: finalItems.map(({ name, quantity, note }) => ({ name, quantity, note })),
      total_usd: totalUsd,
      allergies: finalAllergies,
      other_allergies: finalOtherAllergies ?? undefined,
      ...(deliver_in_minutes !== undefined ? { deliver_in_minutes } : { deliver_at: existing.deliver_at }),
      allergy_warnings: warnings,
    };

    const details = JSON.stringify({
      order_number,
      items: finalItems,
      allergies: finalAllergies,
      other_allergies: finalOtherAllergies,
      deliver_in_minutes: deliver_in_minutes ?? null,
    });
    const pending = call.pendingOrderUpdate;
    if (!confirmed || pending?.details !== details) {
      call.pendingOrderUpdate = { details, turn: call.turn };
      return { updated: false, ...summary, next: "Read these changes back, including any warning, and ask for a yes." };
    }
    if (pending.turn === call.turn) {
      throw new ToolRefusal("The caller has not answered yet. Read the changes back and wait for a yes.");
    }

    call.pendingOrderUpdate = undefined;
    const now = call.now?.() ?? new Date();
    const nextDeliverAt =
      deliver_in_minutes !== undefined
        ? new Date(now.getTime() + deliver_in_minutes * 60_000).toISOString()
        : existing.deliver_at;

    // Atomic check-and-update on status = 'received' so the kitchen cannot start in between.
    const { data: updatedRows } = await call.db
      .from("orders")
      .update({
        allergies: finalAllergies,
        other_allergies: finalOtherAllergies,
        deliver_at: nextDeliverAt,
      })
      .eq("id", order_number)
      .eq("guest_id", guest.id)
      .eq("status", "received")
      .select("id")
      .throwOnError();

    if (!updatedRows.length) {
      const { data: current } = await call.db
        .from("orders")
        .select("status")
        .eq("id", order_number)
        .eq("guest_id", guest.id)
        .maybeSingle()
        .throwOnError();
      throw new ToolRefusal(
        current ? `It cannot be changed. Its status is ${current.status}.` : "This room has no order with that number.",
      );
    }

    if (requestedItems !== undefined) {
      // Insert new items before deleting old ones so a failed insert leaves existing items untouched.
      const { error } = await call.db.from("order_items").insert(
        finalItems.map(({ menu_item_id, quantity, note, unit_price_usd }) => ({
          order_id: order_number,
          menu_item_id,
          quantity,
          note: note ?? null,
          unit_price_usd,
        })),
      );
      if (error) {
        await call.db
          .from("orders")
          .update({
            allergies: existing.allergies,
            other_allergies: existing.other_allergies,
            deliver_at: existing.deliver_at,
          })
          .eq("id", order_number)
          .eq("guest_id", guest.id);
        throw error;
      }

      const oldItemIds = existingItems.map((item) => item.id).filter((id) => id !== undefined);
      if (oldItemIds.length) {
        await call.db.from("order_items").delete().in("id", oldItemIds).throwOnError();
      }
    }

    return { updated: true, ...summary };
  },
});
