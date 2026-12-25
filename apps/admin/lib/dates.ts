/** Manually picked dates are stored as midnight UTC and have no real time, so show the day only */
export function formatTransactionDate(value: string): string {
  const date = new Date(value);
  return date.getTime() % 86_400_000 === 0
    ? date.toLocaleDateString(undefined, { timeZone: "UTC" })
    : date.toLocaleString();
}

/** Calendar day in Pakistan as YYYY-MM-DD, the format date inputs use */
export function toDateInputValue(value: string | Date): string {
  return new Date(value).toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" });
}
