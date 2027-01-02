import { z } from "zod";
import { isSameName, NO_BOOKING, normalizePhoneNumber } from "./room-helpers.ts";
import { defineTool, ToolRefusal } from "./tool.ts";

/**
 * Works in two steps, so no booking is lost without a yes:
 * 1. confirmed: false finds the booking and returns it to read back.
 * 2. confirmed: true cancels that same booking, once the caller has answered.
 */
export const cancelBooking = defineTool({
  name: "cancel_booking",
  description:
    "Cancel a held room booking. Requires the booking number, and the phone number and full name on the booking. First call it with confirmed false and read the booking back. After the caller says yes, call it again with confirmed true.",
  schema: z.object({
    booking_number: z.number().int(),
    phone_number: z.string().describe("Phone number used when holding the room"),
    guest_name: z.string().describe("Full name on the booking, as the caller says it"),
    confirmed: z.boolean().describe("True only after the caller said yes to canceling this booking"),
  }),

  async run({ booking_number, phone_number, guest_name, confirmed }, call) {
    const { data: booking } = await call.db
      .from("bookings")
      .select("id, guest_name, check_in, check_out, status")
      .eq("id", booking_number)
      .eq("phone_number", normalizePhoneNumber(phone_number))
      .maybeSingle()
      .throwOnError();
    if (!booking || !isSameName(booking.guest_name, guest_name)) throw new ToolRefusal(NO_BOOKING);
    if (booking.status !== "held") throw new ToolRefusal(`It cannot be canceled. Its status is ${booking.status}.`);

    const details = String(booking_number);
    const pending = call.pendingCancellation;
    if (!confirmed || pending?.details !== details) {
      call.pendingCancellation = { details, turn: call.turn };
      return {
        canceled: false,
        booking_number,
        guest_name: booking.guest_name as string,
        check_in: booking.check_in as string,
        check_out: booking.check_out as string,
        next: "Read this booking back and ask whether to cancel it.",
      };
    }
    if (pending.turn === call.turn) {
      throw new ToolRefusal("The caller has not answered yet. Ask whether to cancel the booking and wait for a yes.");
    }

    call.pendingCancellation = undefined;
    // Only a booking that is still held, in case the front desk changed it in the meantime.
    const { data: canceled } = await call.db
      .from("bookings")
      .update({ status: "canceled" })
      .eq("id", booking_number)
      .eq("status", "held")
      .select("id")
      .throwOnError();
    if (!canceled.length) throw new ToolRefusal("It cannot be canceled. The front desk has just changed it.");
    return { canceled: true, booking_number };
  },
});
