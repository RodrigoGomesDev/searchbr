import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SearchIndex, crc32, idf, type IndexFile, type Manifest } from '@searchbr/core';
import { describe, expect, it } from 'vitest';
import { FileSource } from '../src/files.ts';
import { IndexBuilder } from '../src/indexer.ts';
import { findPII, stripPII } from '../src/pii.ts';
import { chooseSnippets, splitSentences } from '../src/snippets.ts';
import { htmlToText } from '../src/text.ts';

describe('htmlToText', () => {
  it('splits title, headings and body, and drops scripts, nav and footer', () => {
    const page = htmlToText(`<!doctype html><html><head><title>Vestibular &ndash; Unicamp</title>
      <style>.a{}</style><script>var x = "<p>não</p>";</script></head><body>
      <nav><a href="/">Início</a><ul><li>Menu</li></ul></nav>
      <header><h1>Calendário <em>2027</em></h1></header>
      <p>Inscri&ccedil;&otilde;es de 1º de agosto.</p><h2>Provas</h2><div>Duas fases<br>com redação</div>
      <img src="x.png" alt="Mapa dos locais"><!-- comentário --><select><option>SP</option></select>
      <table><tr><td>a</td><td>b</td></tr></table>
      <footer>Rodapé <nav>links</nav> fim</footer><p>Depois do rodapé</p></body></html>`);
    expect(page.title).toBe('Vestibular – Unicamp');
    expect(page.headings.split('\n').filter(Boolean)).toEqual(['Calendário 2027', 'Provas']);
    expect(page.body).toContain('Inscrições de 1º de agosto.');
    expect(page.body).toContain('Duas fases\ncom redação');
    expect(page.body).toContain('Mapa dos locais');
    expect(page.body).toContain('Depois do rodapé');
    for (const gone of ['não', 'Início', 'Menu', 'comentário', 'SP', 'Rodapé', 'links', 'fim']) expect(page.body, gone).not.toContain(gone);
  });

  it('survives broken markup', () => {
    expect(htmlToText('<p>a < b and <b>bold</p><script>never closed').body).toBe('a < b and bold');
    expect(htmlToText('').body).toBe('');
  });
});

describe('PII filter', () => {
  const pii = [
    'fale com joao.silva@ufpr.br hoje',
    'contato: maria [at] unicamp [dot] br',
    'CPF 123.456.789-09',
    'CPF 12345678909',
    'CNPJ 12.345.678/0001-90',
    'CNPJ 12345678000190',
    'Tel. (41) 3360-5000',
    'tel 41 99999-9999',
    'ligue +55 41 3360 5000',
    'celular 99876-5432',
    'SAC 0800 123 4567',
  ];
  it.each(pii)('removes %s', (text) => {
    expect(findPII(text)).not.toBeNull();
    expect(findPII(stripPII(text))).toBeNull();
  });

  const safe = [
    'Ano letivo 2026-2027',
    'Prova em 01/02/2027 às 13h',
    'Lei nº 8.112/1990, art. 37',
    'R$ 1.500,00 por mês',
    '48.312 páginas de 1.204 sites',
    'CEP 80060-000',
    'Processo 0001234-56.2026.8.16.0001',
  ];
  it.each(safe)('keeps %s', (text) => {
    expect(findPII(text)).toBeNull();
    expect(stripPII(text)).toBe(text);
  });
});

describe('snippets', () => {
  it('splits on sentence ends and lines, ignoring short bits', () => {
    expect(splitSentences('Curto.\nEsta frase tem tamanho suficiente para entrar. Outra frase também longa o bastante aqui!')).toEqual([
      'Esta frase tem tamanho suficiente para entrar.',
      'Outra frase também longa o bastante aqui!',
    ]);
  });

  it('chooses sentences that cover the most frequent words, in page order, at most four', () => {
    const body = [
      'O vestibular da Unicamp tem duas fases e muitas provas.',
      'O restaurante universitário abre às sete horas da manhã.',
      'As datas do vestibular da Unicamp saem no edital oficial.',
      'A biblioteca central funciona de segunda a sexta-feira.',
      'Inscrições do vestibular da Unicamp vão até setembro deste ano.',
    ].join('\n');
    const picked = chooseSnippets(body, 'Vestibular');
    expect(picked.length).toBeGreaterThan(0);
    expect(picked.length).toBeLessThanOrEqual(4);
    expect(picked[0]).toContain('vestibular');
    expect(chooseSnippets('', 'Só título')).toEqual(['Só título']);
    expect(chooseSnippets(`${'palavra '.repeat(60)}.`, '')[0]!.length).toBeLessThanOrEqual(221);
  });
});

