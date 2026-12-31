/**
 * A moment as a short line says it, in the browser's timezone: its time alone when it falls today, else its day and
 * time («Jan 2, 14:05»), so a moment days away or already gone is never shown as a bare clock time.
 */
export function shortWhen(at: number, now: number = Date.now()): string {
  const date = new Date(at);
  const today = new Date(now).toDateString() === date.toDateString();
  // In English, whatever the browser's language (the page around it is): «14:05», «2 Jan, 14:05».
  const time = date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return today ? time : `${date.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${time}`;
}
