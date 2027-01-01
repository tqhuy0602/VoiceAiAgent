import { z } from "zod";
import { type BookingDateSpan, countPeakOccupancy, formatBookingSms, parseAndValidateStay } from "./room-helpers.ts";
import { deliverSms, normalizePhoneNumber } from "./sms.ts";
import { defineTool, ToolRefusal } from "./tool.ts";

/**
 * Works in two steps, so no room is held without a yes:
 * 1. confirmed: false checks availability and price, and returns a summary to read back.
 * 2. confirmed: true holds the room once the caller has answered, then triggers SMS confirmation.
 */
export const createBooking = defineTool({
  name: "create_booking",
  description:
    "Hold a hotel room without taking payment. Does not require check_guest. First call it with confirmed false and read the summary back. After the caller says yes, call it again with the same details and confirmed true.",
  schema: z.object({
    room_type_id: z.string().describe("A room type ID from check_rooms"),
    check_in: z.string().describe("Check-in date in YYYY-MM-DD format"),
    check_out: z.string().describe("Check-out date in YYYY-MM-DD format"),
    num_guests: z.number().int().min(1).max(10),
    guest_name: z.string().trim().min(2).describe("Guest full name for the reservation"),
    phone_number: z.string().describe("Phone number for the SMS confirmation"),
    special_requests: z.string().optional().describe("Optional requests such as high floor or late check-in"),
    confirmed: z.boolean().describe("True only after the caller said yes to the summary"),
  }),

  async run({ confirmed, ...booking }, call) {
    const { checkIn, checkOut, nights } = parseAndValidateStay(
      booking.check_in,
      booking.check_out,
      call.now?.() ?? new Date(),
    );
    const phoneNumber = normalizePhoneNumber(booking.phone_number);
    const guestName = booking.guest_name.trim();
    const specialRequests = booking.special_requests?.trim() || undefined;

    // Step 1: check room type, capacity, live availability, and price from the database.
    const { data: room } = await call.db
      .from("room_types")
      .select("id, name, max_guests, price_per_night_usd, total_rooms, is_available")
      .eq("id", booking.room_type_id)
      .maybeSingle()
      .throwOnError();

    if (!room) throw new ToolRefusal(`${booking.room_type_id} is not a valid room type.`);
    if (!room.is_available) throw new ToolRefusal(`${room.name} is not available right now.`);
    if (booking.num_guests > Number(room.max_guests)) {
      throw new ToolRefusal(`${room.name} fits up to ${room.max_guests} guests.`);
    }

    const { data: overlapping } = await call.db
      .from("bookings")
      .select("check_in, check_out, status")
      .eq("room_type_id", room.id)
      .neq("status", "canceled")
      .lt("check_in", checkOut)
      .gt("check_out", checkIn)
      .throwOnError();

    const peak = countPeakOccupancy(overlapping as BookingDateSpan[], checkIn, checkOut);
    if (peak >= Number(room.total_rooms)) {
      throw new ToolRefusal(`${room.name} is sold out for those dates.`);
    }

    const nightlyRate = Number(room.price_per_night_usd);
    const totalUsd = nightlyRate * nights;
    const summary = {
      room_type_id: room.id as string,
      room_type_name: room.name as string,
      check_in: checkIn,
      check_out: checkOut,
      nights,
      num_guests: booking.num_guests,
      price_per_night_usd: nightlyRate,
      total_usd: totalUsd,
      guest_name: guestName,
      phone_number: phoneNumber,
      special_requests: specialRequests,
    };

    // Step 2: hold only what was read back, and only after the caller has spoken again.
    const details = JSON.stringify(summary);
    const pending = call.pendingBooking;
    if (!confirmed || pending?.details !== details) {
      call.pendingBooking = { details, turn: call.turn };
      return {
        saved: false,
        ...summary,
        next: "Read this back and ask for a yes. Remind the caller that no card is needed to hold the room.",
      };
    }
    if (pending.turn === call.turn) {
      throw new ToolRefusal("The caller has not answered yet. Read the booking details back and wait for a yes.");
    }

    call.pendingBooking = undefined;
    const { data: saved } = await call.db
      .from("bookings")
      .insert({
        room_type_id: room.id,
        guest_id: call.guest?.id ?? null,
        guest_name: guestName,
        phone_number: phoneNumber,
        check_in: checkIn,
        check_out: checkOut,
        num_guests: booking.num_guests,
        nights,
        total_usd: totalUsd,
        special_requests: specialRequests ?? null,
        status: "held",
      })
      .select("id")
      .single()
      .throwOnError();

    const smsBody = formatBookingSms({
      bookingNumber: saved.id,
      roomTypeName: room.name as string,
      checkIn,
      checkOut,
      nights,
      totalUsd,
    });
    const sms = await deliverSms(call, phoneNumber, smsBody);

    return {
      saved: true,
      booking_number: saved.id,
      status: "held",
      ...summary,
      sms_sent: sms.sent,
      sms_mocked: sms.mocked,
      sms_note: sms.mocked
        ? "SMS confirmation is currently mocked (not sent to a real phone yet). Give the caller the booking number aloud."
        : sms.sent
          ? "SMS confirmation sent."
          : "SMS confirmation could not be sent right now. Give the caller the booking number aloud.",
    };
  },
});