describe('build then query (end to end, by byte ranges)', () => {
  const pages: [string, { title: string; headings: string; body: string }][] = [
    ['https://comvest.unicamp.br/calendario', { title: 'Vestibular Unicamp: calendário', headings: 'Datas', body: 'As datas do vestibular Unicamp 2027 estão no edital oficial. Inscrições em agosto, provas em novembro e dezembro.' }],
    ['https://fuvest.br/datas', { title: 'Fuvest: datas', headings: 'Calendário', body: 'Datas do vestibular da Fuvest para a USP. Primeira fase em novembro.' }],
    ['https://www.gov.br/saude/sus', { title: 'Como funciona o SUS', headings: 'Atendimento', body: 'O Sistema Único de Saúde atende todos. Fale com joao@saude.gov.br ou (61) 3315-2425.' }],
    ['https://www.unicamp.br/ingresso', { title: 'Ingresso na Unicamp', headings: '', body: 'Formas de ingresso na graduação: vestibular, Enem e olimpíadas.' }],
  ];

  it('finds, ranks, explains and counts bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'searchbr-idx-'));
    const b = new IndexBuilder();
    for (const [url, text] of pages) b.add(url, text);
    const stats = b.write(dir);
    expect(stats.docs).toBe(4);

    // Manifest CRCs match the files.
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest;
    for (const [file, info] of Object.entries(manifest.files) as [IndexFile, { bytes: number; crc32: number }][]) {
      const data = new Uint8Array(readFileSync(join(dir, file)));
      expect(data.length).toBe(info.bytes);
      expect(crc32(data)).toBe(info.crc32);
    }

    const index = await SearchIndex.open(new FileSource(dir));
    const out = await index.search('datas do vestibular unicamp');
    expect(out.terms).toEqual(['datas', 'vestibular', 'unicamp']);
    expect(out.results[0]!.url).toBe('https://comvest.unicamp.br/calendario');
    expect(out.results.map((r) => r.url)).not.toContain('https://www.gov.br/saude/sus');
    expect(out.matched).toBe(3);
    expect(out.bytes).toBeGreaterThan(0);
    expect(out.reads.every((r) => r.file !== 'manifest.json')).toBe(true);
    // Scores are the sum of the explained parts (quantized wtf vs exact: close, not equal).
    const top = out.results[0]!;
    expect(top.why.reduce((a, t) => a + t.score, 0)).toBeCloseTo(top.score, 1);
    expect(top.why.find((t) => t.term === 'unicamp')!.idf).toBeCloseTo(idf(4, 2), 10);
    expect(top.snippet).toContain('vestibular');

    // At most maxPerSite results per host.
    const one = await index.search('vestibular', { maxPerSite: 1 });
    const hosts = one.results.map((r) => new URL(r.url).hostname);
    expect(new Set(hosts).size).toBe(hosts.length);

    // Words not in the index are reported, not fatal.
    const none = await index.search('zzzz');
    expect(none.missing).toEqual(['zzzz']);
    expect(none.results).toEqual([]);

    // A page whose address holds personal data is left out whole.
    const b2 = new IndexBuilder();
    expect(b2.add('https://x.gov.br/contato/maria%40x.gov.br', { title: 't', headings: '', body: 'texto' })).toBe(-1);
    expect(b2.skippedForPII).toBe(1);

    // Personal data never made it into the index.
    expect((await index.search('joao')).results).toEqual([]);
    expect((await index.search('3315')).results).toEqual([]);
    expect((await index.search('sus')).results[0]!.snippet).not.toContain('@');
  });
});
