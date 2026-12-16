import { describe, expect, it } from 'vitest';
import {
  emptySeriesRatings,
  formatRating,
  parseRatingBadgesSetting,
  parseSeriesRatings,
  ratingsFromSeries,
  reviewsFromList,
  sameSeriesRatings,
  serializeSeriesRatings,
} from './series-ratings';

describe('series ratings', () => {
  it('collects only rated series from a series list', () => {
    const ratings = ratingsFromSeries([
      { id: 1, userRating: 4.5 },
      { id: 2 },
      { id: 3, userRating: 0 },
      { id: 4, userRating: 9 },
    ]);
    expect([...ratings]).toEqual([
      [1, 4.5],
      [4, 5],
    ]);
  });

  it('round-trips through the saved preference for the same server only', () => {
    const saved = {
      serverId: 'server-a',
      ratings: new Map([
        [1, 4.5],
        [2, 3],
      ]),
      reviews: reviewsFromList([
        { seriesId: 1, body: ' Great slow burn ' },
        { seriesId: 2, body: '' },
      ]),
    };
    const text = serializeSeriesRatings(saved);
    const parsed = parseSeriesRatings(text, 'server-a');
    expect(sameSeriesRatings(parsed, saved)).toBe(true);
    expect(parsed.reviews.get(1)).toBe('Great slow burn');
    expect(parsed.reviews.has(2)).toBe(false);
    expect(parseSeriesRatings(text, 'server-b').ratings.size).toBe(0);
  });

  it('reads malformed saved values as empty and drops bad entries', () => {
    expect(parseSeriesRatings('{', 's').ratings.size).toBe(0);
    expect(parseSeriesRatings('[]', 's').ratings.size).toBe(0);
    expect(parseSeriesRatings(null, 's').ratings.size).toBe(0);
    const parsed = parseSeriesRatings(
      JSON.stringify({
        v: 1,
        serverId: 's',
        ratings: { 1: 4, x: 3, 2: 'high', 3: -1 },
        reviews: { 1: 'ok', 4: 7 },
      }),
      's',
    );
    expect([...parsed.ratings]).toEqual([[1, 4]]);
    expect([...parsed.reviews]).toEqual([[1, 'ok']]);
  });

  it('detects changes and formats ratings', () => {
    const empty = emptySeriesRatings('s');
    expect(sameSeriesRatings(empty, emptySeriesRatings('s'))).toBe(true);
    expect(sameSeriesRatings(empty, emptySeriesRatings('t'))).toBe(false);
    expect(sameSeriesRatings(empty, { ...empty, ratings: new Map([[1, 2]]) })).toBe(false);
    expect(formatRating(4, 'en')).toBe('4');
    expect(formatRating(4.5, 'en')).toBe('4.5');
    expect(formatRating(4.5, 'de')).toBe('4,5');
  });

  it('shows cover badges unless switched off', () => {
    expect(parseRatingBadgesSetting(undefined)).toBe(true);
    expect(parseRatingBadgesSetting('true')).toBe(true);
    expect(parseRatingBadgesSetting('false')).toBe(false);
  });
});
