import { z } from "zod";
import { defineTool, requireGuest, ToolRefusal } from "./tool.ts";

export const cancelOrder = defineTool({
  name: "cancel_order",
  description: "Cancel an order that the kitchen has not started. First confirm with the caller which order they mean.",
  schema: z.object({ order_number: z.number().int() }),

  async run({ order_number }, call) {
    const guest = requireGuest(call);

    // The database checks the status and updates it in one step, so the kitchen cannot start in between.
    const { data: canceled } = await call.db
      .from("orders")
      .update({ status: "canceled" })
      .eq("id", order_number)
      .eq("guest_id", guest.id)
      .eq("status", "received")
      .select("id")
      .throwOnError();
    if (canceled.length) return { canceled: true, order_number };

    // Nothing changed. Find out why, looking only at this guest's orders.
    const { data: order } = await call.db
      .from("orders")
      .select("status")
      .eq("id", order_number)
      .eq("guest_id", guest.id)
      .maybeSingle()
      .throwOnError();
    throw new ToolRefusal(
      order ? `It cannot be canceled. Its status is ${order.status}.` : "This room has no order with that number.",
    );
  },
});
