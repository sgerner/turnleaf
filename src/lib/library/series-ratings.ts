/**
 * The signed-in user's own Kavita series ratings (0.5..5) and review text.
 *
 * Ratings come with every series list refresh; review text comes from one
 * extra request. Both are kept for the active server in a single preference so
 * the library can show and sort by them offline.
 */
export const SERIES_RATINGS_PREFERENCE_KEY = 'seriesRatings';
export const RATING_BADGES_PREFERENCE_KEY = 'libraryRatingBadges';

const MAX_ENTRIES = 20_000;
const MAX_REVIEW_LENGTH = 4000;

export interface SeriesRatings {
  serverId: string;
  ratings: ReadonlyMap<number, number>;
  reviews: ReadonlyMap<number, string>;
}

export function emptySeriesRatings(serverId: string): SeriesRatings {
  return { serverId, ratings: new Map(), reviews: new Map() };
}

function usableRating(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return Math.min(5, Math.round(value * 10) / 10);
}

function usableSeriesId(value: unknown): number | null {
  const id = typeof value === 'string' ? Number(value) : value;
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function ratingsFromSeries(
  series: readonly { id: number; userRating?: number }[],
): Map<number, number> {
  const ratings = new Map<number, number>();
  for (const item of series) {
    const rating = usableRating(item.userRating);
    if (rating !== null && ratings.size < MAX_ENTRIES) ratings.set(item.id, rating);
  }
  return ratings;
}

export function reviewsFromList(
  reviews: readonly { seriesId: number; body: string }[],
): Map<number, string> {
  const result = new Map<number, string>();
  for (const review of reviews) {
    const body = review.body.trim().slice(0, MAX_REVIEW_LENGTH);
    if (body && result.size < MAX_ENTRIES) result.set(review.seriesId, body);
  }
  return result;
}

function sameMap<V>(a: ReadonlyMap<number, V>, b: ReadonlyMap<number, V>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

export function sameSeriesRatings(a: SeriesRatings, b: SeriesRatings): boolean {
  return (
    a.serverId === b.serverId && sameMap(a.ratings, b.ratings) && sameMap(a.reviews, b.reviews)
  );
}

export function serializeSeriesRatings(value: SeriesRatings): string {
  return JSON.stringify({
    v: 1,
    serverId: value.serverId,
    ratings: Object.fromEntries(value.ratings),
    reviews: Object.fromEntries(value.reviews),
  });
}

/** Saved ratings for `serverId`; anything malformed or saved for another server reads as empty. */
export function parseSeriesRatings(
  value: string | null | undefined,
  serverId: string,
): SeriesRatings {
  const empty = emptySeriesRatings(serverId);
  if (!value) return empty;
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch {
    return empty;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  const record = raw as Record<string, unknown>;
  if (record.v !== 1 || record.serverId !== serverId) return empty;
  const ratings = new Map<number, number>();
  const reviews = new Map<number, string>();
  if (record.ratings && typeof record.ratings === 'object' && !Array.isArray(record.ratings)) {
    for (const [key, rating] of Object.entries(record.ratings as Record<string, unknown>)) {
      const id = usableSeriesId(key);
      const usable = usableRating(rating);
      if (id !== null && usable !== null && ratings.size < MAX_ENTRIES) ratings.set(id, usable);
    }
  }
  if (record.reviews && typeof record.reviews === 'object' && !Array.isArray(record.reviews)) {
    for (const [key, body] of Object.entries(record.reviews as Record<string, unknown>)) {
      const id = usableSeriesId(key);
      if (id === null || typeof body !== 'string') continue;
      const trimmed = body.trim().slice(0, MAX_REVIEW_LENGTH);
      if (trimmed && reviews.size < MAX_ENTRIES) reviews.set(id, trimmed);
    }
  }
  return { serverId, ratings, reviews };
}

/** Defaults on; only an explicit "false" hides the cover rating badges. */
export function parseRatingBadgesSetting(value: string | null | undefined): boolean {
  return value !== 'false';
}

const formatters = new Map<string, Intl.NumberFormat>();

/** A rating as shown to the user, e.g. "4.5"; whole numbers drop the decimal. */
export function formatRating(rating: number, locale?: string): string {
  const key = locale ?? '';
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    formatters.set(key, formatter);
  }
  return formatter.format(rating);
}
