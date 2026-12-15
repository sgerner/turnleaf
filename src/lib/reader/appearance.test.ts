import { describe, expect, it } from 'vitest';
import {
  defaultAppearance,
  parseAppearance,
  readingColorScheme,
  serializeAppearance,
} from './appearance';

describe('appearance serialization', () => {
  it('round trips supported preferences', () => {
    const dark = {
      ...defaultAppearance,
      mode: 'dark' as const,
      fontSize: 22,
      letterSpacing: 0.08,
      wordSpacing: 0.12,
    };
    expect(parseAppearance(serializeAppearance(dark))).toEqual(dark);

    const system = {
      ...defaultAppearance,
      mode: 'system' as const,
    };
    expect(parseAppearance(serializeAppearance(system))).toEqual(system);
  });

  it('defaults page animation on and keeps an explicit opt-out', () => {
    expect(parseAppearance('{}').pageAnimation).toBe(true);
    expect(parseAppearance('{"pageAnimation":false}').pageAnimation).toBe(false);
    expect(parseAppearance('{"pageAnimation":0}').pageAnimation).toBe(true);
  });

  it('round trips the sepia reading mode and maps it to a light color scheme', () => {
    const sepia = { ...defaultAppearance, mode: 'sepia' as const };
    expect(parseAppearance(serializeAppearance(sepia))).toEqual(sepia);
    expect(readingColorScheme('sepia')).toBe('light');
    expect(readingColorScheme('light')).toBe('light');
    expect(readingColorScheme('dark')).toBe('dark');
  });

  it('defaults the reading-details clock on and keeps an explicit opt-out', () => {
    expect(parseAppearance('{}').showClock).toBe(true);
    expect(parseAppearance('{"showClock":false}').showClock).toBe(false);
    expect(parseAppearance('{"showClock":"no"}').showClock).toBe(true);
    expect(parseAppearance('{}').footerLeft).toBe('chapter');
    expect(parseAppearance('{"footerLeft":"clock"}').footerLeft).toBe('clock');
    expect(parseAppearance('{"footerLeft":"weather"}').footerLeft).toBe('chapter');
    expect(parseAppearance('{}').footerStyle).toBe('bar');
    expect(parseAppearance('{"footerStyle":"subtle"}').footerStyle).toBe('subtle');
    expect(parseAppearance('{"footerStyle":"bar"}').footerStyle).toBe('bar');
    expect(parseAppearance('{"footerStyle":"floating"}').footerStyle).toBe('bar');
    expect(parseAppearance('{"footerStyle":true}').footerStyle).toBe('bar');
    expect(
      parseAppearance(serializeAppearance({ ...defaultAppearance, footerStyle: 'subtle' }))
        .footerStyle,
    ).toBe('subtle');
    expect(parseAppearance('{}').footerVisibility).toBe('tapped');
    expect(parseAppearance('{"footerVisibility":"always"}').footerVisibility).toBe('always');
    expect(parseAppearance('{"footerVisibility":"tapped"}').footerVisibility).toBe('tapped');
    expect(parseAppearance('{"footerVisibility":"sometimes"}').footerVisibility).toBe('tapped');
    expect(parseAppearance('{"footerVisibility":true}').footerVisibility).toBe('tapped');
    expect(
      parseAppearance(
        serializeAppearance({
          ...defaultAppearance,
          footerStyle: 'subtle',
          footerVisibility: 'always',
        }),
      ).footerVisibility,
    ).toBe('always');
  });

  it('defaults the reader orientation to automatic and keeps a valid lock', () => {
    expect(parseAppearance('{}').orientation).toBe('auto');
    expect(parseAppearance('{"orientation":"landscape"}').orientation).toBe('landscape');
    expect(parseAppearance('{"orientation":"portrait"}').orientation).toBe('portrait');
    expect(parseAppearance('{"orientation":"sideways"}').orientation).toBe('auto');
  });

  it('defaults the reading-details progress display to the page', () => {
    expect(parseAppearance('{}').progressDisplay).toBe('page');
    expect(parseAppearance('{"progressDisplay":"bookTime"}').progressDisplay).toBe('bookTime');
    expect(parseAppearance('{"progressDisplay":"chapterTime"}').progressDisplay).toBe(
      'chapterTime',
    );
    expect(parseAppearance('{"progressDisplay":"location"}').progressDisplay).toBe('page');
  });

  it('round trips dyslexic and publisher fontFamily presets and falls back on unknown values', () => {
    for (const fontFamily of ['book', 'sans', 'accessible', 'dyslexic', 'publisher'] as const) {
      const next = { ...defaultAppearance, fontFamily };
      expect(parseAppearance(serializeAppearance(next)).fontFamily).toBe(fontFamily);
    }

    expect(parseAppearance('{}').fontFamily).toBe(defaultAppearance.fontFamily);
    expect(parseAppearance('{"fontFamily":"comic-sans"}').fontFamily).toBe(
      defaultAppearance.fontFamily,
    );
    expect(parseAppearance('{"fontFamily":""}').fontFamily).toBe(defaultAppearance.fontFamily);
    expect(parseAppearance('{"fontFamily":null}').fontFamily).toBe(defaultAppearance.fontFamily);
    expect(parseAppearance('{"fontFamily":42}').fontFamily).toBe(defaultAppearance.fontFamily);
  });

  it('bounds unsafe numeric values', () => {
    expect(
      parseAppearance(
        '{"fontSize":200,"lineHeight":0,"paragraphSpacing":9,"letterSpacing":1,"wordSpacing":1,"margin":120,"bottomMargin":200}',
      ),
    ).toMatchObject({
      fontSize: 34,
      lineHeight: 1.2,
      paragraphSpacing: 2,
      letterSpacing: 0.2,
      wordSpacing: 0.25,
      margin: 56,
      bottomMargin: 64,
    });
    expect(
      parseAppearance(
        '{"fontSize":4,"lineHeight":5,"paragraphSpacing":-1,"letterSpacing":-1,"wordSpacing":-1,"margin":0,"bottomMargin":-8}',
      ),
    ).toMatchObject({
      fontSize: 14,
      lineHeight: 2,
      paragraphSpacing: 0,
      letterSpacing: 0,
      wordSpacing: 0,
      margin: 8,
      bottomMargin: 0,
    });
  });

  it('defaults letter and word spacing for older saved appearances', () => {
    expect(parseAppearance('{}').letterSpacing).toBe(defaultAppearance.letterSpacing);
    expect(parseAppearance('{}').wordSpacing).toBe(defaultAppearance.wordSpacing);
    expect(parseAppearance('{"letterSpacing":0.12,"wordSpacing":0.16}')).toMatchObject({
      letterSpacing: 0.12,
      wordSpacing: 0.16,
    });
  });

  it('falls back to defaults for non-numeric, null, NaN, and non-finite inputs', () => {
    expect(
      parseAppearance(
        '{"fontSize":"wide","lineHeight":"","paragraphSpacing":null,"letterSpacing":[],"wordSpacing":{},"margin":[],"bottomMargin":{}}',
      ),
    ).toMatchObject({
      fontSize: defaultAppearance.fontSize,
      lineHeight: defaultAppearance.lineHeight,
      paragraphSpacing: defaultAppearance.paragraphSpacing,
      letterSpacing: defaultAppearance.letterSpacing,
      wordSpacing: defaultAppearance.wordSpacing,
      margin: defaultAppearance.margin,
      bottomMargin: defaultAppearance.bottomMargin,
    });
    expect(
      parseAppearance(
        '{"fontSize":1e400,"lineHeight":-1e400,"paragraphSpacing":true,"letterSpacing":"nan","wordSpacing":false,"margin":"nan","bottomMargin":false}',
      ),
    ).toMatchObject({
      fontSize: defaultAppearance.fontSize,
      lineHeight: defaultAppearance.lineHeight,
      paragraphSpacing: defaultAppearance.paragraphSpacing,
      letterSpacing: defaultAppearance.letterSpacing,
      wordSpacing: defaultAppearance.wordSpacing,
      margin: defaultAppearance.margin,
      bottomMargin: defaultAppearance.bottomMargin,
    });
    expect(
      parseAppearance(
        JSON.stringify({
          mode: 'night',
          flow: 'infinite',
          columns: 'three',
          tapZones: 'diagonal',
          fontFamily: 'cursive',
          fontSize: null,
          lineHeight: 'invalid',
          paragraphSpacing: null,
          margin: 'NaN',
          bottomMargin: '',
          alignment: 'center',
          publisherStyles: 'no',
          hyphenation: 'yes',
          progressBar: null,
          pageAnimation: 'off',
          showClock: 'off',
          footerLeft: 1,
          footerStyle: 'none',
          footerVisibility: 'on',
          searchCloseBehavior: 'later',
          orientation: 'upside-down',
          progressDisplay: 7,
          readingShortcuts: 'no',
          keepAwake: 1,
          volumeButtons: 'true',
          invertHardwareButtons: 'true',
        }),
      ),
    ).toEqual(defaultAppearance);

    const parsedWithRawNaN = parseAppearance('{"margin":null,"paragraphSpacing":null}');
    expect(parsedWithRawNaN.margin).toBe(defaultAppearance.margin);
    expect(parsedWithRawNaN.paragraphSpacing).toBe(defaultAppearance.paragraphSpacing);
    expect(() => parsedWithRawNaN.paragraphSpacing.toFixed(1)).not.toThrow();

    expect(parseAppearance('null')).toEqual(defaultAppearance);
    expect(parseAppearance('{corrupt')).toEqual(defaultAppearance);
  });

  it('rounds saved page margins to a whole CSS pixel', () => {
    expect(parseAppearance('{"margin":24.6}').margin).toBe(25);
    expect(parseAppearance('{"margin":"42.4"}').margin).toBe(42);
  });

  it('defaults the bottom margin for older saved appearances', () => {
    expect(parseAppearance('{}').bottomMargin).toBe(defaultAppearance.bottomMargin);
    expect(parseAppearance('{"bottomMargin":-4}').bottomMargin).toBe(0);
  });

  it('defaults the progress bar on', () => {
    expect(parseAppearance('{}').progressBar).toBe(true);
    expect(parseAppearance('{"progressBar":false}').progressBar).toBe(false);
  });

  it('defaults reading shortcuts on while preserving an explicit opt-out', () => {
    expect(defaultAppearance.readingShortcuts).toBe(true);
    expect(parseAppearance('{}').readingShortcuts).toBe(true);
    expect(parseAppearance('{"readingShortcuts":null}').readingShortcuts).toBe(true);
    expect(parseAppearance('{"readingShortcuts":false}').readingShortcuts).toBe(false);
  });

  it('defaults keeping the screen awake off', () => {
    expect(parseAppearance('{}').keepAwake).toBe(false);
    expect(parseAppearance('{"keepAwake":true}').keepAwake).toBe(true);
  });

  it('defaults publisher styles on while preserving an explicit opt-out', () => {
    expect(defaultAppearance.publisherStyles).toBe(true);
    expect(parseAppearance('{}').publisherStyles).toBe(true);
    expect(parseAppearance('{"publisherStyles":true}').publisherStyles).toBe(true);
    expect(parseAppearance('{"publisherStyles":null}').publisherStyles).toBe(true);
    expect(parseAppearance('{"publisherStyles":false}').publisherStyles).toBe(false);
  });

  it('defaults volume buttons off while preserving an explicit opt-in', () => {
    expect(defaultAppearance.volumeButtons).toBe(false);
    expect(parseAppearance('{}').volumeButtons).toBe(false);
    expect(parseAppearance('{"volumeButtons":true}').volumeButtons).toBe(true);
    expect(parseAppearance('{"volumeButtons":false}').volumeButtons).toBe(false);
  });

  it('defaults hardware button inversion off while preserving an explicit opt-in', () => {
    expect(defaultAppearance.invertHardwareButtons).toBe(false);
    expect(parseAppearance('{}').invertHardwareButtons).toBe(false);
    expect(parseAppearance('{"invertHardwareButtons":true}').invertHardwareButtons).toBe(true);
    expect(parseAppearance('{"invertHardwareButtons":false}').invertHardwareButtons).toBe(false);
    expect(parseAppearance('{"invertHardwareButtons":1}').invertHardwareButtons).toBe(false);
    expect(
      parseAppearance(serializeAppearance({ ...defaultAppearance, invertHardwareButtons: true }))
        .invertHardwareButtons,
    ).toBe(true);
  });

  it('defaults reading flow to paginated and round trips continuous scroll mode', () => {
    expect(defaultAppearance.flow).toBe('paginated');
    expect(parseAppearance('{}').flow).toBe('paginated');
    expect(parseAppearance('{"flow":"scrolled"}').flow).toBe('scrolled');
    expect(parseAppearance('{"flow":"paginated"}').flow).toBe('paginated');
    expect(parseAppearance('{"flow":"invalid"}').flow).toBe('paginated');
    expect(
      parseAppearance(serializeAppearance({ ...defaultAppearance, flow: 'scrolled' })).flow,
    ).toBe('scrolled');
  });

  it('defaults paginated columns to auto, round trips single and two, and falls back on unknown values', () => {
    expect(defaultAppearance.columns).toBe('auto');
    expect(parseAppearance('{}').columns).toBe('auto');
    for (const columns of ['auto', 'single', 'two'] as const) {
      const next = { ...defaultAppearance, columns };
      expect(parseAppearance(serializeAppearance(next)).columns).toBe(columns);
    }
    expect(parseAppearance('{"columns":"three"}').columns).toBe('auto');
    expect(parseAppearance('{"columns":""}').columns).toBe('auto');
    expect(parseAppearance('{"columns":null}').columns).toBe('auto');
    expect(parseAppearance('{"columns":2}').columns).toBe('auto');
  });

  it('defaults screen dimming to 0, round trips valid values, and clamps out-of-range values to 0..0.75', () => {
    expect(defaultAppearance.dimming).toBe(0);
    expect(parseAppearance('{}').dimming).toBe(0);
    expect(parseAppearance('{"dimming":0.4}').dimming).toBe(0.4);
    expect(parseAppearance('{"dimming":0.75}').dimming).toBe(0.75);
    expect(
      parseAppearance(serializeAppearance({ ...defaultAppearance, dimming: 0.45 })).dimming,
    ).toBe(0.45);
    expect(parseAppearance('{"dimming":-0.25}').dimming).toBe(0);
    expect(parseAppearance('{"dimming":0.95}').dimming).toBe(0.75);
    expect(parseAppearance('{"dimming":2}').dimming).toBe(0.75);
    expect(parseAppearance('{"dimming":"0.5"}').dimming).toBe(0.5);
    expect(parseAppearance('{"dimming":""}').dimming).toBe(0);
    expect(parseAppearance('{"dimming":null}').dimming).toBe(0);
    expect(parseAppearance('{"dimming":"nan"}').dimming).toBe(0);
    expect(parseAppearance('{"dimming":1e400}').dimming).toBe(0);
    expect(parseAppearance('{"dimming":true}').dimming).toBe(0);
  });

  it('defaults search close behavior to ask, round trips each value, and rejects unknown values', () => {
    expect(defaultAppearance.searchCloseBehavior).toBe('ask');
    expect(parseAppearance('{}').searchCloseBehavior).toBe('ask');
    for (const searchCloseBehavior of ['ask', 'return', 'stay'] as const) {
      const next = { ...defaultAppearance, searchCloseBehavior };
      expect(parseAppearance(serializeAppearance(next)).searchCloseBehavior).toBe(
        searchCloseBehavior,
      );
    }
    for (const raw of ['"Return"', '"back"', '""', 'null', 'true', '1']) {
      expect(parseAppearance(`{"searchCloseBehavior":${raw}}`).searchCloseBehavior).toBe('ask');
    }
  });

  it('defaults tap zones to right-handed, round trips all presets, and falls back on unknown values', () => {
    expect(defaultAppearance.tapZones).toBe('right-handed');
    expect(parseAppearance('{}').tapZones).toBe('right-handed');
    for (const tapZones of [
      'right-handed',
      'left-handed',
      'top-bottom',
      'left-right',
      'disabled',
    ] as const) {
      const next = { ...defaultAppearance, tapZones };
      expect(parseAppearance(serializeAppearance(next)).tapZones).toBe(tapZones);
    }
    expect(parseAppearance('{"tapZones":"diagonal"}').tapZones).toBe('right-handed');
    expect(parseAppearance('{"tapZones":"Left-Right"}').tapZones).toBe('right-handed');
    expect(parseAppearance('{"tapZones":"left_right"}').tapZones).toBe('right-handed');
    expect(parseAppearance('{"tapZones":""}').tapZones).toBe('right-handed');
    expect(parseAppearance('{"tapZones":null}').tapZones).toBe('right-handed');
    expect(parseAppearance('{"tapZones":true}').tapZones).toBe('right-handed');
  });
});

it('preserves paragraph indent and clamps it at two em', () => {
  expect(parseAppearance('{"textIndent":1.25}').textIndent).toBe(1.25);
  expect(parseAppearance('{"textIndent":8}').textIndent).toBe(2);
});
