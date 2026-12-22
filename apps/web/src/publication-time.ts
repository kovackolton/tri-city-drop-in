// datetime-local has no timezone; explicitly interpret it in the venue timezone.
export function venueLocalTime(value: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value));
  const part = (name: string) => parts.find(part => part.type === name)?.value;
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
}
export function venueLocalInstant(value: string, timezone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const target = Date.parse(value + ':00Z');
  if (!Number.isFinite(target)) return null;
  if (new Date(target).toISOString().slice(0, 16) !== value) return null;
  let guess = target;
  for (let attempt = 0; attempt < 5; attempt++) {
    const rendered = venueLocalTime(new Date(guess).toISOString(), timezone);
    const difference = target - Date.parse(rendered + ':00Z');
    if (!difference) {
      // For a repeated fall-back time, use the earliest matching occurrence.
      for (const minutes of [120, 90, 60, 30]) {
        const earlier = new Date(guess - minutes * 60000).toISOString();
        if (venueLocalTime(earlier, timezone) === value) return earlier;
      }
      return new Date(guess).toISOString();
    }
    guess += difference;
  }
  return null; // A skipped spring-forward time must be chosen again.
}
