import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { MAX_TOKEN_LENGTH, fold, tokenize } from '../src/tokenize.ts';

describe('fold', () => {
  it('drops accents and case from Portuguese words', () => {
    expect(fold('Ação Pão AVÓ Ç órgão')).toBe('acao pao avo c orgao');
  });

  it('decomposes compatibility characters', () => {
    expect(fold('1º lugar, 2ª fase, m², ﬁm')).toBe('1o lugar, 2a fase, m2, fim');
  });
});

describe('tokenize', () => {
  it('splits on anything that is not a letter or a digit', () => {
    expect(tokenize('Vestibular Unicamp: datas!')).toEqual(['vestibular', 'unicamp', 'datas']);
  });

  it('splits hyphenated words', () => {
    expect(tokenize('guarda-chuva e bem-te-vi')).toEqual(['guarda', 'chuva', 'e', 'bem', 'te', 'vi']);
  });

  it('keeps numbers', () => {
    expect(tokenize('Enem 2027 custa R$ 10')).toEqual(['enem', '2027', 'custa', 'r', '10']);
  });

  it('does not guess thousands or decimal marks', () => {
    expect(tokenize('1.204 sites, 3,5 km')).toEqual(['1', '204', 'sites', '3', '5', 'km']);
  });

  it('keeps letters and digits glued together', () => {
    expect(tokenize('1º turno, covid19, H2O')).toEqual(['1o', 'turno', 'covid19', 'h2o']);
  });

  it('handles apostrophes and quotes as separators', () => {
    expect(tokenize('d’água "pingo" d\'oeste')).toEqual(['d', 'agua', 'pingo', 'd', 'oeste']);
  });

  it('drops words longer than the limit', () => {
    const long = 'a'.repeat(MAX_TOKEN_LENGTH + 1);
    expect(tokenize(`ok ${long} fim`)).toEqual(['ok', 'fim']);
    expect(tokenize('b'.repeat(MAX_TOKEN_LENGTH))).toHaveLength(1);
  });

  it('returns nothing for empty or punctuation-only text', () => {
    expect(tokenize('')).toEqual([]);
    expect(tokenize(' -- ... !!! ')).toEqual([]);
  });

  it('is stable: tokenizing the joined tokens gives the same tokens', async () => {
    await fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 200 }), (text) => {
        const once = tokenize(text);
        expect(tokenize(once.join(' '))).toEqual(once);
      }),
    );
  });

  it('only ever outputs folded, non-empty words', async () => {
    await fc.assert(
      fc.property(fc.string({ unit: 'grapheme', maxLength: 200 }), (text) => {
        for (const word of tokenize(text)) {
          expect(word.length).toBeGreaterThan(0);
          expect(fold(word)).toBe(word);
          expect(word).toMatch(/^[\p{L}\p{N}]+$/u);
        }
      }),
    );
  });
});
