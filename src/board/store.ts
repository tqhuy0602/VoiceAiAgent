import type { Database } from "../tools/database.ts";

export const transitions = { received: "preparing", preparing: "delivered" } as const;
export type Stage = keyof typeof transitions;

export function liveBoard(db: Database) {
  return {
    async snapshot() {
      const [orders, bookings] = await Promise.all([
        db.from("orders").select(`
          id,status,deliver_at,allergies,other_allergies,guests(room_number),
          order_items(id,quantity,note,unit_price_usd,menu_item_id,menu_items(name))
        `).order("id", { ascending: false }).limit(100).abortSignal(AbortSignal.timeout(8000)).throwOnError(),
        db.from("bookings").select(`
          id,status,guest_name,phone_number,check_in,check_out,nights,num_guests,
          total_usd,special_requests,room_types(name)
        `).order("id", { ascending: false }).limit(100).abortSignal(AbortSignal.timeout(8000)).throwOnError(),
      ]);
      return { orders: orders.data, bookings: bookings.data };
    },
    async advance(id: number, from: Stage) {
      const { data } = await db.from("orders").update({ status: transitions[from] })
        .eq("id", id).eq("status", from).select("id").abortSignal(AbortSignal.timeout(8000)).throwOnError();
      return data.length === 1;
    },
  };
}
