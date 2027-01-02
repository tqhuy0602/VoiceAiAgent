import type { Database } from "../tools/database.ts";
import { todayInHotelTimeZone } from "../tools/room-helpers.ts";

export const transitions = { received: "preparing", preparing: "delivered" } as const;
export type Stage = keyof typeof transitions;
export type CheckInResult = "ok" | "not_found" | "wrong_status" | "wrong_date" | "room_occupied";

export function liveBoard(db: Database) {
  return {
    async snapshot() {
      const [orders, bookings] = await Promise.all([
        db.from("orders").select(`
          id,status,deliver_at,allergies,other_allergies,guests(room_number),
          order_items(id,quantity,note,unit_price_usd,menu_item_id,menu_items(name))
        `).order("id", { ascending: false }).limit(100).abortSignal(AbortSignal.timeout(8000)).throwOnError(),
        db.from("bookings").select(`
          id,status,room_number,guest_name,phone_number,check_in,check_out,nights,num_guests,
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
    /** The database checks the booking and the room, and saves everything in one step. */
    async checkIn(id: number, roomNumber: string, lastName: string) {
      const { data } = await db.rpc("check_in_booking", {
        p_booking_id: id, p_room_number: roomNumber, p_last_name: lastName, p_today: todayInHotelTimeZone(new Date()),
      }).abortSignal(AbortSignal.timeout(8000)).throwOnError();
      return data as CheckInResult;
    },
    /** Ends the stay: the guest can no longer order by phone, and the room is free for the next one. */
    async checkOut(id: number) {
      const { data } = await db.rpc("check_out_booking", { p_booking_id: id })
        .abortSignal(AbortSignal.timeout(8000)).throwOnError();
      return data as boolean;
    },
  };
}
