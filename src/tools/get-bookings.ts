import { z } from "zod";
import { isSameName, NO_BOOKING, normalizePhoneNumber } from "./room-helpers.ts";
import { defineTool, ToolRefusal } from "./tool.ts";

export const getBookings = defineTool({
  name: "get_bookings",
  description: "Check room bookings. Requires the phone number and the full name on the booking.",
  schema: z.object({
    phone_number: z.string().describe("Phone number used when holding the room"),
    guest_name: z.string().describe("Full name on the booking, as the caller says it"),
    booking_number: z.number().int().optional().describe("Leave out to list all active bookings"),
    include_canceled: z.boolean().default(false).describe("Include canceled bookings when listing"),
  }),

  async run({ phone_number, guest_name, booking_number, include_canceled }, call) {
    const phoneNumber = normalizePhoneNumber(phone_number);

    let query = call.db
      .from("bookings")
      .select("id, room_type_id, guest_name, phone_number, check_in, check_out, num_guests, nights, total_usd, special_requests, status")
      .eq("phone_number", phoneNumber);

    if (booking_number !== undefined) {
      query = query.eq("id", booking_number);
    } else if (!include_canceled) {
      query = query.neq("status", "canceled");
    }

    const { data } = await query.throwOnError();
    const bookings = data.filter((booking) => isSameName(booking.guest_name, guest_name));
    if (bookings.length === 0) throw new ToolRefusal(NO_BOOKING);

    const { data: roomTypes } = await call.db.from("room_types").select("id, name").throwOnError();
    const roomNames = new Map<string, string>(roomTypes.map((room) => [room.id as string, room.name as string]));

    return {
      phone_number: phoneNumber,
      bookings: bookings.map((booking) => ({
        booking_number: booking.id,
        room_type_id: booking.room_type_id as string,
        room_type_name: roomNames.get(booking.room_type_id as string) ?? (booking.room_type_id as string),
        guest_name: booking.guest_name as string,
        check_in: booking.check_in as string,
        check_out: booking.check_out as string,
        nights: Number(booking.nights),
        num_guests: Number(booking.num_guests),
        total_usd: Number(booking.total_usd),
        special_requests: (booking.special_requests as string | null) ?? undefined,
        status: booking.status as string,
        can_cancel: booking.status === "held",
      })),
    };
  },
});
