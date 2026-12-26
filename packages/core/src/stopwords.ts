/**
 * Very common words, already folded (no accents). They stay in the index (5.7% of postings in the spike), but a
 * query with other words drops them before planning reads. A query made only of stopwords keeps them.
 */
export const STOPWORDS: ReadonlySet<string> = new Set(
  (
    'a o as os um uma uns umas de da do das dos d em na no nas nos num numa e ou que se ao aos para pra por pelo pela ' +
    'pelos pelas com sem sob sobre entre ate apos como mais mas muito ja nao sim seu sua seus suas ele ela eles elas ' +
    'isso isto esse essa este esta aquele aquela lhe me te nos vos foi ser era tem ter ha the of and to in for on is are'
  ).split(' '),
);
