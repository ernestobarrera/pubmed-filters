#!/usr/bin/env node
/**
 * Suite de conformidad de este repositorio.
 *
 * Dos partes:
 *   A. El contrato de lectura de un filtro, contra fixtures adversariales. Cualquier superficie
 *      que reimplemente el parser debe pasar estas mismas pruebas para declararse conforme.
 *   B. La coherencia de `neurosymbolic_router.json` con lo que el repositorio contiene de verdad.
 *
 * Uso:  node scripts/validate-router.mjs
 * Sale: 0 si todo pasa, 1 si algo falla.
 *
 * Lo que esta suite NO prueba, dicho para que nadie confíe de más: no comprueba que una superficie
 * componga bien una búsqueda real, ni que interprete la evidencia, ni que los principios se
 * apliquen. Comprueba contradicciones entre lo declarado y lo que hay, que es un subconjunto.
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFilter, parseMetadata, isNegation, compose, hasEmbeddedDateLimit, inspectResponse, MARKER,
  unknownFieldTags, lookalikeCharacters, PUBMED_FIELD_TAGS }
  from './parse-filter.mjs';
import { buildCatalog, serialize as serializeCatalog, undeclaredChanges, CATALOG_PATH } from './catalog.mjs';
import { roleConformance } from './eval/conformance.mjs';
import { compararMedidas, esMedible, codigoDeSalida } from './sweep-compare.mjs';
import { parseTramo, enTramo } from './mutation-shard.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURES = join(ROOT, 'scripts', 'fixtures');
const pass = [];
const fail = [];

const check = (id, ok, detail) => (ok ? pass : fail).push(`${id}  ${detail}`);
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const fixture = (name) => readFileSync(join(FIXTURES, name), 'utf8');

// ---------------------------------------------------------------------------------------------
// A. Contrato de lectura del fichero de filtro
// ---------------------------------------------------------------------------------------------

check('P1', parseFilter(fixture('multilinea.txt')) === '(primera[tiab] OR segunda[tiab] OR tercera[tiab])',
  'multilínea: se unen TODAS las líneas de la consulta, no solo la primera');

check('P2', !parseFilter(fixture('multilinea.txt')).includes('validation'),
  'el bloque de metadatos no entra en la consulta');

check('P3', parseFilter(fixture('marcador-en-comentario.txt')) === '(consulta[tiab])',
  'el corte es por línea exacta: un marcador citado en un comentario no trunca el filtro');

check('P4', parseFilter(fixture('crlf.txt')) === '(alfa[tiab] OR beta[tiab])',
  'CRLF se trata igual que LF');

check('P5', parseFilter(fixture('sin-metadatos.txt')) === '(solo[tiab] OR consulta[tiab])',
  'un fichero sin marcador devuelve su consulta completa');

check('P6', parseMetadata(fixture('sin-metadatos.txt')) === null
  && parseMetadata(fixture('multilinea.txt'))?.validation?.reference !== undefined,
  'el bloque de validación se lee cuando existe y es null cuando no');

const excl = parseFilter(fixture('exclusion.txt'));
check('N1', isNegation(excl), 'una consulta que empieza por NOT se reconoce como exclusión');
check('N2', compose('tema[tiab]', excl) === `(tema[tiab]) ${excl}`,
  'una exclusión se compone SIN AND');
check('N3', !compose('tema[tiab]', excl).includes('AND (NOT'),
  'nunca se genera `AND (NOT ...)`, que PubMed traduce como inclusión');
check('N4', compose('tema[tiab]', '(Therapy/Narrow[filter])') === '(tema[tiab]) AND ((Therapy/Narrow[filter]))',
  'un filtro normal sí se compone con AND');

check('D1', hasEmbeddedDateLimit(parseFilter(fixture('fecha-embebida.txt'))),
  'se detecta el recorte temporal escondido dentro de la cadena del filtro');
check('D2', !hasEmbeddedDateLimit(parseFilter(fixture('multilinea.txt'))),
  'no se marca recorte temporal donde no lo hay');

// Juicio de una respuesta de PubMed, contra respuestas REALES capturadas de E-utilities.
const respuestas = JSON.parse(readFileSync(join(FIXTURES, 'respuestas-pubmed.json'), 'utf8'));
const juicio = (k) => inspectResponse(respuestas[k].esearchresult, { sentQuery: respuestas[k].term });

const roto = juicio('mesh-inexistente');
check('Q1', !roto.usable && roto.dropped.length === 1
  && roto.problems.some((p) => p.startsWith('CERO_ROTO')),
  'un encabezado MeSH inexistente se caza por quotedphrasesnotfound, aunque PubMed no dé error');

check('Q2', juicio('consulta-valida').usable === true,
  'una consulta válida con resultados se declara utilizable');

const cero = juicio('cero-legitimo');
check('Q3', cero.usable === true && cero.dropped.length === 0,
  'un cero legítimo no se confunde con una consulta rota');

const ciego = juicio('aviso-perdido-por-rettype-count');
check('Q4', ciego.verifiable === false && !ciego.usable
  && ciego.problems.some((p) => p.startsWith('NO_VERIFICABLE')),
  'pedida con rettype=count, la misma consulta rota se declara NO VERIFICABLE en vez de limpia');

const fatal = inspectResponse({ count: '0', querytranslation: 'cancer', ERROR: 'Invalid database name' },
  { sentQuery: 'cancer' });
check('Q5', fatal.usable === false && fatal.problems.some((p) => p.startsWith('ERROR_FATAL')),
  'esearchresult.ERROR invalida la respuesta aunque haya count y querytranslation');

// El término descartado MÁS peligroso: no hay cero, no hay error y el recuento parece razonable.
// Caso real de campo: PubMed tira "body battery"[tiab] dentro de un OR y devuelve 5 resultados,
// los mismos que devolvería la consulta sin ese término.
const conResultados = juicio('termino-descartado-con-resultados');
check('Q6', conResultados.usable === false
  && conResultados.dropped.length === 1
  && Number(respuestas['termino-descartado-con-resultados'].esearchresult.count) > 0
  && !conResultados.problems.some((p) => p.startsWith('CERO_ROTO')),
  'un término descartado se caza aunque la consulta devuelva resultados y no haya ningún cero');

// Un recuento ausente o no numérico no es un recuento. Sin esta puerta, inspectResponse daba
// `usable: true` a una respuesta sin count: luz verde a lo que existe para vigilar.
const recuentos = [
  ['ausente', { querytranslation: 'x' }, false],
  ['no numérico', { count: 'invalid', querytranslation: 'x' }, false],
  ['vacío', { count: '', querytranslation: 'x' }, false],
  ['null', { count: null, querytranslation: 'x' }, false],
  ['negativo', { count: '-3', querytranslation: 'x' }, false],
  ['prefijo numérico', { count: '12abc', querytranslation: 'x' }, false],
  ['solo espacios', { count: '  ', querytranslation: 'x' }, false],
  // `Number()` no es un parser de recuentos: acepta hexadecimal, notación científica, decimales con
  // cero, signo y menos cero. «0x10» pasaba como 16 y «1e3» como 1000. Medido el 2026-10-08.
  ['hexadecimal', { count: '0x10', querytranslation: 'x' }, false],
  ['notación científica', { count: '1e3', querytranslation: 'x' }, false],
  ['decimal con cero', { count: '12.0', querytranslation: 'x' }, false],
  ['con signo', { count: '+5', querytranslation: 'x' }, false],
  ['menos cero', { count: '-0', querytranslation: 'x' }, false],
  ['número no entero', { count: 1.5, querytranslation: 'x' }, false],
  ['válido', { count: '1234', querytranslation: 'x' }, true],
  ['válido como número', { count: 1234, querytranslation: 'x' }, true],
  ['cero legítimo', { count: '0', querytranslation: 'x' }, true],
];
const malos = recuentos.filter(([, r, esperado]) => inspectResponse(r, { sentQuery: 'x' }).usable !== esperado);
check('Q7', malos.length === 0,
  `recuentos malformados (${recuentos.length} casos): ${malos.length === 0
    ? 'ninguno pasa como utilizable y los válidos siguen pasando'
    : JSON.stringify(malos.map(([n]) => n))}`);

// Q8. Lo que PubMed tira SIN NINGÚN AVISO y solo delata la consulta enviada. Todas son respuestas
// reales del 2026-10-08, y en todas PubMed devuelve un recuento plausible con el diagnóstico limpio:
// etiqueta inexistente, la misma con un espacio delante, etiqueta sobre un grupo con operadores,
// modificador en un campo que no lo admite y asterisco tipográfico. Sin la consulta enviada, el juicio
// NO da nada por bueno: la primera versión daba `usable: true` y Q8 lo exigía (Codex, 2026-10-08).
// Segunda ronda de Codex (2026-10-08): asterisco tipográfico dentro de una frase, proximidad sobre una
// frase con comodín y grupo con NOT, más la proximidad sin comillas que salió al corregirlas.
const ignoradas = ['campo-invalido', 'etiqueta-desconocida-con-espacio', 'etiqueta-sobre-grupo',
  'modificador-ignorado', 'asterisco-tipografico', 'asterisco-tipografico-en-frase', 'proximidad-con-comodin',
  'proximidad-sin-comillas', 'etiqueta-sobre-grupo-not'];
const ignoradaComoBuena = ignoradas.filter((k) => juicio(k).usable || juicio(k).anomalies.length === 0);
const sinConsulta = inspectResponse(respuestas['campo-invalido'].esearchresult);
// Y no se marca lo que no es etiqueta. Cada caso «sí» se comprobó contra PubMed el 2026-10-08.
const noSonProblema = ['[18F]FDG[tiab]', '"[18F]FDG"[tiab]', '"asthma control"[tiab:~2]', 'asthma [tiab]',
  'asthma[mesh:noexp]', 'review[pt:noexp]', 'therapy[sh:noexp]', '(asthma)[tiab]', 'Front Endocrinol (Lausanne)[JO]',
  '“mini-mental state”[tiab]', 'alzheimer’s[tiab]', 'asthma[Title/Abstract]', 'asthma/therapy[mh]', 'lancet[jo]',
  '("a OR b")[tiab]', '"asthma control"[ad:~2]', '“asthma control”[Title/Abstract:~3]',
  'asthma[tiab] NOT copd[tiab]'].filter((q) => unknownFieldTags(q).length > 0 || lookalikeCharacters(q).length > 0);
const siSonProblema = ['asthma [tiabb]', 'asthma\t[foo]', '(asthma OR copd)[tiab]', '(asthma|copd) [tiab]',
  'asthma[mh:~3]', 'asthma[ti:noexp]', '"asthma control"[tw:~2]', 'asthma OR [tiab]', 'asthma [author identifier]',
  '(asthma AND copd)[tiab]', '(asthma NOT copd)[tiab]', '"asthma"[tiab:~2]', 'asthma control[tiab:~2]',
  '"asthma* control"[tiab:~2]']
  .filter((q) => unknownFieldTags(q).length === 0)
  .concat(['"randomized trial∗"[tiab]'].filter((q) => lookalikeCharacters(q).length === 0));
check('Q8', juicio('corchete-en-frase').usable === true && ignoradaComoBuena.length === 0
  && sinConsulta.usable === false && sinConsulta.problems.some((p) => p.startsWith('ETIQUETAS_NO_COMPROBADAS'))
  && noSonProblema.length === 0 && siSonProblema.length === 0,
  `lo que PubMed ignora en silencio se caza por la consulta enviada, y sin ella no se da por bueno${
    ignoradaComoBuena.length ? ` — dadas por buenas: ${JSON.stringify(ignoradaComoBuena)}` : ''}${
    noSonProblema.length ? ` — falsos positivos: ${JSON.stringify(noSonProblema)}` : ''}${
    siSonProblema.length ? ` — no detectadas: ${JSON.stringify(siSonProblema)}` : ''}`);

// Q9. «Restrictions achieved» es PubMed recortando la página a su ventana, no un aviso sobre la
// consulta: se informa como paginación y no invalida la integridad. Respuesta real del 2026-10-08.
const recorte = inspectResponse(respuestas['restricciones-ajustadas'].esearchresult,
  { sentQuery: respuestas['restricciones-ajustadas'].term });
const vacia = inspectResponse(respuestas['frase-ignorada-the'].esearchresult);
check('Q9', recorte.usable === true && recorte.pagination.length === 1
  && !recorte.problems.some((p) => p.startsWith('AVISO_SEMANTICO'))
  && vacia.usable === false && vacia.problems.some((p) => p.startsWith('ERRORLIST')),
  'el recorte de página se declara como paginación sin invalidar la consulta; un errorlist real sí la invalida');

// Casos adversariales sintéticos: no se presentan como respuestas observadas de NCBI.
check('Q10', ['', ' ', '\t\n '].every((translation) => {
  const result = inspectResponse({ count: '7', querytranslation: translation }, { sentQuery: 'asthma[tiab]' });
  return result.verifiable === false && result.usable === false
    && result.anomalies.length === 0 && result.problems.some((p) => p.startsWith('NO_VERIFICABLE'));
}), 'una traducción vacía o en blanco no acredita integridad');

const pageNotice = respuestas['restricciones-ajustadas'].esearchresult.warninglist.outputmessages[0];
check('Q11', [pageNotice + '. A term was ignored.', 'Restrictions achieved',
  'Restrictions achieved. start and count adjusted to 9990, 9\nA term was ignored.'].every((message) => {
  const result = inspectResponse({ count: '7', querytranslation: 'asthma[tiab]',
    warninglist: { outputmessages: [message] } }, { sentQuery: 'asthma[tiab]' });
  return result.usable === false && result.pagination.length === 0
    && result.anomalies.some((p) => p.startsWith('AVISO_SEMANTICO'));
}), 'solo un aviso de paginación completo se separa del diagnóstico semántico');

// ---------------------------------------------------------------------------------------------
// B. Coherencia del router con el repositorio
// ---------------------------------------------------------------------------------------------

const router = JSON.parse(read('neurosymbolic_router.json'));

const paths = {};
for (const [cat, items] of Object.entries(router.filter_registry)) {
  for (const [k, p] of Object.entries(items)) paths[`${cat}.${k}`] = p;
}
const query = (p) => parseFilter(read(p));

const missing = Object.entries(paths).filter(([, p]) => !existsSync(join(ROOT, p)));
check('R1', missing.length === 0,
  `rutas del registry (${Object.keys(paths).length}): ${missing.length === 0 ? 'todas existen' : JSON.stringify(missing)}`);

const refs = new Set();
const walk = (o) => {
  if (Array.isArray(o)) o.forEach(walk);
  else if (o && typeof o === 'object') Object.values(o).forEach(walk);
  else if (typeof o === 'string' && /^(methodology|clinical|scope)\.[a-z_]+$/.test(o)) refs.add(o);
};
walk(router.routing);
walk(router.composition);
const unresolved = [...refs].filter((r) => !(r in paths));
check('R2', unresolved.length === 0,
  `referencias punteadas (${refs.size}): ${unresolved.length === 0 ? 'todas resuelven' : JSON.stringify(unresolved)}`);

const negations = Object.entries(paths).filter(([, p]) => isNegation(query(p))).map(([k]) => k).sort();
const declared = [...(router.composition.negation_filters?.affected_registry_entries ?? [])].sort();
check('R3', JSON.stringify(negations) === JSON.stringify(declared),
  `filtros NOT del registry: repo ${JSON.stringify(negations)} / declarados ${JSON.stringify(declared)}`);

const dated = Object.entries(paths).filter(([, p]) => hasEmbeddedDateLimit(query(p))).map(([k]) => k);
check('R4', dated.length === 0,
  `recorte temporal embebido en el registry: ${dated.length === 0 ? 'ninguno' : JSON.stringify(dated)}`);

const js = read('journal_filters_data.js');
const journals = JSON.parse(js.slice(js.indexOf('{'), js.indexOf('\n};') + 2));
const knownMismatch = router.sources.journal_registry.known_mismatches ?? {};
const declaredMismatch = new Set([
  ...(knownMismatch.txt_disagrees_with_js ?? []),
  ...(knownMismatch.txt_without_js_entry ?? []),
]);
// Los ids que el router USA para enrutar, no los que solo nombra para declarar una divergencia.
const usedIds = [...new Set(JSON.stringify(router).match(/jnl_[a-z0-9_]+/g) ?? [])]
  .filter((id) => !declaredMismatch.has(id));
const badJournals = usedIds.filter((id) => !(id in journals) || !existsSync(join(ROOT, `filters/journals/${id}.txt`)));
check('R5', badJournals.length === 0,
  `ids de revistas usados (${usedIds.length}): ${badJournals.length === 0 ? 'existen en el .js y como .txt' : JSON.stringify(badJournals)}`);

const mirrorMismatch = usedIds.filter((id) => {
  const flat = query(`filters/journals/${id}.txt`).replace(/\s+/g, '');
  return flat !== (journals[id]?.query ?? '').replace(/\s+/g, '');
});
check('R6', mirrorMismatch.length === 0,
  `espejo .txt/.js de los ids usados: ${mirrorMismatch.length === 0 ? 'coinciden' : JSON.stringify(mirrorMismatch)}`);

const authorMade = Object.entries(paths)
  .filter(([, p]) => /propia/i.test(read(p))).map(([k]) => k).sort();
const declaredAuthorMade = [...(router.registry_validation?.author_made_not_validated ?? [])].sort();
check('R7', JSON.stringify(authorMade) === JSON.stringify(declaredAuthorMade),
  `filtros sin validación publicada: repo ${JSON.stringify(authorMade)} / declarados ${JSON.stringify(declaredAuthorMade)}`);

const blob = JSON.stringify(router);
const duplicated = Object.entries(paths)
  .filter(([, p]) => query(p).length > 40 && blob.includes(query(p).slice(0, 40))).map(([k]) => k);
check('R8', duplicated.length === 0,
  `booleanos de filtros duplicados dentro del router: ${duplicated.length === 0 ? 'ninguno' : JSON.stringify(duplicated)}`);

const candBad = router.candidate_extensions.filters
  .filter((f) => !f.suggested_path.startsWith('filters/candidates/')).map((f) => f.id);
const candInRegistry = router.candidate_extensions.filters.filter((f) => f.id in paths).map((f) => f.id);
check('R9', candBad.length === 0 && candInRegistry.length === 0
  && router.candidate_extensions.inactive_until_added_to_repo === true,
  'los candidatos apuntan a filters/candidates/, siguen inactivos y no están en el registry');

const required = ['landscape_before_drilldown', 'avoid_single_study_anchoring',
  'retrieve_to_information_saturation', 'breadth_before_depth', 'diversify_before_intensify',
  'adaptive_precision_recall', 'validated_filters_as_symbolic_truth', 'abstract_minimum_evidence_read',
  'provenance_first', 'no_silent_substitution', 'language_separation'];
const have = new Set(router.principles.map((p) => p.id));
const missingPrinciples = required.filter((r) => !have.has(r));
check('R10', missingPrinciples.length === 0,
  `principios exigidos: ${missingPrinciples.length === 0 ? 'los 11 presentes' : JSON.stringify(missingPrinciples)}`);

// ---------------------------------------------------------------------------------------------
// Lo que protege al repositorio de SUS PROPIOS cambios futuros: un filtro nuevo peligroso no
// puede entrar sin declararse, esté o no en el registry. El registry cubre 32 de 49 filtros;
// estas tres comprobaciones miran los 48 y las 73 listas de revistas.
// ---------------------------------------------------------------------------------------------

const allFilters = ['methodology', 'clinical', 'scope', 'candidates'].flatMap((dir) => {
  const d = join(ROOT, 'filters', dir);
  return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.txt')).map((f) => `filters/${dir}/${f}`) : [];
});

const declaredNegations = new Set([
  ...(router.composition.negation_filters?.affected_registry_entries ?? []).map((k) => paths[k]),
  ...(router.composition.negation_filters?.also_in_repository_outside_registry ?? []),
]);
const undeclaredNegations = allFilters.filter((f) => isNegation(query(f)) && !declaredNegations.has(f));
check('R11', undeclaredNegations.length === 0,
  `cláusulas de exclusión sin declarar en TODO el repositorio (${allFilters.length} filtros): ${
    undeclaredNegations.length === 0 ? 'ninguna' : JSON.stringify(undeclaredNegations)}`);

// Sintaxis booleana de cada filtro. No comprueba que la consulta sea BUENA —eso no lo decide una
// regex— sino que esté bien ESCRITA, que es otra cosa y sí es decidible.
//
// Por qué existe, medido el 2026-10-01: `filters/scope/spanish.txt` llevaba desde 2022 un `O R`
// en lugar de `OR` y dos etiquetas con espacio dentro, `[ ad]`. PubMed no da error con eso: parte
// la consulta y devuelve un recuento plausible. Lo encontró un agente usando el filtro en una
// búsqueda real, no este banco, que miraba exclusiones, fechas y espejos pero nunca si la cadena
// estaba bien formada. Un filtro mal escrito es exactamente el fallo silencioso que este
// repositorio existe para impedir, y vivía dentro del repositorio.
const MALFORMADO = [
  [/\b[A-Z]\s+[A-Z]\b(?!\w)/, 'operador partido en dos letras sueltas, como «O R» en vez de «OR»'],
  [/\[\s+[a-zA-Z]+\s*\]|\[\s*[a-zA-Z]+\s+\]/, 'etiqueta de campo con espacios dentro, como «[ ad]»'],
  [/\b(AND|OR|NOT)\s+(AND|OR|NOT)\b/, 'dos operadores seguidos'],
  [/(^|\()\s*(AND|OR)\b/, 'la consulta o un grupo empieza por un operador'],
  [/\b(AND|OR|NOT)\s*(\)|$)/, 'la consulta o un grupo termina en un operador'],
];
const malEscritos = allFilters.flatMap((f) => {
  const q = query(f);
  const fallos = MALFORMADO.filter(([re]) => re.test(q)).map(([, que]) => que);
  const abre = (q.match(/\(/g) ?? []).length;
  const cierra = (q.match(/\)/g) ?? []).length;
  if (abre !== cierra) fallos.push(`paréntesis descompensados (${abre} abren, ${cierra} cierran)`);
  return fallos.length ? [`${f}: ${fallos.join('; ')}`] : [];
});
check('R14', malEscritos.length === 0,
  `sintaxis booleana de los ${allFilters.length} filtros: ${
    malEscritos.length === 0 ? 'sin anomalías' : JSON.stringify(malEscritos)}`);

// Nombre de revista con paréntesis y sin comillas, como `Rheumatology (Oxford)[JO]`. PubMed no da
// error: lee el paréntesis como un grupo, une las palabras con AND en todos los campos y la etiqueta
// solo se aplica al último trozo. Medido el 2026-10-19: 30 de las 72 listas lo tenían (37 nombres);
// jnl_rheumatology daba 64.688 registros en vez de 127.082, jnl_pediatric_medicine 6.942 en vez de
// 258.837 y jnl_nuclear_medicine_radiotherapy_molecular_imaging 0. El recibo los daba por
// `verified` porque la consulta corre tal cual: es un error de escritura, no de transporte. Entre
// comillas, `"Rheumatology (Oxford)"[JO]`, PubMed la resuelve como revista. Se mira la fuente de
// verdad (journal_filters_data.js), su espejo .txt y los filtros de recuperación.
const NOMBRE_CON_PARENTESIS = /(?<=^|[|(\s])[^|()"[\]\s][^|()"[\]]*\s\([^()"[\]]+\)\[(jo|ta|journal)\]/i;
const conParentesis = [
  ...[...allFilters, ...readdirSync(join(ROOT, 'filters', 'journals'))
    .filter((f) => f.endsWith('.txt')).map((f) => `filters/journals/${f}`)]
    .filter((f) => NOMBRE_CON_PARENTESIS.test(query(f))),
  ...Object.entries(journals).filter(([, j]) => NOMBRE_CON_PARENTESIS.test(j.query ?? ''))
    .map(([id]) => `journal_filters_data.js#${id}`),
];
check('R20', conParentesis.length === 0,
  `nombres de revista con paréntesis sin comillas: ${conParentesis.length === 0
    ? 'ninguno' : JSON.stringify(conParentesis)}`);

// Estado de indexación no es MeSH (baseline PubMed 2027, IndexingMethod="NotIndexed"). Un subconjunto
// de estado usado como proxy de «indexado» deja fuera, en silencio, citas MEDLINE sin MeSH. Ningún
// filtro lo hace hoy; esto impide que empiece a hacerlo sin declararse.
const indexado = router.composition.indexing_status_is_not_mesh ?? {};
const declaradosEstado = new Set(indexado.declared_status_subset_filters ?? []);
const conSubconjuntoDeEstado = [...allFilters,
  ...readdirSync(join(ROOT, 'filters', 'journals')).filter((f) => f.endsWith('.txt')).map((f) => `filters/journals/${f}`)]
  .filter((f) => /\b(medline|inprocess|pubmednotmedline|publisher)\s*\[\s*(sb|subset|filter)\s*\]/i.test(query(f)) && !declaradosEstado.has(f));
check('R15', typeof indexado.rule === 'string' && indexado.rule.includes('NotIndexed')
  && conSubconjuntoDeEstado.length === 0,
  `subconjuntos de estado como proxy de indexación MeSH: ${conSubconjuntoDeEstado.length === 0
    ? 'ningún filtro sin declarar, y la regla NotIndexed está escrita' : JSON.stringify(conSubconjuntoDeEstado)}`);

// Toda etiqueta de campo usada por un filtro del repositorio está en la lista comprobada contra
// E-utilities. Si un filtro trae una errata en una etiqueta, PubMed no lo dirá nunca: lo dice esto.
const todosLosFiltros = [...allFilters, ...readdirSync(join(ROOT, 'filters', 'journals'))
  .filter((f) => f.endsWith('.txt')).map((f) => `filters/journals/${f}`)];
const etiquetasDesconocidas = todosLosFiltros.flatMap((f) => unknownFieldTags(query(f)).map((t) => `${f}: ${t}`));
check('R16', etiquetasDesconocidas.length === 0 && PUBMED_FIELD_TAGS.has('tiab'),
  `etiquetas de campo de los ${todosLosFiltros.length} filtros: ${etiquetasDesconocidas.length === 0
    ? 'todas reconocidas por PubMed' : JSON.stringify(etiquetasDesconocidas)}`);

// Asteriscos que no lo son. Encontrado el 2026-10-08 al rehacer la heurística de etiquetas: horizon.txt
// traía `∗` (U+2217, copiado del PDF del artículo) en seis términos, y PubMed buscaba la raíz exacta sin
// avisar. Ninguna barrida lo vio, porque PubMed no lo reporta. Corregido en V.1.2 (2026-10-09). Un caso
// declarado pasa; uno nuevo, no.
const tipograficos = router.registry_validation?.terms_pubmed_drops?.typographic_truncation ?? {};
const declaradosTipo = new Set(Object.keys(tipograficos.cases ?? {}));
const conFalsoAsterisco = todosLosFiltros.filter((f) => lookalikeCharacters(query(f)).length > 0);
const sinDeclarar = conFalsoAsterisco.filter((f) => !declaradosTipo.has(f));
const declaradoSinCaso = [...declaradosTipo].filter((f) => !conFalsoAsterisco.includes(f));
check('R17', sinDeclarar.length === 0 && declaradoSinCaso.length === 0,
  `asteriscos tipográficos en los filtros: ${sinDeclarar.length === 0 && declaradoSinCaso.length === 0
    ? `ninguno sin declarar (${declaradosTipo.size} declarado${declaradosTipo.size === 1 ? '' : 's'})`
    : `sin declarar ${JSON.stringify(sinDeclarar)} / declarados que ya no lo tienen ${JSON.stringify(declaradoSinCaso)}`}`);

// Una declaración que sobrevive a su defecto describe un repositorio que ya no existe. Pasó: los
// términos caídos de cuatro filtros se corrigieron el 2026-10-01 (a7bd7c8) y el router siguió
// declarándolos hasta que una auditoría lo vio el 2026-10-16. R17 vigilaba los asteriscos; esto no.
const caidos = router.registry_validation?.terms_pubmed_drops ?? {};
const declaracionesCaidas = [
  ...Object.entries(caidos.benign?.cases ?? {}).flatMap(([f, ts]) => (Array.isArray(ts) ? ts : [null]).map((t) => [f, t])),
  ...Object.entries(caidos.dead_field_tags?.cases ?? {}).flatMap(([f, c]) => (Array.isArray(c?.terms) ? c.terms : [null]).map((t) => [f, t])),
];
const caducadas = declaracionesCaidas.filter(([f, t]) => typeof t !== 'string' || !existsSync(join(ROOT, f)) || !query(f).includes(t))
  .map(([f, t]) => `${f}: ${t}`);
check('R18', caducadas.length === 0 && typeof caidos.declaration_rule === 'string',
  `términos caídos declarados (${declaracionesCaidas.length}): ${caducadas.length === 0
    ? 'cada uno sigue, literal, en su filtro' : `declarados que el filtro ya no contiene ${JSON.stringify(caducadas)}`}`);

// La seguridad farmacológica no se busca con filtros de seguridad del paciente. Medido el 2026-10-16:
// scope.safety_* (errores médicos, Tanon 2010) estaban en routing.safety por el nombre de su clave y,
// en una pregunta de fármaco, daban 1 registro y 0 de 18 estudios de referencia.
const rutaSeguridad = JSON.stringify(router.routing?.safety ?? {});
check('R19', !/scope\.safety_/.test(rutaSeguridad.replace(/"not_this":"[^"]*"/, ''))
  && /scope\.safety_specific/.test(JSON.stringify(router.routing?.patient_safety ?? {})),
  'la ruta de seguridad farmacológica no usa los filtros de seguridad del paciente, que tienen su propia ruta');

const declaredDates = new Set(router.composition.embedded_date_limits?.known_cases ?? []);
const undeclaredDates = allFilters.filter((f) => hasEmbeddedDateLimit(query(f)) && !declaredDates.has(f));
check('R12', undeclaredDates.length === 0,
  `recortes temporales embebidos sin declarar en todo el repositorio: ${
    undeclaredDates.length === 0 ? 'ninguno' : JSON.stringify(undeclaredDates)}`);

const flat = (s) => String(s).replace(/\s+/g, '');
const allJournalTxt = readdirSync(join(ROOT, 'filters', 'journals'))
  .filter((f) => f.endsWith('.txt')).map((f) => f.slice(0, -4));
const newMismatch = Object.keys(journals)
  .filter((id) => allJournalTxt.includes(id)
    && flat(query(`filters/journals/${id}.txt`)) !== flat(journals[id].query ?? '')
    && !(knownMismatch.txt_disagrees_with_js ?? []).includes(id));
const newOrphans = allJournalTxt
  .filter((id) => !(id in journals) && !(knownMismatch.txt_without_js_entry ?? []).includes(id));
check('R13', newMismatch.length === 0 && newOrphans.length === 0,
  `espejo .txt/.js de las ${allJournalTxt.length} listas: ${
    newMismatch.length === 0 && newOrphans.length === 0
      ? `sin divergencias nuevas (${(knownMismatch.txt_disagrees_with_js ?? []).length + (knownMismatch.txt_without_js_entry ?? []).length} conocidas y declaradas)`
      : `nuevas divergencias ${JSON.stringify(newMismatch)} / nuevos huérfanos ${JSON.stringify(newOrphans)}`}`);

// Clasificación: toda sección de primer nivel tiene exactamente un dueño declarado.
const cls = router.rule_classification ?? {};
const classified = ['mechanical_contract', 'retrieval_policy', 'boundary']
  .flatMap((k) => cls[k] ?? []);
const meta = ['schema_version', 'metadata', 'rule_classification', 'conformance',
  'surface_policy_not_owned_here'];
const sections = Object.keys(router).filter((k) => !meta.includes(k));
const unclassified = sections.filter((s) => !classified.includes(s));
const duplicatedClass = classified.filter((s, i) => classified.indexOf(s) !== i);
const ghost = classified.filter((s) => !sections.includes(s));
check('C1', unclassified.length === 0 && duplicatedClass.length === 0 && ghost.length === 0,
  `clasificación (${sections.length} secciones): ${unclassified.length === 0 && duplicatedClass.length === 0 && ghost.length === 0
    ? 'cada una con un único dueño'
    : `sin clase ${JSON.stringify(unclassified)} / repetidas ${JSON.stringify(duplicatedClass)} / inexistentes ${JSON.stringify(ghost)}`}`);

const qec = router.query_execution_contract ?? {};
check('C3', (qec.inspect_in_every_response ?? []).length >= 4
  && (qec.inspect_in_every_response ?? []).some((f) => f.includes('quotedphrasesnotfound'))
  && (qec.inspect_in_every_response ?? []).some((f) => f.includes('querytranslation')),
  'el router obliga a inspeccionar los avisos que PubMed devuelve en cada consulta');

const rec = router.provenance.record_per_pass ?? [];
check('C4', ['result_count', 'records_retrieved', 'abstracts_read'].every((f) => rec.includes(f))
  && ['querytranslation', 'warninglist', 'errorlist', 'raw_response_or_sha256', 'pmid_list_or_sha256']
    .every((f) => rec.includes(f))
  && ['contract_version', 'repository_commit', 'repository_dirty', 'router_sha256']
    .every((f) => (router.provenance.record_per_run ?? []).includes(f))
  && typeof router.provenance.counts_are_not_interchangeable === 'string',
  'la procedencia fija contrato/commit y distingue consulta, respuesta, PMIDs y lectura');

check('C5', typeof router.composition.precision_hints?.rule === 'string'
  && typeof router.evidence_landscape_policy.exact_applicability_pass?.rule === 'string',
  'el fallback de sensibilidad suelta las pistas de precisión, y una pasada devuelve el PICO exacto');

check('C2', typeof router.conformance?.contract_version === 'string'
  && existsSync(join(ROOT, router.conformance.reference_parser))
  && existsSync(join(ROOT, router.conformance.test_suite))
  && existsSync(join(ROOT, router.conformance.reference_executor ?? '')),
  'el router declara versión de contrato, parser y ejecutor de referencia y suite, y los tres ficheros existen');

check('C6', ['query_integrity', 'coverage', 'reading_depth']
  .every((d) => (router.provenance.operational_status?.dimensions ?? []).includes(d))
  && ['verified', 'failed', 'planned', 'unsupported']
    .every((s) => (router.provenance.operational_status?.semantic_values ?? []).includes(s)
      && typeof router.provenance.operational_status?.value_meanings?.[s] === 'string'),
  'el estado operativo es semántico, separa integridad, cobertura y lectura, y define cada valor (comprobado y roto ≠ no comprobable)');

// Un vocabulario compartido por tres dimensiones invita a usar un valor donde no significa nada:
// `failed` está definido para la integridad de una consulta, no para «cobertura fallida» ni «lectura
// fallida». Cada dimensión declara sus valores, todos existen en el vocabulario, y `failed` no se
// extiende a otra dimensión sin su propio significado. Lo señaló una revisión externa el 2026-10-08.
const os = router.provenance.operational_status ?? {};
const porDimension = os.values_by_dimension ?? {};
const dimensionesSinLista = (os.dimensions ?? []).filter((d) => !Array.isArray(porDimension[d]));
const valoresHuerfanos = (os.dimensions ?? []).flatMap((d) => (porDimension[d] ?? [])
  .filter((v) => !(os.semantic_values ?? []).includes(v)).map((v) => `${d}:${v}`));
// Desde la 1.10.0, `coverage` también admite failed, pero con significado propio en failed_by_dimension:
// una comprobación de cobertura que encuentra omisiones relevantes no tenía valor, y llamarla planned o
// unsupported escondía un defecto conocido detrás de un desconocido (el mismo argumento de why_failed_exists).
//
// Endurecido en la 1.11.0. Codex mostró el 2026-10-16 que C13 aceptaba como «significado» 41 letras x,
// y que bastaba eso para abrir `failed` en reading_depth. Ahora: (1) las dimensiones que admiten failed
// están fijadas AQUÍ, así que extenderlo exige tocar la suite y su prueba, como pide values_by_dimension;
// (2) el texto debe ser sustantivo. Lo segundo es ESTRUCTURAL: rechaza vacío y relleno, no prueba que el
// texto signifique lo que debe. Eso sigue siendo cosa de una revisión.
const sustantivo = (s, n = 8) => typeof s === 'string' && new Set((s.toLowerCase().match(/\p{L}{3,}/gu) ?? [])).size >= n;
const DIMENSIONES_CON_FAILED = ['query_integrity', 'coverage'];
const failedSignificado = os.failed_by_dimension ?? {};
const failedFuera = (os.dimensions ?? []).filter((d) => d !== 'query_integrity' && (porDimension[d] ?? []).includes('failed')
  && !(DIMENSIONES_CON_FAILED.includes(d) && sustantivo(failedSignificado[d])));
check('C13', dimensionesSinLista.length === 0 && valoresHuerfanos.length === 0 && failedFuera.length === 0
  && (porDimension.query_integrity ?? []).includes('failed'),
  `valores por dimensión: ${dimensionesSinLista.length === 0 && valoresHuerfanos.length === 0 && failedFuera.length === 0
    ? 'cada dimensión declara los suyos y failed solo aparece donde tiene significado propio'
    : `sin lista ${JSON.stringify(dimensionesSinLista)} / inexistentes ${JSON.stringify(valoresHuerfanos)} / failed fuera de sitio ${JSON.stringify(failedFuera)}`}`);

// Cobertura y corpus definido (1.10.0). Medido el 2026-10-14: una bibliometría con query_integrity
// verified perdía al menos un 31 % de lo pertinente, y nada en el contrato obligaba a mirarlo; las
// comprobaciones existían solo dentro de skills locales que otras superficies no leen. Y las reglas por
// defecto empujaban en contra: adaptation recorta con filtros y saturation_policy no busca exhaustividad,
// dos cosas que en un corpus definido cambian la población. Se comprueba en campos, no en prosa.
const cc = router.coverage_check ?? {};
const cd = router.routing?.corpus_definition ?? {};
// Endurecido en la 1.11.0 tras la revisión de Codex del 2026-10-16: aceptaba vaciar los métodos,
// borrar status y on_failed, y dejar required_when solo para corpus. Y la cobertura no estaba enlazada
// con la adaptación: una pasada específica podía perder lo esencial sin que nada mandara retroceder.
const exigidoCuando = ['routing.corpus_definition', 'a report, review, decision or publication rests on the result set',
  'a count, a trend or an absence of evidence is reported'];
const ccFallos = [
  !exigidoCuando.every((w) => (cc.required_when ?? []).includes(w)) && 'required_when ya no cubre corpus, informes y decisiones, y recuentos o ausencias',
  !(sustantivo(cc.method?.sensitivity_minus_main) && sustantivo(cc.method?.independent_pearls))
    && 'falta el método o está vacío: sensibilidad menos principal y perlas independientes',
  !(sustantivo(cc.status) && sustantivo(cc.on_failed)) && 'falta qué significa cada estado o qué hacer ante failed',
  !['unit', 'eligible_pearls', 'replacing_pass', 'compensation'].every((k) => sustantivo(cc[k]))
    && 'falta la unidad de cobertura, las perlas elegibles, la pasada que sustituye al núcleo o la compensación',
  !['unit_passes', 'pearls_lost_by_pass', 'compensated_by'].every((f) => (cc.record ?? []).includes(f))
    && 'el registro no conserva la unidad, las perlas perdidas por pasada y la compensación',
  !(router.adaptation?.if_pearls_lost ?? []).includes('specific_to_sensitive')
    && 'adaptation no retrocede cuando una pasada pierde perlas elegibles',
  !['relevant_outside_pmids', 'pearls_with_source', 'coverage_status'].every((f) => (cc.record ?? []).includes(f))
    && 'el registro no conserva omisiones, perlas y estado',
  cd.coverage_check !== 'required' && 'corpus_definition no exige coverage_check',
  !String(cd.adaptation ?? '').startsWith('not_applicable') && 'corpus_definition permite la adaptación que cambia la población',
  !String(cd.saturation_policy ?? '').startsWith('not_applicable') && 'corpus_definition acepta saturación en vez de recuperación completa',
  !String(router.adaptation?.not_applicable_to ?? '').includes('routing.corpus_definition')
    && 'adaptation no declara su excepción',
  !String(router.saturation_policy?.not_applicable_to ?? '').includes('routing.corpus_definition')
    && 'saturation_policy no declara su excepción',
  !(porDimension.coverage ?? []).includes('failed') && 'coverage no puede registrar una omisión encontrada',
].filter(Boolean);
check('C14', ccFallos.length === 0,
  `cobertura y corpus definido: ${ccFallos.length === 0
    ? 'la cobertura se comprueba, un corpus no se recorta ni se satura, y una omisión tiene valor propio'
    : ccFallos.join('; ')}`);

// ---------------------------------------------------------------------------------------------
// Catálogo y composición por papel (1.11.0). Medido el 2026-10-16: desde ChatGPT, 17 de 48 filtros eran
// inencontrables (Pages no lista carpetas y el «índice del repositorio» que citaba el router no
// existía), y la carpeta de un filtro no decía cómo componerlo: AND con un filtro geográfico perdía 24
// de 26 ensayos, y la ruta de seguridad farmacológica abría con un filtro de errores médicos.
// ---------------------------------------------------------------------------------------------

const fc = router.filter_catalog ?? {};
const catalogoEnDisco = existsSync(join(ROOT, fc.path ?? '_')) ? read(fc.path).replace(/\r\n/g, '\n') : '';
let catalogoFresco = '';
try { catalogoFresco = serializeCatalog(buildCatalog(ROOT)); } catch (err) { catalogoFresco = `ERROR ${err.message}`; }
check('K1', fc.path === CATALOG_PATH && catalogoEnDisco !== '' && catalogoEnDisco === catalogoFresco,
  `catálogo ${fc.path}: ${catalogoEnDisco === catalogoFresco && catalogoEnDisco !== ''
    ? 'coincide con lo que generan los ficheros' : 'no coincide con lo generado: node scripts/catalog.mjs'}`);

const recuperacion = allFilters.filter((f) => !f.startsWith('filters/candidates/'));
const papeles = router.composition?.roles ?? {};
const papelesValidos = Object.keys(papeles).filter((k) => typeof papeles[k] === 'object' && papeles[k]?.default_composition);
const roleOf = fc.role_of ?? {};
const sinPapel = recuperacion.filter((f) => !(f in roleOf));
const papelFantasma = Object.keys(roleOf).filter((f) => !recuperacion.includes(f));
const papelInexistente = Object.entries(roleOf).filter(([, r]) => !papelesValidos.includes(r)).map(([f, r]) => `${f}:${r}`);
check('K2', sinPapel.length === 0 && papelFantasma.length === 0 && papelInexistente.length === 0
  && papelesValidos.includes(fc.journal_lists_role),
  `papel de los ${recuperacion.length} filtros: ${sinPapel.length + papelFantasma.length + papelInexistente.length === 0
    ? `todos con uno de los ${papelesValidos.length} papeles definidos`
    : `sin papel ${JSON.stringify(sinPapel)} / fuera del repositorio ${JSON.stringify(papelFantasma)} / papel sin definir ${JSON.stringify(papelInexistente)}`}`);

const exclusionSinNot = recuperacion.filter((f) => roleOf[f] === 'exclusion' && !isNegation(query(f)));
const notSinExclusion = recuperacion.filter((f) => isNegation(query(f)) && roleOf[f] !== 'exclusion');
check('K3', exclusionSinNot.length === 0 && notSinExclusion.length === 0 && papeles.exclusion?.default_composition === 'not',
  `papel exclusión y NOT inicial coinciden: ${exclusionSinNot.length + notSinExclusion.length === 0
    ? 'sí' : `exclusión sin NOT ${JSON.stringify(exclusionSinNot)} / NOT sin exclusión ${JSON.stringify(notSinExclusion)}`}`);

// Lo que hace que el papel signifique algo: ni el ámbito ni lo editorial restringen el núcleo por
// defecto, y un concepto entra con OR. Si alguien cambia esto, cambia el comportamiento medido.
const defectos = Object.fromEntries(papelesValidos.map((k) => [k, papeles[k].default_composition]));
const sr = router.composition?.scope_roles ?? {};
const kFallos = [
  defectos.population_setting !== 'parallel_lane' && 'población/ámbito ya no es pasada paralela por defecto',
  defectos.editorial !== 'parallel_lane' && 'lo editorial puede restringir el núcleo',
  defectos.concept !== 'or_within_concept' && 'un concepto ya no entra con OR en su bloque',
  !(typeof sr.population_defining?.rule === 'string' && typeof sr.applicability?.rule === 'string')
    && 'falta distinguir ámbito que define la población de ámbito de aplicabilidad',
  !['core', 'concept', 'lane', 'context', 'interpretation'].every((k) => typeof router.composition?.facet_roles?.[k] === 'string')
    && 'faltan papeles de faceta',
  !String(router.composition?.catalog_check?.rule ?? '').includes('selection_record')
    && 'la regla push no exige motivo registrado',
  !String(router.registry_validation?.registry_is_a_subset ?? '').includes('filter_catalog')
    && 'registry_is_a_subset no remite al catálogo',
].filter(Boolean);
check('K4', kFallos.length === 0,
  `composición por papel: ${kFallos.length === 0
    ? 'ámbito y revistas son pasadas por defecto, un concepto entra con OR y toda faceta se contrasta con el catálogo'
    : kFallos.join('; ')}`);

const sel = router.provenance?.selection_record ?? {};
check('K5', ['catalog_ref', 'facets', 'filters', 'passes', 'compensations'].every((k) => sustantivo(sel.fields?.[k], 4))
  && ['catalog_sha256', 'selection_record'].every((f) => (router.provenance?.record_per_run ?? []).includes(f))
  && (router.provenance?.record_per_pass ?? []).includes('pass_id')
  && !(router.provenance?.operational_status?.dimensions ?? []).includes('applicability'),
  'registro de selección: facetas, filtros usados y descartados con motivo, pasadas con su afirmación y compensaciones; sin dimensión de aplicabilidad');

// Registro en el recibo y ventana de fecha (1.12.0). Medido el 2026-10-17/18 con ChatGPT: el registro
// de selección se escribió después de los resultados en cinco de cinco casos, y una ventana de fecha que
// nadie pidió, declarada como decisión de recuperación, costó 6 de 11 estudios en el caso P.
const dwc = router.adaptation?.date_window_check ?? {};
const tooMany = router.adaptation?.if_too_many_results_to_read ?? [];
const k7Fallos = [
  !(sustantivo(sel.fields?.date_window, 4) && /agent_policy/.test(sel.fields?.date_window ?? '')
    && /unrestricted_pass_id/.test(sel.fields?.date_window ?? ''))
    && 'el registro no exige origen de la ventana ni la pasada sin ella',
  !(sustantivo(sel.fields?.known_pmids, 4) && ['model_prior_knowledge', 'undetermined', 'search_pass']
    .every((o) => (sel.fields?.known_pmids ?? '').includes(o)))
    && 'el registro no declara el origen de los PMID pedidos por identificador (o no admite «undetermined»)',
  !(sustantivo(sel.on_the_repository_mcp) && /before PubMed/.test(sel.on_the_repository_mcp ?? '')
    && /never part of query_integrity/.test(sel.on_the_repository_mcp ?? ''))
    && 'falta cómo viaja el registro al conector, su hora previa a PubMed o su separación de la integridad',
  !(sustantivo(dwc.rule) && /without the window/.test(dwc.rule ?? '') && /not enough/.test(dwc.rule ?? ''))
    && 'date_window_check no obliga a comparar con el núcleo sin ventana',
  (tooMany.includes('use_current_5y_window_if_appropriate') || !tooMany.some((s) => /date_window_check/.test(s)))
    && 'adaptation vuelve a permitir una ventana de cinco años sin comprobación',
].filter(Boolean);
check('K7', k7Fallos.length === 0,
  `registro en el recibo y ventanas de fecha: ${k7Fallos.length === 0
    ? 'el registro dice de dónde sale cada ventana y cada PMID pedido por identificador, viaja al conector con su hora, y una ventana no pedida se compara con el núcleo sin ella'
    : k7Fallos.join('; ')}`);

// Recorrido de lectura, muestra ordenada, paginación y denominadores (1.13.0). Comprobaciones
// estructurales: rechazan vacío y relleno, no prueban significado.
const rd = router.reading_and_drilldown ?? {};
const pag = rd.pagination ?? {};
const k8Fallos = [
  !['complete_retrieval', 'focused_selection', 'exploration_only'].every((k) => sustantivo(rd.reading_path?.[k], 12))
    && 'falta definir alguno de los tres recorridos de lectura',
  !(sustantivo(rd.ordered_sample_is_not_the_set) && /focused_selection/.test(rd.ordered_sample_is_not_the_set ?? '')
    && /complete_retrieval/.test(rd.ordered_sample_is_not_the_set ?? ''))
    && 'la muestra ordenada no remite a los recorridos que la admiten',
  !((pag.drift_controls ?? []).length === 6 && (pag.drift_controls ?? []).every((c) => sustantivo(c, 4))
    && /without a fixed snapshot/.test(pag.label ?? '') && sustantivo(pag.known_limit) && sustantivo(pag.grouping, 6))
    && 'la paginación no fija sus seis controles, su etiqueta, su agrupación o su límite conocido',
  !(['result_count', 'returned', 'abstracts', 'used'].every((w) => (router.provenance?.denominators ?? '').includes(w)))
    && 'faltan los cuatro denominadores',
  !(/reading_path/.test(sel.fields?.passes ?? '') && /selection_reason/.test(sel.fields?.passes ?? '')
    && /notes/.test(sel.on_the_repository_mcp ?? ''))
    && 'el registro no lleva el recorrido, su motivo o la separación de notas',
  !['not_verified', 'count_only', 'page_adjusted', 'empty_page', 'end_of_set', 'window_limit']
    .every((m) => (qec.pagination_window ?? '').includes(m))
    && 'pagination_window no nombra los motivos sin continuación',
].filter(Boolean);
check('K8', k8Fallos.length === 0,
  `lectura y páginas: ${k8Fallos.length === 0
    ? 'tres recorridos definidos, la muestra ordenada no es el conjunto, seis controles de deriva con su límite, cuatro denominadores y los motivos sin continuación'
    : k8Fallos.join('; ')}`);

// Orden, guías y recencia (1.14.1). Estructurales, como K8: rechazan
// vacío y relleno, no prueban que una superficie las cumpla.
const ohba = rd.order_hides_by_age ?? {};
const cgp = router.evidence_landscape_policy?.condition_guideline_pass ?? {};
const k9Fallos = [
  !(sustantivo(ohba.rule) && /default order/.test(ohba.rule ?? '') && /relevance/.test(ohba.rule ?? '')
    && sustantivo(ohba.when_both_matter) && /both orders/.test(ohba.when_both_matter ?? '') && sustantivo(ohba.measured))
    && 'order_hides_by_age no dice qué esconde cada orden o cuándo leer las dos cabezas',
  !(sustantivo(cgp.rule) && /without the intervention/.test(cgp.rule ?? '')
    && sustantivo(cgp.deferred) && /not run/.test(cgp.deferred ?? ''))
    && 'condition_guideline_pass no saca la intervención de la pasada de guías o da por hecha una vía aplazada',
  !(sustantivo(router.saturation_policy?.recency_before_closing)
    && /order_hides_by_age/.test(router.saturation_policy?.recency_before_closing ?? ''))
    && 'saturation_policy no comprueba la recencia antes de cerrar',
  !sustantivo(pag.order_recommendation) && 'la paginación no recomienda el orden para una recuperación de varias páginas',
].filter(Boolean);
check('K9', k9Fallos.length === 0,
  `orden y guías: ${k9Fallos.length === 0
    ? 'cada orden dice qué esconde, la pasada de guías va sin la intervención, una vía aplazada no cuenta como hecha y la recencia se comprueba antes de cerrar'
    : k9Fallos.join('; ')}`);

// Cribado por título (1.15.0). Estructural, como K8 y K9: la regla separa cribar (decide qué
// se lee) de destacar (exige leer), y lo apartado por título se cuenta aparte, como quinto recuento.
const ts = rd.title_screen ?? {};
const k10Fallos = [
  !(sustantivo(ts.rule) && /decides what to read/.test(ts.rule ?? '') && /never turns a record into a finding/.test(ts.rule ?? '')
    && /title_only_selection_forbidden/.test(ts.rule ?? ''))
    && 'title_screen no separa cribar para decidir qué leer de convertir un registro en hallazgo',
  !(sustantivo(ts.counted_apart) && /titles screened/.test(ts.counted_apart ?? '') && /never as read/.test(ts.counted_apart ?? ''))
    && 'title_screen no cuenta aparte lo apartado por título',
  !(sustantivo(ts.does_not_certify) && /coverage/.test(ts.does_not_certify ?? '')) && 'title_screen no dice qué no acredita',
  // Sin distinguir mayúsculas: desde la 1.16.0 la frase empieza por «Titles screened» (38- D10).
  !(/titles screened/i.test(router.provenance?.denominators ?? '') && /title_screen/.test(rd.order_hides_by_age?.cost ?? ''))
    && 'los denominadores o el coste de cribar no remiten al cribado por título',
  router.defaults?.reading?.title_only_selection_forbidden !== true && 'defaults.reading ya no prohíbe destacar por título',
].filter(Boolean);
check('K10', k10Fallos.length === 0,
  `cribado por título: ${k10Fallos.length === 0
    ? 'decide qué se lee y nunca qué se destaca, lo apartado se cuenta aparte, dice qué no acredita y los denominadores lo separan'
    : k10Fallos.join('; ')}`);

// Lo que la 1.16.0 sirve por primera vez (38-, revisado por Codex en §8-§14). Estructural, como K8-K10: cada
// regla dice lo que la revisión le exigió, y la forma de la traza queda en la superficie.
const sp = router.saturation_policy?.sufficiency_by_purpose ?? {};
const at = router.provenance?.answer_trace ?? {};
const g = at.content?.guarantees ?? {};
const k11Fallos = [
  !(['orientation', 'report', 'decision', 'corpus'].every((k) => sustantivo(sp[k])) && /change_reason/.test(sp.rule ?? '')
    && /not orientation/.test(sp.rule ?? '') && /never saturated/.test(sp.limits_are_not_sufficiency ?? ''))
    && 'sufficiency_by_purpose no fija los cuatro propósitos, el motivo de un cambio o que un tope no es saturación',
  !(/externally sourced/.test(rd.retrieved_text_is_data ?? '') && /not this server's own guidance/.test(rd.retrieved_text_is_data ?? ''))
    && 'retrieved_text_is_data no se limita al contenido externo',
  !(['purpose', 'passes', 'outside_passes', 'source_of_each_key_figure'].every((k) => sustantivo(at.content?.[k]))
    && ['G1_G2', 'G3', 'G4', 'G5_G6'].every((k) => sustantivo(g[k])) && /never get a joint verdict/.test(g.rule ?? '')
    && /compensated pearl/.test(at.content?.passes ?? '') && /surface_policy_not_owned_here/.test(at.rule ?? ''))
    && 'answer_trace no separa las garantías por nivel, permite un veredicto conjunto de G3-G4 o no dice dónde va la compensación',
  ['length', 'placement', 'voice'].some((k) => Object.hasOwn(at, k)) && 'answer_trace fija la forma, que es de la superficie',
  !(/pubmed\.ncbi\.nlm\.nih\.gov\/<PMID>\//.test(router.provenance?.citation_form ?? '') && /no query string/.test(router.provenance?.citation_form ?? ''))
    && 'citation_form no fija el enlace canónico sin parámetros',
].filter(Boolean);
check('K11', k11Fallos.length === 0,
  `1.16.0: ${k11Fallos.length === 0
    ? 'el propósito fija cuánto basta y su cambio se motiva, el texto recuperado es dato solo si es externo, la traza separa las garantías sin veredicto conjunto de G3-G4 ni forma, y la cita es canónica'
    : k11Fallos.join('; ')}`);

// La batería de evaluación, sin red: sus estrategias 1.11 respetan el papel declarado de cada faceta.
const casosEval = JSON.parse(read('scripts/eval/cases.json'));
const conformidadEval = roleConformance(casosEval, roleOf);
check('K6', conformidadEval.length === 0 && casosEval.cases.some((c) => (c.facets ?? []).some((f) => f.expected_role === 'core' && (f.filters ?? []).length))
  && casosEval.cases.some((c) => (c.facets ?? []).some((f) => f.expected_role === 'context')),
  `batería: ${conformidadEval.length === 0
    ? 'las estrategias 1.11 respetan el papel de cada faceta, con al menos un control positivo y uno negativo'
    : conformidadEval.join('; ')}`);

// K12 (1.17.0). Un caso sin línea base deja la batería siempre en rojo, y un rojo permanente no avisa de nada:
// el de lumbalgia estuvo así del 2026-10-26 al 2026-12-30. Y una entrada sin caso compara con algo que ya no existe.
const baseEval = JSON.parse(read('scripts/eval/baseline.json'));
const clavesEval = (cases, de) => cases.flatMap(([id, x]) => de(x).map(([v, ps]) => `${id}.${v}:${ps.map((p) => p.id).join('+')}`)).sort();
const enCasos = clavesEval(casosEval.cases.map((k) => [k.id, k]), (k) => Object.entries(k.strategies));
const enBase = clavesEval(Object.entries(baseEval.cases ?? {}), (k) => Object.entries(k.versions).map(([v, o]) => [v, o.passes]));
const desajusteEval = [...enCasos.filter((x) => !enBase.includes(x)).map((x) => `${x} sin línea base`),
  ...enBase.filter((x) => !enCasos.includes(x)).map((x) => `${x} en la base y sin caso`)];
check('K12', enCasos.length > 0 && desajusteEval.length === 0,
  desajusteEval.length === 0 ? `batería: las ${enCasos.length} estrategias tienen su línea base, y no sobra ninguna`
    : `batería: ${desajusteEval.join('; ')} (node scripts/eval/run-eval.mjs --fijar-base)`);

// K13 (1.17.0). La comparación del barrido, con el caso real de MeSH 2027 y sin red.
const med = (recuento, t = 't', q = 'q') => ({ recuento, traduccion_sha256: t, consulta_sha256: q });
const comparar = (b, h, pb = 1000, ph = 1000) => compararMedidas({ pubmed: { count: pb }, medidas: { f: b } }, { pubmed: { count: ph }, medidas: { f: h } });
const k13 = {
  mesh2027: comparar(med(425292), med(405479, 't2')).avisos.length === 1,
  crecimientoNormal: comparar(med(100000), med(101500)).avisos.length === 0,
  caidaMinima: comparar(med(147), med(146)).avisos.length === 0 && comparar(med(100000), med(99500)).avisos.length === 0,
  subidaRara: comparar(med(1000), med(1400)).avisos.length === 1,
  subidaDePubmed: comparar(med(1000), med(1400), 1000, 1300).avisos.length === 0,
  soloTraduccion: (() => { const r = comparar(med(500), med(500, 't2')); return r.avisos.length === 0 && r.traducciones.join() === 'f' && r.sinComparar.length === 0; })(),
  editado: (() => { const r = comparar(med(500), med(5, 't', 'otra')); return r.avisos.length === 0 && r.sinComparar.length === 1; })(),
  sinBase: compararMedidas({}, { medidas: { f: med(1) } }).sinComparar.length === 1,
  desaparecido: compararMedidas({ medidas: { f: med(1) } }, { medidas: {} }).sinComparar.length === 1,
  recuentoRoto: comparar(med(500), med(null)).sinComparar.length === 1,
  medible: esMedible(inspectResponse({ count: '5', querytranslation: 'x' }, { sentQuery: 'x' }))
    && esMedible(inspectResponse({ count: '5', querytranslation: 'x', errorlist: { phrasesnotfound: ['y'] } }, { sentQuery: 'x' })),
  errorConRecuento: !esMedible(inspectResponse({ count: '5', querytranslation: 'x', ERROR: 'fallo' }, { sentQuery: 'x' })),
  sinTraduccion: !esMedible(inspectResponse({ count: '5' }, { sentQuery: 'x' })),
  sinRecuento: !esMedible(inspectResponse({ querytranslation: 'x' }, { sentQuery: 'x' })),
  salidas: [[true, 0, 0, 0, 0], [true, 1, 1, 1, 1], [true, 0, 1, 0, 2], [true, 0, 0, 1, 2], [false, 0, 0, 0, 2]]
    .every(([hayBase, cambios, sinMedir, sinComparar, codigo]) => codigoDeSalida({ hayBase, cambios, sinMedir, sinComparar }) === codigo),
};
const baseBarrido = JSON.parse(read('scripts/sweep-baseline.json'));
// Los de recuperación y también las listas de revistas, que son las que más términos pierden.
const conMedida = Object.keys(baseBarrido.medidas ?? {});
const queMedir = [...allFilters, ...readdirSync(join(ROOT, 'filters/journals')).filter((f) => f.endsWith('.txt')).map((f) => `filters/journals/${f}`)];
const sinMedida = queMedir.filter((f) => !conMedida.includes(f));
const k13Mal = Object.entries(k13).filter(([, ok]) => !ok).map(([k]) => k);
check('K13', k13Mal.length === 0 && sinMedida.length === 0 && typeof baseBarrido.por_que_se_aceptan === 'string',
  k13Mal.length || sinMedida.length ? `barrido: ${[...k13Mal, ...sinMedida.map((f) => `${f} sin medida en la base`)].join('; ')}`
    : `barrido: una caída del 4,7 % sin descartes avisa, el crecimiento normal no, una traducción nueva solo se cuenta, y lo que no se puede comparar no aprueba; ${queMedir.length} filtros con medida`);

// K14 (1.17.0). Repartir la puerta no puede dejar mutaciones fuera, ni en el reparto ni en la CI.
const tabla = Array.from({ length: 311 }, (_, i) => i);
const reparteBien = [1, 2, 7, 10].every((n) => {
  const todo = Array.from({ length: n }, (_, i) => enTramo(tabla, parseTramo(`${i + 1}/${n}`))).flat();
  return todo.length === tabla.length && new Set(todo).size === tabla.length;
});
const tramosMalos = ['', '0/10', '11/10', '3', '3/0', 'x/10', '3/10 ', undefined].every((t) => parseTramo(t) === null);
const ci = read('.github/workflows/validate.yml').replace(/\r\n/g, '\n');
const enMatriz = (/tramo:\s*\[([0-9, ]+)\]/.exec(ci)?.[1] ?? '').split(',').map((x) => Number(x.trim()));
const totalCi = Number(/--tramo \$\{\{ matrix\.tramo \}\}\/([0-9]+)/.exec(ci)?.[1]);
const ciCompleta = totalCi > 0 && enMatriz.length === totalCi && enMatriz.every((k, i) => k === i + 1)
  && /needs: \[suite, mutaciones\]\n\s+if: \$\{\{ always\(\) \}\}/.test(ci)
  && ci.includes('run: test "${{ needs.suite.result }}" = success && test "${{ needs.mutaciones.result }}" = success\n');
check('K14', reparteBien && tramosMalos && ciCompleta,
  `puerta repartida: los tramos cubren cada mutación una vez, uno mal escrito se rechaza y la CI ${ciCompleta ? `lanza los ${totalCi} y exige que pasen todos` : 'NO lanza todos los tramos o no los exige'}`);

// Un filtro modificado lo dice: en la cabecera, que es lo que lee una persona, y en los metadatos, que es
// lo que leen el catálogo y el MCP. Nace el 2027-01-01: cuatro llevaban tres meses corregidos sin nota.
const k15Mal = recuperacion.flatMap((f) => {
  const texto = read(f), m = parseMetadata(texto)?.maintenance;
  if (!m) return /^#\s*(Nota|Fecha) actualizaci[oó]n\s*:/im.test(texto) ? [`${f}: nota sin maintenance`] : [];
  const campo = (k) => (texto.match(new RegExp(`^#\\s*${k}\\s*:\\s*(.*)$`, 'im'))?.[1] ?? '').trim();
  return [
    ![m.version, m.updated, m.change, m.reason].every((x) => typeof x === 'string' && x.trim()) && 'le falta version, updated, change o reason',
    new Date(`${m.updated}T00:00:00Z`).toJSON?.()?.slice(0, 10) !== m.updated && 'updated no es una fecha AAAA-MM-DD',
    !new RegExp(`v\\.?\\s*${String(m.version).replace('.', '\\.')}\\.?$`, 'i').test(campo('Filtro')) && 'la versión del título es otra',
    campo('Fecha actualizaci[oó]n') !== String(m.updated).split('-').reverse().join('-') && 'la fecha de la cabecera es otra',
    campo('Nota actualizaci[oó]n').length < 30 && 'la cabecera no explica el cambio',
  ].filter(Boolean).map((e) => `${f}: ${e}`);
});
const ficha = (query_sha256, version, reason = 'r', updated = '2027-01-01') => ({ filters: [{ path: 'x', query_sha256, maintenance: version && { version, updated, change: 'c', reason } }] });
const k15Vigila = undeclaredChanges(ficha('a', null), ficha('b', null)).length === 1
  && undeclaredChanges(ficha('a', '1.1'), ficha('b', '1.1')).length === 1
  && undeclaredChanges(ficha('a', '1.1'), ficha('b', '1.2', '')).length === 1
  && undeclaredChanges(ficha('a', '1.2'), ficha('b', '1.1')).length === 1
  && undeclaredChanges(ficha('a', '1.1'), ficha('b', '1.2', 'r', '2026-12-31')).length === 1
  && undeclaredChanges(ficha('a', '1.9'), ficha('b', '1.10')).length === 0
  && undeclaredChanges(ficha('a', '1.1'), ficha('b', '1.2')).length === 0
  && undeclaredChanges(ficha('a', '1.1'), ficha('a', '1.1')).length === 0
  && undeclaredChanges({ filters: [] }, ficha('a', null)).length === 0;
check('K15', k15Mal.length === 0 && k15Vigila,
  `filtros modificados: ${k15Mal.length ? k15Mal.join('; ') : 'cabecera y metadatos dicen versión, fecha, cambio y motivo'}${k15Vigila ? ', y una consulta no cambia sin declararlo' : '; el catálogo DEJA cambiar una consulta sin declararlo'}`);

check('C7', typeof qec.rule_for_headings === 'string'
  && qec.rule_for_headings.includes('db=pubmed')
  && qec.rule_for_headings.includes('db=mesh')
  && qec.inspect_in_every_response.includes('esearchresult.ERROR'),
  'MeSH usa db=mesh solo para descubrir y valida el encabezado exacto en db=pubmed');

check('C8', (router.conformance.adapter_conformance?.required_declaration ?? []).length >= 5
  && (router.conformance.adapter_conformance?.minimum_query_vectors ?? []).includes('esearchresult.ERROR'),
  'la conformidad externa exige declaración y pruebas del adaptador, no solo la suite del repositorio');

// Una regla sin su vector es una regla que ningún adaptador está obligado a demostrar. Pasó de
// verdad: la 1.7.1 añadió `count_must_be_a_count` y `dropped_term_with_results` y dejó los vectores
// congelados en los siete de la 1.7, así que el contrato exigía menos de lo que definía. Quien se
// guiara por la lista de vectores —su uso previsto— se habría creído conforme sin cubrirlas.
// Esto lo convierte en un fallo de la suite en vez de en un descubrimiento por accidente.
const vectores = router.conformance.adapter_conformance?.minimum_query_vectors ?? [];
const prosaDeclarada = router.conformance.adapter_conformance?.guiding_prose_not_a_vector ?? [];
const reglasSinVector = Object.keys(qec)
  .filter((regla) => !vectores.includes(regla) && !prosaDeclarada.includes(regla));
check('C9', reglasSinVector.length === 0 && prosaDeclarada.length > 0,
  `toda regla de query_execution_contract tiene su vector o se declara prosa rectora${
    reglasSinVector.length ? ` — sin vector: ${reglasSinVector.join(', ')}` : ''}`);

// Perfiles de superficie: una capacidad que ningún perfil declara es una capacidad que ninguno puede
// reclamar, y un perfil que dice aplicarlo todo sin tenerlas todas miente. La 1.8 añadió
// `execution_diagnostics`: sin esta comprobación, olvidarla en el perfil completo pasaba en verde.
const perfiles = router.surface_profiles?.profiles ?? {};
const capacidades = router.surface_profiles?.capabilities ?? [];
const capacidadFantasma = Object.entries(perfiles)
  .flatMap(([n, p]) => (p.has ?? []).filter((c) => !capacidades.includes(c)).map((c) => `${n}:${c}`));
const todoSinTodo = Object.entries(perfiles)
  .filter(([, p]) => p.applies === 'all' && !capacidades.every((c) => (p.has ?? []).includes(c)))
  .map(([n]) => n);
check('C10', capacidadFantasma.length === 0 && todoSinTodo.length === 0,
  `perfiles de superficie: ${capacidadFantasma.length === 0 && todoSinTodo.length === 0
    ? 'toda capacidad declarada existe y «applies: all» las tiene todas'
    : `capacidades inexistentes ${JSON.stringify(capacidadFantasma)} / «all» incompleto ${JSON.stringify(todoSinTodo)}`}`);

// Ejecutar sin poder ver lo ejecutado es un estado propio, no una variante del perfil completo: la
// superficie devuelve registros reales y aun así no puede sostener una afirmación con ellos. Se
// comprueba en campos que un adaptador puede leer, no en prosa: la primera versión buscaba la palabra
// «coverage» y una prohibición reducida a esa sola palabra pasaba en verde.
const estados = router.provenance.operational_status ?? {};
const ciega = Object.entries(perfiles).filter(([, p]) => (p.has ?? []).includes('literal_pubmed_execution')
  && !(p.has ?? []).includes('execution_diagnostics'));
const ciegaMal = ciega.filter(([, p]) => p.operational_status?.query_integrity !== 'unsupported'
  || p.counts_as_coverage !== false).map(([n]) => n);
check('C11', ciega.length > 0 && ciegaMal.length === 0
  && (estados.semantic_values ?? []).includes('unsupported')
  && (estados.dimensions ?? []).includes('query_integrity'),
  `ejecutar PubMed sin ver su diagnóstico: ${ciega.length > 0 && ciegaMal.length === 0
    ? 'perfil propio con query_integrity unsupported y counts_as_coverage false'
    : `perfil ausente o incompleto ${JSON.stringify(ciegaMal)}`}`);

// El repositorio cumple su propia regla de transporte, y se comprueba la petición ENTREGADA, no el
// texto que la construye. La primera versión de C12 buscaba la cadena `method: 'POST'`: una revisión
// externa cambió quickstart.mjs a un GET real, dejó esa cadena en un comentario y la suite siguió en
// verde. Ahora hay dos partes:
//   a) toda llamada a ESearch pasa por scripts/esearch.mjs, y ningún otro script nombra el servicio;
//   b) esearch() se ejecuta contra un fetcher de prueba, con una consulta corta y otra larga de verdad
//      (tema de 950 caracteres + filtro de síntesis), y se exige POST, `term` fuera de la URL y el
//      cuerpo idéntico a la consulta. Así caen un GET, un GET condicional para consultas cortas y un
//      truncado. Un 414 simulado debe acabar en fallo de transporte, nunca en un recuento.
// Desde la 1.14.0 hay un segundo servicio, EFetch, con su propio módulo (scripts/efetch.mjs), y desde la
// 1.15.0 un tercero, ESummary (scripts/esummary.mjs), y desde la 1.17.0 EInfo (scripts/einfo.mjs): cada módulo de transporte nombra solo el suyo, y
// nadie más nombra E-utilities.
const ESEARCH_MODULE = 'scripts/esearch.mjs';
const EFETCH_MODULE = 'scripts/efetch.mjs';
const ESUMMARY_MODULE = 'scripts/esummary.mjs';
const EINFO_MODULE = 'scripts/einfo.mjs';
const SERVICIOS = { [ESEARCH_MODULE]: /esearch\.fcgi/, [EFETCH_MODULE]: /efetch\.fcgi/, [ESUMMARY_MODULE]: /esummary\.fcgi/,
  [EINFO_MODULE]: /einfo\.fcgi/ };
const scriptsConServicio = readdirSync(join(ROOT, 'scripts')).filter((f) => f.endsWith('.mjs'))
  .map((f) => `scripts/${f}`)
  .filter((f) => f !== router.conformance.test_suite && !Object.hasOwn(SERVICIOS, f)
    && /eutils\.ncbi\.nlm\.nih\.gov|esearch\.fcgi|efetch\.fcgi|esummary\.fcgi|einfo\.fcgi/.test(read(f)));
const cruzados = Object.keys(SERVICIOS).filter((f) => Object.entries(SERVICIOS).some(([g, otro]) => g !== f && otro.test(read(f))));
const ejecutanSinModulo = ['scripts/quickstart.mjs', 'scripts/sweep-filters.mjs', 'scripts/exact-core.mjs']
  .filter((f) => !/from '\.\/esearch\.mjs'/.test(read(f)))
  .concat(/from '\.\/efetch\.mjs'/.test(read('scripts/fetch-core.mjs')) ? [] : ['scripts/fetch-core.mjs'])
  .concat(/from '\.\/esummary\.mjs'/.test(read('scripts/summary-core.mjs')) ? [] : ['scripts/summary-core.mjs']);
check('C12', scriptsConServicio.length === 0 && ejecutanSinModulo.length === 0 && cruzados.length === 0,
  `ESearch solo se llama desde ${ESEARCH_MODULE}, EFetch desde ${EFETCH_MODULE}, ESummary desde ${ESUMMARY_MODULE} y EInfo desde ${EINFO_MODULE}: ${scriptsConServicio.length === 0
    && ejecutanSinModulo.length === 0 && cruzados.length === 0 ? 'sí'
    : `servicio nombrado fuera ${JSON.stringify(scriptsConServicio)} / sin el módulo ${JSON.stringify(ejecutanSinModulo)} / cruzados ${JSON.stringify(cruzados)}`}`);

const { esearch, TransportError } = await import('./esearch.mjs');
const entregadas = [];
const fetcherDePrueba = (status = 200) => async (url, init = {}) => {
  entregadas.push({ url: String(url), method: init.method ?? 'GET', body: init.body?.toString() ?? '' });
  return { ok: status === 200, status, text: async () => JSON.stringify({ esearchresult: { count: '1', querytranslation: 'x' } }) };
};
const temaLargo = `(${Array.from({ length: 60 }, (_, i) => `"termino clinico ${i}"[tiab]`).join(' OR ')})`.slice(0, 950);
const consultas = {
  corta: 'asthma[tiab]',
  larga: compose(compose(temaLargo, query('filters/methodology/metaanalysis.txt')),
    query('filters/methodology/clinical_rules_ap.txt')),
};
// La consulta larga tiene que superar de verdad lo que GET transporta: 414 medido a 5.343 caracteres
// URL-encoded contra E-utilities. Si no, la prueba no distingue POST de GET.
const codificada = new URLSearchParams({ term: consultas.larga }).toString().length;
const malEntregadas = [];
for (const [nombre, term] of Object.entries(consultas)) {
  entregadas.length = 0;
  await esearch(term, { params: { retmax: '0' }, fetcher: fetcherDePrueba() });
  const p = entregadas[0];
  const ok = entregadas.length === 1 && p.method === 'POST'
    && !new URL(p.url).searchParams.has('term')
    && new URLSearchParams(p.body).get('term') === term;
  if (!ok) malEntregadas.push(nombre);
}
check('T1', malEntregadas.length === 0 && codificada > 5343,
  `petición entregada, consulta corta y larga (${codificada} caracteres codificados): ${malEntregadas.length === 0
    ? 'POST, term en el cuerpo e íntegro' : `mal transportadas ${JSON.stringify(malEntregadas)}`}`);

let resultado414;
try {
  resultado414 = await esearch(consultas.larga, { fetcher: fetcherDePrueba(414) });
} catch (e) {
  resultado414 = e;
}
check('T2', resultado414 instanceof TransportError,
  'un HTTP 414 acaba en fallo de transporte declarado, no en un recuento ni en «no evaluable»');

// ---------------------------------------------------------------------------------------------
// E. El ejecutor de referencia y su recibo (scripts/pubmed-exact.mjs).
//    Se alimenta con las respuestas REALES de fixtures/respuestas-pubmed.json, servidas byte a byte
//    por un fetcher de prueba: lo que se mira es el recibo que saldría de cada una.
// ---------------------------------------------------------------------------------------------

const { runExact, ESEARCH_WINDOW } = await import('./pubmed-exact.mjs');
const { createHash } = await import('node:crypto');
const sha = (t) => createHash('sha256').update(t, 'utf8').digest('hex');
const sirve = (cuerpo, status = 200) => async (url, init = {}) => {
  entregadas.push({ url: String(url), method: init.method ?? 'GET', body: init.body?.toString() ?? '' });
  return { ok: status === 200, status, text: async () => cuerpo };
};
const recibo = async (cuerpo, term = 'consulta[tiab]', opciones = {}) => {
  entregadas.length = 0;
  return runExact(term, { fetcher: sirve(cuerpo), now: () => new Date(0), ...opciones });
};
const valoresDeEstado = router.provenance.operational_status?.values_by_dimension?.query_integrity ?? [];

// E1. Lo que se registra es lo que se envió y lo que llegó, no una reconstrucción.
const cuerpoValido = JSON.stringify(respuestas['consulta-valida'], null, 1);
const rv = await recibo(cuerpoValido, respuestas['consulta-valida'].term);
check('E1', rv.sent_query === respuestas['consulta-valida'].term
  && new URLSearchParams(entregadas[0].body).get('term') === rv.sent_query
  && rv.sent_query_sha256 === sha(rv.sent_query)
  && rv.transport === 'POST'
  && rv.raw_response_sha256 === sha(cuerpoValido)
  && rv.querytranslation === respuestas['consulta-valida'].esearchresult.querytranslation
  && rv.count_raw === '67408' && rv.result_count === 67408,
  'el recibo guarda la consulta enviada (y su hash), el transporte, el hash del cuerpo crudo y el diagnóstico tal como llegó');

// E2. La integridad se deriva de la respuesta, con un valor para cada cosa distinta.
const integridad = {};
for (const k of ['consulta-valida', 'cero-legitimo', 'mesh-inexistente', 'termino-descartado-con-resultados',
  'aviso-perdido-por-rettype-count']) {
  integridad[k] = (await recibo(JSON.stringify(respuestas[k]), respuestas[k].term)).status.query_integrity;
}
const integridadEsperada = {
  'consulta-valida': 'verified',
  'cero-legitimo': 'verified',
  'mesh-inexistente': 'failed',
  'termino-descartado-con-resultados': 'failed',
  'aviso-perdido-por-rettype-count': 'unsupported',
};
const integridadMal = Object.keys(integridadEsperada).filter((k) => integridad[k] !== integridadEsperada[k]);
const fueraDelContrato = Object.values(integridad).filter((v) => !valoresDeEstado.includes(v));
check('E2', integridadMal.length === 0 && fueraDelContrato.length === 0,
  `integridad: verificada y limpia, verificada y rota, y no verificable no se confunden${
    integridadMal.length ? ` — mal: ${JSON.stringify(integridadMal)}` : ''}${
    fueraDelContrato.length ? ` — valores fuera de operational_status: ${JSON.stringify(fueraDelContrato)}` : ''}`);

// E3. Un recuento inservible es null en el recibo, nunca un cero plausible (el `parseInt(...) || 0`).
const malos3 = [];
for (const raw of [{ querytranslation: 'x' }, { count: '12abc', querytranslation: 'x' }, { count: '', querytranslation: 'x' }]) {
  const r = await recibo(JSON.stringify({ esearchresult: raw }));
  if (r.result_count !== null || r.status.query_integrity === 'verified') malos3.push(raw);
}
check('E3', malos3.length === 0,
  `recuento ausente o malformado: ${malos3.length === 0 ? 'result_count null y no verificado' : JSON.stringify(malos3)}`);

// E4. Recuperar menos registros de los que hay se dice, y la ventana de ESearch también.
const parcial = await recibo(JSON.stringify({ esearchresult: {
  count: '12000', retmax: '2', idlist: ['1', '2'], querytranslation: 'x[tiab]' } }), 'x[tiab]', { retmax: 2 });
// La frontera es la que PubMed declara en su propio ERROR (medido el 2026-10-08): 9.999 registros.
// Historia: se fijó en 9.999 por un conector, se subió a 10.000 por la documentación de NCBI y la
// medición directa la devolvió a 9.999. retmax=9999 se envía; 10000 no.
let ventanaRechazada = false;
try { await recibo('{}', 'x[tiab]', { retmax: ESEARCH_WINDOW + 1 }); } catch { ventanaRechazada = entregadas.length === 0; }
await recibo(JSON.stringify({ esearchresult: { count: '0', querytranslation: 'x[tiab]' } }), 'x[tiab]',
  { retmax: ESEARCH_WINDOW });
const fronteraEnviada = entregadas.length === 1
  && new URLSearchParams(entregadas[0].body).get('retmax') === String(ESEARCH_WINDOW);
check('E4', parcial.records_retrieved === 2 && parcial.records_complete === false
  && typeof parcial.window_limit === 'string' && parcial.window_limit.startsWith('De 12000 registros')
  && parcial.result_count === 12000 && ventanaRechazada && fronteraEnviada && ESEARCH_WINDOW === 9999,
  'result_count y records_retrieved no se confunden, la ventana se declara bien, retmax=9999 se envía y 10000 no');

// E5. Un 414 no produce recibo con recuento: el ejecutor lanza fallo de transporte.
let e5;
try { e5 = await runExact('x[tiab]', { fetcher: sirve('', 414) }); } catch (e) { e5 = e; }
check('E5', e5 instanceof TransportError, 'el ejecutor convierte un 414 en fallo de transporte, nunca en un recibo');

// E6. El ejecutor ve la etiqueta que PubMed calla, y el «&amp;» que deja un saneador HTML. Reales.
const e6campo = await recibo(JSON.stringify(respuestas['campo-invalido']), respuestas['campo-invalido'].term);
const e6amp = await recibo(JSON.stringify(respuestas['amp-como-entidad']), respuestas['amp-como-entidad'].term);
check('E6', e6campo.status.query_integrity === 'failed' && e6campo.result_count === 246024
  && e6amp.status.query_integrity === 'failed',
  'etiqueta inexistente y «&amp;» saneado acaban en failed, con su recuento intacto');

// E7. El ERROR de ventana de PubMed no es JSON válido (salto de línea crudo). Respuesta real: el
// ejecutor lanza con el mensaje de PubMed, nunca devuelve un recibo con recuento.
let e7;
try { e7 = await recibo(respuestas['ventana-superada']._raw); } catch (e) { e7 = e; }
check('E7', e7 instanceof Error && /RESPUESTA_ILEGIBLE/.test(e7.message) && /9,999/.test(e7.message),
  'el ERROR ilegible de PubMed (retstart fuera de ventana) acaba en error explícito, no en un cero');

// E8. Un defecto conocido refuta la integridad aunque falte querytranslation: un descarte o un ERROR
// sin traducción es `failed`, no `unsupported`. Y la falta de diagnóstico sin anomalía sigue siendo
// `unsupported`, nunca `verified`. La primera versión miraba antes `verifiable` (Codex, 2026-10-08).
const e8 = {
  descarteSinTraduccion: await recibo(JSON.stringify({ esearchresult: { count: '1',
    warninglist: { quotedphrasesnotfound: ['"inventado"[tiab]'] } } }), '"inventado"[tiab]'),
  errorSinTraduccion: await recibo(JSON.stringify({ esearchresult: { count: '0', ERROR: 'database failure' } })),
  etiquetaSinTraduccion: await recibo(JSON.stringify({ esearchresult: { count: '5' } }), 'asthma [tiabb]'),
  ciegoLimpio: await recibo(JSON.stringify({ esearchresult: { count: '5' } }), 'asthma[tiab]'),
};
check('E8', e8.descarteSinTraduccion.status.query_integrity === 'failed'
  && e8.errorSinTraduccion.status.query_integrity === 'failed'
  && e8.etiquetaSinTraduccion.status.query_integrity === 'failed'
  && e8.ciegoLimpio.status.query_integrity === 'unsupported',
  `un defecto conocido es failed aunque falte el diagnóstico; sin anomalía y sin diagnóstico, unsupported: ${
    JSON.stringify(Object.fromEntries(Object.entries(e8).map(([k, v]) => [k, v.status.query_integrity])))}`);

// E9. El hash de la lista de PMIDs se comprueba contra uno calculado aparte, con varios PMIDs y en el
// orden en que llegan: un hash fijo (`sha256('')`) pasaba las dos suites (Codex, 2026-10-08).
const idsEnOrden = ['41626901', '36321557', '20734512'];
const e9 = await recibo(JSON.stringify({ esearchresult: { count: '3', idlist: idsEnOrden,
  querytranslation: 'x[tiab]' } }), 'x[tiab]', { retmax: 3 });
check('E9', e9.pmid_list_sha256 === createHash('sha256').update('41626901\n36321557\n20734512', 'utf8').digest('hex')
  && e9.pmids.join() === idsEnOrden.join() && e9.records_complete === true,
  'el hash de PMIDs es el de la lista recibida, en su orden, comprobado contra un cálculo independiente');

// ---------------------------------------------------------------------------------------------
// E10-E17. Orden y páginas (1.13.0, especificación 18- y adenda de Codex). Medido el 2026-10-17/18:
// ESearch devuelve primero lo más reciente y los ensayos que respondían tres de cinco preguntas
// quedaban fuera de lo que el agente leía. `sort` y `retstart` lo hacen pedible; el recibo dice lo
// pedido, lo enviado, el tramo y si hay página siguiente o por qué no. Respuestas controladas: lo que
// se mira es la petición entregada y el recibo que sale de cada una.
// ---------------------------------------------------------------------------------------------

const er = (campos) => JSON.stringify({ esearchresult: { querytranslation: 'x[tiab]', ...campos } });
const ids = (desde, k) => Array.from({ length: k }, (_, i) => String(30000000 + desde + i));
const cuerpoDe = () => new URLSearchParams(entregadas[0]?.body ?? '');
const rechaza = async (opciones) => {
  try { await recibo(er({ count: '5' }), 'x[tiab]', opciones); return false; } catch { return entregadas.length === 0; }
};

// E10. Lo omitido no viaja; lo pedido viaja en el cuerpo y el recibo lo refleja; lo no admitido se
// rechaza antes de llamar. `request.retmax` sigue ahí, como alias de lo pedido.
const e10omitido = await recibo(er({ count: '5', idlist: ids(0, 5) }), 'x[tiab]', { retmax: 5 });
const cuerpoOmitido = cuerpoDe();
const e10pedido = await recibo(er({ count: '500', idlist: ids(200, 100) }), 'x[tiab]', { retmax: 100, retstart: 200, sort: 'relevance' });
const cuerpoPedido = cuerpoDe();
const e10rechazos = await Promise.all([
  { sort: 'pub_date' }, { sort: '' }, { sort: null }, { sort: 'Relevance' },
  { retstart: -1 }, { retstart: ESEARCH_WINDOW }, { retstart: 1.5 }, { retstart: '10' },
].map(async (o) => [JSON.stringify(o), await rechaza({ retmax: 5, ...o })]));
const e10mal = e10rechazos.filter(([, ok]) => !ok).map(([o]) => o);
check('E10', !cuerpoOmitido.has('sort') && !cuerpoOmitido.has('retstart')
  && e10omitido.request.sort === null && e10omitido.request.retstart === 0
  && e10omitido.request.retmax === 5 && e10omitido.request.retmax_requested === 5 && e10omitido.request.retmax_sent === 5
  && cuerpoPedido.get('sort') === 'relevance' && cuerpoPedido.get('retstart') === '200' && cuerpoPedido.get('retmax') === '100'
  && e10pedido.request.sort === 'relevance' && e10pedido.request.retstart === 200 && e10pedido.request.retmax === 100
  && e10mal.length === 0,
  `sort omitido no viaja (nunca un orden por defecto), relevance y retstart viajan en el cuerpo y se reflejan, retmax se conserva como alias; rechazados sin llamar: ${e10mal.length ? `NO ${e10mal.join(' ')}` : 'sort no admitido y retstart fuera de rango'}`);

// E11. Una petición que cruza la ventana se acota antes de enviarla, y se dicen las dos cifras. El
// acotado nunca convierte en válido un valor que no lo era.
const e11 = await recibo(er({ count: '12000', idlist: ids(9000, 999) }), 'x[tiab]', { retmax: 5000, retstart: 9000 });
const cuerpoAcotado = cuerpoDe();
const e11borde = await recibo(er({ count: '12000', idlist: ids(9998, 1) }), 'x[tiab]', { retmax: ESEARCH_WINDOW, retstart: ESEARCH_WINDOW - 1 });
const cuerpoBorde = cuerpoDe();
const e11invalido = await rechaza({ retmax: ESEARCH_WINDOW + 1, retstart: 5000 });
check('E11', cuerpoAcotado.get('retmax') === '999' && e11.request.retmax_requested === 5000 && e11.request.retmax_sent === 999
  && cuerpoBorde.get('retmax') === '1' && e11borde.request.retmax_requested === ESEARCH_WINDOW && e11borde.request.retmax_sent === 1
  && e11invalido,
  'cruzar la ventana se acota antes de enviar (5000 desde 9000 → 999; 9999 desde 9998 → 1) con lo pedido y lo enviado; un retmax inválido se rechaza aunque el acotado lo dejara caber');

// E12. Sin integridad no hay continuación, ni siquiera como recuento: la primera regla prevalece.
const e12recuento = await recibo(er({ count: '50' }), 'x[tiab]', { retmax: 0 });
const descartado = { warninglist: { quotedphrasesnotfound: ['"inventado"[tiab]'] } };
const e12roto = await recibo(er({ count: '50', idlist: ids(0, 10), ...descartado }), '"inventado"[tiab] OR x[tiab]', { retmax: 10 });
const e12rotoRecuento = await recibo(er({ count: '50', ...descartado }), '"inventado"[tiab] OR x[tiab]', { retmax: 0 });
check('E12', e12recuento.next_retstart === null && e12recuento.next_retstart_reason === 'count_only' && e12recuento.page === null
  && e12roto.status.query_integrity === 'failed' && e12roto.next_retstart === null && e12roto.next_retstart_reason === 'not_verified'
  && e12rotoRecuento.next_retstart_reason === 'not_verified',
  `retmax 0 es recuento (count_only), no recuperación; una consulta no verificada no continúa (not_verified), tampoco con retmax 0 — ${
    [e12recuento, e12roto, e12rotoRecuento].map((x) => x.next_retstart_reason).join(', ')}`);

// E13. Fin del conjunto. records_complete es por llamada: la última página de varias no lo vuelve verdadero.
const e13entero = await recibo(er({ count: '5', idlist: ids(0, 5) }), 'x[tiab]', { retmax: 10 });
const e13ultima = await recibo(er({ count: '12', idlist: ids(10, 2) }), 'x[tiab]', { retmax: 10, retstart: 10 });
check('E13', e13entero.next_retstart_reason === 'end_of_set' && e13entero.records_complete === true
  && e13entero.page?.first === 1 && e13entero.page?.last === 5
  && e13ultima.next_retstart === null && e13ultima.next_retstart_reason === 'end_of_set' && e13ultima.records_complete === false
  && e13ultima.page?.first === 11 && e13ultima.page?.last === 12,
  'una pasada entera acaba en end_of_set y es completa; la última página de varias acaba en end_of_set y NO es completa');

// E14. Quedan registros, pero no accesibles: window_limit, que no es «todo recuperado».
const e14 = await recibo(er({ count: '12000', idlist: ids(9000, 999) }), 'x[tiab]', { retmax: 999, retstart: 9000 });
const e14ultimo = await recibo(er({ count: '12000', idlist: ids(9998, 1) }), 'x[tiab]', { retmax: 1, retstart: ESEARCH_WINDOW - 1 });
check('E14', e14.next_retstart === null && e14.next_retstart_reason === 'window_limit' && typeof e14.window_limit === 'string'
  && e14.records_complete === false && e14ultimo.next_retstart_reason === 'window_limit',
  'al final de la ventana con un total mayor, window_limit y sin continuación: quedan registros que ESearch no sirve');

// E15. Lista vacía: página nula, nunca «1001-1000». Vacía con registros pendientes es empty_page, nunca
// end_of_set; empezar después del final sí es end_of_set.
const e15vacia = await recibo(er({ count: '30', idlist: [] }), 'x[tiab]', { retmax: 10, retstart: 10 });
const e15despues = await recibo(er({ count: '5', idlist: [] }), 'x[tiab]', { retmax: 10, retstart: 10 });
check('E15', e15vacia.page === null && e15vacia.next_retstart === null && e15vacia.next_retstart_reason === 'empty_page'
  && e15despues.page === null && e15despues.next_retstart_reason === 'end_of_set',
  'lista vacía con registros por delante, empty_page; pedir más allá del final, end_of_set; en los dos, page null');

// E16. Continuación normal: offset siguiente y motivo explícitamente null. Una página corta antes del
// final continúa desde donde acabó (el comprobador de unión la marca); nunca se repite el offset.
const e16 = await recibo(er({ count: '25', idlist: ids(0, 10) }), 'x[tiab]', { retmax: 10 });
const e16corta = await recibo(er({ count: '25', idlist: ids(10, 4) }), 'x[tiab]', { retmax: 10, retstart: 10 });
const todosE = [e10omitido, e10pedido, e11, e11borde, e12recuento, e12roto, e13entero, e13ultima, e14, e14ultimo,
  e15vacia, e15despues, e16, e16corta];
const sinAvance = todosE.filter((x) => x.next_retstart !== null && x.next_retstart <= x.request.retstart);
const motivoSobrante = todosE.filter((x) => (x.next_retstart === null) === (x.next_retstart_reason === null));
check('E16', e16.next_retstart === 10 && Object.hasOwn(e16, 'next_retstart_reason') && e16.next_retstart_reason === null
  && e16corta.next_retstart === 14 && e16corta.next_retstart_reason === null
  && sinAvance.length === 0 && motivoSobrante.length === 0,
  'con continuación, next_retstart = retstart + n y motivo null; sin ella, un motivo; ningún recibo repite su offset');

// E17. Si NCBI dice haber servido otra posición u otro tamaño, o devuelve más de lo pedido, no hay una
// continuación calculada sobre una posición inferida; el aviso se conserva y la integridad no cambia.
const ajuste = (s, c) => ({ warninglist: { outputmessages: [`Restrictions achieved. start and count adjusted to ${s}, ${c}.`] } });
// Tres casos aislados (Codex, 2026-10-20): solo el tamaño, solo la posición, solo la longitud de la lista.
const e17otro = await recibo(er({ count: '20', idlist: ids(0, 10), ...ajuste(0, 5) }), 'x[tiab]', { retmax: 10 });
const e17posicion = await recibo(er({ count: '20', idlist: ids(0, 10), ...ajuste(1, 10) }), 'x[tiab]', { retmax: 10 });
const e17mismo = await recibo(er({ count: '20', idlist: ids(0, 10), ...ajuste(0, 10) }), 'x[tiab]', { retmax: 10 });
const e17largo = await recibo(er({ count: '20', idlist: ids(0, 11) }), 'x[tiab]', { retmax: 10 });
check('E17', e17otro.next_retstart === null && e17otro.next_retstart_reason === 'page_adjusted'
  && e17otro.status.query_integrity === 'verified' && e17otro.pagination_notices.length === 1
  && e17posicion.next_retstart === null && e17posicion.next_retstart_reason === 'page_adjusted'
  && e17mismo.next_retstart === 10 && e17largo.next_retstart_reason === 'page_adjusted',
  'otro tamaño, otra posición o más PMID de los pedidos (cada uno por separado) dejan page_adjusted sin continuación ni cambio de integridad; un ajuste igual a lo enviado no estorba');

// U1-U2. Unión de páginas, fuera del servidor (scripts/page-union.mjs): los seis controles de deriva,
// la referencia de recorrido y el límite documentado de la garantía.
const { checkPageUnion, OPERATIONAL } = await import('./page-union.mjs');
const pagina = (desde, lista, { count = 5, sort = null, q = 'q1', retmax = 3, verificada = true, plan = 'plan-1', pase = 'p1', avisos = [] } = {}) => ({
  sent_query_sha256: q, request: { retstart: desde, retmax_sent: retmax, sort }, result_count: count,
  status: { query_integrity: verificada ? 'verified' : 'failed' }, pmids: lista, pagination_notices: avisos,
  ...(pase ? { selection_record: { record: { ...(plan ? { plan_ref: plan } : {}), pass: { pass_id: pase } } } } : {}),
});
const buena = [pagina(0, ['1', '2', '3']), pagina(3, ['4', '5'])];
const u = {
  desordenada: checkPageUnion([buena[1], buena[0]]),
  otraConsulta: checkPageUnion([buena[0], pagina(3, ['4', '5'], { q: 'q2' })]),
  otroOrden: checkPageUnion([buena[0], pagina(3, ['4', '5'], { sort: 'relevance' })]),
  hueco: checkPageUnion([buena[0], pagina(4, ['5'])]),
  noEmpiezaEnCero: checkPageUnion([pagina(3, ['4', '5'])]),
  noVerificada: checkPageUnion([buena[0], pagina(3, ['4', '5'], { verificada: false })]),
  cortaAntesDelFinal: checkPageUnion([pagina(0, ['1', '2']), pagina(2, ['3', '4', '5'])]),
  otroRecuento: checkPageUnion([buena[0], pagina(3, ['4', '5'], { count: 6 })]),
  duplicado: checkPageUnion([buena[0], pagina(3, ['3', '5'])]),
  ultimaCorta: checkPageUnion([pagina(0, ['1', '2', '3'], { count: 6 }), pagina(3, ['4', '5'], { count: 6 })]),
  fueraDeVentana: checkPageUnion([pagina(0, ['1', '2', '3'], { count: ESEARCH_WINDOW + 1 })]),
  // Solo falla la continuidad: la página 2 dice empezar en 2 y no hay hueco ni duplicado que la delate.
  // Sin este caso, quitar el control de continuidad sobrevivía (lo cazaba la unión frente al recuento).
  solapeDeclarado: checkPageUnion([buena[0], pagina(2, ['4', '5'], { retmax: 2 })]),
  sinRecorrido: checkPageUnion([buena[0], pagina(3, ['4', '5'], { pase: null })]),
  // Ninguna página con recorrido: sin este caso, quitar el control sobrevivía (lo cazaba «recorridos distintos»).
  ningunaConRecorrido: checkPageUnion([pagina(0, ['1', '2', '3'], { pase: null }), pagina(3, ['4', '5'], { pase: null })]),
  otroRecorrido: checkPageUnion([buena[0], pagina(3, ['4', '5'], { pase: 'p2' })]),
  // R2 de Codex (2026-10-20): un plan ausente no es un plan común, y un separador no distingue pares.
  sinPlan: checkPageUnion([pagina(0, ['1', '2', '3'], { plan: null }), pagina(3, ['4', '5'], { plan: null })]),
  paresQueColisionaban: checkPageUnion([pagina(0, ['1', '2', '3'], { plan: 'a#b', pase: 'c' }), pagina(3, ['4', '5'], { plan: 'a', pase: 'b#c' })]),
};
const uBuena = checkPageUnion(buena);
const uMal = Object.entries(u).filter(([k, v]) => (k === 'desordenada' ? v.status !== OPERATIONAL : v.status === OPERATIONAL || !v.problems.length));
check('U1', uBuena.status === OPERATIONAL && uBuena.label === 'recuperación operativa sin instantánea fijada'
  && uBuena.pmids.join() === '1,2,3,4,5' && uBuena.problems.length === 0 && uMal.length === 0,
  `unión de páginas: operativa solo con misma consulta y orden, mismo recorrido, contigua desde 0, verificada, completa por tramo, mismo recuento, sin duplicados y dentro de la ventana${
    uMal.length ? ` — mal: ${uMal.map(([k]) => k).join(', ')}` : ''}`);

// U3. Una página que NCBI dice haber servido en otra posición o con otro tamaño no entra en la unión,
// aunque su consulta esté verificada y su lista tenga la longitud esperada (Codex, R1, 2026-10-20). La
// integridad de la consulta y la validez de la página son garantías distintas. Un aviso igual a lo
// enviado, como el del borde real medido el 2026-10-19 («adjusted to 9998, 1»), no estorba.
const conRegistro = (rc) => ({ ...rc, selection_record: { record: { plan_ref: 'plan-1', pass: { pass_id: 'p1' } } } });
const reciboAjustado = conRegistro(await recibo(er({ count: '4', idlist: ['1', '2'], ...ajuste(1, 2) }), 'x[tiab]', { retmax: 2 }));
const reciboSegunda = conRegistro(await recibo(er({ count: '4', idlist: ['3', '4'] }), 'x[tiab]', { retmax: 2, retstart: 2 }));
const avisoNcbi = (s, c) => [`Restrictions achieved. start and count adjusted to ${s}, ${c}.`];
const u3 = {
  desdeElEjecutor: checkPageUnion([reciboAjustado, reciboSegunda]),
  soloPosicion: checkPageUnion([pagina(0, ['1', '2', '3'], { avisos: avisoNcbi(1, 3) }), buena[1]]),
  soloTamano: checkPageUnion([pagina(0, ['1', '2', '3'], { avisos: avisoNcbi(0, 2) }), buena[1]]),
};
const u3coincide = checkPageUnion([pagina(0, ['1', '2', '3'], { avisos: avisoNcbi(0, 3) }), buena[1]]);
const u3borde = checkPageUnion([pagina(0, ids(0, 9998), { count: 9999, retmax: 9998 }),
  pagina(9998, ids(9998, 1), { count: 9999, retmax: 1, avisos: avisoNcbi(9998, 1) })]);
const u3mal = Object.entries(u3).filter(([, v]) => v.status === OPERATIONAL || !v.problems.some((p) => /otra posición/.test(p)));
check('U3', reciboAjustado.next_retstart_reason === 'page_adjusted' && reciboAjustado.status.query_integrity === 'verified'
  && u3mal.length === 0 && u3coincide.status === OPERATIONAL && u3borde.status === OPERATIONAL,
  `una página con ajuste de NCBI incompatible (desde el ejecutor, solo posición, solo tamaño) deja la unión incompleta; un aviso igual a lo enviado, también en el borde de 9.999, no${
    u3mal.length ? ` — mal: ${u3mal.map(([k]) => k).join(', ')}` : ''}`);

// El contraejemplo de Codex: A, B, C, D pasa a A, C, D, E entre páginas. Los seis controles pasan y C se
// pierde. No es un fallo del comprobador: es el límite de una paginación sin historial, y se prueba como
// límite documentado, para que nadie lo «arregle» llamando completa a la unión.
const contraejemplo = checkPageUnion([pagina(0, ['A', 'B'], { count: 4, retmax: 2 }), pagina(2, ['D', 'E'], { count: 4, retmax: 2 })]);
check('U2', contraejemplo.status === OPERATIONAL && contraejemplo.status !== 'complete'
  && /no lo prueban/.test(contraejemplo.not_guaranteed) && !contraejemplo.pmids.includes('C')
  && /A, C, D, E/.test(router.reading_and_drilldown?.pagination?.known_limit ?? ''),
  'límite documentado: un conjunto que cambia entre páginas con el mismo recuento pasa los controles; la unión sigue siendo «operativa sin instantánea», nunca completa');

// ---------------------------------------------------------------------------------------------
// C. Autoprueba: las tres formas conocidas de equivocarse deben FALLAR estas pruebas.
//    Una suite que no sabe rechazar una implementación mala no prueba nada.
// ---------------------------------------------------------------------------------------------

const wrong = {
  'solo la primera línea no comentada': (t) => String(t).split(/\r?\n/)
    .find((l) => l.trim() !== '' && !l.trimStart().startsWith('#'))?.trim() ?? '',
  'se traga el bloque de metadatos': (t) => String(t).split(/\r?\n/)
    .filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'))
    .map((l) => l.trim()).join(' '),
  'corta por subcadena en vez de por línea': (t) => String(t).split(MARKER)[0]
    .split(/\r?\n/).filter((l) => l.trim() !== '' && !l.trimStart().startsWith('#'))
    .map((l) => l.trim()).join(' '),
};
const expected = {
  'multilinea.txt': '(primera[tiab] OR segunda[tiab] OR tercera[tiab])',
  'marcador-en-comentario.txt': '(consulta[tiab])',
  'crlf.txt': '(alfa[tiab] OR beta[tiab])',
};
for (const [name, impl] of Object.entries(wrong)) {
  const caught = Object.entries(expected).some(([file, want]) => impl(fixture(file)) !== want);
  check('A1', caught, `la suite rechaza un parser que ${name}`);
}
check('A2', Object.entries(expected).every(([file, want]) => parseFilter(fixture(file)) === want),
  'y acepta la implementación de referencia');

// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// Inventario: qué hay en el repositorio que el router todavía no conoce. No es un fallo —el
// registry es un subconjunto por diseño— pero es lo que ninguna comprobación puede decidir por ti.
// ---------------------------------------------------------------------------------------------

if (process.argv.includes('--inventory')) {
  const inRegistry = new Set(Object.values(paths));
  const outside = allFilters.filter((f) => !inRegistry.has(f) && !f.startsWith('filters/candidates/'));
  console.log(`\nFiltros del repositorio fuera del registry del router: ${outside.length} de ${allFilters.length}`);
  for (const f of outside) {
    const q = query(f);
    const flags = [
      isNegation(q) ? 'EXCLUSIÓN (se compone sin AND)' : null,
      hasEmbeddedDateLimit(q) ? 'FECHA EMBEBIDA' : null,
      /propia/i.test(read(f)) ? 'sin validación publicada' : null,
    ].filter(Boolean);
    console.log(`  ${f}${flags.length ? '   <- ' + flags.join(' · ') : ''}`);
  }
  console.log('\nAñadir uno al registry es una decisión editorial, no un arreglo automático:');
  console.log('declara su clave semántica en filter_registry y vuelve a pasar la suite.');
}

for (const line of pass) console.log(`  pass  ${line}`);
for (const line of fail) console.log(`  FAIL  ${line}`);
console.log(`\n${pass.length} pass / ${fail.length} fail`);
process.exit(fail.length === 0 ? 0 : 1);
