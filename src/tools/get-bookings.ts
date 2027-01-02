import { z } from "zod";
import { normalizePhoneNumber } from "./room-helpers.ts";
import { defineTool, ToolRefusal } from "./tool.ts";

export const getBookings = defineTool({
  name: "get_bookings",
  description: "Check room bookings using the caller's phone number, with an optional booking number.",
  schema: z.object({
    phone_number: z.string().describe("Phone number used when holding the room"),
    booking_number: z.number().int().optional().describe("Leave out to list active bookings for this phone number"),
    include_canceled: z.boolean().default(false).describe("Include canceled bookings when listing"),
  }),

  async run({ phone_number, booking_number, include_canceled }, call) {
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

    const { data: bookings } = await query.throwOnError();
    if (booking_number !== undefined && bookings.length === 0) {
      throw new ToolRefusal("No booking matches that number and phone number.");
    }
    if (bookings.length === 0) {
      return { phone_number: phoneNumber, bookings: [] };
    }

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
