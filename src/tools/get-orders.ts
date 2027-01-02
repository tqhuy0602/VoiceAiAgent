import { z } from "zod";
import { formatHotelTime } from "./room-helpers.ts";
import { defineTool, requireGuest, ToolRefusal } from "./tool.ts";

export const getOrders = defineTool({
  name: "get_orders",
  description:
    "Check this room's food orders, including their status, dishes, total, delivery time, and whether they can still be changed or canceled. Lists only open orders, unless include_past is true.",
  schema: z.object({
    order_number: z.number().int().optional().describe("Leave out to list this room's open orders"),
    include_past: z.boolean().default(false).describe("Also list delivered and canceled orders, when the caller asks about an earlier one"),
  }),

  async run({ order_number, include_past }, call) {
    const guest = requireGuest(call);

    let query = call.db
      .from("orders")
      .select("id, status, allergies, other_allergies, deliver_at")
      .eq("guest_id", guest.id);

    if (order_number !== undefined) {
      query = query.eq("id", order_number);
    } else if (!include_past) {
      query = query.not("status", "in", "(delivered,canceled)");
    }

    const { data: orders } = await query.throwOnError();
    if (order_number !== undefined && orders.length === 0) {
      throw new ToolRefusal("This room has no order with that number.");
    }
    if (orders.length === 0) {
      return { room: guest.room, orders: [] };
    }

    const orderIds = orders.map((o) => o.id);
    const { data: allItems } = await call.db
      .from("order_items")
      .select("order_id, menu_item_id, quantity, note, unit_price_usd")
      .in("order_id", orderIds)
      .throwOnError();

    const { data: menu } = await call.db.from("menu_items").select("id, name").throwOnError();
    const dishNames = new Map<string, string>(menu.map((dish) => [dish.id as string, dish.name as string]));

    return {
      room: guest.room,
      orders: orders.map((order) => {
        const items = allItems
          .filter((item) => item.order_id === order.id)
          .map((item) => ({
            menu_item_id: item.menu_item_id as string,
            name: dishNames.get(item.menu_item_id as string) ?? (item.menu_item_id as string),
            quantity: Number(item.quantity),
            note: (item.note as string | null) ?? undefined,
            unit_price_usd: Number(item.unit_price_usd),
          }));

        return {
          order_number: order.id,
          status: order.status,
          can_modify: order.status === "received",
          can_cancel: order.status === "received",
          items,
          total_usd: items.reduce((sum, item) => sum + item.unit_price_usd * item.quantity, 0),
          allergies: (order.allergies as string[] | null) ?? [],
          other_allergies: (order.other_allergies as string | null) ?? undefined,
          deliver_at: formatHotelTime(order.deliver_at),
        };
      }),
    };
  },
});
