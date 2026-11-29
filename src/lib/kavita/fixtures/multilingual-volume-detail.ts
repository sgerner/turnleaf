import type { KavitaChapter, KavitaSeriesDetail } from '../types';

function chapter(
  id: number,
  volumeId: number,
  pages: number,
  titleName: string,
  writerName: string,
  summary: string,
  bytes: number,
): KavitaChapter {
  return {
    id,
    title: titleName,
    titleName,
    volumeId,
    pages,
    pagesRead: 0,
    summary,
    format: 3,
    files: [{ id: id * 10, bytes, extension: '.epub', format: 3 }],
    writers: [{ name: writerName }],
    lastReadingProgressUtc: '0001-01-01T00:00:00',
  };
}

// Multilingual SeriesDetail fixture exercising Devanagari vowel signs, Japanese
// voiced kana, and accented Latin metadata through Kavita volume mapping.
export const multilingualVolumeDetail = {
  specials: [],
  chapters: [],
  volumes: [
    {
      id: 301,
      chapters: [
        chapter(
          3101,
          301,
          12,
          'किताब और कहानियाँ',
          'प्रेमचंद',
          '<p>देवनागरी मात्राओं और हिन्दी साहित्य का संग्रह।</p>',
          412800,
        ),
      ],
    },
    {
      id: 302,
      chapters: [
        chapter(
          3102,
          302,
          18,
          'ぎんこう物語',
          '夏目漱石',
          '<p>濁点を含む日本語かなタイトルと著者名の検証。</p>',
          528400,
        ),
      ],
    },
    {
      id: 303,
      chapters: [
        chapter(
          3103,
          303,
          15,
          'Café des Rêves',
          'Émile Zola',
          '<p>Édition française avec accents préservés.</p>',
          389120,
        ),
      ],
    },
  ],
  storylineChapters: [],
} satisfies KavitaSeriesDetail;
