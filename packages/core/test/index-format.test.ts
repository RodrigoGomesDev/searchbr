import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { ByteReader, ByteWriter, crc32 } from '../src/codec.ts';
import {
  DEFAULT_BM25,
  DOC_RECORD_BYTES,
  decodeDocRecord,
  decodeLex,
  decodePostings,
  decodeRanks,
  decodeSnippets,
  decodeTermBlock,
  encodeDocRecord,
  encodeLex,
  encodePostings,
  encodeRanks,
  encodeSnippets,
  encodeTermBlock,
  WTF_SCALE,
} from '../src/format.ts';
import { pickSnippet, queryTerms } from '../src/query.ts';
import { bm25f, explainTerm, idf, lengthNorm, weightedTf } from '../src/scoring.ts';

describe('varint', () => {
  it('round-trips any safe non-negative integer', async () => {
    await fc.assert(
      fc.property(fc.array(fc.maxSafeNat(), { maxLength: 50 }), (values) => {
        const w = new ByteWriter(1);
        for (const v of values) w.varint(v);
        const r = new ByteReader(w.finish());
        expect(values.map(() => r.varint())).toEqual(values);
        expect(r.done).toBe(true);
      }),
    );
  });

  it('uses one byte below 128 and two below 16384', () => {
    const size = (v: number) => {
      const w = new ByteWriter();
      w.varint(v);
      return w.length;
    };
    expect([0, 127, 128, 16383, 16384].map(size)).toEqual([1, 1, 2, 2, 3]);
  });

  it('grows from zero capacity (found by the property test: it used to loop forever)', () => {
    const w = new ByteWriter(0);
    w.varint(300);
    w.string('ação');
    expect(new ByteReader(w.finish()).varint()).toBe(300);
  });

  it('rejects negative numbers and truncated data', () => {
    expect(() => new ByteWriter().varint(-1)).toThrow();
    expect(() => new ByteReader(new Uint8Array([0x80])).varint()).toThrow();
  });
});

describe('crc32', () => {
  it('matches the standard check value', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
  });
});

describe('record encodings round-trip', () => {
  it('term blocks with front coding, including accents and shared prefixes', () => {
    const entries = ['ação', 'acao', 'acordo', 'acordos', 'b', 'zebra'].sort().map((term, i) => ({ term, df: i + 1, postOffset: i * 1000, postLength: 7 + i }));
    expect(decodeTermBlock(encodeTermBlock(entries))).toEqual(entries);
  });

  it('term blocks for random sorted words', async () => {
    await fc.assert(
      fc.property(fc.uniqueArray(fc.string({ unit: 'grapheme', minLength: 1, maxLength: 12 }), { maxLength: 64 }), (words) => {
        const entries = [...words].sort().map((term, i) => ({ term, df: i, postOffset: i * 3, postLength: i }));
        expect(decodeTermBlock(encodeTermBlock(entries))).toEqual(entries);
      }),
    );
  });

  it('lex, postings, doc records and snippets', () => {
    const lex = [{ firstTerm: 'a', offset: 8, length: 100 }, { firstTerm: 'mão', offset: 108, length: 90 }];
    expect(decodeLex(encodeLex(lex))).toEqual(lex);

    const postings = [
      { doc: 3, tf: { title: 1, headings: 0, body: 4, anchor: 7 }, wtf: 2.5 },
      { doc: 900, tf: { title: 0, headings: 2, body: 0, anchor: 0 }, wtf: 1.015625 },
    ];
    expect(decodePostings(encodePostings(postings), 2)).toEqual(postings);
    // wtf is stored in steps of 1/WTF_SCALE
    expect(decodePostings(encodePostings([{ doc: 0, tf: { title: 0, headings: 0, body: 1, anchor: 0 }, wtf: 0.3 }]), 1)[0]!.wtf).toBeCloseTo(0.3, 1);
    expect(1 / WTF_SCALE).toBeLessThan(0.02);

    const w = new ByteWriter();
    const record = { snipOffset: 1234, snipLength: 99, length: { title: 7, headings: 30, body: 100_000, anchor: 12 }, linkingSites: 3, linkingPages: 70_000 };
    encodeDocRecord(w, record);
    expect(w.length).toBe(DOC_RECORD_BYTES);
    expect(decodeDocRecord(w.finish())).toEqual({ ...record, linkingPages: 65535 });

    const ranks = Uint8Array.from([0, 17, 255]);
    expect([...decodeRanks(encodeRanks(ranks))]).toEqual([0, 17, 255]);

    const snip = { url: 'https://x.gov.br/a', title: 'Ação', snippets: ['um', 'dois'] };
    expect(decodeSnippets(encodeSnippets(snip))).toEqual(snip);
  });

  it('refuses a file with the wrong header', () => {
    expect(() => decodeLex(new Uint8Array(16))).toThrow(/not a searchbr/);
  });
});

