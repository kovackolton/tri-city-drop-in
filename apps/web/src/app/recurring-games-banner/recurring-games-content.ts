/* EDIT RECURRING GAME INFORMATION HERE, then deploy the app.
   Replace the example entry with your real recurring games. This is guidance,
   not a live event listing; do not include private or skill-restricted events.
   Any content change automatically reopens the banner for every signed-in user.
   No manual version bump, database reset or App Settings change is needed. */
export const recurringGamesContent = {
  title: 'Recurring popular games',
  introduction: 'Looking for a regular game? Keep these recurring sessions in mind when planning your week.',
  games: [
    { name: 'Midland Civic Arena hosted by Karen', schedule: 'Tuesdays + Thursdays', location: 'Midland Civic Arena', description: 'These games will release every Saturday leading up to them. Game times are 8:55pm-10:25pm' }
  ],
  note: 'Schedules can change. Check the event listings below for current dates, prices, availability and booking confirmation.'
} as const;

// A content fingerprint means editing any visible text automatically invalidates
// earlier dismissals. This is a content identifier, not authentication data.
export async function recurringGamesVersion(content: unknown = recurringGamesContent): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(content)));
  return 'v1-' + Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
