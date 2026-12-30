/**
 * A moment as a short line says it, in the browser's timezone: its time alone when it falls today, else its day and
 * time («Jan 2, 14:05»), so a moment days away or already gone is never shown as a bare clock time.
 */
export function shortWhen(at: number, now: number = Date.now()): string {
  const date = new Date(at);
  const today = new Date(now).toDateString() === date.toDateString();
  return today ? date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : date.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
