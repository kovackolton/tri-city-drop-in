// Shared by self ratings, administrator ratings and organizer rating displays.
export const skillRatings = [
  { value: 1, label: 'Beginner' },
  { value: 2, label: 'Casual' },
  { value: 3, label: 'Intermediate' },
  { value: 4, label: 'Advanced' },
  { value: 5, label: 'Competitive' }
] as const;

export function skillRatingLabel(value: number | null | undefined): string {
  const rating = skillRatings.find(rating => rating.value === value);
  return rating ? `${rating.value} - ${rating.label}` : 'Not rated';
}
