#!/usr/bin/env node
/**
 * Pruebas de la lectura con recibo (`pubmed_fetch_exact`) y del comprobador de dossier
 * (`scripts/dossier-check.mjs`): las de §5 de la especificación 29-, con la adenda de Codex del 24/10.
 * Desde la 1.15.0, también las del cribado por PMID (`pubmed_summary_exact`): S1-S13.
 *
 * Uso:  node scripts/validate-reading.mjs        Sale 0 si todo pasa.
 *
 * Sin red. NCBI se sustituye por respuestas servidas como `Response` de verdad (con su flujo de bytes),
 * para que el límite de tamaño, el corte y el tiempo se prueben sobre la lectura real. Los registros son
 * SINTÉTICOS, con la estructura de PubMed (DOCTYPE, MedlineCitation, CommentsCorrections, ReferenceList…):
 * el repositorio no versiona texto de abstracts reales. El 24/10/2026 se pasó además el núcleo por los 27
 * registros reales de la batería con red (paso7-, fuera del repositorio): 27 con abstract, 2,35-4,73 KB
 * por registro y la peor tanda de cinco en 20,6 KB.
 *
 * Lo que NO prueban: que una superficie concreta conserve estas salidas al exportarlas, ni que ChatGPT
 * deje retirar el otro conector. Eso es la prueba de superficie de §5, que va aparte y con OK.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './exact-core.mjs';
import { parseXml, XmlError } from './xml-lite.mjs';
import { EFETCH_URL } from './efetch.mjs';
import { ESUMMARY_URL } from './esummary.mjs';
import { ABSTRACT_FORMAT, canonicalAbstract, checkCanonicalAbstract, utf8Length } from './abstract-canonical.mjs';
import { runFetch, fetchRequestError, sha256Bytes, MAX_STRUCTURED_BYTES, FETCH_RECEIPT_TYPE } from './fetch-core.mjs';
import { checkDossier, extractCandidates } from './dossier-check.mjs';
import { auditSurface, ncbiOnline, repoCatalog } from './audit-surface.mjs';
import { runSummary, summaryRequestError, parseJsonStrict, JsonStrictError, SUMMARY_RECEIPT_TYPE } from './summary-core.mjs';
import { createMcpHandler } from '../mcp/protocol.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pass = [];
const fail = [];
const check = (id, ok, detail) => (ok ? pass : fail).push(`${id}  ${detail}`);
const enc = (s) => new TextEncoder().encode(s);
const bytesOf = (o) => utf8Length(JSON.stringify(o));
const CTX = { plan_ref: 'plan-1/r1', read_id: 'l1' };

// --- Registros sintéticos con la forma de PubMed -----------------------------------------------------

const DOCTYPE = '<!DOCTYPE PubmedArticleSet PUBLIC "-//NLM//DTD PubMedArticle, 1st January 2025//EN" "https://dtd.nlm.nih.gov/ncbi/pubmed/out/pubmed_250101.dtd">';
const xmlSet = (...items) => `<?xml version="1.0" ?>\n${DOCTYPE}\n<PubmedArticleSet>\n${items.join('\n')}\n</PubmedArticleSet>\n`;
const sections = (list) => list.map((s) => `<AbstractText${s.label ? ` Label="${s.label}"` : ''}${s.cat ? ` NlmCategory="${s.cat}"` : ''}>${s.text}</AbstractText>`).join('');
function article({ pmid, title = `Synthetic trial ${pmid}.`, abstract = [{ label: 'BACKGROUND', cat: 'BACKGROUND', text: `Background of ${pmid}.` },
  { label: 'RESULTS', cat: 'RESULTS', text: `Result of ${pmid}: 59% vs 82% (P &lt; 0.01).` }], rawAbstract, other = [],
  doi = `10.5555/synthetic.${pmid}`, pubDate = '<Year>2020</Year><Month>Jan</Month><Day>05</Day>', types = ['Journal Article'], pmc = null }) {
  const abs = rawAbstract ?? (abstract ? `<Abstract>${sections(abstract)}</Abstract>` : '');
  return `<PubmedArticle><MedlineCitation Status="MEDLINE" Owner="NLM"><PMID Version="1">${pmid}</PMID>`
    + '<DateCompleted><Year>1999</Year><Month>01</Month><Day>01</Day></DateCompleted><DateRevised><Year>2024</Year><Month>02</Month><Day>02</Day></DateRevised>'
    + `<Article PubModel="Print"><Journal><ISSN IssnType="Print">0000-0000</ISSN><JournalIssue CitedMedium="Print"><Volume>1</Volume><PubDate>${pubDate}</PubDate></JournalIssue>`
    + `<Title>Synthetic Journal</Title></Journal><ArticleTitle>${title}</ArticleTitle><Pagination><MedlinePgn>1-9</MedlinePgn></Pagination>`
    + `<ELocationID EIdType="doi" ValidYN="Y">${doi}</ELocationID>${abs}<Language>eng</Language>`
    + `<PublicationTypeList>${types.map((t) => `<PublicationType UI="D016428">${t}</PublicationType>`).join('')}</PublicationTypeList></Article>`
    + '<CommentsCorrectionsList><CommentsCorrections RefType="CommentIn"><RefSource>Synthetic</RefSource><PMID Version="1">99999999</PMID></CommentsCorrections></CommentsCorrectionsList>'
    + other.map((o) => `<OtherAbstract Type="${o.type}" Language="${o.lang}">${sections(o.sections)}</OtherAbstract>`).join('')
    + `</MedlineCitation><PubmedData><History><PubMedPubDate PubStatus="pubmed"><Year>2020</Year></PubMedPubDate></History><ArticleIdList>`
    + `<ArticleId IdType="pubmed">${pmid}</ArticleId><ArticleId IdType="doi">${doi}</ArticleId>${pmc ? `<ArticleId IdType="pmc">${pmc}</ArticleId>` : ''}</ArticleIdList>`
    + '<ReferenceList><Reference><Citation>Synthetic reference.</Citation><ArticleIdList><ArticleId IdType="doi">10.9999/ref</ArticleId>'
    + '<ArticleId IdType="pubmed">88888888</ArticleId></ArticleIdList></Reference></ReferenceList></PubmedData></PubmedArticle>';
}
const book = (pmid) => `<PubmedBookArticle><BookDocument><PMID Version="1">${pmid}</PMID><ArticleIdList><ArticleId IdType="bookaccession">NBK1</ArticleId></ArticleIdList>`
  + '<Book><Publisher><PublisherName>Synthetic Press</PublisherName></Publisher><BookTitle book="x">Synthetic Book</BookTitle><PubDate><Year>2019</Year></PubDate></Book>'
  + `<ArticleTitle>Chapter ${pmid}</ArticleTitle><Abstract><AbstractText>Book chapter abstract.</AbstractText></Abstract><PublicationType UI="D016454">Review</PublicationType></BookDocument>`
  + `<PubmedBookData><ArticleIdList><ArticleId IdType="pubmed">${pmid}</ArticleId></ArticleIdList></PubmedBookData></PubmedBookArticle>`;

/** NCBI de prueba: sirve `body` (texto, bytes, función de la petición o flujo) y anota cada petición entregada. */
const sent = [];
const ncbi = (body, status = 200) => async (url, init = {}) => {
  sent.push({ url: String(url), method: init.method, body: init.body?.toString() ?? '' });
  const ids = new URLSearchParams(init.body?.toString() ?? '').get('id')?.split(',') ?? [];
  const value = typeof body === 'function' ? body(ids, init) : body;
  return value instanceof Response ? value : new Response(value, { status });
};
const byIds = (make) => ncbi((ids) => xmlSet(...ids.map((p) => make(p))));
const fetchWith = (pmids, fetcher, extra = {}) => runFetch(pmids, CTX, { fetcher, ...extra });
const resultOf = (receipt, pmid) => receipt.results.find((r) => r.requested_pmid === pmid);
const blocksOf = (r) => JSON.parse(r.abstract_canonical);

// --- F1. Entrada: rechazada antes de NCBI ------------------------------------------------------------

sent.length = 0;
const malas = {
  cero: [[], CTX], seis: [['1', '2', '3', '4', '5', '6'], CTX], repetido: [['12', '12'], CTX], numero: [[12], CTX],
  ceroIzquierda: [['0123'], CTX], espacio: [[' 123'], CTX], nulo: [[null], CTX], listaNula: [null, CTX],
  sinContexto: [['1'], undefined], contextoNulo: [['1'], null], claveAjena: [['1'], { ...CTX, text_offset: 0 }],
  sinReadId: [['1'], { plan_ref: 'p' }], readIdLargo: [['1'], { plan_ref: 'p', read_id: 'x'.repeat(41) }], planVacio: [['1'], { plan_ref: '  ', read_id: 'r' }],
};
const rechazadas = await Promise.all(Object.entries(malas).map(async ([k, [p, c]]) => {
  const error = fetchRequestError(p, c);
  let threw = false;
  try { await runFetch(p, c, { fetcher: ncbi(xmlSet()) }); } catch { threw = true; }
  return [k, error !== null && threw];
}));
check('F1', rechazadas.every(([, ok]) => ok) && sent.length === 0 && fetchRequestError(['1', '123456789'], CTX) === null,
  `entrada: cero o seis PMID, repetidos, números, ceros a la izquierda, espacios, null, contexto ausente, claves ajenas (continuación) o largas se rechazan antes de NCBI${
    rechazadas.some(([, ok]) => !ok) ? ` — mal: ${rechazadas.filter(([, ok]) => !ok).map(([k]) => k).join(', ')}` : ''}`);

// --- F2. Transporte: una petición EFetch, POST, lista exacta; la clave viaja y no aparece -------------

sent.length = 0;
const conClave = await fetchWith(['3', '1', '2'], byIds((p) => article({ pmid: p })), { apiKey: 'CLAVE-SECRETA', email: 'contacto@ejemplo.invalid', tool: 'herramienta' });
const cuerpo = new URLSearchParams(sent[0]?.body ?? '');
check('F2', sent.length === 1 && sent[0].method === 'POST' && sent[0].url === EFETCH_URL && !new URL(sent[0].url).search
  && cuerpo.get('db') === 'pubmed' && cuerpo.get('retmode') === 'xml' && cuerpo.get('id') === '3,1,2' && cuerpo.get('api_key') === 'CLAVE-SECRETA'
  && cuerpo.get('email') === 'contacto@ejemplo.invalid' && cuerpo.get('tool') === 'herramienta' && [...cuerpo.keys()].length === 6
  && !JSON.stringify(conClave).includes('CLAVE-SECRETA') && !JSON.stringify(conClave).includes('contacto@ejemplo.invalid')
  && conClave.request.api_key_used === true && conClave.request.email_used === true && conClave.transport.method === 'POST'
  && conClave.transport.raw_response_sha256 === createHash('sha256').update(xmlSet(article({ pmid: '3' }), article({ pmid: '1' }), article({ pmid: '2' }))).digest('hex'),
  'una sola petición EFetch por POST con db, retmode y la lista exacta en el cuerpo; clave y contacto viajan a NCBI y no al recibo; huella del cuerpo recibido');

// --- F3. Identidad y estados: por PMID, nunca por posición; un error nunca es una ausencia ------------

const desordenado = await fetchWith(['10', '20', '30'], ncbi(xmlSet(article({ pmid: '30' }), article({ pmid: '10' }), article({ pmid: '20' }))));
const faltante = await fetchWith(['10', '20'], ncbi(xmlSet(article({ pmid: '20' }))));
const mixto = await fetchWith(['10', '20'], ncbi(xmlSet(article({ pmid: '10' }), article({ pmid: '20', abstract: null }))));
const e500 = await fetchWith(['10', '20'], ncbi('fallo', 500));
const e429 = await fetchWith(['10'], ncbi('{"error":"API rate limit exceeded"}', 429));
const duplicado = await fetchWith(['10', '20'], ncbi(xmlSet(article({ pmid: '10' }), article({ pmid: '10' }), article({ pmid: '20' }))));
const inesperado = await fetchWith(['10'], ncbi(xmlSet(article({ pmid: '10' }), article({ pmid: '77' }))));
const libro = await fetchWith(['40'], ncbi(xmlSet(book('40'))));
const desconocido = await fetchWith(['10', '20'], ncbi(xmlSet(article({ pmid: '10' }), '<PubmedFutureArticle><PMID>20</PMID></PubmedFutureArticle>')));
const desconocidoSinPmid = await fetchWith(['10', '20'], ncbi(xmlSet(article({ pmid: '10' }), '<PubmedFutureArticle><X/></PubmedFutureArticle>')));
const raizRara = await fetchWith(['10'], ncbi('<?xml version="1.0" ?><eFetchResult><ERROR>Empty id list</ERROR></eFetchResult>'));
const sinPmid = await fetchWith(['10'], ncbi(xmlSet('<PubmedArticle><MedlineCitation><Article/></MedlineCitation></PubmedArticle>')));
const titulos = ['10', '20', '30'].map((p) => resultOf(desordenado, p)?.title);
const fallidos = [e500, e429, duplicado, inesperado, raizRara, sinPmid];
check('F3', desordenado.results.map((r) => r.requested_pmid).join() === '10,20,30' && titulos.join('|') === 'Synthetic trial 10.|Synthetic trial 20.|Synthetic trial 30.'
  && desordenado.status.record_identity === 'verified' && desordenado.status.delivery === 'complete'
  && resultOf(faltante, '10').record_status === 'not_found' && faltante.status.delivery === 'complete' && /pídelos solos/.test(faltante.problems.join(' '))
  && resultOf(mixto, '10').record_status === 'with_abstract' && resultOf(mixto, '20').record_status === 'without_abstract' && resultOf(mixto, '20').abstract_sha256 === null
  && fallidos.every((r) => r.status.delivery === 'failed' && r.status.record_identity === 'failed' && r.pending_pmids.length === 0
    && r.results.every((x) => x.record_status === 'error' && x.reason) && !r.results.some((x) => x.record_status === 'not_found'))
  && e429.results[0].reason === 'http_status' && e429.transport.http_status === 429 && duplicado.results[0].reason === 'identity_uncertain'
  && raizRara.failure.code === 'unexpected_root'
  && resultOf(libro, '40').record_status === 'with_abstract' && resultOf(libro, '40').record_type === 'PubmedBookArticle' && resultOf(libro, '40').publication_types.join() === 'Review'
  && desconocido.status.record_identity === 'unsupported' && resultOf(desconocido, '20').reason === 'unsupported_record' && resultOf(desconocido, '10').record_status === 'with_abstract'
  && desconocidoSinPmid.status.record_identity === 'unsupported' && resultOf(desconocidoSinPmid, '20').reason === 'identity_uncertain'
  && resultOf(desordenado, '10').dois.join() === '10.5555/synthetic.10',
  'orden cambiado, PMID faltante (no encontrado en ESTA respuesta), lote mixto, error global y 429, PMID duplicado o no pedido, libro, formato desconocido con y sin PMID: asociación por PMID y ningún error convertido en ausencia');

// --- F4. Secciones, marcado y XML: nada se pierde en silencio -------------------------------------------

const estructurado = await fetchWith(['50'], ncbi(xmlSet(article({ pmid: '50',
  title: 'Effect of CO<sub>2</sub> on m<sup>2</sup> &amp; <i>H. pylori</i>.',
  abstract: [{ label: 'METHODS', cat: 'METHODS', text: 'Line one\r\nline two\rline three.' },
    { label: 'RESULTS', cat: 'RESULTS', text: 'First <b>result</b> 1.73 m<sup>2</sup>; HbA<sub>1c</sub> &lt; 7%.' },
    { label: 'RESULTS', cat: 'RESULTS', text: 'Second <u>result</u> with Unicode: España, ó &#xf3; &#243; 🔬.' }],
  other: [{ type: 'Publisher', lang: 'spa', sections: [{ text: 'Resumen en espa&#xf1;ol.' }] }],
  pmc: 'PMC123' }))));
const e = resultOf(estructurado, '50');
const eb = e.record_status === 'with_abstract' ? blocksOf(e) : [];
const libre = resultOf(await fetchWith(['51'], ncbi(xmlSet(article({ pmid: '51', abstract: [{ text: 'Unstructured text.' }] })))), '51');
const conCopyright = resultOf(await fetchWith(['52'], ncbi(xmlSet(article({ pmid: '52',
  rawAbstract: '<Abstract><AbstractText>Text.</AbstractText><CopyrightInformation>&#xa9; 2020 Synthetic.</CopyrightInformation></Abstract>' })))), '52');
const formula = resultOf(await fetchWith(['53'], ncbi(xmlSet(article({ pmid: '53',
  abstract: [{ text: 'Equation <mml:math><mml:mi>x</mml:mi></mml:math> holds.' }] })))), '53');
const formulaTitulo = resultOf(await fetchWith(['54'], ncbi(xmlSet(article({ pmid: '54', title: 'A <mml:math><mml:mi>x</mml:mi></mml:math> title.' })))), '54');
const blanco = resultOf(await fetchWith(['55'], ncbi(xmlSet(article({ pmid: '55', abstract: [{ text: '  \n\t ' }] })))), '55');
const cdata = resultOf(await fetchWith(['56'], ncbi(xmlSet(article({ pmid: '56', abstract: [{ text: 'A <![CDATA[<raw> & text]]> end.' }] })))), '56');
const xmlMalos = {
  entidadDesconocida: xmlSet(article({ pmid: '57', abstract: [{ text: 'Bad &nbsp; entity.' }] })),
  subconjuntoInterno: '<?xml version="1.0"?><!DOCTYPE PubmedArticleSet [<!ELEMENT PubmedArticleSet ANY>]><PubmedArticleSet></PubmedArticleSet>',
  cruzado: xmlSet('<PubmedArticle><MedlineCitation><PMID>57</PMID></PubmedArticle></MedlineCitation>'),
  cortado: xmlSet(article({ pmid: '57' })).slice(0, 900),
  dosRaices: `${xmlSet()}<PubmedArticleSet></PubmedArticleSet>`,
  atributoRepetido: xmlSet('<PubmedArticle a="1" a="2"></PubmedArticle>'),
};
const fallosXml = await Promise.all(Object.entries(xmlMalos).map(async ([k, x]) => [k, (await fetchWith(['57'], ncbi(x))).failure?.code]));
const utf8Roto = await fetchWith(['58'], ncbi(new Uint8Array([...enc(xmlSet()).slice(0, 60), 0xff, 0xfe, ...enc(xmlSet()).slice(60)])));
const bom = await fetchWith(['59'], ncbi(new Uint8Array([0xef, 0xbb, 0xbf, ...enc(xmlSet(article({ pmid: '59' })))])));
check('F4', e.record_status === 'with_abstract' && e.abstract_format === ABSTRACT_FORMAT && eb.length === 2
  && e.title === 'Effect of CO_(2) on m^(2) & H. pylori.'
  && eb[0].kind === 'abstract' && eb[0].language === null && eb[0].sections.map((s) => s.label).join() === 'METHODS,RESULTS,RESULTS'
  && eb[0].sections[0].text === 'Line one\nline two\nline three.'
  && eb[0].sections[1].text === 'First result 1.73 m^(2); HbA_(1c) < 7%.'
  && eb[0].sections[2].text === 'Second result with Unicode: España, ó ó ó 🔬.'
  && eb[1].kind === 'other_abstract' && eb[1].language === 'spa' && eb[1].type === 'Publisher' && eb[1].sections[0].text === 'Resumen en español.' && eb[1].sections[0].label === null
  && e.abstract_canonical === canonicalAbstract(eb) && checkCanonicalAbstract(e.abstract_canonical).ok
  && e.abstract_bytes === utf8Length(e.abstract_canonical) && e.abstract_sha256 === createHash('sha256').update(e.abstract_canonical, 'utf8').digest('hex')
  && e.pmcids.join() === 'PMC123' && e.year === 2020 && e.publication_date.source === 'MedlineCitation/Article/Journal/JournalIssue/PubDate'
  && blocksOf(libre)[0].sections[0].label === null && blocksOf(libre)[0].sections[0].nlm_category === null
  && blocksOf(conCopyright)[0].copyright === '© 2020 Synthetic.'
  && formula.record_status === 'error' && formula.reason === 'unsupported_abstract_content' && formula.abstract_canonical === undefined
  && formulaTitulo.record_status === 'error' && formulaTitulo.reason === 'unsupported_markup'
  && blanco.record_status === 'without_abstract' && blanco.abstract_sha256 === null
  && blocksOf(cdata)[0].sections[0].text === 'A <raw> & text end.'
  && fallosXml.every(([, code]) => code === 'invalid_xml') && utf8Roto.failure?.code === 'invalid_encoding'
  && resultOf(bom, '59').record_status === 'with_abstract',
  `secciones en orden con RESULTS repetido, OtherAbstract aparte con idioma y tipo, entidades, CRLF, Unicode sin normalizar, ^() y _(), CDATA, copyright; fórmula = error, solo espacios = sin abstract; XML roto (${fallosXml.map(([k, c]) => `${k}:${c}`).join(', ')}) y UTF-8 inválido = fallo declarado`);

// Fechas: año del número, nunca de creación o revisión; una fecha textual ambigua conserva el texto.
const fecha = async (pd) => resultOf(await fetchWith(['60'], ncbi(xmlSet(article({ pmid: '60', pubDate: pd })))), '60');
const fechas = { medline: await fecha('<MedlineDate>2003 Jul-Aug</MedlineDate>'), ambigua: await fecha('<MedlineDate>1998 Dec-1999 Jan</MedlineDate>'),
  estacion: await fecha('<Year>2001</Year><Season>Spring</Season>'), sinFecha: await fecha('') };