describe('BM25F', () => {
  it('equals classic BM25 for one field, by hand', () => {
    // N = 3, the word is in 1 page, tf 2 in a body as long as the average.
    const i = idf(3, 1);
    expect(i).toBeCloseTo(Math.log(1 + 2.5 / 1.5), 10);
    const wtf = weightedTf({ title: 0, headings: 0, body: 2, anchor: 0 }, { title: 0, headings: 0, body: 4, anchor: 0 }, { title: 1, headings: 1, body: 4, anchor: 0 }, DEFAULT_BM25);
    expect(wtf).toBe(2);
    expect(bm25f(wtf, i, 1.2)).toBeCloseTo((0.980829 * 2 * 2.2) / 3.2, 5);
  });

  it('boosts the title and punishes long fields', () => {
    expect(lengthNorm(0.75, 8, 4)).toBe(1.75);
    expect(lengthNorm(0, 800, 4)).toBe(1);
    const s = DEFAULT_BM25;
    const avg = { title: 5, headings: 10, body: 100, anchor: 0 };
    const inTitle = weightedTf({ title: 1, headings: 0, body: 0, anchor: 0 }, { title: 5, headings: 10, body: 100, anchor: 0 }, avg, s);
    const inBody = weightedTf({ title: 0, headings: 0, body: 1, anchor: 0 }, { title: 5, headings: 10, body: 100, anchor: 0 }, avg, s);
    const inLongBody = weightedTf({ title: 0, headings: 0, body: 1, anchor: 0 }, { title: 5, headings: 10, body: 1000, anchor: 0 }, avg, s);
    expect(inTitle).toBe(3 * inBody);
    expect(inLongBody).toBeLessThan(inBody);
    // Anchor text is never length-normalized: more sites linking with other words is not a penalty.
    const fromLinks = weightedTf({ title: 0, headings: 0, body: 0, anchor: 3 }, { title: 5, headings: 10, body: 100, anchor: 500 }, { ...avg, anchor: 0.2 }, s);
    expect(fromLinks).toBe(3 * s.boosts.anchor);
  });

  it('explains a score as parts that add up', () => {
    const e = explainTerm('unicamp', 10, 1000, { title: 1, headings: 1, body: 4, anchor: 0 }, { title: 6, headings: 12, body: 300, anchor: 0 }, { title: 6, headings: 12, body: 300, anchor: 0 }, DEFAULT_BM25);
    expect(e.fields.map((f) => f.field)).toEqual(['title', 'headings', 'body']);
    expect(e.fields.reduce((a, f) => a + f.score, 0)).toBeCloseTo(e.score, 10);
  });
});

describe('query words and snippets', () => {
  it('folds, dedupes and drops stopwords unless only stopwords are left', () => {
    expect(queryTerms('Datas do Vestibular da UNICAMP datas')).toEqual(['datas', 'vestibular', 'unicamp']);
    expect(queryTerms('o que é')).toEqual(['o', 'que', 'e']);
    expect(queryTerms('São Paulo')).toEqual(['sao', 'paulo']);
  });

  it('picks the stored sentence with the most query words', () => {
    const s = ['Inscrições abertas para o vestibular.', 'Calendário: datas do vestibular Unicamp.', 'Outra coisa.'];
    expect(pickSnippet(s, ['vestibular', 'unicamp', 'datas'])).toBe(s[1]);
    expect(pickSnippet(s, ['nada'])).toBe(s[0]);
    expect(pickSnippet([], ['x'])).toBe('');
  });
});
