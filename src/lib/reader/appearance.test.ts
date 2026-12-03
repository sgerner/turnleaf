import { describe, expect, it } from 'vitest';
import { defaultAppearance, parseAppearance, serializeAppearance } from './appearance';

describe('appearance serialization', () => {
  it('round trips supported preferences', () => {
    const dark = {
      ...defaultAppearance,
      mode: 'dark' as const,
      fontSize: 22,
      paragraphSpacing: 2,
      letterSpacing: 0.16,
      wordSpacing: 0.2,
      textIndent: 1.5,
    };
    expect(parseAppearance(serializeAppearance(dark))).toEqual(dark);
  });

  it('bounds unsafe numeric values', () => {
    expect(
      parseAppearance(
        '{"fontSize":200,"lineHeight":0,"paragraphSpacing":9,"letterSpacing":1,"wordSpacing":1,"textIndent":9,"margin":120,"bottomMargin":200}',
      ),
    ).toMatchObject({
      fontSize: 34,
      lineHeight: 1.2,
      paragraphSpacing: 2,
      letterSpacing: 0.2,
      wordSpacing: 0.25,
      textIndent: 2,
      margin: 56,
      bottomMargin: 64,
    });
    expect(
      parseAppearance(
        '{"fontSize":4,"lineHeight":5,"paragraphSpacing":-1,"letterSpacing":-1,"wordSpacing":-1,"textIndent":-1,"margin":0,"bottomMargin":-8}',
      ),
    ).toMatchObject({
      fontSize: 14,
      lineHeight: 2,
      paragraphSpacing: 0,
      letterSpacing: 0,
      wordSpacing: 0,
      textIndent: 0,
      margin: 8,
      bottomMargin: 0,
    });
  });

  it('defaults letter, word, and indent spacing for older saved appearances and ignores inherited prototype keys', () => {
    expect(parseAppearance('{}').letterSpacing).toBe(defaultAppearance.letterSpacing);
    expect(parseAppearance('{}').wordSpacing).toBe(defaultAppearance.wordSpacing);
    expect(parseAppearance('{}').textIndent).toBe(defaultAppearance.textIndent);
    expect(
      parseAppearance(
        '{"paragraphSpacing":2.0,"letterSpacing":0.16,"wordSpacing":0.2,"textIndent":1.2}',
      ),
    ).toMatchObject({
      paragraphSpacing: 2,
      letterSpacing: 0.16,
      wordSpacing: 0.2,
      textIndent: 1.2,
    });

    const protoKey = 'textIndent';
    Object.defineProperty(Object.prototype, protoKey, {
      value: 1.8,
      configurable: true,
      writable: true,
    });
    try {
      expect(parseAppearance('{}').textIndent).toBe(defaultAppearance.textIndent);
    } finally {
      Reflect.deleteProperty(Object.prototype, protoKey);
    }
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
          mode: 'sepia',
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
          keepAwake: 1,
          volumeButtons: 'true',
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
});