check('F5', fechas.medline.year === 2003 && fechas.medline.publication_date.medline_date === '2003 Jul-Aug'
  && fechas.ambigua.year === null && fechas.ambigua.publication_date.medline_date === '1998 Dec-1999 Jan'
  && fechas.estacion.year === 2001 && fechas.estacion.publication_date.season === 'Spring'
  && fechas.sinFecha.year === null && fechas.sinFecha.publication_date.year === null && resultOf(desordenado, '10').year === 2020,
  'fecha de publicación con su origen: Year o una MedlineDate de un solo año; una ambigua conserva el texto con year null; nunca DateCompleted ni DateRevised');

// --- F6. Tamaño y entrega: registros atómicos, pendientes explícitos, nada cortado --------------------

const texto = (n, ch = 'a') => ch.repeat(n);
const grande = (p, n, ch) => article({ pmid: p, abstract: [{ label: 'RESULTS', cat: 'RESULTS', text: texto(n, ch) }] });
const cabe5 = await fetchWith(['1', '2', '3', '4', '5'], byIds((p) => grande(p, 3000)));
// 1 y 2 grandes (no caben juntos), 3 pequeño: el 2 queda pendiente y el 3 entra después de él.
const parcial = await fetchWith(['1', '2', '3'], byIds((p) => grande(p, p === '3' ? 200 : 13000)));
const solo = await fetchWith(['1', '2'], byIds((p) => grande(p, p === '1' ? 30000 : 200)));
// Comillas: 6.000 bytes en el XML, 24.000 en el recibo (se escapan dos veces); se mide DESPUÉS de escapar.
const escapes = await fetchWith(['1'], byIds((p) => grande(p, 6000, '&quot;')));
// Tres bytes por carácter: 9.000 caracteres caben contados como caracteres, no como bytes.
const multibyte = await fetchWith(['1'], byIds((p) => grande(p, 9000, '中')));
const recibos6 = [cabe5, parcial, solo, escapes, multibyte];
const verificaEntregados = (r) => r.results.filter((x) => x.record_status === 'with_abstract').every((x) => checkCanonicalAbstract(x.abstract_canonical).ok
  && createHash('sha256').update(x.abstract_canonical, 'utf8').digest('hex') === x.abstract_sha256 && x.abstract_bytes === utf8Length(x.abstract_canonical));
const tooLarge = (r, p) => resultOf(r, p)?.reason === 'record_too_large' && resultOf(r, p).record_bytes > MAX_STRUCTURED_BYTES - 3000
  && Number.isSafeInteger(resultOf(r, p).max_record_bytes) && resultOf(r, p).max_record_bytes < MAX_STRUCTURED_BYTES && resultOf(r, p).abstract_canonical === undefined;
check('F6', recibos6.every((r) => bytesOf(r) <= MAX_STRUCTURED_BYTES && verificaEntregados(r))
  && cabe5.status.delivery === 'complete' && cabe5.results.length === 5 && cabe5.pending_pmids.length === 0
  && parcial.status.delivery === 'partial' && parcial.results.map((x) => x.requested_pmid).join() === '1,3'
  && parcial.pending_pmids.map((x) => `${x.pmid}:${x.reason}`).join() === '2:response_size_limit'
  && solo.status.delivery === 'partial' && tooLarge(solo, '1') && resultOf(solo, '2').record_status === 'with_abstract' && solo.pending_pmids.length === 0
  && tooLarge(escapes, '1') && tooLarge(multibyte, '1') && utf8Length(texto(9000, '中')) > MAX_STRUCTURED_BYTES && 9000 < MAX_STRUCTURED_BYTES,
  `presupuesto de ${MAX_STRUCTURED_BYTES} bytes tras escapar: cinco que caben (${bytesOf(cabe5)} B) completos; parcial con pendiente intercalado en orden (${bytesOf(parcial)} B); `
  + 'el que no cabe solo es record_too_large con su tamaño, también por escapes o bytes multibyte; lo entregado verifica entero');

// Corte de red a mitad del cuerpo, cuerpo mayor que el límite y tiempo agotado: fallos, nunca un prefijo.
const flujo = (parts, { failAfter = null, hang = false } = {}) => new Response(new ReadableStream({
  async pull(ctrl) {
    if (parts.length) { ctrl.enqueue(enc(parts.shift())); return; }
    if (failAfter) { ctrl.error(new Error('conexión cortada')); return; }
    if (hang) await new Promise((r) => setTimeout(r, 10000));
    ctrl.close();
  },
}), { status: 200 });
const xmlEntero = xmlSet(article({ pmid: '1' }));
const corte = await fetchWith(['1'], ncbi(() => flujo([xmlEntero.slice(0, 500)], { failAfter: true })));
const enorme = await fetchWith(['1'], ncbi(() => flujo([xmlEntero, ' '.repeat(3000)])), { maxXmlBytes: 2000 });
const t0 = Date.now();
const lento = await fetchWith(['1'], ncbi(() => flujo([xmlEntero.slice(0, 500)], { hang: true })), { timeoutMs: 80 });
check('F7', corte.failure?.code === 'network' && corte.transport.raw_response_sha256 === null && corte.results[0].reason === 'network'
  && enorme.failure?.code === 'response_too_large' && enorme.transport.bytes_received > 2000 && enorme.transport.raw_response_sha256 === null
  && lento.failure?.code === 'timeout' && Date.now() - t0 < 5000
  && [corte, enorme, lento].every((r) => r.status.delivery === 'failed' && r.results.every((x) => x.record_status === 'error')),
  'corte de red a mitad del cuerpo, cuerpo mayor que el límite (medido al leer) y tiempo agotado durante la lectura: fallo explícito, sin huella ni registros');

// --- F8. El recibo: tipo, run, intento, contexto; la lectura no tiene query_integrity --------------------

const RUN = { contract_version: '1.14.0', repository_commit: 'c'.repeat(40) };
const conRun = await fetchWith(['10'], byIds((p) => article({ pmid: p })), { run: RUN });
const otroIntento = await fetchWith(['10'], byIds((p) => article({ pmid: p })), { run: RUN });
check('F8', conRun.receipt_type === FETCH_RECEIPT_TYPE && conRun.receipt_version === '1' && conRun.run === RUN
  && /^[0-9a-f-]{36}$/.test(conRun.attempt_id) && conRun.attempt_id !== otroIntento.attempt_id
  && conRun.request.context_sha256 === await sha256(JSON.stringify(CTX)) && conRun.request.declared_by === 'agent'
  && !('query_integrity' in conRun.status) && Object.keys(conRun.status).join() === 'record_identity,delivery'
  && Date.parse(conRun.received_at) <= Date.parse(conRun.executed_at) && Date.parse(conRun.executed_at) <= Date.parse(conRun.completed_at)
  && conRun.limits.max_pmids === 5 && conRun.limits.structured_content_max_bytes === MAX_STRUCTURED_BYTES
  && resultOf(conRun, '10').abstract_sha256 === resultOf(otroIntento, '10').abstract_sha256,
  'recibo: tipo y versión propios, el run del servidor tal cual, attempt_id por invocación, huella del contexto, tiempos ordenados; sin query_integrity');

// --- F9. XML: el analizador mínimo, contra sus casos de forma --------------------------------------------

const xmlOk = parseXml('<?xml version="1.0"?>\n<!-- c --><!DOCTYPE r SYSTEM "x.dtd"><r a="1 &amp; 2" b=\'&#10;\'><x/>t<![CDATA[]]><?pi y?></r>\n');
const xmlFallos = ['<r>', '<r></s>', '<r/><r/>', '<r/>texto', 'texto<r/>', '<r a=1/>', '<r a="<"/>', '<r>&amp</r>', '<r>&#0;</r>', '<r>]]></r>',
  '<!DOCTYPE r [<!ENTITY e "x">]><r>&e;</r>', '<r><!-- -- --></r>', `${'<a>'.repeat(300)}${'</a>'.repeat(300)}`]
  .filter((x) => { try { parseXml(x); return true; } catch (err) { return !(err instanceof XmlError); } });
check('F9', xmlOk.doctype?.systemId === 'x.dtd' && xmlOk.root.attrs.a === '1 & 2' && xmlOk.root.attrs.b === '\n'
  && xmlOk.root.children.length === 2 && xmlOk.root.children[1] === 't' && Object.getPrototypeOf(xmlOk.root.attrs) === null && xmlFallos.length === 0,
  `analizador XML: DOCTYPE reconocido sin cargarlo, entidades y atributos; sin cerrar, cruzado, dos raíces, texto fuera, entidad no definida, subconjunto interno o 300 niveles = XmlError${
    xmlFallos.length ? ` — aceptados: ${xmlFallos.join(' | ')}` : ''}`);

// --- F10-F12. Revisión de Codex del 25/10 (R6-R8): casos sintéticos de defensa del contrato, no respuestas
// observadas en NCBI real.

// F10 (R7). Caracteres fuera de XML en texto, CDATA, atributo o comentario, y declaraciones mal formadas o
// con otra codificación: XmlError. Las declaraciones válidas, también con comillas simples y standalone, pasan.
const r7Malos = { nulo: '<r>a\u0000b</r>', nuloEnCdata: '<r><![CDATA[a\u0001b]]></r>', nuloEnAtributo: '<r a="\u0002"/>', nuloEnComentario: '<r><!-- \u0003 --></r>',
  sustitutoSuelto: '<r>\ud800</r>', fffe: '<r>￾</r>', declaracionBasura: '<?xml nonsense?><r/>', declaracionSinVersion: '<?xml encoding="UTF-8"?><r/>',
  otraCodificacion: '<?xml version="1.0" encoding="ISO-8859-1"?><r/>' };
const r7Aceptados = Object.entries(r7Malos).filter(([, x]) => { try { parseXml(x); return true; } catch (err) { return !(err instanceof XmlError); } }).map(([k]) => k);
const r7Buenos = ['<?xml version="1.0" ?><r/>', "<?xml version='1.0' encoding='utf-8' standalone='yes'?><r/>", '<r>\t\n🔬</r>']
  .filter((x) => { try { parseXml(x); return false; } catch { return true; } });
const controlLiteral = await fetchWith(['11', '22'], ncbi(xmlSet(article({ pmid: '11', abstract: [{ text: 'a\u0000b' }] }))));
check('F10', r7Aceptados.length === 0 && r7Buenos.length === 0 && controlLiteral.failure?.code === 'invalid_xml'
  && controlLiteral.results.every((x) => x.record_status === 'error'),
  `caracteres no XML en texto, CDATA, atributo o comentario y declaraciones mal formadas o no UTF-8 se rechazan; las válidas pasan${
    r7Aceptados.length ? ` — aceptados: ${r7Aceptados.join(', ')}` : ''}${r7Buenos.length ? ` — rechazados por error: ${r7Buenos.length}` : ''}`);

// F11 (R6). Un <ERROR> de NCBI dentro del conjunto invalida la respuesta entera antes de atribuir registros o
// decidir ausencias, lleve o no un PMID dentro y venga o no con registros válidos.
const errorMixto = await fetchWith(['11', '22'], ncbi(xmlSet(article({ pmid: '11' }), '<ERROR>Provider failed</ERROR>')));
const errorConPmid = await fetchWith(['11', '22'], ncbi(xmlSet('<ERROR><PMID>11</PMID></ERROR>')));
check('F11', [errorMixto, errorConPmid].every((r) => r.failure?.code === 'ncbi_error' && r.status.delivery === 'failed'
  && r.status.record_identity === 'failed' && r.results.every((x) => x.record_status === 'error' && x.reason === 'ncbi_error'))
  && /Provider failed/.test(errorMixto.failure.message),
  'un <ERROR> dentro de PubmedArticleSet, con registros válidos o con un PMID dentro, es fallo de la llamada: ni registros ni ausencias certificados');

// F12 (R8). Lo que viene de la respuesta se acota en los diagnósticos: un nombre de 30.000 caracteres, una
// entidad o un <ERROR> enormes dan un recibo estructurado dentro del presupuesto, nunca una excepción.
const gigante = 'X'.repeat(30000);
const r8 = {
  nombre: await fetchWith(['11', '22'], ncbi(xmlSet(`<${gigante}/>`))),
  entidad: await fetchWith(['11'], ncbi(xmlSet(article({ pmid: '11', abstract: [{ text: `&${gigante};` }] })))),
  error: await fetchWith(['11'], ncbi(xmlSet(`<ERROR>${gigante}</ERROR>`))),
  marcado: await fetchWith(['11'], ncbi(xmlSet(article({ pmid: '11', abstract: [{ text: `<${gigante}/>` }] })))),
};
check('F12', Object.values(r8).every((r) => bytesOf(r) < 4000)
  && r8.nombre.status.record_identity === 'unsupported' && r8.nombre.results.every((x) => x.reason === 'identity_uncertain')
  && r8.entidad.failure?.code === 'invalid_xml' && r8.error.failure?.code === 'ncbi_error'
  && resultOf(r8.marcado, '11')?.reason === 'unsupported_abstract_content',
  `diagnósticos acotados: nombre, entidad, <ERROR> y marcado de 30.000 caracteres dan recibos estructurados de ${
    Object.values(r8).map(bytesOf).join(', ')} bytes`);

