import { ValidateBy, ValidationOptions } from "class-validator";

const PAKISTAN_TIME_ZONE = "Asia/Karachi";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ONE_MINUTE_MS = 60_000;

/** Calendar day in Pakistan as YYYY-MM-DD */
function pakistanDay(date: Date): string {
  return date.toLocaleDateString("en-CA", { timeZone: PAKISTAN_TIME_ZONE });
}

/** Rejects dates after today (Pakistan time). Any time today is allowed. */
export function IsNotFutureDay(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: "isNotFutureDay",
      validator: {
        validate: (value) =>
          value instanceof Date &&
          !Number.isNaN(value.getTime()) &&
          pakistanDay(value) <= pakistanDay(new Date()),
        defaultMessage: () => "Sale date cannot be in the future",
      },
    },
    options,
  );
}

/**
 * Build a Prisma date range from query strings. Plain dates (YYYY-MM-DD) cover the
 * whole day in Pakistan time, so "to" includes that day; full timestamps are used as is.
 */
export function buildDateRange(dateFrom?: string, dateTo?: string): { gte?: Date; lte?: Date } | undefined {
  if (!dateFrom && !dateTo) return undefined;
  return {
    ...(dateFrom && { gte: new Date(DATE_ONLY.test(dateFrom) ? `${dateFrom}T00:00:00.000+05:00` : dateFrom) }),
    ...(dateTo && { lte: new Date(DATE_ONLY.test(dateTo) ? `${dateTo}T23:59:59.999+05:00` : dateTo) }),
  };
}

/** Match orders by sale date, falling back to createdAt for older rows without one */
export function saleDateInRange(range: { gte?: Date; lte?: Date }) {
  return { OR: [{ saleDate: range }, { saleDate: null, createdAt: range }] };
}

/**
 * Match the payment made at the time of sale, which moves with the sale date.
 * Later instalments keep the day they were received.
 */
export function paidAtSale(order: { saleDate: Date | null; createdAt: Date }) {
  const soldAt = (order.saleDate ?? order.createdAt).getTime();
  return {
    createdAt: { lte: new Date(order.createdAt.getTime() + ONE_MINUTE_MS) },
    OR: [
      { transactionDate: null },
      { transactionDate: { gte: new Date(soldAt - ONE_MINUTE_MS), lte: new Date(soldAt + ONE_MINUTE_MS) } },
    ],
  };
}
