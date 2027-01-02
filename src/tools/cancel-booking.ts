import { z } from "zod";
import { normalizePhoneNumber } from "./room-helpers.ts";
import { defineTool, ToolRefusal } from "./tool.ts";

export const cancelBooking = defineTool({
  name: "cancel_booking",
  description: "Cancel a held room booking. Requires the booking number and the phone number on the booking.",
  schema: z.object({
    booking_number: z.number().int(),
    phone_number: z.string().describe("Phone number used when holding the room"),
  }),

  async run({ booking_number, phone_number }, call) {
    const phoneNumber = normalizePhoneNumber(phone_number);

    // Atomic check-and-update on status = 'held' and matching phone_number.
    const { data: canceled } = await call.db
      .from("bookings")
      .update({ status: "canceled" })
      .eq("id", booking_number)
      .eq("phone_number", phoneNumber)
      .eq("status", "held")
      .select("id")
      .throwOnError();
    if (canceled.length) return { canceled: true, booking_number };

    const { data: booking } = await call.db
      .from("bookings")
      .select("status")
      .eq("id", booking_number)
      .eq("phone_number", phoneNumber)
      .maybeSingle()
      .throwOnError();
    throw new ToolRefusal(
      booking
        ? `It cannot be canceled. Its status is ${booking.status}.`
        : "No booking matches that number and phone number.",
    );
  },
});