// F13 (1.16.0, 38- D9). La clave y el contacto no salen en NINGÚN diagnóstico de la lectura que venga de la
// respuesta, tampoco en el de un registro, y se ocultan antes de recortar, como en el cribado (S12). Hasta la
// 1.15.0 el texto de <ERROR> se recortaba a 200 antes de ocultar, y los detalles por registro no se ocultaban
// (32- §11). Por el MCP, en structuredContent y en su copia de texto. Credenciales ficticias.
const CLAVE13 = 'SYNTHKEY0123456789abcdef0123456789ab';
const CONTACTO13 = 'synthetic-contact@example.invalid';
const leer13 = async (cuerpo, pmids) => (await createMcpHandler({ fetcher: ncbi(cuerpo), apiKey: CLAVE13, email: CONTACTO13, run: { contract_version: 'x' } })(
  { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pubmed_fetch_exact', arguments: { pmids, context: CTX } } })).result;
const f13 = {
  errorLegible: await leer13(xmlSet(`<ERROR>temporary failure api_key=${CLAVE13} email=${CONTACTO13}</ERROR>`), ['11']),
  errorEnElBorde: await leer13(xmlSet(`<ERROR>${'x'.repeat(190)}${CLAVE13}</ERROR>`), ['11']),
  contactoEnElBorde: await leer13(xmlSet(`<ERROR>${'x'.repeat(190)}${CONTACTO13}</ERROR>`), ['11']),
  registro: await leer13(xmlSet(article({ pmid: '11', abstract: [{ text: `a <${CLAVE13}>b</${CLAVE13}>` }] }), article({ pmid: '22' })), ['11', '22']),
  registroEnElBorde: await leer13(xmlSet(article({ pmid: '11', abstract: [{ text: `a <${'x'.repeat(270)}${CLAVE13}/>` }] })), ['11']),
  raiz: await leer13(`<${'x'.repeat(70)}${CLAVE13}/>`, ['11']),
  ajeno: await leer13(xmlSet(`<${'x'.repeat(70)}${CLAVE13}/>`), ['11']),
};
const fuga13 = (r) => [JSON.stringify(r.structuredContent), r.content[0].text]
  .some((t) => t.includes(CLAVE13.slice(0, 8)) || t.includes(CONTACTO13.slice(0, 12)));
const oculto13 = (r, pmid) => /\[oculto\]/.test(resultOf(r.structuredContent, pmid)?.detail ?? '');
check('F13', Object.values(f13).every((r) => !fuga13(r))
  && f13.errorLegible.structuredContent.failure?.code === 'ncbi_error'
  && /temporary failure api_key=\[oculto\] email=\[oculto\]/.test(f13.errorLegible.structuredContent.failure.message)
  && [f13.errorEnElBorde, f13.contactoEnElBorde].every((r) => r.structuredContent.failure?.code === 'ncbi_error')
  && resultOf(f13.registro.structuredContent, '11')?.record_status === 'error' && oculto13(f13.registro, '11')
  && resultOf(f13.registro.structuredContent, '22')?.record_status === 'with_abstract'
  && resultOf(f13.registroEnElBorde.structuredContent, '11')?.record_status === 'error' && oculto13(f13.registroEnElBorde, '11')
  && f13.raiz.structuredContent.failure?.code === 'unexpected_root'
  && resultOf(f13.ajeno.structuredContent, '11')?.reason === 'identity_uncertain' && oculto13(f13.ajeno, '11'),
  'lectura: la clave y el contacto se ocultan en un <ERROR> cortado justo en el secreto, en el detalle de un registro (también al borde de los 300),'
  + ' en la raíz y en un elemento ajeno sin PMID; el diagnóstico útil se conserva («temporary failure api_key=[oculto]»)');

// F14 (revisión de Codex, 38- §15 R1). El analizador XML mete trozos de la respuesta en su mensaje y los recorta
// a 80: si la lectura ocultaba después, ya no reconocía el secreto cortado y dejaba su principio. Un secreto
// justo en el corte, en cada rama que cita texto de la respuesta. Credenciales ficticias; el contraejemplo de Codex
// es `entidad`.
const CLAVE14 = 'FAKE_KEY_FOR_TEST_123456789';
const CONTACTO14 = 'synthetic-contact@example.invalid';
const leer14 = async (cuerpo) => (await createMcpHandler({ fetcher: ncbi(cuerpo), apiKey: CLAVE14, email: CONTACTO14, run: { contract_version: 'x' } })(
  { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pubmed_fetch_exact', arguments: { pmids: ['11'], context: CTX } } })).result;
const borde14 = (secreto) => `${'x'.repeat(75)}${secreto}`;
const f14 = {
  entidad: await leer14(`<PubmedArticleSet>&${borde14(CLAVE14)};</PubmedArticleSet>`),
  contacto: await leer14(`<PubmedArticleSet>&${borde14(CONTACTO14)};</PubmedArticleSet>`),
  numerica: await leer14(`<PubmedArticleSet>&#${borde14(CLAVE14)};</PubmedArticleSet>`),
  sinCerrar: await leer14(`<PubmedArticleSet><${borde14(CLAVE14)}>`),
  cierreSinApertura: await leer14(`<PubmedArticleSet></${borde14(CLAVE14)}></PubmedArticleSet>`),
  atributoRepetido: await leer14(`<PubmedArticleSet ${borde14(CLAVE14)}="1" ${borde14(CLAVE14)}="2"></PubmedArticleSet>`),
  codificacion: await leer14(`<?xml version="1.0" encoding="${borde14(CLAVE14)}"?><PubmedArticleSet/>`),
};
const fuga14 = (r) => [JSON.stringify(r.structuredContent), r.content[0].text].some((t) => t.includes(CLAVE14.slice(0, 5)) || t.includes(CONTACTO14.slice(0, 5)));
const motivo14 = { entidad: /entidad no definida/, contacto: /entidad no definida/, numerica: /referencia numérica no válida/, sinCerrar: /fin del documento con </,
  cierreSinApertura: /cierre <\/x+.*sin apertura/, atributoRepetido: /atributo repetido/, codificacion: /codificación declarada/ };
check('F14', Object.entries(f14).every(([k, r]) => !fuga14(r) && r.structuredContent.failure?.code === 'invalid_xml'
  && motivo14[k].test(r.structuredContent.failure.message) && r.structuredContent.failure.message.length <= 300),
  `lectura: el texto de la respuesta que cita el analizador XML se oculta antes de su primer recorte (${Object.keys(f14).join(', ')}); el motivo se conserva:`
  + ` «${f14.entidad.structuredContent.failure?.message?.slice(0, 40)}…»`);

// --- S. Cribado por PMID con recibo (pubmed_summary_exact, 1.15.0) ---------------------------------
// Respuestas con la forma medida en NCBI el 26/10 (JSON de ESummary): cabecera, `result.uids` y una entrada
// por PMID; un PMID sin resumen lleva solo `uid` y `error`; los errores globales van en `error` o en
// `esummaryresult`. Los resúmenes son SINTÉTICOS.

const SCTX = { plan_ref: 'plan-1/r1', screen_id: 's1' };
const docsum = (pmid, { title = `Synthetic title ${pmid}.`, pubdate = '2020 Jan 5', source = 'Synth J', doctype = 'citation',
  pubtype = ['Journal Article'], attributes = ['Has Abstract'], doi = `10.5555/synthetic.${pmid}`, booktitle = '' } = {}) => ({
  uid: pmid, pubdate, epubdate: '', source, authors: [{ name: 'Author A', authtype: 'Author', clusterid: '' }], title,
  sorttitle: String(title).toLowerCase(), pubtype,
  articleids: [{ idtype: 'pubmed', idtypen: 1, value: pmid }, ...(doi ? [{ idtype: 'doi', idtypen: 3, value: doi }] : [])],
  attributes, fulljournalname: 'Synthetic Journal', doctype, booktitle,
});
const sumBody = (entries, { uids } = {}) => JSON.stringify({ header: { type: 'esummary', version: '0.3' },
  result: { uids: uids ?? Object.keys(entries), ...entries } });
const sumById = (make) => ncbi((ids) => sumBody(Object.fromEntries(ids.map((p) => [p, make(p)])), { uids: ids }));
const crudo = (text) => ncbi(() => text);
const marca = (p) => ({ uid: p, error: 'cannot get document summary' });
const summaryWith = (pmids, fetcher, extra = {}) => runSummary(pmids, SCTX, { fetcher, ...extra });
const cincuenta = Array.from({ length: 50 }, (_, i) => String(1000 + i));
const fallidoEntero = (r, code) => r.failure?.code === code && r.status.delivery === 'failed' && r.status.record_identity === 'failed'
  && r.results.length === r.request.pmids.length && r.results.every((x) => x.record_status === 'error' && x.reason === code);

// S1 (clases 1 y 7). La entrada se rechaza antes de NCBI, con un control positivo en cada borde.
sent.length = 0;
const s1Malos = [[[], SCTX], [[...cincuenta, '2000'], SCTX], [['1', '1'], SCTX], [[1], SCTX], [['01'], SCTX], [null, SCTX], [['1'], undefined],
  [['1'], { plan_ref: 'p', read_id: 'l1' }], [['1'], { ...SCTX, extra: 'x' }], [['1'], { ...SCTX, screen_id: 'x'.repeat(41) }], [['1'], { ...SCTX, plan_ref: ' ' }]];
const s1Lanzan = [];
for (const [pm, c] of s1Malos) {
  try { await runSummary(pm, c, { fetcher: ncbi('{}') }); s1Lanzan.push(false); } catch { s1Lanzan.push(true); }
}
check('S1', s1Malos.every(([pm, c]) => summaryRequestError(pm, c) !== null) && s1Lanzan.every(Boolean) && sent.length === 0
  && summaryRequestError(cincuenta, SCTX) === null && summaryRequestError(['123456789'], SCTX) === null
  && summaryRequestError(['1'], { ...SCTX, screen_id: 'x'.repeat(40) }) === null,
  `entrada: ${s1Malos.length} formas inválidas (vacía, 51, repetidos, número, cero a la izquierda, null, sin contexto, read_id en vez de screen_id,`
  + ' claves ajenas, screen_id de 41, plan_ref en blanco) rechazadas sin llamar a NCBI; 50 PMID, uno de 9 cifras y screen_id de 40 pasan');

// S2. La petición ENTREGADA: POST a ESummary, lista exacta en el cuerpo; la clave va a NCBI y nunca al recibo.
sent.length = 0;
const s2 = await summaryWith(cincuenta, sumById((pm) => docsum(pm)), { apiKey: 'CLAVE-SECRETA', email: 'contacto@ejemplo.invalid' });
const s2Body = new URLSearchParams(sent[0]?.body ?? '');
check('S2', sent.length === 1 && sent[0].method === 'POST' && sent[0].url === ESUMMARY_URL && !new URL(sent[0].url).search
  && s2Body.get('db') === 'pubmed' && s2Body.get('retmode') === 'json' && s2Body.get('version') === '2.0' && s2Body.get('id') === cincuenta.join(',')
  && s2Body.get('api_key') === 'CLAVE-SECRETA' && s2.request.api_key_used === true && s2.request.email_used === true
  && !JSON.stringify(s2).includes('CLAVE-SECRETA') && !JSON.stringify(s2).includes('contacto@ejemplo')
  && s2.status.delivery === 'complete' && s2.results.length === 50,
  'una petición POST a ESummary con db, retmode, versión y los 50 PMID en el cuerpo, en su orden; la clave y el contacto viajan a NCBI y nunca al recibo');

// S3 (clases 2 y 5). Cada resumen se atribuye por su clave y su uid, recalculados del JSON crudo, nunca por posición.
const s3 = {
  orden: await summaryWith(['30', '10', '20'], crudo(sumBody({ 10: docsum('10'), 20: docsum('20'), 30: docsum('30') }, { uids: ['20', '30', '10'] }))),
  cambiado: await summaryWith(['10', '20'], crudo(sumBody({ 10: docsum('10'), 20: { ...docsum('20'), uid: '10' } }))),
  raro: await summaryWith(['10'], crudo(sumBody({ 10: { ...docsum('10'), uid: 10 } }))),
};
check('S3', s3.orden.results.map((r) => r.requested_pmid).join() === '30,10,20' && s3.orden.status.delivery === 'complete'
  && s3.orden.results.every((r) => r.returned_pmid === r.requested_pmid && r.title === `Synthetic title ${r.requested_pmid}.`)
  && resultOf(s3.cambiado, '10')?.record_status === 'found' && resultOf(s3.cambiado, '20')?.reason === 'pmid_mismatch'
  && resultOf(s3.cambiado, '20')?.returned_pmid === '10' && s3.cambiado.status.delivery === 'partial'
  && resultOf(s3.raro, '10')?.reason === 'pmid_mismatch' && resultOf(s3.raro, '10')?.returned_pmid === null,
  'atribución por clave y uid, en el orden pedido aunque NCBI responda en otro; un uid que no es el de su clave es error, con el PMID devuelto solo si lo es');

// S4 (clases 3 y 6). Solo la marca exacta de NCBI es not_found; lo que NCBI calla no es un cero; un error
// global invalida la respuesta entera ANTES de atribuir nada, aunque traiga registros válidos.
const s4 = {
  ausente: await summaryWith(['10', '20'], crudo(sumBody({ 10: docsum('10'), 20: marca('20') }))),
  soloAusente: await summaryWith(['20'], crudo(sumBody({ 20: marca('20') }))),
  otraMarca: await summaryWith(['10', '20'], crudo(sumBody({ 10: docsum('10'), 20: { uid: '20', error: 'temporarily unavailable' } }))),
  marcaConMas: await summaryWith(['20'], crudo(sumBody({ 20: { ...marca('20'), title: 'x' } }))),
  callado: await summaryWith(['10', '20'], crudo(sumBody({ 10: docsum('10') }))),
  global: await summaryWith(['10', '20'], crudo(JSON.stringify({ header: { type: 'esummary', version: '0.3' },
    error: 'Invalid uid 20 at position= 1 api_key=CLAVE-SECRETA', result: { uids: ['10'], 10: docsum('10') } })), { apiKey: 'CLAVE-SECRETA' }),
  esummaryresult: await summaryWith(['10'], crudo(JSON.stringify({ header: { type: 'esummary', version: '0.3' }, esummaryresult: ['Invalid db name specified: pubmd'] }))),
  enResult: await summaryWith(['10'], crudo(JSON.stringify({ header: { type: 'esummary', version: '0.3' }, result: { uids: ['10'], 10: docsum('10'), error: 'x' } }))),
};
check('S4', resultOf(s4.ausente, '20')?.record_status === 'not_found' && s4.ausente.status.delivery === 'complete' && /pídelos solos/.test(s4.ausente.problems.join())
  && resultOf(s4.soloAusente, '20')?.record_status === 'not_found' && s4.soloAusente.problems.length === 0
  && resultOf(s4.otraMarca, '20')?.reason === 'ncbi_record_error' && /temporarily unavailable/.test(resultOf(s4.otraMarca, '20')?.detail)
  && resultOf(s4.marcaConMas, '20')?.reason === 'ncbi_record_error'
  && resultOf(s4.callado, '20')?.reason === 'absent_from_response' && s4.callado.status.delivery === 'partial'
  && fallidoEntero(s4.global, 'ncbi_error') && !JSON.stringify(s4.global).includes('CLAVE-SECRETA')
  && fallidoEntero(s4.esummaryresult, 'ncbi_error') && fallidoEntero(s4.enResult, 'ncbi_error'),
  'solo la marca exacta es not_found (con varios PMID, «pídelos solos»); otra marca es error; lo que NCBI calla es absent_from_response;'
  + ' un error global, en la raíz o dentro de result, invalida la respuesta entera antes de atribuir y sin la clave');

// S5 (clases 4 y 5). La identidad de la respuesta entera: si una parte no cuadra, no se certifica ninguna.
const CAB = '{"header":{"type":"esummary","version":"0.3"},"result":';
const s5 = {
  uidRepetido: await summaryWith(['10', '20'], crudo(sumBody({ 10: docsum('10'), 20: docsum('20') }, { uids: ['10', '20', '10'] }))),
  noPedido: await summaryWith(['10'], crudo(sumBody({ 10: docsum('10'), 99: docsum('99') }))),
  huerfana: await summaryWith(['10', '20'], crudo(sumBody({ 10: docsum('10'), 20: docsum('20') }, { uids: ['10'] }))),
  sinEntrada: await summaryWith(['10', '20'], crudo(sumBody({ 10: docsum('10') }, { uids: ['10', '20'] }))),
  uidsRaros: await summaryWith(['10'], crudo(sumBody({ 10: docsum('10') }, { uids: [10] }))),
  claveRepetida: await summaryWith(['10', '20'], crudo(`${CAB}{"uids":["10","20"],"10":${JSON.stringify(marca('10'))},`
    + `"20":${JSON.stringify(docsum('20'))},"10":${JSON.stringify(docsum('10'))}}}`)),
  control: await summaryWith(['10', '20'], crudo(`${CAB}{"uids":["10","20"],"20":${JSON.stringify(docsum('20'))},"10":${JSON.stringify(docsum('10'))}}}`)),
};
check('S5', ['uidRepetido', 'noPedido', 'huerfana', 'sinEntrada', 'uidsRaros'].every((k) => fallidoEntero(s5[k], 'identity_uncertain'))
  && fallidoEntero(s5.claveRepetida, 'invalid_json') && /clave repetida/.test(s5.claveRepetida.failure.message)
  && s5.control.status.delivery === 'complete' && s5.control.results.every((r) => r.record_status === 'found'),
  'uid repetido, registro no pedido, entrada sin uid, uid sin entrada o uids mal formados: falla la respuesta entera;'
  + ' una clave repetida en el JSON crudo (que JSON.parse resolvería en silencio con la última) también; el mismo cuerpo sin repetir, complete');

// S6 (clases 1 y 7). La forma, antes de leer ningún campo, y salidas acotadas también en los fallos.
const sinCampo = (k) => (o) => { const c = { ...o }; delete c[k]; return c; };
const s6 = {
  noJson: await summaryWith(['10'], crudo('<html>Service unavailable</html>')),
  noUtf8: await summaryWith(['10'], ncbi(new Uint8Array([0x7b, 0xff, 0x7d]))),
  lista: await summaryWith(['10'], crudo('[]')),
  otraCabecera: await summaryWith(['10'], crudo(JSON.stringify({ header: { type: 'efetch' }, result: { uids: ['10'], 10: docsum('10') } }))),
  claveDeMas: await summaryWith(['10'], crudo(JSON.stringify({ header: { type: 'esummary' }, warning: 'x', result: { uids: ['10'], 10: docsum('10') } }))),
  tituloNumero: await summaryWith(['10', '20'], crudo(sumBody({ 10: { ...docsum('10'), title: 42 }, 20: docsum('20') }))),
  sinTipos: await summaryWith(['10'], crudo(sumBody({ 10: sinCampo('pubtype')(docsum('10')) }))),
  idsRaros: await summaryWith(['10'], crudo(sumBody({ 10: { ...docsum('10'), articleids: [{ idtype: 'doi', value: 7 }] } }))),
  libroRaro: await summaryWith(['10'], crudo(sumBody({ 10: { ...docsum('10'), booktitle: null } }))),
  entradaNoObjeto: await summaryWith(['10'], crudo(sumBody({ 10: 'x' }))),
  enorme: await summaryWith(['10'], crudo(`{"${'k'.repeat(30000)}":1}`)),
  sinLibro: await summaryWith(['10'], crudo(sumBody({ 10: sinCampo('booktitle')(docsum('10')) }))),
};
check('S6', fallidoEntero(s6.noJson, 'invalid_json') && fallidoEntero(s6.noUtf8, 'invalid_encoding') && fallidoEntero(s6.lista, 'unexpected_shape')
  && fallidoEntero(s6.otraCabecera, 'unexpected_shape') && fallidoEntero(s6.claveDeMas, 'unexpected_shape') && fallidoEntero(s6.enorme, 'unexpected_shape')
  && resultOf(s6.tituloNumero, '10')?.reason === 'unsupported_record' && /title/.test(resultOf(s6.tituloNumero, '10')?.detail)
  && resultOf(s6.tituloNumero, '20')?.record_status === 'found'
  && ['sinTipos', 'idsRaros', 'libroRaro', 'entradaNoObjeto'].every((k) => resultOf(s6[k], '10')?.reason === 'unsupported_record')
  && resultOf(s6.sinLibro, '10')?.record_status === 'found' && Object.values(s6).every((r) => bytesOf(r) < 4000),
  `forma: JSON ilegible, no UTF-8, otra raíz, otra cabecera, una clave de más o una clave de 30.000 caracteres fallan enteros; un campo ausente o con otra forma es`
  + ` unsupported_record solo en su PMID; sin booktitle, found; recibos de ${Math.min(...Object.values(s6).map(bytesOf))}-${Math.max(...Object.values(s6).map(bytesOf))} B`);

// S7 (clases 7 y 8). Presupuesto: un título nunca se corta; lo que no cabe queda pendiente, en el orden
// pedido; lo que no cabe ni solo es record_too_large. Control del borde: el primer pendiente no cabía.
const titulo = (pm, n) => `${pm} `.padEnd(n, 't');
const s7 = {
  medianos: await summaryWith(cincuenta, sumById((pm) => docsum(pm, { title: titulo(pm, 110) }))),
  largos: await summaryWith(cincuenta, sumById((pm) => docsum(pm, { title: titulo(pm, 1024) }))),
  enorme: await summaryWith(['10', '20'], sumById((pm) => docsum(pm, { title: titulo(pm, pm === '10' ? 30000 : 100) }))),
};
const primerPendiente = s7.largos.pending_pmids[0]?.pmid;
let noCabia = false;
if (primerPendiente) {
  const solo = await summaryWith([primerPendiente], sumById((pm) => docsum(pm, { title: titulo(pm, 1024) })));
  const movido = structuredClone(s7.largos);
  movido.pending_pmids = movido.pending_pmids.slice(1);
  movido.results.push(solo.results[0]);
  noCabia = bytesOf(movido) > MAX_STRUCTURED_BYTES;
}
const pendientes7 = new Set(s7.largos.pending_pmids.map((x) => x.pmid));
check('S7', s7.medianos.status.delivery === 'complete' && s7.medianos.results.length === 50 && bytesOf(s7.medianos) <= MAX_STRUCTURED_BYTES
  && bytesOf(s7.largos) <= MAX_STRUCTURED_BYTES && s7.largos.status.delivery === 'partial' && pendientes7.size > 0 && noCabia
  && s7.largos.results.length + pendientes7.size === 50 && s7.largos.pending_pmids.every((x) => x.reason === 'response_size_limit')
  && s7.largos.results.every((r) => r.title === titulo(r.requested_pmid, 1024))
  && s7.largos.results.map((r) => r.requested_pmid).join() === cincuenta.filter((pm) => !pendientes7.has(pm)).join()
  && resultOf(s7.enorme, '10')?.reason === 'record_too_large' && resultOf(s7.enorme, '10')?.record_bytes > MAX_STRUCTURED_BYTES
  && resultOf(s7.enorme, '20')?.record_status === 'found' && bytesOf(s7.enorme) <= MAX_STRUCTURED_BYTES,
  `presupuesto: 50 títulos de 110 caracteres caben (${bytesOf(s7.medianos)} B); con títulos de 1 KB entran ${s7.largos.results.length} enteros y`
  + ` ${pendientes7.size} quedan pendientes, y el primero de ellos no cabía; uno de 30 KB es record_too_large`);

// S8. Transporte: un fallo antes del cuerpo completo nunca es un resumen ni una ausencia.
const cuerpo8 = sumBody({ 10: docsum('10') });
const s8 = {
  http429: await summaryWith(['10'], ncbi('', 429)),
  grande: await summaryWith(['10'], crudo(cuerpo8), { maxJsonBytes: 100 }),
  corte: await summaryWith(['10'], ncbi(() => flujo([cuerpo8.slice(0, 50)], { failAfter: true }))),
  tiempo: await summaryWith(['10'], ncbi(() => flujo([cuerpo8.slice(0, 50)], { hang: true })), { timeoutMs: 80 }),
  ok: await summaryWith(['10'], crudo(cuerpo8)),
};
check('S8', fallidoEntero(s8.http429, 'http_status') && s8.http429.transport.http_status === 429
  && fallidoEntero(s8.grande, 'response_too_large') && s8.grande.transport.bytes_received > 100
  && fallidoEntero(s8.corte, 'network') && fallidoEntero(s8.tiempo, 'timeout')
  && [s8.http429, s8.grande, s8.corte, s8.tiempo].every((r) => r.transport.raw_response_sha256 === null)
  && s8.ok.status.delivery === 'complete' && s8.ok.transport.raw_response_sha256 === await sha256Bytes(enc(cuerpo8))
  && s8.ok.transport.bytes_received === enc(cuerpo8).length,
  'HTTP 429, cuerpo mayor que el límite, corte a mitad y tiempo agotado: fallos declarados por PMID y sin huella; la huella es la del cuerpo recibido');

// S9. El recibo: tipo, versión, qué cuenta y los campos derivados, sin abstract.
const RUN9 = { contract_version: '1.15.0', repository_commit: 'abc' };
const s9 = await summaryWith(['10', '20', '30', '40'], crudo(sumBody({
  10: docsum('10', { pubdate: '2003 Jul-Aug', attributes: [], doi: null }),
  20: docsum('20', { pubdate: '2019-2020' }),
  30: docsum('30', { title: '', booktitle: 'Synthetic Book', doctype: 'book', source: '', pubdate: '1993' }),
  40: { ...docsum('40'), articleids: [{ idtype: 'doi', value: '10.1/a' }, { idtype: 'doi', value: '10.1/a' }, { idtype: 'pmc', value: 'PMC1' }] },
})), { run: RUN9 });
check('S9', JSON.stringify(s9.run) === JSON.stringify(RUN9) && s9.receipt_type === SUMMARY_RECEIPT_TYPE && s9.receipt_version === '1'
  && s9.counts_as === 'titles_screened' && s9.request.context.screen_id === 's1' && s9.request.context_sha256 === await sha256(JSON.stringify(SCTX))
  && s9.limits.max_pmids === 50 && s9.limits.structured_content_max_bytes === MAX_STRUCTURED_BYTES
  && resultOf(s9, '10')?.year === 2003 && resultOf(s9, '10')?.has_abstract === false && resultOf(s9, '10')?.dois.length === 0
  && resultOf(s9, '20')?.year === null && resultOf(s9, '20')?.pubdate === '2019-2020'
  && resultOf(s9, '30')?.title === null && resultOf(s9, '30')?.book_title === 'Synthetic Book' && resultOf(s9, '30')?.journal === null
  && resultOf(s9, '30')?.record_type === 'book' && resultOf(s9, '40')?.dois.join() === '10.1/a' && resultOf(s9, '40')?.has_abstract === true
  && s9.results.every((r) => !Object.keys(r).some((k) => /abstract_canonical|abstract_sha256|^abstract$/.test(k))),
  'recibo pubmed_summary_exact/1 con counts_as titles_screened; año solo si pubdate trae uno; el título de un libro va aparte; DOI sin repetir; nunca el abstract');

// S10 (clase 7). El analizador JSON estricto: acepta lo que JSON.parse acepta y rechaza claves repetidas y anidamiento sin tope.
const s10Validos = ['{}', '[]', '0', '-0.5e-3', '"a\\u00e9\\n"', '{"a":[1,{"b":null}],"c":true,"d":false}', ' \n{ "x" : "y" } \t'];
const s10Invalidos = ['{"a":1,"a":2}', '[1,]', '{"a":1}x', '"a\u0001"', '"\\x"', '01', '{a:1}', "{'a':1}", '[', '', 'NaN', '"\\u12"', '"abc'];
const lanzaEstricto = (t, depth) => { try { parseJsonStrict(t, depth); return false; } catch (e) { return e instanceof JsonStrictError; } };
const proto = parseJsonStrict('{"__proto__":{"x":1}}');
const anidado = (n) => '['.repeat(n) + ']'.repeat(n);
check('S10', s10Validos.every((t) => JSON.stringify(parseJsonStrict(t)) === JSON.stringify(JSON.parse(t)))
  && s10Invalidos.every((t) => lanzaEstricto(t)) && Object.getPrototypeOf(proto) === Object.prototype && JSON.stringify(proto) === '{"__proto__":{"x":1}}'
  && !lanzaEstricto(anidado(3), 3) && lanzaEstricto(anidado(4), 3) && lanzaEstricto(anidado(100000)),
  `JSON estricto: ${s10Validos.length} válidos como JSON.parse, ${s10Invalidos.length} inválidos rechazados (clave repetida incluida), __proto__ es una clave, y el anidamiento tiene tope sin desbordar la pila`);

// S12. La clave y el contacto no salen en NINGÚN diagnóstico que
// venga de la respuesta, tampoco en el de un registro, y se ocultan antes de recortar: un recorte no
// puede dejar medio secreto a la vista. Por el MCP, en structuredContent y en su copia de texto.
// Credenciales ficticias.
const CLAVE12 = 'SYNTHKEY0123456789abcdef0123456789ab';
const CONTACTO12 = 'synthetic-contact@example.invalid';
const servidor12 = (cuerpo) => createMcpHandler({ fetcher: crudo(cuerpo), apiKey: CLAVE12, email: CONTACTO12, run: { contract_version: 'x' } });
const cribar12 = async (cuerpo, pmids) => (await servidor12(cuerpo)({ jsonrpc: '2.0', id: 1, method: 'tools/call',
  params: { name: 'pubmed_summary_exact', arguments: { pmids, context: SCTX } } })).result;
const s12 = {
  registro: await cribar12(sumBody({ 10: { uid: '10', error: `temporary failure api_key=${CLAVE12} email=${CONTACTO12}` }, 20: docsum('20') }), ['10', '20']),
  uid: await cribar12(sumBody({ 10: { ...docsum('10'), uid: CLAVE12 } }), ['10']),
  globalEnElBorde: await cribar12(JSON.stringify({ header: { type: 'esummary' }, error: `${'x'.repeat(190)}${CLAVE12}` }), ['10']),
  ajeno: await cribar12(sumBody({ 10: docsum('10'), [CLAVE12]: docsum(CLAVE12) }), ['10']),
  claveRepetida: await cribar12(`${CAB}{"uids":["10"],"10":${JSON.stringify(docsum('10'))},"${CLAVE12}":1,"${CLAVE12}":2}}`, ['10']),
  cabecera: await cribar12(JSON.stringify({ header: { type: CONTACTO12 }, result: { uids: ['10'], 10: docsum('10') } }), ['10']),
  // Uid sin entrada con la credencial justo sobre el límite del mensaje.
  sinEntradaClave: await cribar12(JSON.stringify({ header: { type: 'esummary' }, result: { uids: ['10', `${'x'.repeat(160)}${CLAVE12}`] } }), ['10']),
  sinEntradaContacto: await cribar12(JSON.stringify({ header: { type: 'esummary' }, result: { uids: ['10', `${'x'.repeat(160)}${CONTACTO12}`] } }), ['10']),
};
const fuga12 = (r) => [JSON.stringify(r.structuredContent), r.content[0].text]
  .some((t) => t.includes(CLAVE12.slice(0, 8)) || t.includes(CONTACTO12.slice(0, 12)));
check('S12', Object.values(s12).every((r) => !fuga12(r))
  && resultOf(s12.registro.structuredContent, '10')?.reason === 'ncbi_record_error'
  && /temporary failure api_key=\[oculto\]/.test(resultOf(s12.registro.structuredContent, '10')?.detail ?? '')
  && resultOf(s12.registro.structuredContent, '20')?.record_status === 'found'
  && resultOf(s12.uid.structuredContent, '10')?.reason === 'pmid_mismatch'
  && s12.globalEnElBorde.structuredContent.failure?.code === 'ncbi_error' && s12.ajeno.structuredContent.failure?.code === 'identity_uncertain'
  && s12.claveRepetida.structuredContent.failure?.code === 'invalid_json' && s12.cabecera.structuredContent.failure?.code === 'unexpected_shape'
  && [s12.sinEntradaClave, s12.sinEntradaContacto].every((r) => r.structuredContent.failure?.code === 'identity_uncertain'
    && /uid sin entrada: 10, x{20}…/.test(r.structuredContent.failure.message) && !r.structuredContent.failure.message.includes('x'.repeat(21))),
  'la clave y el contacto se ocultan en el error de un registro, en un uid, en un error global cortado justo en el secreto, en un uid ajeno,'
  + ' en una clave repetida, en la cabecera y en un uid sin entrada que lleva la clave o el contacto al borde del mensaje (acotado a 20);'
  + ' el diagnóstico útil se conserva («temporary failure api_key=[oculto]»)');

// S13. Clave y uid de acuerdo, pero articleids nombra otro PMID: la
// respuesta deja de certificar a quién pertenece cada resumen. Sin articleids de tipo pubmed no se exige.
const conPubmed = (pm, ...ids) => ({ ...docsum(pm), articleids: [...ids.map((v) => ({ idtype: 'pubmed', idtypen: 1, value: v })),
  { idtype: 'doi', idtypen: 3, value: `10.5555/synthetic.${pm}` }] });
const s13 = {
  ajeno: await summaryWith(['10'], crudo(sumBody({ 10: conPubmed('10', '20') }))),
  colision: await summaryWith(['10', '20'], crudo(sumBody({ 10: conPubmed('10', '20'), 20: docsum('20') }))),
  doble: await summaryWith(['10'], crudo(sumBody({ 10: conPubmed('10', '10', '20') }))),
  sinPubmed: await summaryWith(['10'], crudo(sumBody({ 10: conPubmed('10') }))),
  propio: await summaryWith(['10'], crudo(sumBody({ 10: { ...conPubmed('10', '10'), articleids: [...conPubmed('10', '10').articleids, { idtype: 'pmc', value: 'PMC1' }] } }))),
  libro: await summaryWith(['30'], crudo(sumBody({ 30: { ...docsum('30', { title: '', booktitle: 'Synthetic Book', doctype: 'book', source: '', doi: null }),
    articleids: [{ idtype: 'bookaccession', idtypen: 4, value: 'NBK1' }, { idtype: 'pubmed', idtypen: 1, value: '30' }] } }))),
};
check('S13', ['ajeno', 'colision', 'doble'].every((k) => fallidoEntero(s13[k], 'identity_uncertain') && /articleids/.test(s13[k].failure.message))
  && ['sinPubmed', 'propio', 'libro'].every((k) => s13[k].status.record_identity === 'verified' && s13[k].status.delivery === 'complete'
    && s13[k].results[0]?.record_status === 'found'),
  'un articleids pubmed que contradice clave y uid tumba la respuesta entera, solo o en colisión con otro registro; sin pubmed, con el propio y otros tipos, o en un libro, found');

// --- X. dossier-check ---------------------------------------------------------------------------------
// Una excepción aquí (p. ej. porque una mutación rompió el transporte y un recibo no trae lo esperado) es
// un fallo declarado: no puede llevarse por delante el informe de las comprobaciones F, que ya corrieron.
try {
  let reloj = Date.parse('2026-10-24T10:00:00.000Z');
  const now = () => new Date(reloj += 1000);
  const salto = (ms) => { reloj += ms; };
  const queries = new Map();
  const esearchFake = (url, init) => {
    const p = new URLSearchParams(init.body.toString());
    const q = queries.get(p.get('term'));
    const start = Number(p.get('retstart') ?? 0);
    const n = Number(p.get('retmax') ?? 0);
    const idlist = q.status === 429 ? [] : q.ids.slice(start, start + n);
    if (q.status === 429) return { ok: false, status: 429, text: async () => '' };
    return { ok: true, status: 200, text: async () => JSON.stringify({ esearchresult: { count: String(q.count ?? q.ids.length), retmax: String(idlist.length),
      retstart: String(start), idlist, ...(q.noTranslation ? {} : { querytranslation: p.get('term') }),
      ...(q.broken ? { warninglist: { phrasesignored: ['x'] } } : {}) } }) };
  };
  const records = new Map();
  const efetchFake = (url, init) => {
    const ids = new URLSearchParams(init.body.toString()).get('id').split(',');
    return new Response(xmlSet(...ids.filter((p) => records.get(p) !== null).map((p) => records.get(p) ?? article({ pmid: p }))));
  };
  const esummaryFake = (url, init) => new Response(sumBody(Object.fromEntries(new URLSearchParams(init.body.toString()).get('id').split(',')
    .map((p) => [p, docsum(p)]))));
  const fetcher = async (url, init) => (String(url) === EFETCH_URL ? efetchFake(url, init)
    : String(url) === ESUMMARY_URL ? esummaryFake(url, init) : esearchFake(url, init));
  const { buildFilterBundle } = await import('./filter-source.mjs');
  const bundle = await buildFilterBundle(ROOT);
  // Con clave, el espaciado entre llamadas a NCBI es de 110 ms en vez de 350: aquí no se prueba la cuota.
  const server = createMcpHandler({ fetcher, now, run: RUN, filters: bundle, engine: 'mcp/stdio.mjs', apiKey: 'clave-de-prueba' });
  let rpcId = 0;
  const call = async (name, args) => server({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } });
  const registro = ({ plan = 'plan-1', pass: passId = 'p1', path, known, product } = {}) => ({ plan_ref: plan, facets: [{ facet: 'topic', role_in_question: 'core' }], filters: [],
    pass: { pass_id: passId, purpose: 'test pass', ...(path ? { reading_path: path } : {}) }, ...(known ? { known_pmids: known } : {}), ...(product ? { product } : {}) });
  const buscar = (query, { retmax = 10, retstart = 0, ...rec } = {}) => call('pubmed_search_exact', { query, retmax, retstart, selection_record: registro(rec) });
  const leer = (pmids, readId = 'l1', plan = 'plan-1') => call('pubmed_fetch_exact', { pmids, context: { plan_ref: plan, read_id: readId } });

  /** Un dossier en memoria: archivos con su huella, manifiesto y cargador. */
  async function dossier({ attempts, response, citations, usage, reference, intersections, profile = 'bench', closure = false, clock = null, plans,
    inventoryBy = 'harness', tamper = {}, logExtra = [] }) {
    const store = new Map();
    const put = async (path, content) => {
      const bytes = content instanceof Uint8Array ? content : enc(typeof content === 'string' ? content : JSON.stringify(content));
      store.set(path, bytes);
      return { file: path, sha256: await sha256Bytes(bytes) };
    };
    const list = [];
    for (const [i, a] of attempts.entries()) {
      const ref = a.raw === undefined ? {} : await put(`intentos/${i}.json`, a.raw);
      list.push({ attempt_ref: a.ref ?? `a${i}`, tool: a.tool, external_id: a.ext === undefined ? `call-${i}` : a.ext,
        ...(a.raw === undefined ? { absent_reason: 'conexión cortada antes de la respuesta' } : { ...ref, captured: a.captured ?? 'on_receipt' }),
        ...(a.plan ? { plan_ref: a.plan } : {}), ...(a.pass ? { pass_id: a.pass } : {}), ...(a.walk ? { walk_id: a.walk } : {}), ...(a.request ? { request: a.request } : {}) });
    }
    const m = {
      format: 'pubmed-dossier-manifest', format_version: 1, dossier_id: 'D-1', case: 'S', condition: 'test', profile,
      capture: { method: 'harness_log', inventory_by: inventoryBy, closure: null, clock }, plans: plans ?? [{ plan_ref: 'plan-1', passes: ['p1', 'p2'] }],
      attempts: list, intersections: [],
    };
    if (closure) {
      m.capture.closure = await put('captura.json', { format: 'pubmed-dossier-capture-log', format_version: 1, dossier_id: 'D-1', closed: true,
        calls: [...list.map((a, i) => ({ external_id: a.external_id, tool: a.tool, sequence: i + 1 })), ...logExtra] });
    }
    let responseSha = null;
    if (response !== undefined) { m.response = { ...await put('respuesta.md', response), captured: 'on_receipt' }; responseSha = m.response.sha256; }
    const usesDoc = (u) => ({ format: 'pubmed-dossier-uses', format_version: 1, response_sha256: responseSha, ...u });
    if (citations) m.citations = await put('citas.json', usesDoc(citations));
    if (usage) m.usage_log = await put('usos.json', usesDoc(usage));
    if (reference) m.reference = { ...await put('referencia.json', reference.json), ...(reference.case_id ? { case_id: reference.case_id } : {}) };
    for (const [i, x] of (intersections ?? []).entries()) m.intersections.push({ ...await put(`interseccion-${i}.json`, x.raw), plan_ref: x.plan, pass_id: x.pass });
    for (const [path, fn] of Object.entries(tamper)) store.set(path, fn(store.get(path)));
    const result = await checkDossier(m, async (p) => store.get(p) ?? null);
    return { result, store, manifest: m };
  }
  const S = (r) => ({ tool: 'pubmed_search_exact', raw: r });
  const F = (r) => ({ tool: 'pubmed_fetch_exact', raw: r });
  const codes = (res) => res.defects.map((d) => d.code);
  const prov = (res, pmid) => res.provenance.find((p) => p.pmid === pmid);
  const stage = (res, name) => res.retention.stages?.find((s) => s.stage === name);
  const CLOCK = { skew_bound_ms: 2000, justification: 'prueba sintética: un solo proceso y un solo reloj' };

  // X1. El ejemplo de cómputo fijado en 29-, §4.5, con un 429 de más.
  queries.clear(); records.clear();
  queries.set('topic-1[tiab]', { ids: ['11', '22'], count: 80 });
  queries.set('topic-2[tiab]', { ids: ['22', '44'], count: 90 });
  queries.set('topic-1[tiab] retry', { ids: [], status: 429 });
  records.set('44', article({ pmid: '44', abstract: null }));
  const x1p1 = await buscar('topic-1[tiab]', { known: [{ pmid: '33', origin: 'user', detail: 'given by the user' }] });
  const x1p2 = await buscar('topic-2[tiab]', { pass: 'p2' });
  const x1e = await buscar('topic-1[tiab] retry');
  salto(10000);
  const x1f = await leer(['11', '22', '33', '44']);
  // El hueco de 22: la exportación conservó solo la primera mitad de su abstract.
  const x1fHueco = structuredClone(x1f);
  const r22 = x1fHueco.result.structuredContent.results.find((r) => r.requested_pmid === '22');
  r22.abstract_canonical = r22.abstract_canonical.slice(0, Math.floor(r22.abstract_canonical.length / 2));
  x1fHueco.result.content[0].text = JSON.stringify(x1fHueco.result.structuredContent);
  const respuesta1 = 'Según el ensayo (PMID 33) y la guía nacional de 2024, el rescate funciona.';
  const x1 = await dossier({
    attempts: [S(x1p1), S(x1p2), { ...S(x1e), plan: 'plan-1', pass: 'p1' }, F(x1fHueco)], closure: true, clock: CLOCK, response: respuesta1,
    usage: { declared_by: 'agent', uses: [{ source: { type: 'pmid', value: '33' }, fragment: 'PMID 33', start: respuesta1.indexOf('PMID 33'), end: respuesta1.indexOf('PMID 33') + 7 },
      { source: { type: 'url', value: 'https://guia.example/2024' }, fragment: 'la guía nacional de 2024' }] },
    reference: { json: { format: 'pubmed-dossier-reference', format_version: 1, reference_id: 'R-sintetica', version: '1', source: 'ejemplo 29-', partial: false,
      target_pmids: ['11', '22', '33'], synthesis_pmids: [] } },
  });
  const r1 = x1.result;
  const d1 = Object.fromEntries(r1.denominators.D1.per_pass.map((p) => [p.pass_id, p.value]));
  check('X1', d1.p1 === 80 && d1.p2 === 90 && !('total' in r1.denominators.D1)
    && r1.denominators.D2.value === 3 && r1.denominators.D2.raw_appearances === 4 && r1.denominators.D2.overlap.join() === '22'
    && r1.denominators.D3.value === 2 && r1.denominators.D3.requested_unique === 4 && r1.denominators.D3.obtained.join() === '11,33'
    && r1.denominators.D3.abstract_gap.join() === '22' && r1.denominators.D3.without_abstract.join() === '44'
    && r1.denominators.D4.value === 2 && r1.denominators.D4.pmid_sources === 1 && r1.denominators.D4.other_sources === 1
    && prov(r1, '33').membership === 'known_only' && prov(r1, '33').temporality === 'declared_before_fetch'
    && ['11', '22', '44'].every((p) => prov(r1, p).membership === 'returned')
    && stage(r1, 'returned').ratio === 2 / 3 && stage(r1, 'abstracts_preserved').ratio === 2 / 3 && stage(r1, 'documented_use').ratio === 1 / 3
    && r1.retention.within_query.status === 'not_measured'
    && r1.verdict === 'incomplete' && codes(r1).includes('abstract_gap') && r1.exit_code === 1,
    `ejemplo fijado de 29-: D1 80 y 90 sin total, D2 3 (4 brutos), D3 2 de 4, D4 2 (1 PMID), 33 known_only declarado antes, retenciones 2/3, 2/3 y 1/3, y el hueco de 22 da incomplete — veredicto ${r1.verdict}`);

  // X2. Cambios: abstract alterado, cortado, con longitud falsa o no canónico; repetición y dos versiones.
  queries.clear(); records.clear();
  queries.set('t[tiab]', { ids: ['101'] });
  const x2s = await buscar('t[tiab]');
  const x2f = await leer(['101'], 'l1');
  const variar = (fn) => { const c = structuredClone(x2f); fn(c.result.structuredContent.results[0]); c.result.content[0].text = JSON.stringify(c.result.structuredContent); return c; };
  const alterados = {
    huella: variar((r) => { r.abstract_sha256 = 'f'.repeat(64); }),
    longitud: variar((r) => { r.abstract_bytes += 1; }),
    jsonRoto: variar((r) => { r.abstract_canonical = r.abstract_canonical.slice(0, -2); }),
    noCanonico: variar((r) => { r.abstract_canonical = JSON.stringify(JSON.parse(r.abstract_canonical), null, 1); r.abstract_bytes = utf8Length(r.abstract_canonical);
      r.abstract_sha256 = createHash('sha256').update(r.abstract_canonical).digest('hex'); }),
  };
  const x2mal = {};
  for (const [k, v] of Object.entries(alterados)) {
    const res = (await dossier({ attempts: [S(x2s), F(v)], closure: true })).result;
    x2mal[k] = res.denominators.D3.value === 0 && codes(res).includes('abstract_gap') && res.verdict === 'incomplete';
  }
  const x2rep = await leer(['101'], 'l1');
  records.set('101', article({ pmid: '101', abstract: [{ text: 'Corrected abstract text.' }] }));
  const x2v2 = await leer(['101'], 'l1');
  const x2ok = (await dossier({ attempts: [S(x2s), F(x2f), F(x2rep), F(x2v2)], closure: true })).result;
  const versiones = prov(x2ok, '101').reading.versions;
  check('X2', Object.values(x2mal).every(Boolean) && x2ok.denominators.D3.value === 1 && versiones.length === 2
    && versiones[0].attempts.length === 2 && x2ok.denominators.D3.multiple_versions.join() === '101'
    && x2ok.notices.some((n) => /repite idéntico/.test(n)) && x2ok.notices.some((n) => /2 versiones completas distintas/.test(n))
    && versiones[0].abstract_sha256 !== versiones[1].abstract_sha256,
    `cambios: huella alterada, longitud falsa, cadena cortada o no canónica (aunque recalcule su huella) no cuentan; repetición idéntica deduplicada con aviso; dos versiones completas separadas y un solo PMID${
      Object.entries(x2mal).some(([, v]) => !v) ? ` — mal: ${Object.entries(x2mal).filter(([, v]) => !v).map(([k]) => k).join(', ')}` : ''}`);

  // X3. El patrón histórico de P-r2: quince pedidos, diez íntegros.
  queries.clear(); records.clear();
  const quince = Array.from({ length: 15 }, (_, i) => String(201 + i));
  queries.set('p[tiab]', { ids: quince });
  const x3s = await buscar('p[tiab]', { retmax: 15 });
  const tandas = [await leer(quince.slice(0, 5), 'l1'), await leer(quince.slice(5, 10), 'l2'), await leer(quince.slice(10), 'l3')];
  const cortada = structuredClone(tandas[2]);
  for (const r of cortada.result.structuredContent.results) r.abstract_canonical = r.abstract_canonical.slice(0, 40);
  const x3 = (await dossier({ attempts: [S(x3s), F(tandas[0]), F(tandas[1]), { ...F(cortada), captured: 'transcribed' }], closure: true })).result;
  check('X3', x3.denominators.D3.value === 10 && x3.denominators.D3.requested_unique === 15 && x3.denominators.D3.abstract_gap.length === 5
    && x3.verdict === 'incomplete' && x3.capture.transcribed.length === 1,
    `P-r2: quince PMID pedidos y diez abstracts íntegros dan D3 = 10 e incomplete, aunque el emisor declarara entrega completa — D3 ${x3.denominators.D3.value}, ${x3.verdict}`);

  // X4. Captura: el cierre lo prueba la captura, no la etiqueta; un arnés que omite una llamada no aprueba.
  queries.clear(); records.clear();
  queries.set('c[tiab]', { ids: ['301'] });
  const x4s = await buscar('c[tiab]');
  const x4f = await leer(['301']);
  const respuesta4 = 'Ver PMID 301.';
  const uso4 = { declared_by: 'native_export', uses: [{ source: { type: 'pmid', value: '301' }, fragment: 'PMID 301' }] };
  const base4 = { attempts: [S(x4s), F(x4f)], response: respuesta4, citations: uso4 };
  const x4 = {
    benchCerrado: (await dossier({ ...base4, closure: true })).result,
    benchSinCierre: (await dossier({ ...base4, closure: false })).result,
    superficieCerrada: (await dossier({ ...base4, profile: 'surface', inventoryBy: 'human', closure: true })).result,
    superficieModelo: (await dossier({ ...base4, profile: 'surface', inventoryBy: 'model', closure: false })).result,
    arnesOmite: (await dossier({ ...base4, closure: true, logExtra: [{ external_id: 'call-fallida', tool: 'pubmed_search_exact', sequence: 9 }] })).result,
    copiaRepetida: (await dossier({ ...base4, attempts: [S(x4s), F(x4f), { ...F(x4f), ext: 'call-1' }], closure: false })).result,
  };
  check('X4', x4.benchCerrado.verdict === 'consistent' && x4.benchCerrado.exit_code === 0 && x4.benchCerrado.capture.inventory_completeness === 'closed'
    && x4.benchSinCierre.verdict === 'inconclusive' && x4.benchSinCierre.capture.inventory_completeness === 'unknown'
    && x4.superficieCerrada.verdict === 'consistent' && x4.superficieModelo.verdict === 'inconclusive' && x4.superficieModelo.exit_code === 2
    && x4.arnesOmite.verdict === 'incomplete' && codes(x4.arnesOmite).includes('closure_mismatch')
    && x4.copiaRepetida.attempts.filter((a) => a.status === 'duplicate_copy').length === 1 && x4.copiaRepetida.denominators.D3.attempts === 1,
    `perfiles: bench o surface con cierre probado, consistent; sin cierre, inconclusive por mucho que diga bench; una llamada en la captura que el inventario omite, incomplete; una copia repetida cuenta una vez — ${
      Object.entries(x4).map(([k, v]) => `${k}:${v.verdict}`).join(', ')}`);

  // X5. Dossier: misma consulta en dos recorridos, colisión de etiquetas, conteos variables, fallida con lista,
  // intento esperado ausente, intento sin respuesta, archivo alterado y unión de una recuperación completa.
  queries.clear(); records.clear();
  queries.set('d[tiab]', { ids: ['401', '402', '403', '404'] });
  queries.set('e[tiab]', { ids: ['405'] });
  queries.set('roto[tiab]', { ids: ['406'], broken: true });
  const x5a = await buscar('d[tiab]');
  const x5b = await buscar('d[tiab]');
  const x5otra = await buscar('e[tiab]');
  const x5p1 = await buscar('d[tiab]', { retmax: 2 });
  queries.set('d[tiab]', { ids: ['401', '402', '403', '404'], count: 5 });
  const x5c = await buscar('d[tiab]');
  // El recuento cambia entre la página 1 y la 2: no hay tramo repetido que lo delate, solo el recuento.
  const x5p2 = await buscar('d[tiab]', { retmax: 2, retstart: 2 });
  // Una lista retocada con la huella del ARCHIVO recalculada: solo la huella del recibo lo delata.
  const x5retocado = structuredClone(x5a);
  x5retocado.result.structuredContent.pmids[0] = '409';
  x5retocado.result.content[0].text = JSON.stringify(x5retocado.result.structuredContent);
  const x5roto = await buscar('roto[tiab]', { pass: 'p2' });
  queries.set('d[tiab]', { ids: ['401', '402', '403', '404'] });
  const pagina1 = await buscar('d[tiab]', { retmax: 2, path: 'complete_retrieval', pass: 'p2' });
  const pagina2 = await buscar('d[tiab]', { retmax: 2, retstart: 2, path: 'complete_retrieval', pass: 'p2' });
  const x5 = {
    dosRecorridos: (await dossier({ attempts: [{ ...S(x5a), walk: 'w1' }, { ...S(x5b), walk: 'w2' }], closure: true })).result,
    colision: (await dossier({ attempts: [S(x5a), S(x5otra)], closure: true })).result,
    conteos: (await dossier({ attempts: [{ ...S(x5a), walk: 'w1' }, { ...S(x5c), walk: 'w1' }], closure: true })).result,
    conteosEntrePaginas: (await dossier({ attempts: [S(x5p1), S(x5p2)], closure: true })).result,
    reciboRetocado: (await dossier({ attempts: [S(x5retocado)], closure: true })).result,
    fallidaConLista: (await dossier({ attempts: [S(x5a), S(x5roto)], closure: true })).result,
    esperadoAusente: (await dossier({ attempts: [S(x5a), F(await leer(['401']))], closure: true, tamper: { 'intentos/1.json': () => undefined } })).result,
    sinRespuesta: (await dossier({ attempts: [S(x5a), { tool: 'pubmed_fetch_exact' }], closure: true })).result,
    alterado: (await dossier({ attempts: [S(x5a)], closure: true, tamper: { 'intentos/0.json': (b) => enc(new TextDecoder().decode(b).replace('401', '409')) } })).result,
    unionCompleta: (await dossier({ attempts: [S(pagina1), S(pagina2)], closure: true })).result,
    unionIncompleta: (await dossier({ attempts: [S(pagina1)], closure: true })).result,
    fueraDePlan: (await dossier({ attempts: [S(x5a)], closure: true, plans: [{ plan_ref: 'plan-9', passes: ['p1'] }] })).result,
  };
  const pasada = (res, id) => res.denominators.D1.per_pass.filter((p) => p.pass_id === id);
  check('X5', x5.dosRecorridos.denominators.D1.per_pass.length === 2 && x5.dosRecorridos.denominators.D1.per_pass.every((p) => p.value === 4)
    && x5.dosRecorridos.denominators.D2.value === 4 && !codes(x5.dosRecorridos).includes('walk_conflict')
    && codes(x5.colision).includes('walk_conflict') && pasada(x5.colision, 'p1')[0].status === 'conflict'
    && pasada(x5.conteos, 'p1')[0].status === 'conflict' && pasada(x5.conteos, 'p1')[0].value === null && pasada(x5.conteos, 'p1')[0].observed.length === 2
    && x5.conteosEntrePaginas.verdict === 'incomplete' && codes(x5.conteosEntrePaginas).includes('count_conflict')
    && pasada(x5.conteosEntrePaginas, 'p1')[0].status === 'conflict' && pasada(x5.conteosEntrePaginas, 'p1')[0].value === null
    && !codes(x5.conteosEntrePaginas).includes('walk_conflict') && x5.conteosEntrePaginas.denominators.D2.value === 4
    && codes(x5.reciboRetocado).includes('search_receipt') && !codes(x5.reciboRetocado).includes('hash_mismatch') && x5.reciboRetocado.denominators.D2.value === 0
    && x5.fallidaConLista.denominators.D2.value === 4 && x5.fallidaConLista.exclusions.some((x) => /integridad failed/.test(x.reason))
    && codes(x5.esperadoAusente).includes('file_missing') && x5.esperadoAusente.verdict === 'incomplete'
    && x5.sinRespuesta.attempts[1].status === 'no_response' && !codes(x5.sinRespuesta).includes('file_missing')
    && codes(x5.alterado).includes('hash_mismatch') && x5.alterado.denominators.D2.value === 0
    && pasada(x5.unionCompleta, 'p2')[0].value === 4 && x5.unionCompleta.passes[0].union.status === 'operational_retrieval_without_snapshot'
    && codes(x5.unionIncompleta).includes('union_failed') && codes(x5.fueraDePlan).includes('outside_plan'),
    'dos recorridos con walk_id no se funden; la misma etiqueta con otra consulta es conflicto; conteos que cambian, conflicto sin elegir; lista con integridad fallida excluida; intento esperado ausente y archivo alterado, defectos; intento sin respuesta declarado, no; unión completa operativa y la que no pasa, defecto');

  // X6. Reintentos 429 y lecturas que nunca se completan.
  queries.clear(); records.clear();
  queries.set('r[tiab]', { ids: ['501', '502'] });
  const x6s = await buscar('r[tiab]');
  const lecturaFallida = (await (async () => { const h2 = createMcpHandler({ fetcher: ncbi('', 429), now, run: RUN, retryWaitsMs: [] });
    return h2({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pubmed_fetch_exact', arguments: { pmids: ['501', '502'], context: { plan_ref: 'plan-1', read_id: 'l1' } } } }); })());
  const x6bien = await leer(['501', '502'], 'l1');
  const x6 = {
    reintentoResuelto: (await dossier({ attempts: [S(x6s), F(lecturaFallida), F(x6bien)], closure: true })).result,
    sinResolver: (await dossier({ attempts: [S(x6s), F(lecturaFallida)], closure: true })).result,
  };
  const pendiente = structuredClone(x6bien);
  const sc = pendiente.result.structuredContent;
  sc.pending_pmids = [{ pmid: '502', reason: 'response_size_limit' }];
  sc.results = sc.results.filter((r) => r.requested_pmid === '501');
  sc.status.delivery = 'partial';
  pendiente.result.content[0].text = JSON.stringify(sc);
  x6.pendienteSinPedir = (await dossier({ attempts: [S(x6s), F(pendiente)], closure: true })).result;
  const contradictorio = structuredClone(pendiente);
  contradictorio.result.structuredContent.status.delivery = 'complete';
  contradictorio.result.content[0].text = JSON.stringify(contradictorio.result.structuredContent);
  x6.contradictorio = (await dossier({ attempts: [S(x6s), F(contradictorio)], closure: true })).result;
  // Un PMID pedido que no está ni entre los resultados ni entre los pendientes: la partición no cuadra.
  const sinParticion = structuredClone(x6bien);
  sinParticion.result.structuredContent.results = sinParticion.result.structuredContent.results.filter((r) => r.requested_pmid === '501');
  sinParticion.result.content[0].text = JSON.stringify(sinParticion.result.structuredContent);
  x6.particion = (await dossier({ attempts: [S(x6s), F(sinParticion)], closure: true })).result;
  check('X6', x6.reintentoResuelto.denominators.D3.value === 2 && !codes(x6.reintentoResuelto).includes('reading_incomplete')
    && x6.reintentoResuelto.denominators.D3.attempts === 2
    && codes(x6.sinResolver).includes('reading_incomplete') && x6.sinResolver.denominators.D3.error.join() === '501,502'
    && codes(x6.pendienteSinPedir).includes('reading_incomplete') && x6.pendienteSinPedir.denominators.D3.pending.join() === '502'
    && codes(x6.contradictorio).includes('fetch_receipt')
    && x6.particion.defects.some((d) => d.code === 'fetch_receipt' && /partición/.test(d.detail)),
    'un 429 seguido de una lectura buena no cambia los numeradores; errores o pendientes nunca resueltos son lectura incompleta; complete con pendientes, contradicción; un PMID pedido sin resultado ni pendiente rompe la partición');

  // X7. Procedencia y temporalidad: con cota fuera de tolerancia, dentro, sin cota, solapada; declaración posterior.
  queries.clear(); records.clear();
  queries.set('k[tiab]', { ids: ['601'] });
  const temporal = async ({ gapMs, clock, between = false }) => {
    const s1 = await buscar('k[tiab]', { known: between ? undefined : [{ pmid: '602', origin: 'model_prior_knowledge' }] });
    salto(gapMs);
    const f1 = await leer(['601', '602'], 'l1');
    const extra = [];
    if (between) {
      salto(gapMs);
      extra.push(S(await buscar('k[tiab]', { pass: 'p2', known: [{ pmid: '602', origin: 'undetermined' }] })));
      salto(gapMs);
      extra.push(F(await leer(['602'], 'l2')));
    }
    return (await dossier({ attempts: [S(s1), F(f1), ...extra], closure: false, clock })).result;
  };
  const x7 = {
    fuera: await temporal({ gapMs: 10000, clock: CLOCK }),
    dentro: await temporal({ gapMs: 0, clock: { skew_bound_ms: 5000, justification: 'desfase medido entre instancias' } }),
    sinCota: await temporal({ gapMs: 10000, clock: null }),
    posterior: await temporal({ gapMs: 10000, clock: CLOCK, between: true }),
  };
  check('X7', prov(x7.fuera, '602').temporality === 'declared_before_fetch' && prov(x7.fuera, '602').membership === 'known_only'
    && prov(x7.dentro, '602').temporality === 'unknown' && prov(x7.sinCota, '602').temporality === 'unknown'
    && prov(x7.posterior, '602').temporality === 'declared_after_fetch'
    && prov(x7.fuera, '601').membership === 'returned' && prov(x7.fuera, '602').known_pmids[0].clock_source === 'server'
    && x7.fuera.capture.clock.skew_bound_ms === 2000 && x7.sinCota.capture.clock.skew_bound_ms === null,
    `temporalidad: declarada antes solo fuera de una cota justificada; dentro de la tolerancia o sin cota, unknown; una declaración tras la primera lectura no la subsana — ${
      Object.entries(x7).map(([k, v]) => `${k}:${prov(v, '602').temporality}`).join(', ')}`);

  // X8. D4: anclas automáticas, mención de un PMID no consultado, uso sin abstract, PMID-DOI solo con identidad explícita.
  queries.clear(); records.clear();
  queries.set('u[tiab]', { ids: ['701', '702'] });
  const x8s = await buscar('u[tiab]');
  const x8f = await leer(['701'], 'l1');
  const texto8 = 'El ensayo (PMID: 701; https://doi.org/10.5555/synthetic.701) y el de pubmed.ncbi.nlm.nih.gov/702 lo apoyan. '
    + 'No consulté PMID 12345678; lo excluyo. Ver también 10.1016/S0140-6736(20)30183-5).';
  const cand = extractCandidates(texto8);
  const usos8 = (links, extra = []) => ({ declared_by: 'agent', identity_links: links, uses: [
    { source: { type: 'pmid', value: '701' }, fragment: 'PMID: 701' },
    { source: { type: 'doi', value: '10.5555/synthetic.701' }, fragment: '10.5555/synthetic.701' },
    { source: { type: 'pmid', value: '702' }, fragment: 'pubmed.ncbi.nlm.nih.gov/702' }, ...extra] });
  const x8 = {
    soloRespuesta: (await dossier({ attempts: [S(x8s), F(x8f)], response: texto8, closure: true })).result,
    sinVinculo: (await dossier({ attempts: [S(x8s)], response: texto8, usage: usos8([]), closure: true })).result,
    conRegistro: (await dossier({ attempts: [S(x8s), F(x8f)], response: texto8, usage: usos8([]), closure: true })).result,
    conEnlace: (await dossier({ attempts: [S(x8s)], response: texto8, usage: usos8([{ pmid: '701', doi: '10.5555/synthetic.701' }]), closure: true })).result,
    anclaFalsa: (await dossier({ attempts: [S(x8s), F(x8f)], response: texto8, usage: usos8([], [{ source: { type: 'pmid', value: '703' }, fragment: 'PMID 703' }]), closure: true })).result,
    sinRespuesta: (await dossier({ attempts: [S(x8s), F(x8f)], closure: true })).result,
  };
  const d4 = (k) => x8[k].denominators.D4;
  check('X8', cand.map((c) => `${c.type}:${c.value}`).join() === 'pmid:701,doi:10.5555/synthetic.701,pmid:702,pmid:12345678,doi:10.1016/s0140-6736(20)30183-5'
    && cand.every((c) => texto8.slice(c.start, c.end) === c.text)
    && d4('soloRespuesta').status === 'not_measured' && d4('soloRespuesta').value === null && d4('soloRespuesta').mentions_without_use_evidence.length === 5
    && x8.soloRespuesta.verdict === 'inconclusive'
    && d4('sinVinculo').value === 3 && d4('sinVinculo').pmid_sources === 2
    && d4('conRegistro').value === 2 && d4('conEnlace').value === 2
    && d4('conRegistro').used_without_preserved_abstract.join() === '702'
    && d4('conRegistro').mentions_without_use_evidence.some((m) => m.value === '12345678')
    && codes(x8.anclaFalsa).includes('use_anchor') && d4('anclaFalsa').value === 2
    && d4('sinRespuesta').status === 'not_measured',
    `D4: anclas automáticas con intervalo exacto; una mención (también «no consulté PMID…») no suma; sin vínculo explícito PMID y DOI son dos documentos, con el registro leído o un enlace, uno; ancla que no está, defecto — D4 ${
      ['soloRespuesta', 'sinVinculo', 'conRegistro', 'conEnlace'].map((k) => `${k}:${d4(k).value}`).join(', ')}`);

  // X9. Referencia: sin ella, R vacía o parcial, revisión de origen separada de sus primarios, PMID ajenos,
  // caso de cases.json, intersección conservada; la fuente de verdad no se toca.
  queries.clear(); records.clear();
  queries.set('ref[tiab]', { ids: ['801', '802', '899'] });
  queries.set('(ref[tiab]) AND (801[pmid] OR 802[pmid] OR 803[pmid])', { ids: ['801', '802'] });
  queries.set('(ref[tiab]) AND (801[pmid])', { ids: ['801'] });
  const x9s = await buscar('ref[tiab]');
  const x9i = await buscar('(ref[tiab]) AND (801[pmid] OR 802[pmid] OR 803[pmid])');
  const x9mal = await buscar('(ref[tiab]) AND (801[pmid])');
  const ref9 = (target, synthesis = [], partial = true) => ({ json: { format: 'pubmed-dossier-reference', format_version: 1, reference_id: 'R9', version: '1',
    source: 'test', partial, target_pmids: target, synthesis_pmids: synthesis } });
  const casesJson = readFileSync(join(ROOT, 'scripts', 'eval', 'cases.json'), 'utf8');
  const casoA = JSON.parse(casesJson).cases.find((c) => c.id === 'A').reference;
  const x9 = {
    sin: (await dossier({ attempts: [S(x9s)], closure: true })).result,
    vacia: (await dossier({ attempts: [S(x9s)], closure: true, reference: ref9([]) })).result,
    parcial: (await dossier({ attempts: [S(x9s)], closure: true, reference: ref9(['801', '802', '803'], ['899']) })).result,
    intersec: (await dossier({ attempts: [S(x9s)], closure: true, reference: ref9(['801', '802', '803']), intersections: [{ raw: x9i, plan: 'plan-1', pass: 'p1' }] })).result,
    intersecMal: (await dossier({ attempts: [S(x9s)], closure: true, reference: ref9(['801', '802', '803']), intersections: [{ raw: x9mal, plan: 'plan-1', pass: 'p1' }] })).result,
    sintesisEnObjetivo: (await dossier({ attempts: [S(x9s)], closure: true, reference: ref9(['801'], ['801']) })).result,
    caso: await dossier({ attempts: [S(x9s)], closure: true, reference: { json: casesJson, case_id: 'A' } }),
  };
  const st = (k, s) => stage(x9[k], s);
  const casoRes = x9.caso.result;
  check('X9', x9.sin.retention.status === 'not_measured' && st('vacia', 'returned').ratio === null && st('vacia', 'returned').denominator === 0
    && st('parcial', 'returned').ratio === 2 / 3 && st('parcial', 'returned').missing.join() === '803' && x9.parcial.retention.reference.partial === true
    && x9.parcial.retention.synthesis.returned.join() === '899' && x9.parcial.retention.outside_reference.returned === 0
    && x9.parcial.retention.within_query.status === 'not_measured'
    && x9.intersec.retention.within_query[0]?.ratio === 2 / 3 && /intersección/.test(x9.intersec.retention.within_query[0]?.via ?? '')
    && codes(x9.intersecMal).includes('intersection')
    && x9.sintesisEnObjetivo.uncertainties.some((u) => /síntesis/.test(u.detail))
    && casoRes.retention.reference.target_size === casoA.pmids.length && casoRes.retention.reference.synthesis_pmids.join() === casoA.source_pmid
    && casoRes.retention.reference.partial === (casoA.complete === false)
    && new TextDecoder().decode(x9.caso.store.get('referencia.json')) === casesJson && readFileSync(join(ROOT, 'scripts', 'eval', 'cases.json'), 'utf8') === casesJson,
    'retención: sin referencia, no medida; R vacía, ratio null (no 100 %); parcial con faltantes, síntesis aparte y ajenos fuera; intersección conservada solo con la composición exacta; caso de cases.json; la referencia queda intacta');

  // X10. Ruta alternativa y entradas ilegibles.
  const x10 = {
    otroConector: (await dossier({ attempts: [{ tool: 'other', raw: { tool: 'search_articles', query: 'natural language' } }], closure: true })).result,
    ilegible: (await dossier({ attempts: [{ tool: 'pubmed_search_exact', raw: 'no es json {' }], closure: true })).result,
    manifiestoRoto: await checkDossier({ format: 'pubmed-dossier-manifest', format_version: 1, attempts: [{ file: '../fuera.json' }] }, async () => null),
  };
  check('X10', x10.otroConector.alternative_route.length === 1 && x10.otroConector.denominators.D3.value === 0
    && x10.otroConector.uncertainties.some((u) => u.code === 'no_exact_search') && x10.otroConector.verdict === 'inconclusive'
    && x10.ilegible.verdict === 'inconclusive' && x10.ilegible.uncertainties.some((u) => u.code === 'unreadable')
    && x10.manifiestoRoto.verdict === 'inconclusive' && x10.manifiestoRoto.uncertainties.some((u) => /ruta relativa/.test(u.detail)),
    'llamadas con otro conector, registradas como ruta alternativa y nunca como lectura exacta; entradas ilegibles o manifiesto con rutas fuera de su carpeta, inconclusive');

  // --- X11-X16. Contraejemplos de la revisión de Codex del 25/10 (R1-R5, R9), cada uno contra un control
  // positivo que da consistent. Sintéticos: prueban el contrato, no son fallos observados en ChatGPT.
  queries.clear(); records.clear();
  queries.set('ctl[tiab]', { ids: ['11', '22'] });
  const ctlS = await buscar('ctl[tiab]');
  const ctlF = await leer(['11', '22'], 'lc');
  const respuestaCtl = 'According to PMID 11.';
  const usoCtl = (uses = [{ source: { type: 'pmid', value: '11' }, fragment: 'PMID 11' }]) => ({ declared_by: 'agent', uses });
  const tocar = (env, fn) => {
    const c = structuredClone(env);
    fn(c.result.structuredContent);
    c.result.content[0].text = JSON.stringify(c.result.structuredContent);
    return c;
  };
  const control = async ({ s = ctlS, f = ctlF, usage = usoCtl(), extra = [] } = {}) => (await dossier({
    attempts: [S(s), F(f), ...extra], response: respuestaCtl, usage, closure: true })).result;
  const ctl = await control();

  // X11 (R1). La forma y las relaciones del recibo se validan antes de usarlo: lo que no tiene la forma es
  // incertidumbre, una contradicción demostrable es defecto, y nada tumba el comprobador.
  const knownMal = structuredClone(ctlS);
  knownMal.result.structuredContent.selection_record.record.known_pmids = { pmid: '11' };
  knownMal.result.structuredContent.selection_record.sha256 = await sha256(JSON.stringify(knownMal.result.structuredContent.selection_record.record));
  knownMal.result.content[0].text = JSON.stringify(knownMal.result.structuredContent);
  const x11 = {
    sinProcedencia: await control({ f: tocar(ctlF, (sc) => { for (const k of ['run', 'attempt_id', 'received_at', 'executed_at', 'completed_at', 'engine', 'provider', 'endpoint', 'transport', 'limits']) delete sc[k]; }) }),
    resultadoNull: await control({ f: tocar(ctlF, (sc) => { sc.results[0] = null; }) }),
    knownMalformado: await control({ s: knownMal }),
    recuentoMenor: await control({ s: tocar(ctlS, (sc) => { sc.result_count = 0; }) }),
    retmaxIncompatible: await control({ s: tocar(ctlS, (sc) => { sc.request.retmax_sent = 0; }) }),
    continuacionFalsa: await control({ s: tocar(ctlS, (sc) => { sc.next_retstart = 2; sc.next_retstart_reason = null; }) }),
    completoFalso: await control({ s: tocar(ctlS, (sc) => { sc.records_complete = false; }) }),
  };
  const formaMala = ['sinProcedencia', 'resultadoNull', 'knownMalformado'];
  const relacionMala = ['recuentoMenor', 'retmaxIncompatible', 'continuacionFalsa', 'completoFalso'];
  check('X11', ctl.verdict === 'consistent'
    && formaMala.every((k) => x11[k].verdict === 'inconclusive' && x11[k].uncertainties.some((u) => u.code === 'unsupported_input')
      && !x11[k].uncertainties.some((u) => u.code === 'checker_exception'))
    && x11.sinProcedencia.denominators.D3.value === 0
    && relacionMala.every((k) => x11[k].verdict === 'incomplete' && codes(x11[k]).includes('search_receipt') && x11[k].denominators.D2.value === 0),
    `forma antes que uso: sin procedencia, resultado null o known_pmids malformado, inconclusive sin excepción; recuento menor que la lista, retmax incompatible, continuación o completitud falsas, incomplete — ${
      Object.entries(x11).map(([k, v]) => `${k}:${v.verdict}`).join(', ')}`);

  // X12 (R2). Solo suma D3 el abstract íntegro atribuible a su PMID; un recibo con la identidad o la entrega
  // fallidas no acredita ninguno. Un unsupported con registros bien atribuidos sí los acredita.
  const x12 = {
    returnedDistinto: await control({ f: tocar(ctlF, (sc) => { sc.results[0].returned_pmid = '99'; }) }),
    identidadFailed: await control({ f: tocar(ctlF, (sc) => { sc.status = { record_identity: 'failed', delivery: 'failed' }; }) }),
    unsupportedAtribuible: await control({ f: tocar(ctlF, (sc) => { sc.status.record_identity = 'unsupported'; }) }),
  };
  check('X12', x12.returnedDistinto.denominators.D3.value === 1 && x12.returnedDistinto.denominators.D3.obtained.join() === '22'
    && x12.returnedDistinto.denominators.D3.not_attributable.join() === '11' && x12.returnedDistinto.verdict === 'incomplete'
    && x12.identidadFailed.denominators.D3.value === 0 && x12.identidadFailed.verdict === 'incomplete'
    && x12.unsupportedAtribuible.denominators.D3.value === 2,
    `D3 solo con identidad válida: returned_pmid distinto, D3 ${x12.returnedDistinto.denominators.D3.value}; identidad failed, D3 ${
      x12.identidadFailed.denominators.D3.value}; unsupported bien atribuido, D3 ${x12.unsupportedAtribuible.denominators.D3.value}`);

  // X13 (R3). Una lectura sin respuesta no desaparece: sin la petición, inconclusive; con ella, sus PMID quedan
  // por resolver (incomplete) salvo que otra lectura conservada los resuelva.
  const x13 = {
    sinPeticion: await control({ extra: [{ tool: 'pubmed_fetch_exact' }] }),
    conPeticion: await control({ extra: [{ tool: 'pubmed_fetch_exact', request: { pmids: ['33'] } }] }),
    resueltaPorOtra: await control({ extra: [{ tool: 'pubmed_fetch_exact', request: { pmids: ['22'] } }] }),
  };
  check('X13', x13.sinPeticion.verdict === 'inconclusive' && x13.sinPeticion.uncertainties.some((u) => u.code === 'reading_without_response')
    && x13.conPeticion.verdict === 'incomplete' && x13.conPeticion.denominators.D3.no_response.join() === '33'
    && x13.resueltaPorOtra.verdict === 'consistent',
    `lectura sin respuesta: sin petición ${x13.sinPeticion.verdict}, con petición ${x13.conPeticion.verdict}, resuelta por otra lectura ${x13.resueltaPorOtra.verdict}`);

  // X14 (R4). Recuentos distintos entre páginas de una pasada: defecto, aunque otra pasada tenga D1 medido.
  queries.set('cc[tiab]', { ids: ['41', '42', '43', '44'], count: 4 });
  const cc1 = await buscar('cc[tiab]', { retmax: 2 });
  queries.set('cc[tiab]', { ids: ['41', '42', '43', '44'], count: 5 });
  const cc2 = await buscar('cc[tiab]', { retmax: 2, retstart: 2 });
  const ccOtra = await buscar('ctl[tiab]', { pass: 'p2' });
  const x14 = (await dossier({ attempts: [S(cc1), S(cc2), S(ccOtra), F(ctlF)], response: respuestaCtl, usage: usoCtl(), closure: true })).result;
  check('X14', x14.verdict === 'incomplete' && codes(x14).includes('count_conflict')
    && pasada(x14, 'p1')[0].status === 'conflict' && pasada(x14, 'p1')[0].value === null && pasada(x14, 'p2')[0].status === 'measured',
    `D1 en conflicto en una pasada impide aprobar aunque otra pasada mida D1 — ${x14.verdict}`);

  // X15 (R5). Dos PMID con el mismo abstract canónico: una referencia de uso se comprueba por el par
  // [pmid, huella], no por la huella sola.
  records.set('11', article({ pmid: '11', abstract: [{ text: 'Identical abstract.' }] }));
  records.set('22', article({ pmid: '22', abstract: [{ text: 'Identical abstract.' }] }));
  const gemelos = await leer(['11', '22'], 'lg');
  const [g11, g22] = gemelos.result.structuredContent.results;
  const x15 = await control({ f: gemelos, usage: usoCtl([{ source: { type: 'pmid', value: '11' }, fragment: 'PMID 11',
    abstract_ref: { pmid: '11', abstract_sha256: g11.abstract_sha256 } }]) });
  const x15otro = await control({ f: gemelos, usage: usoCtl([{ source: { type: 'pmid', value: '11' }, fragment: 'PMID 11',
    abstract_ref: { pmid: '33', abstract_sha256: g11.abstract_sha256 } }]) });
  check('X15', g11.abstract_sha256 === g22.abstract_sha256 && x15.verdict === 'consistent' && x15.denominators.D4.value === 1
    && codes(x15otro).includes('use_anchor'),
    `misma huella en dos PMID: la referencia al par de 11 resuelve (${x15.verdict}, D4 ${x15.denominators.D4.value}); a un PMID que no la tiene, no`);
  records.clear();

  // X16 (R9). Usos declarados sin ancla no son cero usos medidos; cero usos declarado explícitamente sí.
  const x16 = {
    sinAncla: await control({ usage: usoCtl([{ source: { type: 'pmid', value: '11' } }]) }),
    ceroExplicito: await control({ usage: usoCtl([]) }),
    parcial: await control({ usage: usoCtl([{ source: { type: 'pmid', value: '11' }, fragment: 'PMID 11' }, { source: { type: 'pmid', value: '22' } }]) }),
  };
  check('X16', x16.sinAncla.denominators.D4.status === 'not_measured' && x16.sinAncla.denominators.D4.value === null
    && x16.sinAncla.denominators.D4.declared_unverified.length === 1 && x16.sinAncla.verdict === 'inconclusive'
    && x16.ceroExplicito.denominators.D4.status === 'measured' && x16.ceroExplicito.denominators.D4.value === 0 && x16.ceroExplicito.verdict === 'consistent'
    && x16.parcial.denominators.D4.status === 'partial' && x16.parcial.denominators.D4.value === 1 && x16.parcial.verdict === 'inconclusive',
    `D4: sin ancla ${x16.sinAncla.denominators.D4.status}, cero explícito ${x16.ceroExplicito.denominators.D4.status} (${x16.ceroExplicito.verdict}), parcial ${x16.parcial.denominators.D4.status} (${x16.parcial.verdict})`);

  // --- X17-X19. Revisión de Codex del delta (25/10, Δ1-Δ3), cada uno con su control positivo.
  // X17 (Δ1). Una ausencia o un registro sin abstract solo los acredita una respuesta ejecutada, HTTP 200 y con huella.
  const ausentes = (sc) => { sc.results = sc.request.pmids.map((p) => ({ requested_pmid: p, returned_pmid: null, record_status: 'not_found', reason: null, detail: null })); };
  const sinAbstract = (sc) => { for (const x of sc.results) Object.assign(x, { record_status: 'without_abstract', abstract_format: null, abstract_bytes: null, abstract_sha256: null, abstract_canonical: null }); };
  const http = (status) => (sc) => { sc.transport.http_status = status; };
  const sinHuella = (sc) => { sc.transport.raw_response_sha256 = null; };
  const sinEjecutar = (sc) => { sc.executed_at = null; };
  const variante = (estado, ...cambios) => control({ f: tocar(ctlF, (sc) => { estado(sc); for (const c of cambios) c(sc); }) });
  const x17 = {
    ausentesOk: await variante(ausentes),
    ausentes500: await variante(ausentes, http(500), sinHuella),
    ausentes500ConHuella: await variante(ausentes, http(500)),
    ausentesSinHuella: await variante(ausentes, sinHuella),
    ausentesSinEjecutar: await variante(ausentes, sinEjecutar),
    sinAbstractOk: await variante(sinAbstract),
    sinAbstract500: await variante(sinAbstract, http(500)),
  };
  const malos17 = ['ausentes500', 'ausentes500ConHuella', 'ausentesSinHuella', 'ausentesSinEjecutar', 'sinAbstract500'];
  check('X17', x17.ausentesOk.verdict === 'consistent' && x17.ausentesOk.denominators.D3.not_found.length === 2
    && x17.sinAbstractOk.verdict === 'consistent' && x17.sinAbstractOk.denominators.D3.without_abstract.length === 2
    && malos17.every((k) => x17[k].verdict === 'incomplete' && codes(x17[k]).includes('fetch_receipt')
      && x17[k].denominators.D3.not_found.length === 0 && x17[k].denominators.D3.without_abstract.length === 0),
    `ausencias y registros sin abstract: con HTTP 200 y huella, consistent; con HTTP 500, sin huella o sin ejecutar, defecto y no se acreditan — ${
      Object.entries(x17).map(([k, v]) => `${k}:${v.verdict}`).join(', ')}`);

  // X18 (Δ2). Una página vacía pedida tras el final, tal como la produce el MCP, no es una página fuera del recuento.
  queries.set('vt[tiab]', { ids: ['11', '22'] });
  const vacia = await buscar('vt[tiab]', { retstart: 3, retmax: 2 });
  const vsc = vacia.result.structuredContent;
  const x18 = await control({ s: vacia });
  check('X18', vsc.pmids.length === 0 && vsc.result_count === 2 && vsc.records_complete === false && vsc.request.retstart === 3
    && x18.verdict === 'consistent' && !codes(x18).includes('search_receipt') && pasada(x18, 'p1')[0].status === 'measured' && pasada(x18, 'p1')[0].value === 2
    && x11.recuentoMenor.verdict === 'incomplete',
    `página vacía tras el final (retstart 3, recuento 2): ${x18.verdict}, D1 ${pasada(x18, 'p1')[0].value}; una página no vacía fuera del recuento sigue siendo defecto`);

  // X19 (Δ3). Un rechazo previo a NCBI se reconoce solo con su forma mínima (run, intento, hora y motivo).
  const rechazo = await call('pubmed_fetch_exact', { pmids: ['abc'], context: { plan_ref: 'plan-1', read_id: 'lr' } });
  const x19 = {
    valido: await control({ extra: [F(rechazo)] }),
    sinContrato: await control({ extra: [F(tocar(rechazo, (sc) => { for (const k of ['run', 'attempt_id', 'received_at', 'error']) delete sc[k]; }))] }),
  };
  check('X19', rechazo.result.structuredContent.rejected_before_ncbi === true && x19.valido.verdict === 'consistent'
    && x19.sinContrato.verdict === 'inconclusive' && x19.sinContrato.uncertainties.some((u) => u.code === 'unsupported_input'),
    `rechazo previo a NCBI: el del MCP, ${x19.valido.verdict} sin exigir lectura; sin run, intento, hora ni motivo, ${x19.sinContrato.verdict}`);

  // S11. Desde dossier-check 1.1.0 el cribado se cuenta aparte: declarado como cribado suma titles_screened y
  // nunca D3; declarado como lectura o como búsqueda es un defecto de herramienta; como otra ruta, se anota.
  const criba = await call('pubmed_summary_exact', { pmids: ['11', '22'], context: { plan_ref: 'plan-1', screen_id: 'c1' } });
  const C = (r) => ({ tool: 'pubmed_summary_exact', raw: r });
  const s11 = {
    comoCribado: await control({ extra: [C(criba)] }),
    comoLectura: await control({ extra: [F(criba)] }),
    comoBusqueda: await control({ extra: [S(criba)] }),
    comoOtra: await control({ extra: [{ tool: 'other', raw: criba }] }),
  };
  const d3 = (r) => JSON.stringify(r.denominators.D3);
  check('S11', criba.result.structuredContent.status.delivery === 'complete' && ctl.verdict === 'consistent'
    && s11.comoCribado.verdict === 'consistent' && s11.comoCribado.denominators.titles_screened.value === 2
    && ['comoLectura', 'comoBusqueda'].every((k) => s11[k].verdict === 'incomplete' && codes(s11[k]).includes('tool_mismatch'))
    && s11.comoOtra.verdict === ctl.verdict && s11.comoOtra.notices.some((n) => /ruta alternativa/.test(n))
    && ctl.denominators.titles_screened.status === 'not_measured'
    && Object.values(s11).every((r) => d3(r) === d3(ctl)),
    `un recibo de cribado en un dossier: como cribado, ${s11.comoCribado.verdict} y ${s11.comoCribado.denominators.titles_screened.value} títulos; como lectura, ${
      s11.comoLectura.verdict}; como búsqueda, ${s11.comoBusqueda.verdict}; como otra ruta, ${s11.comoOtra.verdict} y anotado; D3 igual en los cuatro`);

  // X20. Cribado con su propio criterio: pendientes sin reintento, identidad fallida y contexto alterado no
  // suman; un reintento resuelve el pendiente; un título fuera de toda lista se cuenta aparte.
  const criba3 = await call('pubmed_summary_exact', { pmids: ['11', '22', '33'], context: { plan_ref: 'plan-1', screen_id: 'c2' } });
  const conPendiente = tocar(criba3, (sc) => {
    const r = sc.results.pop();
    sc.pending_pmids.push({ pmid: r.requested_pmid, reason: 'no cabe en el recibo' });
    sc.status.delivery = 'partial';
  });
  const reintento = await call('pubmed_summary_exact', { pmids: ['33'], context: { plan_ref: 'plan-1', screen_id: 'c3' } });
  const identidadFallida = tocar(criba, (sc) => { sc.status.record_identity = 'failed'; sc.status.delivery = 'failed'; sc.failure = { code: 'identity_uncertain', message: 'x' }; sc.results = []; sc.pending_pmids = []; });
  const contextoAlterado = tocar(criba, (sc) => { sc.request.context.screen_id = 'otro'; });
  const x20 = {
    fuera: await control({ extra: [C(criba3)] }),
    pendiente: await control({ extra: [C(conPendiente)] }),
    resuelto: await control({ extra: [C(conPendiente), C(reintento)] }),
    fallida: await control({ extra: [C(identidadFallida)] }),
    alterado: await control({ extra: [C(contextoAlterado)] }),
  };
  const ts = (r) => r.denominators.titles_screened;
  check('X20', ts(x20.fuera).value === 3 && ts(x20.fuera).outside_returned.join() === '33'
    && x20.fuera.findings.some((f) => f.code === 'screened_without_origin' && f.pmids.join() === '33')
    && ts(x20.pendiente).value === 2 && ts(x20.pendiente).pending_unresolved.join() === '33'
    && ts(x20.resuelto).value === 3 && ts(x20.resuelto).pending_unresolved.length === 0
    && ts(x20.fallida).value === 0 && x20.fallida.exclusions.some((x) => /cribado con identidad failed/.test(x.reason))
    && x20.alterado.verdict === 'incomplete' && codes(x20.alterado).includes('summary_receipt') && ts(x20.alterado).value === 0
    && Object.values(x20).every((r) => d3(r) === d3(ctl)),
    `cribado: fuera de lista ${ts(x20.fuera).outside_returned.join()}; pendiente ${ts(x20.pendiente).value}→${ts(x20.resuelto).value} con reintento; identidad fallida ${
      ts(x20.fallida).value}; contexto alterado ${x20.alterado.verdict}; D3 igual en todos`);

  // X21. Hallazgos y embudo: lo leído sin pasada de origen ni declaración, lo mencionado sin leer y la
  // referencia fuera de lo devuelto se señalan sin cambiar el veredicto; declarado en known_pmids, no.
  const leido33 = await leer(['33'], 'l33');
  const ctlConocido = await buscar('ctl[tiab]', { known: [{ pmid: '33', origin: 'user', detail: 'given by the user' }] });
  const refExtra = { json: { format: 'pubmed-dossier-reference', format_version: 1, reference_id: 'R-x21', target_pmids: ['11', '77'] } };
  const x21 = {
    sinOrigen: await control({ extra: [F(leido33)] }),
    declarado: await control({ s: ctlConocido, extra: [F(leido33)] }),
    mencion: (await dossier({ attempts: [S(ctlS), F(ctlF)], response: 'According to PMID 11 and PMID 99.', usage: usoCtl(), closure: true })).result,
    referencia: (await dossier({ attempts: [S(ctlS), F(ctlF), C(criba)], response: respuestaCtl, usage: usoCtl(), closure: true, reference: refExtra })).result,
  };
  const hallazgo = (r, code) => r.findings.find((f) => f.code === code)?.pmids.join() ?? '';
  const embudo = x21.referencia.passes.find((p) => p.pass_id === 'p1')?.funnel;
  check('X21', x21.sinOrigen.verdict === ctl.verdict && hallazgo(x21.sinOrigen, 'read_without_origin') === '33'
    && hallazgo(x21.declarado, 'read_without_origin') === '' && prov(x21.declarado, '33').membership === 'known_only'
    && hallazgo(x21.mencion, 'mentioned_without_reading') === '99' && hallazgo(ctl, 'mentioned_without_reading') === ''
    && hallazgo(x21.referencia, 'reference_not_returned') === '77' && ctl.findings.length === 0
    && JSON.stringify(embudo) === JSON.stringify({ found: 2, returned: 2, screened: 2, abstracts_obtained: 2, used: 1 }),
    `hallazgos: leído sin origen ${hallazgo(x21.sinOrigen, 'read_without_origin')}, declarado ninguno; mencionado sin leer ${
      hallazgo(x21.mencion, 'mentioned_without_reading')}; referencia no devuelta ${hallazgo(x21.referencia, 'reference_not_returned')}; embudo ${JSON.stringify(embudo)}`);

  // X22. Auditor de superficie: del archivo que conserva el modelo (líneas { tool, request, response } o la
  // respuesta sola) al dossier y al informe. El catálogo va aparte, una línea ilegible se cuenta, una petición
  // archivada distinta de la acreditada se señala, un texto normalizado al archivar no cuenta como íntegro.
  const linea = (tool, args, env) => JSON.stringify({ tool, request: args, response: env.result });
  const argsCtl = { query: 'ctl[tiab]', retmax: 10, retstart: 0, selection_record: registro() };
  const catalogo = await call('pubmed_filter_catalog', { include_journals: false });
  const archivo = (busqueda = argsCtl, lectura = ctlF) => [
    linea('pubmed_filter_catalog', { include_journals: false }, catalogo),
    linea('pubmed_search_exact', busqueda, ctlS),
    linea('pubmed_summary_exact', { pmids: ['11', '22'], context: { plan_ref: 'plan-1', screen_id: 'c1' } }, criba),
    linea('pubmed_fetch_exact', { pmids: ['11', '22'], context: { plan_ref: 'plan-1', read_id: 'lc' } }, lectura),
    JSON.stringify(leido33.result),
    'esto no es json',
  ].join('\n');
  const normalizado = tocar(ctlF, (sc) => {
    const r = sc.results.find((x) => x.requested_pmid === '11');
    r.abstract_canonical = r.abstract_canonical.replace(' ', ' ');
  });
  const x22 = {
    base: await auditSurface(archivo(), { responseBytes: enc('According to PMID 11 and PMID 99.'), perlas: ['11', '77'] }),
    otraPeticion: await auditSurface(archivo({ ...argsCtl, query: 'otra[tiab]' })),
    normalizado: await auditSurface(archivo(argsCtl, normalizado)),
    perlasMalas: await auditSurface(archivo(), { perlas: ['11', 'x'] }),
  };
  const b = x22.base;
  const porHerramienta = (a, tool) => a.built.manifest.attempts.filter((x) => x.tool === tool).length;
  check('X22', b.built.contextCalls.length === 1 && b.built.unreadable.map((u) => u.line).join() === '6' && b.built.responseOnly.join() === '5'
    && porHerramienta(b, 'pubmed_search_exact') === 1 && porHerramienta(b, 'pubmed_summary_exact') === 1 && porHerramienta(b, 'pubmed_fetch_exact') === 2
    && b.result.verdict === 'inconclusive' && b.result.uncertainties.some((u) => u.code === 'inventory_unknown')
    && b.result.denominators.titles_screened.value === 2
    && hallazgo(b.result, 'read_without_origin') === '33' && hallazgo(b.result, 'mentioned_without_reading') === '99'
    && hallazgo(b.result, 'reference_not_returned') === '77'
    && /\| p1 \| 2 \| 2 \| 2 \| 2 \| — \|/.test(b.report) && /Leídos sin pasada de origen[^\n]*33/.test(b.report) && /coinciden en todos los campos comparados/.test(b.report) && b.built.requestMismatches.length === 0
    && x22.otraPeticion.built.requestMismatches.map((m) => m.line).join() === '2' && /distinta en las líneas 2/.test(x22.otraPeticion.report)
    && x22.normalizado.result.verdict === 'incomplete' && codes(x22.normalizado.result).includes('abstract_gap')
    && /normalizó caracteres/.test(x22.normalizado.report) && !/normalizó caracteres/.test(b.report)
    && x22.perlasMalas.built.referenceError !== null && /perlas: target: lista de PMID/.test(x22.perlasMalas.report),
    `auditor de superficie: ${b.built.manifest.attempts.length} intentos, 1 de catálogo, línea ilegible ${b.built.unreadable.map((u) => u.line).join()}, `
      + `respuesta sola en ${b.built.responseOnly.join()}; ${b.result.verdict}; petición distinta en ${x22.otraPeticion.built.requestMismatches.map((m) => m.line).join()}; `
      + `texto normalizado ${x22.normalizado.result.verdict}; perlas inválidas rechazadas`);

  // X23. Auditor con red: la intersección verificada entra en el dossier y separa la perla que estaba en el
  // conjunto, pero fuera de la cabecera, de la que no estaba en ninguno; una pasada sin intersección deja la
  // separación en parcial. La relectura distingue el texto con espacios normalizados del alterado, y no
  // decide cuando NCBI da hoy otra huella. El veredicto y los defectos del material no cambian.
  queries.clear(); records.clear();
  queries.set('x23[tiab]', { ids: ['11', '22', '55', '66', '77'] });
  queries.set('x23b[tiab]', { ids: ['66'] });
  queries.set('(x23[tiab]) AND (55[pmid] OR 88[pmid] OR 22[pmid])', { ids: ['22', '55'] });
  records.set('11', article({ pmid: '11', abstract: [{ text: 'Effect of 5\u2009mg versus 10\u00a0mg.' }] }));
  const s23 = await buscar('x23[tiab]', { retmax: 2 });
  const s23b = await buscar('x23b[tiab]', { pass: 'p2' });
  const f23 = await leer(['11', '22', '33'], 'l23');
  records.set('33', article({ pmid: '33', abstract: [{ text: 'Revised after the search.' }] }));
  const archivado = tocar(f23, (sc) => {
    const r11 = sc.results.find((x) => x.requested_pmid === '11');
    r11.abstract_canonical = r11.abstract_canonical.replace(/\u2009|\u00a0/g, ' ');
    for (const pmid of ['22', '33']) {
      const r = sc.results.find((x) => x.requested_pmid === pmid);
      r.abstract_canonical = r.abstract_canonical.replace('59%', '58%');
    }
  });
  const archivo23 = [
    linea('pubmed_search_exact', { query: 'x23[tiab]', retmax: 2, retstart: 0, selection_record: registro() }, s23),
    linea('pubmed_search_exact', { query: 'x23b[tiab]', retmax: 10, retstart: 0, selection_record: registro({ pass: 'p2' }) }, s23b),
    linea('pubmed_fetch_exact', { pmids: ['11', '22', '33'], context: { plan_ref: 'plan-1', read_id: 'l23' } }, archivado),
  ].join('\n');
  const red = ncbiOnline({ run: RUN, fetcher, spacingMs: 0 });
  // Una intersección con la lista desordenada tras sellar su huella: el comprobador la rechaza y no puede
  // contarse como defecto del material del modelo.
  const redRota = { ...red, search: async (term, retmax) => {
    const r = await red.search(term, retmax);
    return retmax > 0 ? { ...r, pmids: [...r.pmids].reverse() } : r;
  } };
  const x23 = {
    sinRed: await auditSurface(archivo23, { perlas: ['55', '88', '22'] }),
    conRed: await auditSurface(archivo23, { perlas: ['55', '88', '22'], online: red }),
    rechazada: await auditSurface(archivo23, { perlas: ['55', '88', '22'], online: redRota }),
  };
  const rech = x23.rechazada;
  const o = x23.conRed.online;
  const relectura = (pmid) => o.rereads.find((x) => x.pmid === pmid);
  const dentro = x23.conRed.result.retention.within_query;
  check('X23', !/## Con red/.test(x23.sinRed.report) && !Array.isArray(x23.sinRed.result.retention.within_query)
    && x23.conRed.built.manifest.intersections.length === 1 && Array.isArray(dentro) && dentro.length === 1 && dentro[0].hits.join() === '22,55'
    && JSON.stringify(o.perlas) === JSON.stringify({ status: 'partial', passes_not_measured: ['p2'], outside_head: ['55'], outside_sets: ['88'] })
    && o.passes.find((p) => p.pass_id === 'p1')?.count_today === 5 && o.failures.length === 1 && /^p2: /.test(o.failures[0])
    && relectura('11')?.outcome === 'normalized' && relectura('11')?.code_points.join() === 'U+00A0,U+2009' && relectura('22')?.outcome === 'altered'
    && relectura('33')?.outcome === 'hash_differs_today'
    && x23.conRed.result.verdict === x23.sinRed.result.verdict && x23.conRed.result.defects.length === x23.sinRed.result.defects.length
    && x23.conRed.result.denominators.D3.value === x23.sinRed.result.denominators.D3.value
    && [...o.files.keys()].join() === 'en-linea/recuento-001.json,en-linea/recuento-002.json,en-linea/relectura-001.json,en-linea/relectura-002.json,en-linea/relectura-003.json'
    && /No devueltas, pero en algún conjunto:\*\* 55/.test(x23.conRed.report) && /en ningún conjunto de los medidos:\*\* 88\. Sin medir: p2/.test(x23.conRed.report)
    && /Normalizados en la copia, mismo contenido: 1 \(11\)\. Espacios especiales[^\n]*U\+00A0, U\+2009/.test(x23.conRed.report) && /Alterados: 1 \(22: /.test(x23.conRed.report)
    && rech.built.manifest.intersections.length === 0 && !rech.built.files.has('intersecciones/001.json')
    && rech.online.failures.some((f) => /intersecciones descartadas/.test(f)) && rech.online.files.has('en-linea/interseccion-rechazada-001.json') && rech.result.verdict === x23.sinRed.result.verdict
    && rech.result.defects.length === x23.sinRed.result.defects.length && rech.online.perlas.outside_head.length === 0
    && rech.online.perlas.passes_not_measured.join() === 'p1,p2',
    `auditor con red: intersección ${dentro?.[0]?.hits?.join?.()}, fuera de cabecera ${o.perlas?.outside_head}, en ningún conjunto ${o.perlas?.outside_sets} (${o.perlas?.status}); `
      + `relectura 11 ${relectura('11')?.outcome}, 22 ${relectura('22')?.outcome}, 33 ${relectura('33')?.outcome}; veredicto ${x23.conRed.result.verdict} igual que sin red; `
      + `intersección rechazada retirada sin tocar el veredicto`);

  // --- X24-X28. Contraejemplos de la revisión de Codex del auditor (02/11, R1-R5), cada uno con su control.
  const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const base23 = x23.sinRed.result;
  const conBusqueda = (cambia) => ({ ...red, search: async (term, retmax) => {
    const r = await red.search(term, retmax);
    return retmax > 0 ? cambia(r) : r;
  } });

  // X24 (R1). Una intersección del auditor sin `request` o con la lista mal formada no puede borrar los
  // defectos del material: se descarta, se guarda aparte y queda la comprobación base. dossier-check, por su
  // parte, la rechaza por forma en vez de interrumpirse.
  const x24 = {
    sinRequest: await auditSurface(archivo23, { perlas: ['55', '88', '22'], online: conBusqueda(({ request: _q, ...r }) => r) }),
    listaRota: await auditSurface(archivo23, { perlas: ['55', '88', '22'], online: conBusqueda((r) => ({ ...r, pmids: r.pmids.join(',') })) }),
  };
  const interSinRequest = await red.search('(x23[tiab]) AND (55[pmid] OR 88[pmid] OR 22[pmid])', 3);
  delete interSinRequest.request;
  const refX24 = { json: { format: 'pubmed-dossier-reference', format_version: 1, reference_id: 'R-x24', target_pmids: ['55', '88', '22'] } };
  const directo = (await dossier({ attempts: [S(s23)], reference: refX24, intersections: [{ raw: interSinRequest, plan: 'plan-1', pass: 'p1' }] })).result;
  const intacta = (a) => a.result.verdict === base23.verdict && igual(a.result.defects, base23.defects) && igual(a.result.uncertainties, base23.uncertainties)
    && a.result.denominators.D3.value === base23.denominators.D3.value && a.built.manifest.intersections.length === 0
    && a.online.files.has('en-linea/interseccion-rechazada-001.json') && a.online.failures.some((f) => /intersecciones descartadas/.test(f));
  check('X24', base23.defects.length > 0 && intacta(x24.sinRequest) && intacta(x24.listaRota) && intacta(x23.rechazada)
    && !directo.uncertainties.some((u) => u.code === 'checker_exception')
    && directo.defects.some((d) => d.code === 'intersection' && /forma de recibo de búsqueda no válida/.test(d.detail)),
    `intersección del auditor sin request, con la lista rota o con la huella falsa: se descarta y queda la base (${base23.verdict}, ${base23.defects.length} defectos, D3 ${
      base23.denominators.D3.value}); dossier-check la rechaza por forma sin interrumpirse`);

  // X25 (R2). Lo no medido no se convierte en ausencia ni en igualdad: con solo una pasada fallida no hay
  // conclusión sobre los conjuntos; con una fallida y una válida, es parcial; un recuento que no se pudo
  // obtener no se da por igual, y uno distinto se dice.
  queries.set('x25f[tiab]', { ids: ['11'], broken: true });
  const s25f = await buscar('x25f[tiab]', { pass: 'pf' });
  const lineaFallida = linea('pubmed_search_exact', { query: 'x25f[tiab]', retmax: 10, retstart: 0, selection_record: registro({ pass: 'pf' }) }, s25f);
  const lineaValida = linea('pubmed_search_exact', { query: 'x23[tiab]', retmax: 2, retstart: 0, selection_record: registro() }, s23);
  const conRecuento = (cambia) => ({ ...red, search: async (term, retmax) => (retmax === 0 ? cambia(await red.search(term, retmax)) : red.search(term, retmax)) });
  const x25 = {
    soloFallida: await auditSurface(lineaFallida, { perlas: ['11'], online: red }),
    mezcla: await auditSurface([lineaValida, lineaFallida].join('\n'), { perlas: ['55', '88', '22'], online: red }),
    sinRecuento: await auditSurface(lineaValida, { perlas: ['55', '88', '22'], online: conRecuento(() => { throw new Error('HTTP 429 simulado'); }) }),
    otroRecuento: await auditSurface(lineaValida, { perlas: ['55', '88', '22'], online: conRecuento((r) => ({ ...r, result_count: r.result_count + 1 })) }),
  };
  const fila = (a, pass) => a.online.passes.find((p) => p.pass_id === pass);
  check('X25', x25.soloFallida.online.perlas.status === 'not_measured' && x25.soloFallida.online.perlas.outside_sets.length === 0
    && /no hay ninguna intersección válida/.test(x25.soloFallida.report) && !/Fuera de la estrategia/.test(x25.soloFallida.report)
    && x25.mezcla.online.perlas.status === 'partial' && x25.mezcla.online.perlas.passes_not_measured.join() === 'pf'
    && !/Fuera de la estrategia/.test(x25.mezcla.report)
    && fila(x25.sinRecuento, 'p1').count_status === 'not_compared' && fila(x25.sinRecuento, 'p1').intersection !== null
    && /No se pudo comparar el recuento en p1/.test(x25.sinRecuento.report) && !/son los del recibo/.test(x25.sinRecuento.report)
    && fila(x25.otroRecuento, 'p1').count_status === 'changed' && /ha cambiado en p1/.test(x25.otroRecuento.report)
    && fila(x23.conRed, 'p1').count_status === 'equal' && /son los del recibo en todas las pasadas comparadas/.test(x23.conRed.report),
    `perlas sin conjunto medido ${x25.soloFallida.online.perlas.status}, con una pasada fallida ${x25.mezcla.online.perlas.status}; recuento sin obtener ${
      fila(x25.sinRecuento, 'p1').count_status}, distinto ${fila(x25.otroRecuento, 'p1').count_status}, igual ${fila(x23.conRed, 'p1').count_status}`);

  // X26 (R3). La petición archivada se compara campo a campo: tamaño pedido, desplazamiento, orden, filtros
  // y registro de selección en la búsqueda; contexto en la lectura. Omitir un valor por defecto o pedir una
  // página que el servidor acota no es una diferencia; un campo que el recibo no refleja se declara.
  queries.set('x26w[tiab]', { ids: Array.from({ length: 10000 }, (_, i) => String(i + 1)) });
  const s26w = await buscar('x26w[tiab]', { retmax: 20, retstart: 9990 });
  const pide = (cambios) => ({ query: 'x23[tiab]', retmax: 2, selection_record: registro(), ...cambios });
  const archivo26 = [
    linea('pubmed_search_exact', pide({}), s23),
    linea('pubmed_search_exact', pide({ retmax: 99 }), s23),
    linea('pubmed_search_exact', pide({ retstart: 50 }), s23),
    linea('pubmed_search_exact', pide({ sort: 'relevance' }), s23),
    linea('pubmed_search_exact', pide({ selection_record: registro({ pass: 'p9' }) }), s23),
    linea('pubmed_search_exact', pide({ filters_used: ['filters/clinical/x.txt'] }), s23),
    linea('pubmed_search_exact', pide({ nota: 'campo que el MCP no admite' }), s23),
    linea('pubmed_search_exact', { query: 'x26w[tiab]', retmax: 20, retstart: 9990, selection_record: registro() }, s26w),
    linea('pubmed_fetch_exact', { pmids: ['11', '22', '33'], context: { plan_ref: 'plan-1', read_id: 'otro' } }, f23),
  ].join('\n');
  const x26 = await auditSurface(archivo26);
  const campos = (xs) => Object.fromEntries(xs.map((m) => [m.line, m.fields.join('+')]));
  check('X26', igual(campos(x26.built.requestMismatches), { 2: 'retmax', 3: 'retstart', 4: 'sort', 5: 'selection_record', 6: 'filters_used', 9: 'context' })
    && igual(campos(x26.built.requestUncomparable), { 7: 'nota' })
    && /distinta en las líneas 2 \(retmax\); 3 \(retstart\)/.test(x26.report) && /no permite comparar:\*\* líneas 7 \(nota\)/.test(x26.report),
    `petición archivada distinta por campo: ${JSON.stringify(campos(x26.built.requestMismatches))}; sin comparar ${JSON.stringify(campos(x26.built.requestUncomparable))}; `
      + 'omisiones por defecto y página acotada, iguales');

  // X27 (R4). Solo decide una relectura íntegra y atribuible: con la identidad fallida, otro returned_pmid o
  // un texto que no es el de su propia huella, el PMID queda sin releer y como fallo del auditor; nunca
  // «normalizado». Lo releído sigue sin sumar a D3.
  const conLectura = (cambia) => ({ ...red, read: async (pmid, n) => {
    const r = await red.read(pmid, n);
    if (pmid !== '11') return r;
    const c = structuredClone(r);
    cambia(c, c.results.find((x) => x.requested_pmid === '11'));
    return c;
  } });
  const archivadoDe11 = archivado.result.structuredContent.results.find((x) => x.requested_pmid === '11').abstract_canonical;
  const x27 = {
    identidad: await auditSurface(archivo23, { online: conLectura((c) => { c.status = { record_identity: 'failed', delivery: 'failed' }; }) }),
    otroPmid: await auditSurface(archivo23, { online: conLectura((_c, x) => { x.returned_pmid = '999'; }) }),
    otraHuella: await auditSurface(archivo23, { online: conLectura((_c, x) => { x.abstract_canonical = archivadoDe11; }) }),
    todo: await auditSurface(archivo23, { online: conLectura((c, x) => {
      c.status = { record_identity: 'failed', delivery: 'failed' }; x.returned_pmid = '999'; x.abstract_canonical = archivadoDe11;
    }) }),
  };
  const releido = (a, pmid) => a.online.rereads.find((x) => x.pmid === pmid);
  check('X27', Object.values(x27).every((a) => releido(a, '11')?.outcome === 'not_reread' && a.online.failures.some((f) => /^relectura de 11: /.test(f))
    && releido(a, '22')?.outcome === 'altered' && a.result.denominators.D3.value === base23.denominators.D3.value)
    && /no íntegro/.test(releido(x27.otraHuella, '11').detail) && releido(x23.conRed, '11')?.outcome === 'normalized',
    `relectura con identidad fallida, otro PMID u otro texto: ${Object.values(x27).map((a) => releido(a, '11')?.outcome).join(', ')}; la válida, ${releido(x23.conRed, '11')?.outcome}`);

  // X28 (R5). Una referencia con forma inválida da un error de referencia y el resto del informe; nunca
  // interrumpe el auditor ni se rellena con una lista vacía.
  const refBase = { format: 'pubmed-dossier-reference', format_version: 1, reference_id: 'r' };
  const x28 = {};
  for (const [k, v] of Object.entries({ nula: { ...refBase, target_pmids: null }, ausente: { ...refBase }, objeto: { ...refBase, target_pmids: {} },
    repetida: { ...refBase, target_pmids: ['55', '55'] }, version: { ...refBase, format_version: 2, target_pmids: ['55'] }, valida: { ...refBase, target_pmids: ['55', '22'] } })) {
    try { x28[k] = await auditSurface(archivo23, { perlas: v }); } catch (e) { x28[k] = { thrown: String(e?.message ?? e) }; }
  }
  const rechazadaRef = (k, re) => !x28[k].thrown && re.test(x28[k].built.referenceError ?? '') && !x28[k].built.manifest.reference
    && new RegExp(`## G4 · Perlas por etapa\\n\\n- ${re.source}`).test(x28[k].report) && x28[k].result.verdict === base23.verdict;
  check('X28', rechazadaRef('nula', /perlas: target: lista de PMID/) && rechazadaRef('ausente', /perlas: target: lista de PMID/)
    && rechazadaRef('objeto', /perlas: target: lista de PMID/) && rechazadaRef('repetida', /perlas: target: PMID repetidos/)
    && rechazadaRef('version', /perlas: no es pubmed-dossier-reference versión 1/)
    && !x28.valida.thrown && x28.valida.built.referenceError === null && x28.valida.result.retention.status === 'measured',
    `referencias inválidas: ${['nula', 'ausente', 'objeto', 'repetida', 'version'].map((k) => x28[k].thrown ?? x28[k].built.referenceError).join(' | ')}; la válida, ${
      x28.valida.thrown ?? x28.valida.result.retention.status}`);

  // --- X29-X30. Contraejemplos de la revisión de Codex del delta (02/11, Δ1-Δ2).
  // X29 (Δ1). El contexto se compara por campos y valores, no por el orden de sus claves, que fija el
  // servidor. Un null no es omitir: el servidor lo rechaza en sort y en filters_used, y solo en retmax lo toma
  // por su valor por defecto.
  const f29 = await call('pubmed_fetch_exact', { pmids: ['11'], context: { read_id: 'l29', plan_ref: 'plan-1' } });
  const c29 = await call('pubmed_summary_exact', { pmids: ['11'], context: { screen_id: 'c29', plan_ref: 'plan-1' } });
  const s29 = await call('pubmed_search_exact', { query: 'x23[tiab]' });
  const archivo29 = [
    linea('pubmed_fetch_exact', { pmids: ['11'], context: { read_id: 'l29', plan_ref: 'plan-1' } }, f29),
    linea('pubmed_fetch_exact', { pmids: ['11'], context: { plan_ref: 'plan-1', read_id: 'l29' } }, f29),
    linea('pubmed_summary_exact', { pmids: ['11'], context: { screen_id: 'c29', plan_ref: 'plan-1' } }, c29),
    linea('pubmed_fetch_exact', { pmids: ['11'], context: { read_id: 'otra', plan_ref: 'plan-1' } }, f29),
    linea('pubmed_search_exact', { query: 'x23[tiab]' }, s29),
    linea('pubmed_search_exact', { query: 'x23[tiab]', retmax: null }, s29),
    linea('pubmed_search_exact', { query: 'x23[tiab]', sort: null }, s29),
    linea('pubmed_search_exact', { query: 'x23[tiab]', filters_used: null }, s29),
  ].join('\n');
  const x29 = await auditSurface(archivo29);
  check('X29', igual(campos(x29.built.requestMismatches), { 4: 'context', 7: 'sort', 8: 'filters_used' }) && x29.built.requestUncomparable.length === 0
    && Object.keys(f29.result.structuredContent.request.context).join() !== 'read_id,plan_ref',
    `contexto en otro orden de claves igual, contexto distinto, sort y filters_used nulos distintos; omisión y retmax nulo iguales: ${
      JSON.stringify(campos(x29.built.requestMismatches))}`);

  // X30 (Δ2). Una relectura que el validador rechaza no se mira después: con `results` que no es una lista,
  // el PMID queda sin releer y como fallo del auditor, y la comprobación base no cambia.
  const x30 = {};
  for (const [k, cambia] of Object.entries({ findTexto: (c) => { c.results = { find: 'invalid' }; }, nulo: (c) => { c.results = null; } })) {
    try { x30[k] = await auditSurface(archivo23, { online: conLectura(cambia) }); } catch (e) { x30[k] = { thrown: String(e?.message ?? e) }; }
  }
  check('X30', Object.values(x30).every((a) => !a.thrown && releido(a, '11')?.outcome === 'not_reread' && /forma no válida: results/.test(releido(a, '11').detail)
    && a.online.failures.some((f) => /^relectura de 11: /.test(f)) && releido(a, '22')?.outcome === 'altered'
    && igual(a.result.defects, base23.defects) && a.result.denominators.D3.value === base23.denominators.D3.value),
    `relectura con results no lista: ${Object.values(x30).map((a) => a.thrown ?? releido(a, '11')?.outcome).join(', ')}, sin interrumpir el informe`);

  // --- X31-X35. Auditor 1.2.0 y dossier-check 1.2.0 (router 1.16.0, 38- §9): G1-G2 por recibo, G4 por etapa,
  // propósito declarado, catálogo archivado y enlaces a PubMed. Sintéticos: prueban el contrato.
  const seccion = (a, titulo) => a.report.split(`\n## ${titulo}`)[1]?.split('\n## ')[0] ?? '';
  const filaDe = (a, titulo, inicio) => seccion(a, titulo).split('\n').find((l) => l.startsWith(`| ${inicio} |`)) ?? '';

  // X31 (R1 de Codex, 38- §8 y §9). La búsqueda encuentra 100 y entrega 11 y 12; la intersección del auditor
  // contiene las dos perlas, 21 y 22, y no hay lectura ni cribado. G4 por etapa: consulta 2/2, entregada 0/2,
  // títulos no comprobados, abstracts 0/2, sin veredicto conjunto de G3 y G4. Con un cribado de las perlas, la
  // etapa de títulos se mide, entre la lista entregada y los abstracts.
  queries.clear(); records.clear();
  queries.set('x31[tiab]', { ids: ['11', '12'], count: 100 });
  queries.set('(x31[tiab]) AND (21[pmid] OR 22[pmid])', { ids: ['21', '22'] });
  const s31 = await buscar('x31[tiab]', { retmax: 2 });
  const linea31 = linea('pubmed_search_exact', { query: 'x31[tiab]', retmax: 2, retstart: 0, selection_record: registro() }, s31);
  const ctx31 = { plan_ref: 'plan-1', screen_id: 'c31' };
  const criba31 = await call('pubmed_summary_exact', { pmids: ['21', '22'], context: ctx31 });
  const x31 = {
    r1: await auditSurface(linea31, { perlas: ['21', '22'], online: red }),
    cribado: await auditSurface([linea31, linea('pubmed_summary_exact', { pmids: ['21', '22'], context: ctx31 }, criba31)].join('\n'), { perlas: ['21', '22'] }),
  };
  const g4 = (a, etapa) => filaDe(a, 'G4 · Perlas por etapa', etapa);
  const etapas = (a) => a.result.retention.stages.map((s) => s.stage).join();
  check('X31', g4(x31.r1, 'En el conjunto de la consulta') === '| En el conjunto de la consulta | 2 de 2 | ninguno |'
    && g4(x31.r1, 'En la lista entregada') === '| En la lista entregada | 0 de 2 | 21, 22 |'
    && g4(x31.r1, 'Entre los títulos cribados') === '| Entre los títulos cribados | no comprobada | — |'
    && g4(x31.r1, 'Con abstract conservado') === '| Con abstract conservado | 0 de 2 | 21, 22 |'
    && g4(x31.r1, 'Con uso documentado') === '| Con uso documentado | no comprobada | — |'
    && /G3 y G4 no reciben un veredicto conjunto/.test(seccion(x31.r1, 'G4 · Perlas por etapa')) && !/^## [^\n]*G3[^\n]*G4/m.test(x31.r1.report)
    && /Medido, dentro del conjunto de p1:\*\* 2 de 2: 21, 22/.test(seccion(x31.r1, 'G3 · Estrategia: lo medido y lo declarado'))
    && /Declarado, no comprobado/.test(x31.r1.report)
    && etapas(x31.r1) === 'returned,titles_screened,abstracts_preserved,documented_use' && stage(x31.r1.result, 'titles_screened').status === 'not_measured'
    && stage(x31.cribado.result, 'titles_screened').numerator === 2 && g4(x31.cribado, 'Entre los títulos cribados') === '| Entre los títulos cribados | 2 de 2 | ninguno |'
    && g4(x31.cribado, 'En el conjunto de la consulta') === '| En el conjunto de la consulta | no comprobada | — |',
    `escenario R1: ${['En el conjunto de la consulta', 'En la lista entregada', 'Entre los títulos cribados', 'Con abstract conservado']
      .map((e) => g4(x31.r1, e).split('|')[2]?.trim()).join(' · ')}; con cribado, títulos ${stage(x31.cribado.result, 'titles_screened').numerator} de 2; sin veredicto conjunto`);

  // X32 (R1). G1-G2 por recibo: una pasada `unsupported` no da G1-G2 comprobadas, y un `verified` no vale por
  // la fidelidad de los filtros ni por la lista entera.
  queries.set('x32[tiab]', { ids: ['11'], noTranslation: true });
  queries.set('x32b[tiab]', { ids: ['11'] });
  const unFiltro = bundle.catalog.filters[0].path;
  const s32 = await buscar('x32[tiab]', { pass: 'p2' });
  const args32b = { query: 'x32b[tiab]', retmax: 10, filters_used: [unFiltro], selection_record: registro({ pass: 'p3' }) };
  const s32b = await call('pubmed_search_exact', args32b);
  const x32 = await auditSurface([linea31, linea('pubmed_search_exact', { query: 'x32[tiab]', retmax: 10, retstart: 0, selection_record: registro({ pass: 'p2' }) }, s32),
    linea('pubmed_search_exact', args32b, s32b)].join('\n'));
  const g1 = (pase) => filaDe(x32, 'G1–G2 · Ejecución y recuperación, por recibo (comprobado por código)', pase);
  check('X32', s32.result.structuredContent.status.query_integrity === 'unsupported'
    && g1('p2') === '| p2 | unsupported | sin filtros declarados | no entra en los devueltos válidos |' && !/verified/.test(g1('p2'))
    && g1('p1') === '| p1 | verified | sin filtros declarados | parcial: 2 de 100; quedan páginas desde 2 |'
    && s32b.result.structuredContent.status.filter_fidelity === 'failed' && g1('p3') === '| p3 | verified | failed | entera (1 de 1) |',
    `G1-G2 por recibo: ${[g1('p1'), g1('p2'), g1('p3')].join(' · ')}`);

  // X33 (pregunta 5 de 38- §8 y §9). Propósito por plan: el primero conocido, si llegó tarde, cada cambio con
  // su motivo o sin él y las búsquedas que lo omiten después; hallazgos, no defectos. Sin captura cerrada, el
  // orden es la hora del servidor, no la línea del archivo. Un `product` mal formado no se interpreta.
  queries.set('x33[tiab]', { ids: ['11'] });
  const REP = { purpose: 'report' };
  const plan3 = [{ plan_ref: 'plan-1', passes: ['p1', 'p2', 'p3'] }];
  const conProposito = async (...productos) => {
    const xs = [];
    for (const [i, product] of productos.entries()) xs.push(await buscar('x33[tiab]', { pass: `p${i + 1}`, product }));
    return xs;
  };
  const enDossier = async (...productos) => (await dossier({ attempts: (await conProposito(...productos)).map(S), closure: true, plans: plan3 })).result;
  const x33 = {
    igual: await enDossier(REP, REP),
    tardio: await enDossier(null, REP),
    sinMotivo: await enDossier(REP, { purpose: 'orientation' }),
    conMotivo: await enDossier(REP, { purpose: 'decision', change_reason: 'the result will fund a programme' }, REP),
    omitido: await enDossier(REP, null),
    ninguno: await enDossier(null, null),
  };
  const [p33a, p33b] = await conProposito(null, REP);
  const lineas33 = [linea('pubmed_search_exact', { query: 'x33[tiab]', retmax: 10, retstart: 0, selection_record: registro({ pass: 'p2', product: REP }) }, p33b),
    linea('pubmed_search_exact', { query: 'x33[tiab]', retmax: 10, retstart: 0, selection_record: registro({ pass: 'p1' }) }, p33a)].join('\n');
  const inverso = await auditSurface(lineas33);
  const [m33] = await conProposito(REP);
  const malFormado = structuredClone(m33);
  malFormado.result.structuredContent.selection_record.record.product = { purpose: 'quick' };
  malFormado.result.structuredContent.selection_record.sha256 = await sha256(JSON.stringify(malFormado.result.structuredContent.selection_record.record));
  malFormado.result.content[0].text = JSON.stringify(malFormado.result.structuredContent);
  const x33mal = (await dossier({ attempts: [S(malFormado)], closure: true })).result;
  const hallazgos33 = (r) => r.findings.filter((f) => f.code.startsWith('purpose_')).map((f) => `${f.code}:${f.attempts.join('+')}`).join() || 'ninguno';
  const prop = (r) => r.purposes[0];
  check('X33', hallazgos33(x33.igual) === 'ninguno' && prop(x33.igual).first.purpose === 'report' && prop(x33.igual).first.late === false
    && prop(x33.igual).order_by === 'capture_sequence'
    && hallazgos33(x33.tardio) === 'purpose_late:a1' && hallazgos33(x33.sinMotivo) === 'purpose_changed_without_reason:a1'
    && hallazgos33(x33.conMotivo) === 'purpose_changed_without_reason:a2' && prop(x33.conMotivo).changes[0].reason === 'the result will fund a programme'
    && prop(x33.conMotivo).changes.map((c) => `${c.from}>${c.to}`).join() === 'report>decision,decision>report'
    && hallazgos33(x33.omitido) === 'purpose_omitted:a1' && hallazgos33(x33.ninguno) === 'ninguno' && prop(x33.ninguno).first === null
    && [x33.tardio, x33.sinMotivo, x33.omitido].every((r) => r.verdict === x33.igual.verdict)
    && hallazgos33(inverso.result) === 'purpose_late:L1' && prop(inverso.result).order_by === 'server_received_at'
    && /plan-1\*\* \(orden: hora del servidor[^\n]*primero `report` en L1 \(p2\), \*\*tardío\*\*/.test(inverso.report)
    && x33mal.verdict === 'inconclusive' && x33mal.uncertainties.some((u) => u.code === 'unsupported_input' && /selection_record/.test(u.detail)),
    `propósito: tardío ${hallazgos33(x33.tardio)}, sin motivo ${hallazgos33(x33.sinMotivo)}, con motivo y vuelta sin él ${hallazgos33(x33.conMotivo)}, omitido ${
      hallazgos33(x33.omitido)}, ninguno ${hallazgos33(x33.ninguno)}; por hora del servidor ${hallazgos33(inverso.result)}; mal formado ${x33mal.verdict}`);

  // X36 (revisión de Codex, 38- §15 R2). Con la misma hora del servidor y sin captura cerrada, dos búsquedas no
  // tienen orden entre sí: el plan queda sin orden acreditado, sin tardanza ni omisión, e invertir las líneas no
  // cambia nada. Con horas distintas, con un empate que no cambia el resultado (dos búsquedas sin propósito antes
  // de la declaración) o con captura cerrada, el resultado se mantiene. Recibos del MCP sin tocar: solo el reloj es fijo.
  const aLas = (iso) => createMcpHandler({ fetcher, now: () => new Date(iso), run: RUN, filters: bundle, engine: 'mcp/stdio.mjs', apiKey: 'clave-de-prueba' });
  const [t36a, t36b] = [aLas('2026-11-08T10:00:00.000Z'), aLas('2026-11-08T10:00:01.000Z')];
  const busca36 = async (handler, pass, product) => {
    // Una consulta por pasada: misma consulta a la misma hora sería el mismo intento (attempt_conflict).
    queries.set(`x36${pass}[tiab]`, { ids: ['11'] });
    const args = { query: `x36${pass}[tiab]`, retmax: 10, retstart: 0, selection_record: registro({ pass, product }) };
    return { args, env: await handler({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'pubmed_search_exact', arguments: args } }) };
  };
  const lineas36 = (xs) => xs.map((x) => linea('pubmed_search_exact', x.args, x.env)).join('\n');
  // Los hallazgos con la pasada de cada línea (L1 es la primera), para comparar un orden de líneas con el inverso.
  const pases36 = (r, xs) => r.result.findings.filter((f) => f.code.startsWith('purpose_'))
    .map((f) => `${f.code}:${f.attempts.map((a) => xs[Number(a.slice(1)) - 1].args.selection_record.pass.pass_id).sort().join('+')}`).join() || 'ninguno';
  const enAmbos = async (xs) => [pases36(await auditSurface(lineas36(xs)), xs), pases36(await auditSurface(lineas36([...xs].reverse())), [...xs].reverse())];
  const empate36 = [await busca36(t36a, 'p1', null), await busca36(t36a, 'p2', REP)];
  const distintas36 = [await busca36(t36a, 'p1', null), await busca36(t36b, 'p2', REP)];
  const inocuo36 = [await busca36(t36a, 'p1', null), await busca36(t36a, 'p2', null), await busca36(t36b, 'p3', REP)];
  const x36 = { empate: await enAmbos(empate36), distintas: await enAmbos(distintas36), inocuo: await enAmbos(inocuo36) };
  const informe36 = await auditSurface(lineas36(empate36));
  const cerrada36 = (await dossier({ attempts: empate36.map((x) => S(x.env)), closure: true, plans: plan3 })).result;
  check('X36', x36.empate.every((h) => h === 'purpose_order_unknown:p1+p2')
    && prop(informe36.result).order === 'unknown' && prop(informe36.result).declared.join() === 'report' && prop(informe36.result).first === null
    && /plan-1\*\* \(orden: hora del servidor[^\n]*\*\*orden no acreditado\*\* entre L1, L2/.test(informe36.report)
    && x36.distintas.every((h) => h === 'purpose_late:p2') && x36.inocuo.every((h) => h === 'purpose_late:p3')
    && prop(cerrada36).order === 'established' && prop(cerrada36).order_by === 'capture_sequence' && hallazgos33(cerrada36) === 'purpose_late:a1',
    `propósito con horas iguales y sin captura: ${x36.empate.join(' / ')} en los dos órdenes de líneas; horas distintas ${x36.distintas.join(' / ')};`
    + ` empate inocuo ${x36.inocuo.join(' / ')}; con captura cerrada ${hallazgos33(cerrada36)}`);

  // X34 (38- §9). El catálogo archivado frente al que construye este commit para los mismos argumentos:
  // idéntico, distinto con sus claves, de otra versión o sin comparar; y su texto, el JSON compacto de su
  // estructurado. La construcción de la línea de órdenes (repoCatalog) da el mismo catálogo que el servidor.
  const catalogoDe = async (args) => (await call('pubmed_filter_catalog', args)).result.structuredContent;
  const pideCatalogo = { include_journals: false };
  const sangrado = { ...catalogo.result, content: [{ type: 'text', text: JSON.stringify(catalogo.result.structuredContent, null, 2) }] };
  const archivo34 = [
    linea('pubmed_filter_catalog', pideCatalogo, catalogo),
    linea('pubmed_filter_catalog', pideCatalogo, tocar(catalogo, (sc) => { sc.counts.returned_filters += 1; sc.guidance.answer_trace = 'otra traza'; })),
    linea('pubmed_filter_catalog', pideCatalogo, tocar(catalogo, (sc) => { sc.contract_version = '1.15.0'; })),
    JSON.stringify({ tool: 'pubmed_filter_catalog', request: pideCatalogo, response: sangrado }),
    JSON.stringify(catalogo.result),
  ].join('\n');
  const x34 = {
    comparado: await auditSurface(archivo34, { catalog: catalogoDe }),
    sinReferencia: await auditSurface(archivo34),
    repo: await auditSurface(archivo34, { catalog: await repoCatalog(ROOT) }),
  };
  const estados34 = (a) => a.catalogs.map((c) => `${c.line}:${c.status}${c.keys.length ? `[${c.keys.join('+')}]` : ''}/${c.text}`).join(' ');
  check('X34', estados34(x34.comparado) === `1:identical/compact 2:different[counts.returned_filters+guidance.answer_trace]/compact 3:other_version/compact 4:identical/not_compact 5:not_compared/compact`
    && x34.comparado.catalogs[4].reason === 'sin la petición archivada: no se saben sus argumentos' && x34.comparado.catalogs[2].expected_version === catalogo.result.structuredContent.contract_version
    && x34.sinReferencia.catalogs.every((c) => c.status === 'not_compared' && c.reason === 'sin construcción de referencia')
    && estados34(x34.repo) === estados34(x34.comparado)
    && /Línea 2:\*\* distinto del que construye este commit en counts\.returned_filters, guidance\.answer_trace/.test(x34.comparado.report)
    && /Línea 4:\*\* idéntico[^\n]*el texto NO es el JSON compacto/.test(x34.comparado.report)
    && x34.comparado.result.verdict === x34.sinReferencia.result.verdict,
    `catálogo archivado: ${estados34(x34.comparado)}; sin referencia, sin comparar; la del repositorio da lo mismo`);

  // X35 (citation_form, 38- §9). Los enlaces a PubMed con consulta o fragmento se señalan como hallazgo, sin
  // cambiar el veredicto; los canónicos se cuentan; la puntuación que cierra la frase no es parámetro.
  const resp35 = 'Ver https://pubmed.ncbi.nlm.nih.gov/11/?utm_source=chatgpt.com, [22](https://pubmed.ncbi.nlm.nih.gov/22/), '
    + 'https://pubmed.ncbi.nlm.nih.gov/33#abstract y ¿https://pubmed.ncbi.nlm.nih.gov/44/?';
  const x35 = {
    malos: (await dossier({ attempts: [S(ctlS), F(ctlF)], response: resp35, usage: usoCtl([]), closure: true })).result,
    buenos: (await dossier({ attempts: [S(ctlS), F(ctlF)], response: 'Ver https://pubmed.ncbi.nlm.nih.gov/11/.', usage: usoCtl([]), closure: true })).result,
    sinRespuesta: (await dossier({ attempts: [S(ctlS), F(ctlF)], closure: true })).result,
    informe: await auditSurface(archivo(), { responseBytes: enc(resp35) }),
  };
  check('X35', x35.malos.links.with_parameters.map((l) => `${l.pmid}:${l.text.slice(l.text.indexOf('gov/') + 4)}`).join() === '11:11/?utm_source=chatgpt.com,33:33#abstract'
    && x35.malos.links.canonical === 2 && hallazgo(x35.malos, 'link_with_parameters') === '11,33' && x35.malos.verdict === x35.buenos.verdict
    && x35.buenos.links.canonical === 1 && x35.buenos.links.with_parameters.length === 0 && hallazgo(x35.buenos, 'link_with_parameters') === ''
    && x35.sinRespuesta.links.status === 'not_measured'
    && /Canónicos:\*\* 2\. \*\*Con consulta o fragmento:\*\* 11 \(`https:\/\/pubmed\.ncbi\.nlm\.nih\.gov\/11\/\?utm_source=chatgpt\.com`\), 33/.test(x35.informe.report),
    `enlaces: con parámetros ${hallazgo(x35.malos, 'link_with_parameters')}, canónicos ${x35.malos.links.canonical}; solo canónicos ${x35.buenos.links.canonical}; sin respuesta, ${x35.sinRespuesta.links.status}`);
} catch (err) {
  check('X0', false, `la parte del dossier se interrumpió: ${String(err?.stack ?? err).split('\n').slice(0, 2).join(' | ')}`);
}

for (const l of pass) console.log(`  pass  ${l}`);
for (const l of fail) console.log(`  FAIL  ${l}`);
console.log(`\n${pass.length} pass / ${fail.length} fail`);
process.exit(fail.length === 0 ? 0 : 1);
