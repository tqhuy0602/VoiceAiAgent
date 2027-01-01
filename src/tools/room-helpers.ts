import { ToolRefusal } from "./tool.ts";

export const HOTEL_TIME_ZONE = "America/New_York";
export const MAX_STAY_NIGHTS = 30;

const MS_PER_DAY = 86_400_000;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Returns today's calendar date (YYYY-MM-DD) in the hotel's local timezone. */
export function todayInHotelTimeZone(now: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: HOTEL_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** Strictly parses a YYYY-MM-DD string into UTC midnight ms, rejecting impossible dates like 2027-02-30. */
function parseIsoDateUtc(value: string, label: string): number {
  const match = ISO_DATE_RE.exec(value.trim());
  if (!match) {
    throw new ToolRefusal(`${label} must be a valid date in YYYY-MM-DD format.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month || check.getUTCDate() !== day) {
    throw new ToolRefusal(`${label} is not a real calendar date.`);
  }
  return utc;
}

/** Validates check-in/check-out dates against the hotel's local date and stay limits. */
export function parseAndValidateStay(checkInRaw: string, checkOutRaw: string, now: Date) {
  const checkIn = checkInRaw.trim();
  const checkOut = checkOutRaw.trim();
  const checkInMs = parseIsoDateUtc(checkIn, "Check-in date");
  const checkOutMs = parseIsoDateUtc(checkOut, "Check-out date");

  const today = todayInHotelTimeZone(now);
  if (checkIn < today) {
    throw new ToolRefusal(`Check-in date cannot be in the past. Today at the hotel is ${today}.`);
  }

  const nights = Math.round((checkOutMs - checkInMs) / MS_PER_DAY);
  if (nights <= 0) {
    throw new ToolRefusal("Check-out date must be after check-in date.");
  }
  if (nights > MAX_STAY_NIGHTS) {
    throw new ToolRefusal(`Stays longer than ${MAX_STAY_NIGHTS} nights must be arranged with the front desk.`);
  }

  return { checkIn, checkOut, nights };
}

export interface BookingDateSpan {
  check_in: string;
  check_out: string;
  status?: string;
}

/**
 * Computes the highest number of rooms occupied on any single night in [checkIn, checkOut).
 * Using per-night peak occupancy prevents over-counting back-to-back bookings in the same window.
 */
export function countPeakOccupancy(bookings: readonly BookingDateSpan[], checkIn: string, checkOut: string): number {
  const active = bookings.filter((b) => b.status !== "canceled" && b.check_in < checkOut && b.check_out > checkIn);
  if (!active.length) return 0;

  const startMs = parseIsoDateUtc(checkIn, "Check-in date");
  const endMs = parseIsoDateUtc(checkOut, "Check-out date");
  let peak = 0;

  for (let ms = startMs; ms < endMs; ms += MS_PER_DAY) {
    const night = new Date(ms).toISOString().slice(0, 10);
    let occupied = 0;
    for (const booking of active) {
      if (booking.check_in <= night && booking.check_out > night) {
        occupied += 1;
      }
    }
    if (occupied > peak) peak = occupied;
  }

  return peak;
}

export function formatBookingSms(details: {
  bookingNumber: number;
  roomTypeName: string;
  checkIn: string;
  checkOut: string;
  nights: number;
  totalUsd: number;
}): string {
  const nightLabel = details.nights === 1 ? "1 night" : `${details.nights} nights`;
  return `The Harbor Grand: Booking #${details.bookingNumber} is held for ${details.roomTypeName} (${details.checkIn} to ${details.checkOut}, ${nightLabel}, $${details.totalUsd}). No card required until check-in.`;
}
