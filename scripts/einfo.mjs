/**
 * La única forma en que este repositorio llama a EInfo (1.17.0): qué PubMed se está midiendo. Devuelve su
 * versión diaria y su total de registros, o null si no se pudo saber. Es contexto del barrido, nunca una
 * comprobación: sin ella los filtros se miden igual.
 */

export const EINFO_URL = 'https://eutils.ncbi.nlm.nih.gov/entrez/eutils/einfo.fcgi';

export async function pubmedVersion({ params = {}, fetcher = fetch, timeoutMs = 20000 } = {}) {
  try {
    const response = await fetcher(EINFO_URL, {
      method: 'POST', body: new URLSearchParams({ ...params, db: 'pubmed', retmode: 'json', version: '2.0' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const info = (await response.json())?.einforesult?.dbinfo?.[0];
    return typeof info?.dbbuild === 'string' && /^[0-9]+$/.test(info.count) ? { dbbuild: info.dbbuild, count: Number(info.count) } : null;
  } catch {
    return null;
  }
}
