#!/usr/bin/env node
/**
 * Puerta de mutación: comprueba que la suite de conformidad SABE RECHAZAR una implementación mala.
 *
 * POR QUÉ EXISTE. Una suite en verde no prueba nada por sí sola: prueba que nada de lo que mira
 * está roto, que es distinto. Tres veces en septiembre de 2026 una comprobación de este repositorio
 * o de un adaptador suyo estuvo vigilando un fallo **que ya estaba presente**:
 *
 *   · las pruebas de transporte de `qa-pubmed.mjs` miraban el constructor de la petición, no la
 *     petición entregada: truncar el cuerpo después de construirlo dejaba la suite en verde;
 *   · el resumen de esa misma suite se calculaba antes de sus últimas comprobaciones, así que
 *     imprimía los fallos y devolvía código 0;
 *   · una comprobación acreditaba POST buscando la cadena `method: 'POST'` en el fichero, de modo
 *     que dejarla en un comentario y enviar un GET real pasaba 48/0.
 *
 * Las tres las encontró una persona o otro agente leyendo el código. Ninguna la encontró el banco.
 * Esta puerta convierte esa lectura en algo que corre en CI: cada mutación de la tabla tiene que
 * romper la comprobación que dice vigilarla. Si una mutación pasa, la comprobación es decorativa y
 * esta puerta falla.
 *
 * CÓMO FUNCIONA. Muta el fichero EN SITIO, ejecuta la suite en otro proceso, y restaura siempre
 * —haya ido bien o mal—. Se niega a arrancar si el árbol de git está sucio, para que un corte a
 * mitad no pueda llevarse por delante trabajo sin guardar. Al terminar verifica que el contenido
 * restaurado es byte a byte el original.
 *
 * Uso:  node scripts/validate-mutations.mjs
 * Sale: 0 si todas las mutaciones se detectan, 1 si alguna sobrevive.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTramo, enTramo } from './mutation-shard.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Cada entrada es una forma concreta de equivocarse, tomada de un fallo real o de la clase de fallo
 * que una comprobación dice cubrir. `rompe` es la comprobación que DEBE caer: si cae otra y no esa,
 * la comprobación no vigila lo que cree vigilar y esto también se declara fallo.
 */
const MUTACIONES = [
  {
    id: 'D1-SIN-ENTORNO',
    porque: 'el despliegue vuelve a permitir una sesión OAuth de respaldo cuando faltan token o cuenta explícitos',
    fichero: 'mcp/stamp.mjs',
    de: 'if (environmentError) {',
    a: 'if (false && environmentError) {',
    rompe: 'D1',
  },
  {
    id: 'T1-GET',
    porque: 'la consulta vuelve a viajar por GET, con term en la URL: el fallo que la 1.8.0 cerro',
    fichero: 'scripts/esearch.mjs',
    // Reproduce el defecto COMO SERIA: un GET de verdad, con la consulta en la query string. La
    // primera version solo cambiaba `method` y dejaba el cuerpo, que ningun regreso real a GET
    // escribiria —y que `fetch` ni siquiera acepta—. Caia T1 igual, porque la suite usa un fetcher
    // de prueba y veia el metodo entregado; pero una mutacion debe parecerse al fallo que vigila,
    // no bastarle con tumbar la comprobacion. Lo senalo Codex el 2026-10-01.
    de: 'const response = await fetcher(ESEARCH_URL, { method: TRANSPORT, body, ...(signal ? { signal } : {}) });',
    a: "const response = await fetcher(`${ESEARCH_URL}?${body}`, { method: 'GET' });",
    rompe: 'T1',
  },
  {
    id: 'T1-TRUNCA',
    porque: 'el cuerpo se trunca DESPUES de construirlo, que es como una prueba de transporte pasa en verde vigilando el truncado',
    fichero: 'scripts/esearch.mjs',
    de: '...params, term })',
    a: '...params, term: term.slice(0, 10) })',
    rompe: 'T1',
  },
  {
    id: 'T1-FUERA',
    porque: 'un script vuelve a hablar con el servicio por su cuenta, fuera del unico modulo que lo hace',
    fichero: 'scripts/quickstart.mjs',
    de: "import { esearch } from './esearch.mjs';",
    // Hace una LLAMADA de verdad, no solo una constante con la URL. La primera versión declaraba
    // una constante y ya: C12 caía porque encuentra el texto, no porque hubiera una llamada fuera
    // del módulo. Era otro mutante EQUIVALENTE, y lo señaló Codex el 2026-09-30 con razón, porque
    // el defecto anunciado no se producía. De paso deja ver algo del propio C12, que acredita por
    // texto: esta mutación demuestra que C12 reacciona, no que sepa distinguir una llamada.
    //
    // La URL va partida en el literal. Escrita entera, C12 caza ESTE fichero —«servicio nombrado
    // fuera de esearch.mjs»— y la suite se pone en rojo antes de empezar: la puerta cazó a quien la
    // escribía. Se parte en vez de eximir este fichero en C12, porque una exención es una
    // comprobación un poco más floja para siempre.
    a: "import { esearch } from './esearch.mjs';\n"
      + "export async function esearchPropio(term) {\n"
      + "  const u = new URL('https://eutils"
      + ".ncbi.nlm.nih.gov/entrez/eutils/esearch" + ".fcgi');\n"
      + "  u.searchParams.set('db', 'pubmed');\n"
      + "  u.searchParams.set('term', term);\n"
      + "  return (await fetch(u)).json();\n"
      + "}",
    rompe: 'C12',
  },
  {
    id: 'T2-CERO',
    porque: 'un 414 se presenta como un recuento de cero en vez de como fallo de transporte: el disfraz exacto que el contrato prohibe',
    fichero: 'scripts/esearch.mjs',
    de: 'if (response.status === 413 || response.status === 414) throw new TransportError(response.status);',
    a: "if (response.status === 413 || response.status === 414) "
      + "return { transport: TRANSPORT, esearchresult: { count: '0', querytranslation: term } };",
    rompe: 'T2',
  },
  {
    id: 'R14-ERRATA',
    porque: 'vuelve la errata real de spanish.txt: «O R» en vez de «OR», que PubMed no rechaza, parte la consulta y devuelve un recuento plausible',
    fichero: 'filters/scope/spanish.txt',
    de: 'lerida[ad] OR girona[ad]',
    a: 'lerida[ad] O R girona[ad]',
    rompe: 'R14',
  },
  {
    id: 'M1',
    porque: 'los vectores vuelven a quedarse congelados, como estaban en la 1.7.1',
    fichero: 'neurosymbolic_router.json',
    // Se quita UN vector con su coma: quitar los dos dejaba una coma colgando y el JSON inválido,
    // así que la suite moría por un error de sintaxis en vez de fallar C9. Una mutación que rompe el
    // fichero no prueba que la comprobación funcione; prueba que JSON.parse funciona.
    de: ',\n        "dropped_term_with_results"',
    a: '',
    rompe: 'C9',
  },
  {
    id: 'M2',
    porque: 'sin declarar qué es prosa rectora, cualquier regla puede eximirse sola',
    fichero: 'neurosymbolic_router.json',
    de: '"guiding_prose_not_a_vector"',
    a: '"guiding_prose_not_a_vector_DESACTIVADO"',
    rompe: 'C9',
  },
  {
    id: 'M3',
    porque: 'un recuento ausente o no numérico vuelve a pasar por recuento (regresión de la 1.7.1)',
    fichero: 'scripts/parse-filter.mjs',
    de: 'const countIsValid = ',
    a: 'const countIsValid = true || ',
    rompe: 'Q7',
  },
  {
    id: 'M7',
    porque: 'el recuento vuelve a juzgarse con Number(): «0x10» pasa como 16 y «1e3» como 1000',
    fichero: 'scripts/parse-filter.mjs',
    de: '? /^[0-9]+$/.test(rawCount)',
    a: "? String(rawCount).trim() !== '' && Number.isInteger(count) && count >= 0",
    rompe: 'Q7',
  },
  {
    id: 'E-COERCION',
    porque: 'el recibo vuelve a convertir un recuento ausente o malformado en un cero plausible: el `parseInt(count) || 0` de los adaptadores',
    fichero: 'scripts/exact-core.mjs',
    de: 'const count = inspection.countIsValid ? Number(r.count) : null;',
    a: 'const count = parseInt(r.count, 10) || 0;',
    rompe: 'E3',
  },
  {
    id: 'E-COLAPSO',
    porque: 'una consulta que PubMed muestra rota se declara «no verificable»: un defecto conocido escondido detrás de un desconocido',
    fichero: 'scripts/exact-core.mjs',
    de: "if (inspection.anomalies.length > 0) return 'failed';",
    a: "if (inspection.anomalies.length > 0) return 'unsupported';",
    rompe: 'E2',
  },
  {
    id: 'E-REHASH',
    porque: 'el hash se calcula sobre el JSON re-serializado, que es lo que el código entendió y no lo que PubMed respondió',
    fichero: 'scripts/exact-core.mjs',
    de: 'raw_response_sha256: await sha256(raw),',
    a: 'raw_response_sha256: await sha256(JSON.stringify(esearchresult)),',
    rompe: 'E1',
  },
  {
    id: 'E-VENTANA',
    porque: 'la ventana sube a 10.000 por la documentación, cuando PubMed mismo declara 9.999 en su ERROR',
    fichero: 'scripts/exact-core.mjs',
    de: 'export const ESEARCH_WINDOW = 9999;',
    a: 'export const ESEARCH_WINDOW = 10000;',
    rompe: 'E4',
  },
  {
    id: 'R15-ESTADO',
    porque: 'un filtro empieza a usar medline[sb] como proxy de «indexado» y pierde las citas NotIndexed sin avisar',
    fichero: 'filters/clinical/mortality.txt',
    de: 'homicid*[tiab] OR murder*[tiab]',
    a: 'homicid*[tiab] OR murder*[tiab] OR (death[ti] AND medline[sb])',
    rompe: 'R15',
  },
  {
    id: 'C13-POLISEMIA',
    porque: 'failed se extiende a reading_depth por analogía, sin significado propio',
    fichero: 'neurosymbolic_router.json',
    de: '"reading_depth": [\n          "verified",',
    a: '"reading_depth": [\n          "failed",\n          "verified",',
    rompe: 'C13',
  },
  {
    id: 'C13-COBERTURA-SIN-SIGNIFICADO',
    porque: 'coverage conserva failed pero pierde su significado propio: vuelve a ser reutilización por analogía',
    fichero: 'neurosymbolic_router.json',
    de: '"coverage": "A coverage check found',
    a: '"coverage_note": "A coverage check found',
    rompe: 'C13',
  },
  {
    id: 'C14-COBERTURA-OPCIONAL',
    porque: 'un corpus definido vuelve a cerrarse sin mirar qué deja fuera, que es el fallo medido el 2026-10-14',
    fichero: 'neurosymbolic_router.json',
    de: '"coverage_check": "required"',
    a: '"coverage_check": "optional"',
    rompe: 'C14',
  },
  {
    id: 'C14-CORPUS-RECORTABLE',
    porque: 'un corpus definido vuelve a admitir filtros de metodología, revista o fecha para hacerlo legible',
    fichero: 'neurosymbolic_router.json',
    de: '"adaptation": "not_applicable: narrowing',
    a: '"adaptation": "allowed: narrowing',
    rompe: 'C14',
  },
  {
    id: 'C14-SIN-PERLAS',
    porque: 'la comprobación de cobertura pierde las perlas independientes y solo queda la sensibilidad',
    fichero: 'neurosymbolic_router.json',
    de: '"independent_pearls": "2 to 4',
    a: '"pearls_optional": "2 to 4',
    rompe: 'C14',
  },
  {
    id: 'Q8-SIN-ETIQUETAS',
    porque: 'el juicio deja de mirar las etiquetas de la consulta enviada, y una etiqueta inexistente, que PubMed calla, pasa por verificada',
    fichero: 'scripts/parse-filter.mjs',
    de: "const fieldTagsChecked = typeof sentQuery === 'string';",
    a: 'const fieldTagsChecked = true;',
    rompe: 'Q8',
  },
  {
    id: 'Q9-PAGINACION',
    porque: 'el recorte de página vuelve a tratarse como aviso sobre la consulta y una búsqueda íntegra se declara rota',
    fichero: 'scripts/parse-filter.mjs',
    de: 'const pagination = outputmessages.filter((m) => /^Restrictions achieved\\. start and count adjusted to [0-9]+, [0-9]+\\.?$/i.test(m));',
    a: 'const pagination = [];',
    rompe: 'Q9',
  },
  {
    id: 'Q10-TRADUCCION-BLANCA',
    porque: 'una traducción con espacios vuelve a acreditar integridad sin diagnóstico legible',
    fichero: 'scripts/parse-filter.mjs',
    de: 'r.querytranslation.trim().length > 0',
    a: 'r.querytranslation.length > 0',
    rompe: 'Q10',
  },
  {
    id: 'Q11-PREFIJO-PAGINACION',
    porque: 'el prefijo de paginación vuelve a esconder un diagnóstico semántico añadido',
    fichero: 'scripts/parse-filter.mjs',
    de: '/^Restrictions achieved\\. start and count adjusted to [0-9]+, [0-9]+\\.?$/i',
    a: '/^Restrictions achieved\\b/i',
    rompe: 'Q11',
  },
  {
    id: 'E7-CERO',
    porque: 'el ERROR ilegible de PubMed se convierte en un cero: el fallo exacto del conector que lo inspiró',
    fichero: 'scripts/esearch.mjs',
    de: 'const fatal = /',
    a: "return { transport: TRANSPORT, esearchresult: { count: '0', querytranslation: term }, raw };\n    const fatal = /",
    rompe: 'E7',
  },
  {
    id: 'R16-ERRATA',
    porque: 'una errata en una etiqueta de un filtro curado, [tiabb], que PubMed descarta sin avisar',
    fichero: 'filters/clinical/mortality.txt',
    de: 'murder*[tiab]',
    a: 'murder*[tiabb]',
    rompe: 'R16',
  },
  {
    id: 'Q8-ESPACIO',
    porque: 'una etiqueta con un espacio delante vuelve a tratarse como texto, y asthma [tiabb] pasa por verificada (el hallazgo F1 de Codex)',
    fichero: 'scripts/parse-filter.mjs',
    de: "const next = q[close + 1] ?? '';",
    a: "const next = q[close + 1] ?? ''; if (j !== i - 1) { i = close; continue; }",
    rompe: 'Q8',
  },
  {
    id: 'Q8-GRUPO',
    porque: 'una etiqueta sobre un grupo con operadores, que PubMed ignora, deja de vigilarse',
    fichero: 'scripts/parse-filter.mjs',
    de: "if (prev === ')' && groupHasOperator(q, j))",
    a: "if (false && groupHasOperator(q, j))",
    rompe: 'Q8',
  },
  {
    id: 'Q8-MODIFICADOR',
    porque: 'la proximidad en un campo que no la admite, que PubMed tira sin avisar, vuelve a pasar',
    fichero: 'scripts/parse-filter.mjs',
    de: "else if (modifier && modifier !== 'noexp' && !PROXIMITY_TAGS.has(field)) add(raw, 'modificador');",
    a: '',
    rompe: 'Q8',
  },
  {
    id: 'Q8-COMILLAS',
    porque: 'los corchetes dentro de una frase vuelven a leerse como etiqueta: "[18F]FDG"[tiab] sale roto',
    fichero: 'scripts/parse-filter.mjs',
    de: 'if (OPEN_QUOTES.has(c)) { inQuote = true; continue; }',
    a: 'if (false) { inQuote = true; continue; }',
    rompe: 'Q8',
  },
  {
    id: 'Q8-ASTERISCO',
    porque: 'un asterisco tipográfico deja de invalidar la consulta, y PubMed busca la raíz exacta en silencio',
    fichero: 'scripts/parse-filter.mjs',
    de: 'if (lookalikes.length > 0) {',
    a: 'if (false) {',
    rompe: 'Q8',
  },
  {
    id: 'R17-ASTERISCO',
    porque: 'un filtro curado gana un asterisco tipográfico sin declararlo, como horizon.txt',
    fichero: 'filters/clinical/mortality.txt',
    de: 'murder*[tiab]',
    a: 'murder∗[tiab]',
    rompe: 'R17',
  },
  {
    id: 'E8-PRIORIDAD',
    porque: 'la falta de diagnóstico vuelve a mirarse antes que la anomalía, y un ERROR sin traducción sale unsupported',
    fichero: 'scripts/exact-core.mjs',
    de: "if (inspection.anomalies.length > 0) return 'failed';",
    a: "if (!inspection.verifiable) return 'unsupported';\n  if (inspection.anomalies.length > 0) return 'failed';",
    rompe: 'E8',
  },
  {
    id: 'E9-PMIDHASH',
    porque: 'el hash de la lista de PMIDs es fijo y no el de lo recibido: sobrevivía a las dos suites (Codex)',
    fichero: 'scripts/exact-core.mjs',
    de: "pmid_list_sha256: await sha256(pmids.join('\\n')),",
    a: "pmid_list_sha256: await sha256(''),",
    rompe: 'E9',
  },
  {
    id: 'W-ORIGIN',
    porque: 'un origen de navegador no admitido vuelve a atenderse, con CORS abierto',
    fichero: 'mcp/worker.mjs',
    de: "if (origin !== null && !list(env.ALLOWED_ORIGINS).includes(origin)) {",
    a: 'if (false) {',
    rompe: 'W4',
  },
  {
    id: 'W-VERSION',
    porque: 'una MCP-Protocol-Version que no se soporta vuelve a aceptarse',
    fichero: 'mcp/worker.mjs',
    de: "if (version !== null && message?.method !== 'initialize' && !PROTOCOL_VERSIONS.includes(version)) {",
    a: 'if (false) {',
    rompe: 'W5',
  },
  {
    id: 'W-VERSION-SALUDO',
    porque: 'la cabecera vuelve a rechazar el saludo `initialize`, y un cliente con una versión posterior no puede negociar',
    fichero: 'mcp/worker.mjs',
    de: "message?.method !== 'initialize' && !PROTOCOL_VERSIONS",
    a: '!PROTOCOL_VERSIONS',
    rompe: 'W7',
  },
  {
    id: 'W-LOTE',
    porque: 'vuelven los lotes JSON-RPC, que la 2025-06-18 no admite y que multiplican las llamadas a NCBI',
    fichero: 'mcp/worker.mjs',
    de: 'if (Array.isArray(message)) {',
    a: 'if (false) {',
    rompe: 'W2',
  },
  {
    id: 'W-BYTES',
    porque: 'vuelve el código de antes: leer el cuerpo entero y luego contar caracteres, no bytes; 80.053 bytes de «é» pasaban por 40.053',
    fichero: 'mcp/worker.mjs',
    // Reproduce el defecto tal como era. La primera versión de esta mutación contaba caracteres dentro
    // del lector acotado y rompía el ensamblado del buffer: la suite moría por un RangeError, no por W6.
    de: 'const text = await readBounded(request, MAX_BODY_BYTES);\n    if (text === null) return',
    a: 'const text = await request.text();\n    if (text.length > MAX_BODY_BYTES) return',
    rompe: 'W6',
  },
  {
    id: 'W-CLAVE-DEBIL',
    porque: 'una clave de acceso corta, adivinable, vuelve a abrir el servicio',
    fichero: 'mcp/worker.mjs',
    de: 'keys.some((k) => k.length < MIN_ACCESS_KEY_LENGTH)',
    a: 'false',
    rompe: 'W3',
  },
  {
    id: 'M-COLA',
    porque: 'la cola vuelve a no tener fondo y una ráfaga acumula promesas en memoria',
    fichero: 'mcp/protocol.mjs',
    de: 'if (wait > maxQueueMs) return false;',
    a: '',
    rompe: 'M10',
  },
  {
    id: 'M-TIEMPO',
    porque: 'una petición colgada vuelve a esperar sin fin',
    fichero: 'scripts/exact-core.mjs',
    de: 'params, signal: AbortSignal.timeout(timeoutMs),',
    a: 'params,',
    rompe: 'M10',
  },
  {
    id: 'M-EMAIL',
    porque: 'el email de contacto se cuela en el recibo',
    fichero: 'scripts/exact-core.mjs',
    de: 'api_key_used: Boolean(apiKey), email_used: Boolean(email),',
    a: 'api_key_used: Boolean(apiKey), email_used: Boolean(email), email,',
    rompe: 'M9',
  },
  {
    id: 'Q8-NOT',
    porque: 'una etiqueta sobre un grupo con NOT deja de vigilarse: sobrevivía en la segunda ronda de Codex',
    fichero: 'scripts/parse-filter.mjs',
    de: 'return /\\b(AND|OR|NOT)\\b|\\|/.test(inside);',
    a: 'return /\\b(AND|OR)\\b|\\|/.test(inside);',
    rompe: 'Q8',
  },
  {
    id: 'Q8-PROXIMIDAD',
    porque: 'la proximidad sobre una frase con comodín, o sin comillas, vuelve a pasar por verificada',
    fichero: 'scripts/parse-filter.mjs',
    de: "else if (modifier && modifier !== 'noexp' && !proximityPhraseOk(q, j)) add(raw, 'proximidad');",
    a: '',
    rompe: 'Q8',
  },
  {
    id: 'Q8-ASTERISCO-FRASE',
    porque: 'las frases vuelven a vaciarse antes de buscar asteriscos tipográficos, y "randomized trial∗" pasa',
    fichero: 'scripts/parse-filter.mjs',
    de: 'for (const m of String(query).matchAll(',
    a: "for (const m of String(query).replace(/[\"“][^\"”]*[\"”]/g, '\"\"').matchAll(",
    rompe: 'Q8',
  },
  {
    id: 'W-CLAVE-31',
    porque: 'el mínimo de la clave de acceso baja de 32 a 8: sobrevivía en la segunda ronda de Codex',
    fichero: 'mcp/worker.mjs',
    de: 'export const MIN_ACCESS_KEY_LENGTH = 32;',
    a: 'export const MIN_ACCESS_KEY_LENGTH = 8;',
    rompe: 'W3',
  },
  {
    id: 'M4',
    porque: 'un término descartado deja de invalidar el recuento cuando la consulta devuelve resultados',
    fichero: 'scripts/parse-filter.mjs',
    // Para que esto pruebe algo hay que vaciar `dropped`, no tocar uno de sus dos efectos. Medido el
    // 2026-09-30: `usable` lo invalidan por separado `dropped.length === 0` Y el `problems` que
    // empuja el aviso, así que quitar uno solo deja la suite en verde sin que la comprobación sea
    // mala — es un mutante EQUIVALENTE. Es defensa en profundidad, y conviene que se note.
    // Primera lección de esta puerta: dice de qué dudar, no dicta el veredicto.
    de: '  const dropped = [\n',
    a: '  const dropped = [];\n  const droppedIgnorado = [\n',
    rompe: 'Q6',
  },
  {
    id: 'M5',
    porque: 'una exclusión se compone con AND y PubMed la traduce como inclusión: el fallo original',
    fichero: 'scripts/parse-filter.mjs',
    de: 'export function compose(',
    a: 'export function compose(base, filter, negation) { return `(${base}) AND (${filter})`; }\nexport function composeViejo(',
    rompe: 'N3',
  },
  {
    id: 'R18-DECLARACION-VIEJA',
    porque: 'el router vuelve a declarar un término caído que el filtro ya no contiene: lo que pasó del 01/10 al 16/10',
    fichero: 'neurosymbolic_router.json',
    de: 'matched nothing.",\n        "cases": {}',
    a: 'matched nothing.",\n        "cases": {"filters/methodology/clinical_rules_ap.txt": ["\\"AUDIT rule\\"[tiab]"]}',
    rompe: 'R18',
  },
  {
    id: 'R19-SEGURIDAD-PACIENTE',
    porque: 'la ruta de seguridad farmacológica vuelve a abrir con el filtro de errores médicos, por el nombre de su clave',
    fichero: 'neurosymbolic_router.json',
    de: '"first_passes": [\n        "clinical.drug_adverse_events"\n      ],',
    a: '"first_passes": [\n        "clinical.drug_adverse_events",\n        "scope.safety_specific"\n      ],',
    rompe: 'R19',
  },
  {
    id: 'R20-PARENTESIS-SIN-COMILLAS',
    porque: 'vuelve el defecto real de 30 listas: `Rheumatology (Oxford)[JO]` sin comillas, que PubMed parte en un AND sobre todos los campos sin avisar',
    fichero: 'journal_filters_data.js',
    de: '|\\"Rheumatology (Oxford)\\"[JO]|',
    a: '|Rheumatology (Oxford)[JO]|',
    rompe: 'R20',
  },
  // Las cinco alteraciones con las que Codex mostró, el 2026-10-16, que C13/C14 comprobaban existencia y
  // longitud, no garantías. La de reading_depth ya la cubre C13-POLISEMIA. Son comprobaciones
  // estructurales: rechazan vacío y relleno, no prueban significado.
  {
    id: 'C13-RELLENO',
    porque: 'el significado de failed para coverage se sustituye por 41 letras x y C13 seguía pasando',
    fichero: 'neurosymbolic_router.json',
    de: '"coverage": "A coverage check found relevant records outside',
    a: '"coverage": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx", "coverage_original": "A coverage check found relevant records outside',
    rompe: 'C13',
  },
  {
    id: 'C14-SIN-ESTADO',
    porque: 'se borra qué significa cada estado de cobertura y C14 seguía pasando',
    fichero: 'neurosymbolic_router.json',
    de: '"status": "Recorded in provenance.operational_status under the coverage dimension.',
    a: '"status_retirado": "Recorded in provenance.operational_status under the coverage dimension.',
    rompe: 'C14',
  },
  {
    id: 'C14-SOLO-CORPUS',
    porque: 'la cobertura deja de ser obligatoria para informes y decisiones y solo queda para corpus',
    fichero: 'neurosymbolic_router.json',
    de: '      "a report, review, decision or publication rests on the result set",\n',
    a: '',
    rompe: 'C14',
  },
  {
    id: 'C14-METODO-VACIO',
    porque: 'el método de sensibilidad menos principal queda como cadena vacía y C14 seguía pasando',
    fichero: 'neurosymbolic_router.json',
    de: '"sensitivity_minus_main": "Build a broader query',
    a: '"sensitivity_minus_main": "", "metodo_retirado": "Build a broader query',
    rompe: 'C14',
  },
  {
    id: 'C14-SIN-RETROCESO',
    porque: 'una pasada específica que pierde perlas elegibles ya no manda retroceder: el hueco medido en desprescripción',
    fichero: 'neurosymbolic_router.json',
    de: '"if_pearls_lost": [\n      "specific_to_sensitive",',
    a: '"if_pearls_lost": [',
    rompe: 'C14',
  },
  {
    id: 'K5-SIN-REGISTRO',
    porque: 'la ejecución deja de registrar por qué se eligieron y descartaron los filtros',
    fichero: 'neurosymbolic_router.json',
    de: '"execution_engine",\n      "selection_record"\n    ],',
    a: '"execution_engine"\n    ],',
    rompe: 'K5',
  },
  {
    id: 'MCP-REGISTRO-SIEMPRE-DECLARADO',
    porque: 'el recibo da por coherente cualquier registro: un filtro descartado que sí se envió, o uno inventado, pasarían',
    fichero: 'mcp/protocol.mjs',
    de: "return { status: problems.length ? 'inconsistent' : 'declared', problems, notes };",
    a: "return { status: 'declared', problems, notes };",
    rompe: 'M18',
  },
  {
    id: 'MCP-REGISTRO-HORA-DE-EJECUCION',
    porque: 'la hora del registro deja de ser la de llegada y pasa a ser la de PubMed: ya no distingue un registro previo de uno posterior',
    fichero: 'mcp/protocol.mjs',
    // Con la hora del registro y su huella: desde la 1.14.0 el rechazo de la lectura también lleva
    // `received_at: receivedAt,` y va antes en el fichero; sin la segunda línea, se mutaba ese otro.
    de: 'received_at: receivedAt,\n          sha256: await sha256(recordText),',
    a: 'received_at: structured.executed_at,\n          sha256: await sha256(recordText),',
    rompe: 'M18',
  },
  {
    id: 'MCP-VENTANA-SIN-PASADA',
    porque: 'una ventana de fecha por política del agente vuelve a pasar sin la pasada del núcleo sin ella: el caso P (6 de 11)',
    fichero: 'mcp/protocol.mjs',
    de: 'if (!dw.unrestricted_pass_id) {',
    a: 'if (false) {',
    rompe: 'M18',
  },
  {
    id: 'MCP-AUTORREFERENCIA',
    porque: 'la pasada «sin ventana» puede ser la misma pasada con ventana: el contraejemplo de Codex del 2026-10-18',
    fichero: 'mcp/protocol.mjs',
    de: '} else if (dw.unrestricted_pass_id === thisPass) {',
    a: '} else if (false) {',
    rompe: 'M20',
  },
  {
    id: 'MCP-VENTANA-DE-FILTRO-LIBRE',
    porque: 'declarar la ventana como «de filtro» vuelve a eximir de la pasada sin fecha aunque no haya filtro con fecha',
    fichero: 'mcp/protocol.mjs',
    de: 'if (hasDateLimit(outside)) {',
    a: 'if (false) {',
    rompe: 'M20',
  },
  {
    id: 'MCP-ENVIADO-INEXISTENTE',
    porque: 'una ruta de filters_used que no existe desaparece antes del contraste y el registro sale declarado',
    fichero: 'mcp/protocol.mjs',
    de: 'else problems.push(`«${p}» va en filters_used y no está en el catálogo`);',
    a: 'else void 0;',
    rompe: 'M20',
  },
  {
    id: 'MCP-REGISTRO-FORMA-LIBRE',
    porque: 'el registro deja de validarse: claves ajenas, papeles u orígenes inventados llegarían al recibo como declarados',
    fichero: 'mcp/protocol.mjs',
    de: ': record !== undefined ? shapeError(record, SELECTION_RECORD_SCHEMA) : null;',
    a: ': null;',
    rompe: 'M19',
  },
  {
    id: 'K7-VENTANA-LIBRE',
    porque: 'adaptation vuelve a recortar a cinco años sin comparar con el núcleo sin ventana',
    fichero: 'neurosymbolic_router.json',
    de: '"use_current_5y_window_if_appropriate_with_date_window_check",',
    a: '"use_current_5y_window_if_appropriate",',
    rompe: 'K7',
  },
  {
    id: 'K7-PMID-SIN-ORIGEN',
    porque: 'el registro deja de admitir «origen indeterminado» y de nombrar el conocimiento previo: obligaría a inventar una fuente o a ocultarla',
    fichero: 'neurosymbolic_router.json',
    de: '| model_prior_knowledge | undetermined, detail}]',
    a: ', detail}]',
    rompe: 'K7',
  },
  {
    id: 'MCP-FIDELIDAD-CIEGA',
    porque: 'filter_fidelity da por presente cualquier filtro declarado: un filtro reconstruido de memoria pasaría como literal',
    fichero: 'mcp/protocol.mjs',
    de: 'if (positions.length === 0) {',
    a: 'if (false) {',
    rompe: 'M15',
  },
  {
    id: 'MCP-EXCLUSION-CON-AND',
    porque: 'una exclusión compuesta con AND deja de marcarse: la inversión silenciosa vuelve a pasar como fiel',
    fichero: 'mcp/protocol.mjs',
    de: 'if (bad.length) {',
    a: 'if (false && bad.length) {',
    rompe: 'M15',
  },
  // Los tres vectores de la revisión de Codex del 2026-10-16 sobre la Fase 1.
  {
    id: 'MCP-RUTA-HEREDADA',
    porque: 'vuelve a resolverse cualquier propiedad del objeto: __proto__ daba filter_fidelity verified a un filtro inexistente',
    fichero: 'mcp/protocol.mjs',
    de: "  if (!candidate || !known.has(candidate) || !Object.hasOwn(bundle.filters, candidate)) return null;",
    a: '  if (bundle.filters[p]) return p;\n  if (!candidate || !known.has(candidate) || !Object.hasOwn(bundle.filters, candidate)) return null;',
    rompe: 'M16',
  },
  {
    id: 'MCP-EXCLUSION-PRIMERA',
    porque: 'solo se mira la primera aparición: una exclusión bien compuesta tapa otra mal compuesta más adelante',
    fichero: 'mcp/protocol.mjs',
    de: 'for (let at = sent.indexOf(canonical); at !== -1; at = sent.indexOf(canonical, at + 1)) positions.push(at);',
    a: '{ const at = sent.indexOf(canonical); if (at !== -1) positions.push(at); }',
    rompe: 'M17',
  },
  {
    id: 'MCP-EXCLUSION-UN-PARENTESIS',
    porque: 'se salta como mucho un paréntesis: AND ((NOT X)) vuelve a pasar como fiel',
    fichero: 'mcp/protocol.mjs',
    de: "while (i >= 0 && (sent[i] === ' ' || sent[i] === '(')) i--;",
    a: "while (i >= 0 && sent[i] === ' ') i--; if (sent[i] === '(') i--; while (i >= 0 && sent[i] === ' ') i--;",
    rompe: 'M17',
  },
  {
    id: 'K6-P-SIN-ESPANA',
    porque: 'el control positivo pierde la restricción que define su población y conserva 11/11: la retención sola no lo ve',
    fichero: 'scripts/eval/cases.json',
    de: '"purpose": "Spain defines the population: core",\n            "topic": "child_obesity_prevalence",\n            "and": [\n              "filters/scope/spanish.txt"\n            ],',
    a: '"purpose": "Spain defines the population: core",\n            "topic": "child_obesity_prevalence",\n            "and": [],',
    rompe: 'K6',
  },
  {
    id: 'K1-CATALOGO-VIEJO',
    porque: 'el catálogo publicado deja de coincidir con los ficheros: una superficie descubriría un filtro que no existe',
    fichero: 'filters/catalog.json',
    de: '"path": "filters/scope/spanish.txt"',
    a: '"path": "filters/scope/spanish_viejo.txt"',
    rompe: 'K1',
  },
  {
    id: 'K15-FECHA-DISTINTA',
    porque: 'la cabecera y los metadatos de un filtro modificado dan fechas distintas: no se sabe cuándo cambió',
    fichero: 'filters/methodology/gpc.txt',
    de: '# Fecha actualización: 01-10-2026',
    a: '# Fecha actualización: 01-05-2026',
    rompe: 'K15',
  },
  {
    id: 'K15-CAMBIO-CALLADO',
    porque: 'el generador acepta una consulta distinta con la misma versión: un filtro cambia sin decirlo',
    fichero: 'scripts/catalog.mjs',
    de: '    return !f.maintenance?.reason || f.maintenance.version === was.maintenance?.version;',
    a: '    return !f.maintenance?.reason;',
    rompe: 'K15',
  },
  {
    id: 'K2-SIN-PAPEL',
    porque: 'un filtro queda sin papel: se descubre, pero nadie dice cómo componerlo',
    fichero: 'neurosymbolic_router.json',
    de: '      "filters/scope/pediatrics.txt": "population_setting",\n',
    a: '',
    rompe: 'K2',
  },
  {
    id: 'K3-EXCLUSION-COMO-AMBITO',
    porque: 'un filtro que empieza por NOT pasa a declararse ámbito, y se compondría con AND: la inversión silenciosa',
    fichero: 'neurosymbolic_router.json',
    de: '"filters/scope/ocde.txt": "exclusion"',
    a: '"filters/scope/ocde.txt": "population_setting"',
    rompe: 'K3',
  },
  {
    id: 'K4-AMBITO-AND',
    porque: 'el ámbito vuelve a restringir el núcleo por defecto: el AND geográfico que perdía 24 de 26 ensayos',
    fichero: 'neurosymbolic_router.json',
    de: '"default_composition": "parallel_lane",\n        "how": "A parallel lane by default.',
    a: '"default_composition": "and",\n        "how": "A parallel lane by default.',
    rompe: 'K4',
  },
  {
    id: 'M6',
    porque: 'el parser vuelve a quedarse con una sola línea y trunca los filtros multilínea',
    fichero: 'scripts/parse-filter.mjs',
    de: '.join(\' \')',
    a: '.slice(0, 1).join(\' \')',
    rompe: 'P1',
  },
  // Orden y páginas (1.13.0): cada caso del criterio de hecho de la especificación 18- y de su adenda.
  {
    id: 'E-ORDEN-POR-DEFECTO',
    porque: 'se envía un orden por defecto en silencio: una llamada antigua cambiaría de lista sin pedirlo',
    fichero: 'scripts/exact-core.mjs',
    de: '...(sort ? { sort } : {}),',
    a: "sort: sort ?? 'relevance',",
    rompe: 'E10',
  },
  {
    id: 'E-ORDEN-LIBRE',
    porque: 'cualquier orden pasa al ejecutor: pub_date o una errata viajarían a NCBI',
    fichero: 'scripts/exact-core.mjs',
    de: 'if (sort !== undefined && !SORT_VALUES.includes(sort)) {',
    a: 'if (false) {',
    rompe: 'E10',
  },
  {
    id: 'E-RETSTART-LIBRE',
    porque: 'retstart deja de validarse: un offset negativo o fuera de la ventana llega a NCBI',
    fichero: 'scripts/exact-core.mjs',
    de: 'if (!Number.isSafeInteger(retstart) || retstart < 0 || retstart > ESEARCH_WINDOW - 1) {',
    a: 'if (false) {',
    rompe: 'E10',
  },
  {
    id: 'E-RETSTART-NO-VIAJA',
    porque: 'retstart se refleja en el recibo pero no viaja: todas las páginas serían la primera',
    fichero: 'scripts/exact-core.mjs',
    de: "...(retstart > 0 ? { retstart: String(retstart) } : {}), ",
    a: '',
    rompe: 'E10',
  },
  {
    id: 'E-SIN-ALIAS',
    porque: 'request.retmax desaparece del recibo: un consumidor de la 1.12 deja de encontrar lo que leía',
    fichero: 'scripts/exact-core.mjs',
    de: 'retstart, retmax, retmax_requested: retmax,',
    a: 'retstart, retmax_requested: retmax,',
    rompe: 'E10',
  },
  {
    id: 'E-SIN-ACOTAR',
    porque: 'una petición que cruza la ventana viaja sin acotar y se depende del recorte y del aviso de NCBI',
    fichero: 'scripts/exact-core.mjs',
    de: 'const retmaxSent = Math.min(retmax, ESEARCH_WINDOW - retstart);',
    a: 'const retmaxSent = retmax;',
    rompe: 'E11',
  },
  {
    id: 'E-ACOTA-LO-INVALIDO',
    porque: 'el acotado convierte en válido un retmax que no lo era: 10.000 desde 5.000 pasaría como 4.999',
    fichero: 'scripts/exact-core.mjs',
    de: 'if (!Number.isSafeInteger(retmax) || retmax < 0 || retmax > ESEARCH_WINDOW) {',
    a: 'if (!Number.isSafeInteger(retmax) || retmax < 0) {',
    rompe: 'E11',
  },
  {
    id: 'E-RECUENTO-COMO-PAGINA',
    porque: 'retmax 0 deja de ser un recuento y se presenta como página vacía: invita a un bucle',
    fichero: 'scripts/exact-core.mjs',
    de: "  if (retmaxRequested === 0) return stop('count_only');\n",
    a: '',
    rompe: 'E12',
  },
  {
    id: 'E-NO-VERIFICADO-CONTINUA',
    porque: 'una consulta rota ofrece página siguiente como si sus registros fueran el conjunto buscado',
    fichero: 'scripts/exact-core.mjs',
    de: "if (integrity !== 'verified' || count === null) return stop('not_verified');",
    a: "if (count === null) return stop('not_verified');",
    rompe: 'E12',
  },
  {
    id: 'E-PRIORIDAD-INVERTIDA',
    porque: 'un recuento de una consulta no verificable sale como count_only, es decir, como recuento válido',
    fichero: 'scripts/exact-core.mjs',
    de: "  if (integrity !== 'verified' || count === null) return stop('not_verified');\n  if (retmaxRequested === 0) return stop('count_only');",
    a: "  if (retmaxRequested === 0) return stop('count_only');\n  if (integrity !== 'verified' || count === null) return stop('not_verified');",
    rompe: 'E12',
  },
  {
    id: 'E-COMPLETO-EN-LA-ULTIMA',
    porque: 'records_complete pasa a verdadero en la última página de varias: una página se presentaría como el conjunto',
    fichero: 'scripts/exact-core.mjs',
    de: 'records_complete: retstart === 0 && count !== null && n === count,',
    a: 'records_complete: count !== null && retstart + n === count,',
    rompe: 'E13',
  },
  {
    id: 'E-VENTANA-CONTINUA',
    porque: 'al final de la ventana se ofrece un offset que ESearch no sirve: la siguiente llamada fallaría o daría un cero',
    fichero: 'scripts/exact-core.mjs',
    de: "  if (retstart + n > ESEARCH_WINDOW - 1) return stop('window_limit');\n",
    a: '',
    rompe: 'E14',
  },
  {
    id: 'E-VACIA-COMO-FIN',
    porque: 'una página vacía con registros por delante se trata como fin: se perdería el resto en silencio',
    fichero: 'scripts/exact-core.mjs',
    de: "  if (n === 0 && count > retstart) return stop('empty_page');\n",
    a: '',
    rompe: 'E15',
  },
  {
    id: 'E-PAGINA-1001-1000',
    porque: 'una lista vacía declara un tramo imposible (first > last) en vez de page null',
    fichero: 'scripts/exact-core.mjs',
    de: 'page: n > 0 ? { first: retstart + 1, last: retstart + n } : null,',
    a: 'page: { first: retstart + 1, last: retstart + n },',
    rompe: 'E15',
  },
  {
    id: 'E-SIN-AVANCE',
    porque: 'la continuación repite el offset de la página: un bucle que pide siempre la misma página',
    fichero: 'scripts/exact-core.mjs',
    de: 'return { next_retstart: retstart + n, next_retstart_reason: null };',
    a: 'return { next_retstart: retstart, next_retstart_reason: null };',
    rompe: 'E16',
  },
  {
    id: 'E-MOTIVO-INVENTADO',
    porque: 'la continuación normal lleva un motivo inventado en vez de null',
    fichero: 'scripts/exact-core.mjs',
    de: 'return { next_retstart: retstart + n, next_retstart_reason: null };',
    a: "return { next_retstart: retstart + n, next_retstart_reason: 'more' };",
    rompe: 'E16',
  },
  // Tres mutaciones aisladas, una por comparador (Codex, 2026-10-20): quitar los tres a la vez no probaba
  // que cada uno estuviera vigilado.
  {
    id: 'E-AJUSTE-SIN-POSICION',
    porque: 'NCBI dice haber servido otra posición con el tamaño pedido y se continúa desde la posición inferida',
    fichero: 'scripts/exact-core.mjs',
    de: '.some(([, s, c]) => Number(s) !== retstart || Number(c) !== retmaxSent);',
    a: '.some(([, s, c]) => Number(c) !== retmaxSent);',
    rompe: 'E17',
  },
  {
    id: 'E-AJUSTE-SIN-TAMANO',
    porque: 'NCBI dice haber servido otro tamaño en la posición pedida y se continúa como si no',
    fichero: 'scripts/exact-core.mjs',
    de: '.some(([, s, c]) => Number(s) !== retstart || Number(c) !== retmaxSent);',
    a: '.some(([, s]) => Number(s) !== retstart);',
    rompe: 'E17',
  },
  {
    id: 'E-LISTA-LARGA',
    porque: 'llegan más PMID de los pedidos y se continúa desde una posición que ya no corresponde',
    fichero: 'scripts/exact-core.mjs',
    de: "if (pageAdjusted(notices, retstart, retmaxSent) || n > retmaxSent) return stop('page_adjusted');",
    a: "if (pageAdjusted(notices, retstart, retmaxSent)) return stop('page_adjusted');",
    rompe: 'E17',
  },
  {
    id: 'U-AJUSTE-IGNORADO',
    porque: 'la unión acepta una página que NCBI sirvió en otra posición: borra la separación entre integridad de consulta y validez de página (R1)',
    fichero: 'scripts/page-union.mjs',
    de: 'if (pageAdjusted(p.pagination_notices, start, p.request?.retmax_sent)) {',
    a: 'if (false) {',
    rompe: 'U3',
  },
  {
    id: 'U-PLAN-OPCIONAL',
    porque: 'dos registros sin plan con la misma pasada se toman por un mismo recorrido (R2)',
    fichero: 'scripts/page-union.mjs',
    de: 'return rec?.plan_ref && rec?.pass?.pass_id ? JSON.stringify([rec.plan_ref, rec.pass.pass_id]) : null;',
    a: 'return rec?.pass?.pass_id ? JSON.stringify([rec.plan_ref, rec.pass.pass_id]) : null;',
    rompe: 'U1',
  },
  {
    id: 'U-CONCATENA',
    porque: 'el par se concatena con un separador: («a#b», «c») y («a», «b#c») colisionan (R2)',
    fichero: 'scripts/page-union.mjs',
    de: 'JSON.stringify([rec.plan_ref, rec.pass.pass_id])',
    a: '`${rec.plan_ref}#${rec.pass.pass_id}`',
    rompe: 'U1',
  },
  {
    id: 'MCP-RETSTART-NULO',
    porque: 'retstart: null pasa como 0 por la interfaz del MCP, aunque el esquema y el ejecutor solo admiten enteros',
    fichero: 'mcp/protocol.mjs',
    de: "const retstart = Object.hasOwn(args, 'retstart') ? args.retstart : 0;",
    a: 'const retstart = args.retstart ?? 0;',
    rompe: 'M21',
  },
  {
    id: 'U-SIN-CONTINUIDAD',
    porque: 'la unión deja de comprobar que cada página empieza donde acabó la anterior: un hueco pasaría',
    fichero: 'scripts/page-union.mjs',
    de: 'if (start !== expected) problems.push(',
    a: 'if (false) problems.push(',
    rompe: 'U1',
  },
  {
    id: 'U-PAGINA-CORTA',
    porque: 'una página corta antes del final se acepta por llamarse última: la omisión intermedia pasaría',
    fichero: 'scripts/page-union.mjs',
    de: 'if (n !== full) problems.push(',
    a: 'if (false) problems.push(',
    rompe: 'U1',
  },
  {
    id: 'U-SIN-RECORRIDO',
    porque: 'páginas sin recorrido declarado se funden porque sus parámetros coinciden',
    fichero: 'scripts/page-union.mjs',
    de: 'if (refs.has(null)) problems.push(',
    a: 'if (false) problems.push(',
    rompe: 'U1',
  },
  {
    id: 'U-COMPLETA',
    porque: 'la unión se llama completa: se atribuye a llamadas independientes la garantía de una instantánea',
    fichero: 'scripts/page-union.mjs',
    de: "status: ok ? OPERATIONAL : 'incomplete',",
    a: "status: ok ? 'complete' : 'incomplete',",
    rompe: 'U2',
  },
  {
    id: 'MCP-ORDEN-NO-PASA',
    porque: 'el MCP acepta sort y no lo entrega al ejecutor: el recibo diría orden por defecto con relevance pedido',
    fichero: 'mcp/protocol.mjs',
    de: '...(sort !== undefined ? { sort } : {}), ',
    a: '',
    rompe: 'M21',
  },
  {
    id: 'MCP-PAGINA-SIN-VALIDAR',
    porque: 'el MCP deja la validación de retstart y sort solo al ejecutor, fuera de su propia interfaz',
    fichero: 'mcp/protocol.mjs',
    de: ': pageInvalid ? pageInvalid',
    a: ': false ? pageInvalid',
    rompe: 'M21',
  },
  {
    id: 'MCP-FOCALIZADA-SIN-MOTIVO',
    porque: 'focused_selection pasa sin decir qué se leerá ni por qué: vuelve la muestra ordenada sin motivo',
    fichero: 'mcp/protocol.mjs',
    de: "else if (readingPath === 'focused_selection' && record.pass.selection_reason === undefined) {",
    a: 'else if (false) {',
    rompe: 'M22',
  },
  {
    id: 'MCP-NOTA-COMO-PROBLEMA',
    porque: 'un registro de la 1.12 sin reading_path pasa a inconsistent: la compatibilidad se rompe',
    fichero: 'mcp/protocol.mjs',
    de: "if (readingPath === undefined) notes.push('reading_path no declarado');",
    a: "if (readingPath === undefined) problems.push('reading_path no declarado');",
    rompe: 'M22',
  },
  {
    id: 'K8-SIN-SELECCION-FOCALIZADA',
    porque: 'desaparece la definición de focused_selection: el registro tendría un valor que el contrato no explica',
    fichero: 'neurosymbolic_router.json',
    de: '"focused_selection": "States which records will be read',
    a: '"focused_selection_retirada": "States which records will be read',
    rompe: 'K8',
  },
  {
    id: 'K8-CINCO-CONTROLES',
    porque: 'se cae un control de deriva: el de los duplicados y la unión igual al recuento',
    fichero: 'neurosymbolic_router.json',
    de: ',\n        "no PMID repeated across pages, and the union equal to result_count when the set fits in the window"',
    a: '',
    rompe: 'K8',
  },
  {
    id: 'K9-UNA-SOLA-CABEZA',
    porque: 'vuelve a bastar la cabeza de un orden: la revisión de 2026 quedaba 17.ª por relevancia con 15 leídos',
    fichero: 'neurosymbolic_router.json',
    de: 'read the head of the same query in both orders,',
    a: 'read the head of the same query,',
    rompe: 'K9',
  },
  {
    id: 'K9-GUIAS-CON-INTERVENCION',
    porque: 'la pasada de guías vuelve a exigir la intervención: la guía que no nombra el fármaco queda fuera',
    fichero: 'neurosymbolic_router.json',
    de: 'is searched at the level of the condition, without the intervention:',
    a: 'is searched with the core:',
    rompe: 'K9',
  },
  {
    id: 'K9-APLAZADA-COMO-HECHA',
    porque: 'una vía declarada fuera de PubMed vuelve a contar como hecha aunque su resultado no llegue',
    fichero: 'neurosymbolic_router.json',
    de: 'counts as not run until its result reaches the answer with its source.',
    a: 'counts as covered.',
    rompe: 'K9',
  },
  {
    id: 'K9-SIN-RECENCIA',
    porque: 'la recencia vuelve a ser una condición para seguir buscando que nada comprueba',
    fichero: 'neurosymbolic_router.json',
    de: '"recency_before_closing":',
    a: '"recency_before_closing_retirada":',
    rompe: 'K9',
  },
  // Lectura con recibo y dossier-check (1.14.0, especificación 29- y adenda de Codex del 24/10). Una por
  // control de §5: cada forma de dar por leído lo que no se leyó, o por medido lo que no se midió.
  {
    id: 'C12-EFETCH-FUERA',
    porque: 'un script vuelve a hablar con EFetch por su cuenta, fuera del único módulo que lo hace',
    fichero: 'scripts/fetch-core.mjs',
    de: "import { efetch, EFETCH_URL, EFETCH_TRANSPORT, FetchTransportError } from './efetch.mjs';",
    // La URL va partida aquí por lo mismo que en T1-FUERA: entera, C12 cazaría esta tabla.
    a: "import { efetch, EFETCH_URL, EFETCH_TRANSPORT, FetchTransportError } from './efetch.mjs';\n"
      + "export const efetchPropio = (ids) => fetch('https://eutils" + ".ncbi.nlm.nih.gov/entrez/eutils/efetch" + ".fcgi?id=' + ids);",
    rompe: 'C12',
  },
  {
    id: 'F1-CERO-IZQUIERDA',
    porque: 'un PMID con cero a la izquierda pasa: se pediría a NCBI un identificador corregido en silencio',
    fichero: 'scripts/fetch-core.mjs',
    de: 'export const PMID_PATTERN = /^[1-9][0-9]{0,8}$/;',
    a: 'export const PMID_PATTERN = /^[0-9]{1,9}$/;',
    rompe: 'F1',
  },
  {
    id: 'F2-GET',
    porque: 'la lectura viaja por GET con la lista en la URL, como el fallo que la 1.8.0 cerró para la búsqueda',
    fichero: 'scripts/efetch.mjs',
    de: 'response = await fetcher(EFETCH_URL, { method: EFETCH_TRANSPORT, body, ...(signal ? { signal } : {}) });',
    a: "response = await fetcher(`${EFETCH_URL}?${body}`, { method: 'GET' });",
    rompe: 'F2',
  },
  {
    id: 'F2-LISTA-RECORTADA',
    porque: 'se envía a NCBI otra lista que la pedida',
    fichero: 'scripts/efetch.mjs',
    de: "id: pmids.join(',')",
    a: "id: pmids.slice(0, 1).join(',')",
    rompe: 'F2',
  },
  {
    id: 'F2-CLAVE-EN-RECIBO',
    porque: 'la clave de NCBI acaba escrita en el recibo de lectura',
    fichero: 'scripts/fetch-core.mjs',
    de: 'api_key_used: Boolean(o.apiKey)',
    a: 'api_key_used: o.apiKey || false',
    rompe: 'F2',
  },
  {
    id: 'F3-POR-POSICION',
    porque: 'los registros se asocian por posición: si NCBI los reordena, cada PMID recibe el abstract de otro',
    fichero: 'scripts/fetch-core.mjs',
    de: '    else found.set(pmid, { el: c, supported });',
    a: '    else found.set(pmids[found.size], { el: c, supported });',
    rompe: 'F3',
  },
  {
    id: 'F3-ERROR-COMO-AUSENCIA',
    porque: 'un fallo de transporte se presenta como «no encontrado»: el disfraz que el contrato prohíbe',
    fichero: 'scripts/fetch-core.mjs',
    de: '    results: pmids.map((p) => errorRecord(p, code)),',
    a: '    results: pmids.map((p) => notFound(p)),',
    rompe: 'F3',
  },
  {
    id: 'F3-INCIERTO-COMO-AUSENCIA',
    porque: 'con un elemento desconocido sin PMID en la respuesta, un PMID que falta se da por no encontrado',
    fichero: 'scripts/fetch-core.mjs',
    de: '      results.set(pmid, unknownUnattributed.length',
    a: '      results.set(pmid, false',
    rompe: 'F3',
  },
  {
    id: 'F3-ESTADO-HTTP',
    porque: 'un 429 se lee como cuerpo y acaba en «XML inválido» en vez de en el fallo HTTP que es',
    fichero: 'scripts/efetch.mjs',
    de: '  if (response.status !== 200) {',
    a: '  if (response.status >= 500) {',
    rompe: 'F3',
  },
  {
    id: 'F4-UTF8-TOLERANTE',
    porque: 'un cuerpo con bytes UTF-8 inválidos se decodifica con sustituciones en vez de fallar',
    fichero: 'scripts/fetch-core.mjs',
    de: "text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);",
    a: "text = new TextDecoder('utf-8').decode(bytes);",
    rompe: 'F4',
  },
  {
    id: 'F4-SUPERINDICE',
    porque: 'un superíndice se aplana: m^(2) pasa a m2 y 1,73 m2 deja de ser una superficie',
    fichero: 'scripts/fetch-core.mjs',
    de: "    else if (c.name === 'sup') out += `^(${markupText(c, reason)})`;",
    a: "    else if (c.name === 'sup') out += markupText(c, reason);",
    rompe: 'F4',
  },
  {
    id: 'F4-SIN-OTHERABSTRACT',
    porque: 'los OtherAbstract (traducciones, resúmenes llanos) se descartan en silencio',
    fichero: 'scripts/fetch-core.mjs',
    de: "...childrenNamed(holder, 'OtherAbstract').map(",
    a: '...[].map(',
    rompe: 'F4',
  },
  {
    id: 'F4-FORMULA-SILENCIADA',
    porque: 'una fórmula MathML se convierte en su texto suelto y el abstract se da por completo',
    fichero: 'scripts/fetch-core.mjs',
    de: '    else throw new RecordError(reason, `<${c.name}> dentro de <${el.name}> no se puede representar sin pérdida`);',
    a: '    else out += markupText(c, reason);',
    rompe: 'F4',
  },
  {
    id: 'F4-ESPACIOS-COMO-ABSTRACT',
    porque: 'un abstract de solo espacios cuenta como abstract obtenido',
    fichero: 'scripts/abstract-canonical.mjs',
    de: 'blocks.some((b) => b.sections.some((s) => /\\S/.test(s.text)))',
    a: 'blocks.some((b) => b.sections.some((s) => s.text.length > 0))',
    rompe: 'F4',
  },
  {
    id: 'F4-ENTIDAD-SILENCIADA',
    porque: 'una entidad no definida se borra en vez de fallar: texto perdido sin aviso',
    fichero: 'scripts/xml-lite.mjs',
    de: '      throw fail(at + amp)`entidad no definida «&${ref};»: no se cargan DTD ni entidades externas`;',
    a: "      out += '';",
    rompe: 'F4',
  },
  {
    id: 'F4-SUBCONJUNTO-INTERNO',
    porque: 'el DOCTYPE con subconjunto interno se salta en vez de rechazarse: podría declarar entidades',
    fichero: 'scripts/xml-lite.mjs',
    de: "    if (s[i] === '[') throw new XmlError('DOCTYPE con subconjunto interno: podría declarar entidades y no se admite', i);",
    a: "    if (s[i] === '[') { until(']', 'subconjunto'); space(); }",
    rompe: 'F4',
  },
  {
    id: 'F9-CIERRE-CRUZADO',
    porque: 'el analizador acepta etiquetas cruzadas: un árbol que el documento no describe',
    fichero: 'scripts/xml-lite.mjs',
    de: '      if (!top || top.name !== closing) throw',
    a: '      if (!top) throw',
    rompe: 'F9',
  },
  {
    id: 'F6-SIN-REGISTRO-GRANDE',
    porque: 'un registro que no cabe ni solo va a pendientes: se pediría otra vez, para siempre',
    fichero: 'scripts/fetch-core.mjs',
    de: '    if (alone > max) {',
    a: '    if (false) {',
    rompe: 'F6',
  },
  {
    id: 'F6-SIN-ORDEN-DE-ENTRADA',
    porque: 'se entrega todo y se quita del final: el pendiente deja de ser el que no cabía en su sitio',
    fichero: 'scripts/fetch-core.mjs',
    de: '    if (jsonBytes(build(new Set([...pending, ...content.slice(k + 1)]))) > max) {',
    a: '    if (false) {',
    rompe: 'F6',
  },
  {
    id: 'F6-CARACTERES-POR-BYTES',
    porque: 'el presupuesto cuenta caracteres y no bytes UTF-8: un texto multibyte lo desborda',
    fichero: 'scripts/fetch-core.mjs',
    de: 'const jsonBytes = (obj) => utf8Length(JSON.stringify(obj));',
    a: 'const jsonBytes = (obj) => JSON.stringify(obj).length;',
    rompe: 'F6',
  },
  {
    id: 'F6-PARCIAL-COMO-COMPLETA',
    porque: 'una entrega con pendientes o errores se declara complete',
    fichero: 'scripts/fetch-core.mjs',
    de: ": pending.length || results.some((r) => r.record_status === 'error') ? 'partial' : 'complete';",
    a: ": 'complete';",
    rompe: 'F6',
  },
  {
    id: 'F7-SIN-LIMITE-DE-CUERPO',
    porque: 'el cuerpo se lee entero aunque pase el límite: se mediría después, no durante la lectura',
    fichero: 'scripts/efetch.mjs',
    de: '      if (total > maxBytes) {',
    a: '      if (false) {',
    rompe: 'F7',
  },
  {
    id: 'F8-SIN-RUN',
    porque: 'el recibo de lectura deja de llevar el run del servidor',
    fichero: 'scripts/fetch-core.mjs',
    de: '    run: env.run,',
    a: '    run: null,',
    rompe: 'F8',
  },
  {
    id: 'MCP-LECTURA-COLA-PROPIA',
    porque: 'la lectura tiene su propia cola: búsqueda y lectura doblarían el ritmo real a NCBI',
    fichero: 'mcp/protocol.mjs',
    de: '    if (!(await throttle())) {\n      const busy',
    a: '    if (!(await makeThrottle(350, maxQueueMs)())) {\n      const busy',
    rompe: 'M26',
  },
  {
    id: 'MCP-LECTURA-CLAVES-LIBRES',
    porque: 'la herramienta de lectura admite claves ajenas, como un parámetro de continuación',
    fichero: 'mcp/protocol.mjs',
    de: '.filter((k) => !Object.hasOwn(FETCH_TOOL.inputSchema.properties, k));',
    a: '.filter(() => false);',
    rompe: 'M24',
  },
  {
    id: 'MCP-LECTURA-TEXTO-DISTINTO',
    porque: 'el texto del recibo de lectura deja de ser el JSON compacto que mide el presupuesto',
    fichero: 'mcp/protocol.mjs',
    de: "const compactResult = (structured, isError) => ({ content: [{ type: 'text', text: JSON.stringify(structured) }],",
    a: "const compactResult = (structured, isError) => ({ content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }],",
    rompe: 'M25',
  },
  {
    id: 'W9-SELLO-SIN-LECTURA',
    porque: 'el sello del despliegue deja fuera los ficheros de la lectura: su código no quedaría identificado',
    fichero: 'mcp/stamp.mjs',
    // Desde la 1.15.0 la lista sigue con los ficheros del cribado: se quitan solo los de la lectura.
    de: "'scripts/xml-lite.mjs', 'scripts/abstract-canonical.mjs', 'scripts/summary-core.mjs'",
    a: "'scripts/summary-core.mjs'",
    rompe: 'W9',
  },
  {
    id: 'X2-SIN-HUELLA-DE-ABSTRACT',
    porque: 'el comprobador no recalcula la huella del abstract: una huella declarada basta',
    fichero: 'scripts/dossier-check.mjs',
    de: '      if (await sha256(x.abstract_canonical) !== x.abstract_sha256) problems.push',
    a: '      if (false) problems.push',
    rompe: 'X2',
  },
  {
    id: 'X2-SIN-LONGITUD',
    porque: 'el comprobador no recalcula la longitud UTF-8 del abstract',
    fichero: 'scripts/dossier-check.mjs',
    de: '      if (utf8Length(x.abstract_canonical) !== x.abstract_bytes) problems.push',
    a: '      if (false) problems.push',
    rompe: 'X2',
  },
  {
    id: 'X2-SIN-FORMA-CANONICA',
    porque: 'una cadena no canónica con su huella recalculada pasa por abstract íntegro',
    fichero: 'scripts/abstract-canonical.mjs',
    de: '  if (problems.length === 0 && JSON.stringify(blocks) !== canonical) {',
    a: '  if (false) {',
    rompe: 'X2',
  },
  {
    id: 'X4-CIERRE-POR-ETIQUETA',
    porque: 'el perfil bench da por cerrada la captura sin evidencia: la etiqueta aprueba',
    fichero: 'scripts/dossier-check.mjs',
    de: "  let inventory = 'unknown';",
    a: "  let inventory = manifest.profile === 'bench' ? 'closed' : 'unknown';",
    rompe: 'X4',
  },
  {
    id: 'X4-OMISION-TOLERADA',
    porque: 'una llamada registrada por la captura y ausente del inventario no impide el cierre',
    fichero: 'scripts/dossier-check.mjs',
    de: '        } else if (missingInLog.length || missingInInventory.length) {',
    a: '        } else if (missingInLog.length) {',
    rompe: 'X4',
  },
  {
    id: 'X4-COPIA-CUENTA-DOS',
    porque: 'dos copias del mismo intento cuentan como dos intentos',
    fichero: 'scripts/dossier-check.mjs',
    de: '    if (prior) {',
    a: '    if (false) {',
    rompe: 'X4',
  },
  {
    id: 'X5-SIN-HUELLA-DE-ARCHIVO',
    porque: 'un archivo con otra huella que la declarada se usa igual',
    fichero: 'scripts/dossier-check.mjs',
    de: "    const status = bytes === null ? 'missing' : actual !== ref.sha256 ? 'hash_mismatch' : 'ok';",
    a: "    const status = bytes === null ? 'missing' : 'ok';",
    rompe: 'X5',
  },
  {
    id: 'X5-SIN-HUELLA-DE-LISTA',
    porque: 'una lista de PMID retocada pasa si el archivo se volvió a sellar',
    fichero: 'scripts/dossier-check.mjs',
    de: "  if (await sha256(r.pmids.join('\\n')) !== r.pmid_list_sha256) d.push(",
    a: '  if (false) d.push(',
    rompe: 'X5',
  },
  {
    id: 'X5-D1-ELIGE',
    porque: 'con recuentos distintos entre páginas, D1 elige uno en vez de declarar conflicto',
    fichero: 'scripts/dossier-check.mjs',
    de: "        status: conflicts.length || distinct.length > 1 ? 'conflict'",
    a: "        status: conflicts.length ? 'conflict'",
    rompe: 'X5',
  },
  {
    id: 'X5-FALLIDA-CUENTA',
    porque: 'una lista con integridad fallida entra en los PMID devueltos válidos',
    fichero: 'scripts/dossier-check.mjs',
    de: "    if (p.status.query_integrity !== 'verified') {",
    a: '    if (false) {',
    rompe: 'X5',
  },
  {
    id: 'X5-UNION-SIN-DEFECTO',
    porque: 'una recuperación declarada completa que no pasa la unión no es un defecto',
    fichero: 'scripts/dossier-check.mjs',
    de: '      if (union.status !== OPERATIONAL) defect(',
    a: '      if (false) defect(',
    rompe: 'X5',
  },
  {
    id: 'X6-LECTURA-SIN-RESOLVER',
    porque: 'un pendiente o un error de lectura que nunca se resolvió no impide el veredicto',
    fichero: 'scripts/dossier-check.mjs',
    de: "  if (unresolved.length) defect('reading_incomplete'",
    a: "  if (false) defect('reading_incomplete'",
    rompe: 'X6',
  },
  {
    id: 'X6-SIN-PARTICION',
    porque: 'un PMID pedido puede desaparecer del recibo sin ser resultado ni pendiente',
    fichero: 'scripts/dossier-check.mjs',
    de: 'if (all.length !== pmids.length || new Set(all).size !== all.length || !all.every((p) => pmids.includes(p))',
    a: 'if (false',
    rompe: 'X6',
  },
  {
    id: 'X7-ORDEN-SIN-COTA',
    porque: 'sin cota de reloj justificada se infiere orden igualmente',
    fichero: 'scripts/dossier-check.mjs',
    de: '  if (clock.bound === null || [a.start, a.end, b.start, b.end].some((t) => !Number.isFinite(t))) return',
    a: '  if ([a.start, a.end, b.start, b.end].some((t) => !Number.isFinite(t))) return',
    rompe: 'X7',
  },
  {
    id: 'X7-SIN-TOLERANCIA',
    porque: 'una separación menor que la cota de desfase se toma como orden',
    fichero: 'scripts/dossier-check.mjs',
    de: "  if (a.end + clock.bound < b.start) return 'before';",
    a: "  if (a.end < b.start) return 'before';",
    rompe: 'X7',
  },
  {
    id: 'X7-POSTERIOR-SUBSANA',
    porque: 'una declaración hecha después de la primera lectura cuenta como previa',
    fichero: 'scripts/dossier-check.mjs',
    de: "        return each.every((x) => x === 'before') ? 'before'",
    a: "        return each.some((x) => x === 'before') ? 'before'",
    rompe: 'X7',
  },
  {
    id: 'X8-MENCION-COMO-USO',
    porque: 'sin citas ni registro de uso, D4 se da por medido con las menciones',
    fichero: 'scripts/dossier-check.mjs',
    de: '  const d4Measured = responseText !== null && useSources.length > 0 && !(accredited.length === 0 && unverifiedUses.length > 0);',
    a: '  const d4Measured = responseText !== null;',
    rompe: 'X8',
  },
  {
    id: 'X8-SIN-ANCLA',
    porque: 'un uso declarado cuenta aunque su fragmento no esté en la respuesta',
    fichero: 'scripts/dossier-check.mjs',
    de: '    const anchored = hasOffsets ? responseText.slice(u.start, u.end) === u.fragment : responseText.includes(u.fragment);',
    a: '    const anchored = true;',
    rompe: 'X8',
  },
  {
    id: 'X8-IDENTIDAD-SUPUESTA',
    porque: 'PMID y DOI se funden sin correspondencia explícita: D4 cuenta menos documentos de los que hay',
    fichero: 'scripts/dossier-check.mjs',
    de: '    const root = find(sourceKey(u.source));',
    a: "    const root = u.source.type === 'url' ? sourceKey(u.source) : 'pubmed';",
    rompe: 'X8',
  },
  {
    id: 'X1-CONOCIDOS-COMO-DEVUELTOS',
    porque: 'los known_pmids entran en los PMID devueltos: amplían la cobertura de la consulta',
    fichero: 'scripts/dossier-check.mjs',
    de: '  const S = sortPmids(validLists.flatMap((l) => l.receipt.pmids));',
    a: '  const S = sortPmids([...validLists.flatMap((l) => l.receipt.pmids), ...declarations.map((d) => d.pmid)]);',
    rompe: 'X1',
  },
  {
    id: 'X9-REFERENCIA-VACIA-AL-CIEN',
    porque: 'con la referencia vacía, la retención sale 100 % en vez de null',
    fichero: 'scripts/dossier-check.mjs',
    de: 'ratio: R.length ? hits.length / R.length : null,',
    a: 'ratio: R.length ? hits.length / R.length : 1,',
    rompe: 'X9',
  },
  // Revisión de Codex del código 1.14 (25/10, R1-R9): una por control nuevo, sobre el caso en que solo
  // ese control falla.
  {
    id: 'X11-SIN-FORMA',
    porque: 'los recibos se usan sin validar su forma: sin procedencia aprueban y un resultado null tumba el comprobador',
    fichero: 'scripts/dossier-check.mjs',
    de: "const shape = entry.kind === 'search' ? searchShapeErrors(payload) : entry.kind === 'fetch' ? fetchShapeErrors(payload)\n      : entry.kind === 'summary' ? summaryShapeErrors(payload)\n        : entry.kind === 'fetch_rejected' || entry.kind === 'summary_rejected' ? rejectionShapeErrors(payload) : [];",
    a: 'const shape = [];',
    rompe: 'X11',
  },
  {
    id: 'X11-SIN-CONTINUACION',
    porque: 'una continuación que el ejecutor no daría para esa página pasa sin recalcularla',
    fichero: 'scripts/dossier-check.mjs',
    de: '  if (next.next_retstart !== r.next_retstart || next.next_retstart_reason !== r.next_retstart_reason) {',
    a: '  if (false) {',
    rompe: 'X11',
  },
  {
    id: 'X11-SIN-COMPLETITUD',
    porque: 'records_complete no se contrasta con recuento y lista',
    fichero: 'scripts/dossier-check.mjs',
    de: '  if (r.records_complete !== (start === 0 && count !== null && n === count)) d.push(',
    a: '  if (false) d.push(',
    rompe: 'X11',
  },
  {
    id: 'X12-IDENTIDAD-NO-FILTRA',
    porque: 'un abstract íntegro con otro returned_pmid sigue sumando D3',
    fichero: 'scripts/dossier-check.mjs',
    de: "      if (['with_abstract', 'without_abstract', 'not_found'].includes(outcome) && !attributable.has(pmid)) outcome = 'not_attributable';",
    a: '',
    rompe: 'X12',
  },
  {
    id: 'X12-RECIBO-FALLIDO-ACREDITA',
    porque: 'un recibo con identidad o entrega fallidas acredita sus registros',
    fichero: 'scripts/dossier-check.mjs',
    de: "  const receiptTrusted = d.length === 0 && identity !== 'failed' && delivery !== 'failed';",
    a: '  const receiptTrusted = true;',
    rompe: 'X12',
  },
  {
    id: 'X13-SIN-RESPUESTA-OLVIDADA',
    porque: 'una lectura sin respuesta con su petición conservada desaparece de lo que hay que resolver',
    fichero: 'scripts/dossier-check.mjs',
    de: '        if (a.request) unanswered.push(',
    a: '        if (false) unanswered.push(',
    rompe: 'X13',
  },
  {
    id: 'X13-SIN-PETICION-TOLERADA',
    porque: 'una lectura sin respuesta ni petición no impide aprobar',
    fichero: 'scripts/dossier-check.mjs',
    de: "        else uncertain('reading_without_response'",
    a: "        else if (false) uncertain('reading_without_response'",
    rompe: 'X13',
  },
  {
    id: 'X14-CONFLICTO-SIN-DEFECTO',
    porque: 'recuentos distintos entre páginas no impiden aprobar si otra pasada mide D1',
    fichero: 'scripts/dossier-check.mjs',
    de: "    if (distinct.length > 1) defect('count_conflict'",
    a: "    if (false) defect('count_conflict'",
    rompe: 'X14',
  },
  {
    id: 'X15-HUELLA-SOLA',
    porque: 'una referencia de uso se resuelve por la huella sola, sin comprobar de qué PMID es',
    fichero: 'scripts/dossier-check.mjs',
    de: '!abstractRefs.has(tuple(ref.pmid, ref.abstract_sha256))',
    a: '![...abstractRefs].some((k) => JSON.parse(k)[1] === ref.abstract_sha256)',
    rompe: 'X15',
  },
  {
    id: 'X16-SIN-ANCLA-COMO-CERO',
    porque: 'usos declarados sin ninguna ancla se presentan como cero usos medidos',
    fichero: 'scripts/dossier-check.mjs',
    de: ' && !(accredited.length === 0 && unverifiedUses.length > 0);',
    a: ';',
    rompe: 'X16',
  },
  {
    id: 'X16-PARCIAL-APRUEBA',
    porque: 'un D4 con usos sin ancla junto a otros acreditados aprueba',
    fichero: 'scripts/dossier-check.mjs',
    de: "  } else if (unverifiedUses.length) {\n    uncertain('d4_partial'",
    a: "  } else if (false) {\n    uncertain('d4_partial'",
    rompe: 'X16',
  },
  // Revisión de Codex del delta (25/10, Δ1-Δ3).
  {
    id: 'X17-AUSENCIA-SIN-TRANSPORTE',
    porque: 'una ausencia o un registro sin abstract se acreditan con HTTP 500 o sin huella de la respuesta',
    fichero: 'scripts/dossier-check.mjs',
    de: "    r.results.some((x) => ['with_abstract', 'without_abstract', 'not_found'].includes(x.record_status))",
    a: "    r.results.some((x) => x.record_status === 'with_abstract')",
    rompe: 'X17',
  },
  {
    id: 'X18-VACIA-FUERA-DE-RECUENTO',
    porque: 'una página vacía pedida tras el final se trata como una página que sobrepasa el recuento',
    fichero: 'scripts/dossier-check.mjs',
    de: '  if (count !== null && n > 0 && start + n > count) d.push(',
    a: '  if (count !== null && start + n > count) d.push(',
    rompe: 'X18',
  },
  {
    id: 'X19-RECHAZO-SIN-FORMA',
    porque: 'un objeto marcado como rechazo previo a NCBI se admite sin run, intento, hora ni motivo',
    fichero: 'scripts/dossier-check.mjs',
    de: "        : entry.kind === 'fetch_rejected' || entry.kind === 'summary_rejected' ? rejectionShapeErrors(payload) : [];",
    a: '        : [];',
    rompe: 'X19',
  },
  // Auditor ampliado (02/11): dossier-check 1.1.0 con cribado y hallazgos, y audit-surface con y sin red.
  {
    id: 'X20-CRIBADO-SIN-CONFIANZA',
    porque: 'un recibo de cribado con defectos o identidad no verificada suma sus títulos como cribados',
    fichero: 'scripts/dossier-check.mjs',
    de: "    else if (receiptTrusted && x.record_status === 'found') screened.add(x.requested_pmid);",
    a: "    else if (x.record_status === 'found') screened.add(x.requested_pmid);",
    rompe: 'X20',
  },
  {
    id: 'X20-PENDIENTE-OLVIDADO',
    porque: 'un título pedido y no entregado desaparece en vez de quedar como pendiente sin resolver',
    fichero: 'scripts/dossier-check.mjs',
    de: '  const screenUnresolved = sortPmids([...screenPending].filter((p) => !screened.has(p)));',
    a: '  const screenUnresolved = sortPmids([]);',
    rompe: 'X20',
  },
  {
    id: 'X21-SIN-ORIGEN-CALLADO',
    porque: 'lo leído sin pasada de origen ni known_pmids no se señala',
    fichero: 'scripts/dossier-check.mjs',
    de: "    provenance.filter((p) => p.reading && p.membership === 'unattributed').map((p) => p.pmid));",
    a: '    provenance.filter(() => false).map((p) => p.pmid));',
    rompe: 'X21',
  },
  {
    id: 'X22-PETICION-SIN-COMPARAR',
    porque: 'la petición archivada no se compara con la que acredita su recibo',
    fichero: 'scripts/audit-surface.mjs',
    de: '      if (mismatched.length) requestMismatches.push({ line: i + 1, tool, fields: mismatched });',
    a: '      // sin comparar',
    rompe: 'X22',
  },
  {
    id: 'X22-CATALOGO-COMO-INTENTO',
    porque: 'el catálogo y el filtro entran en el dossier como intentos de otra herramienta',
    fichero: 'scripts/audit-surface.mjs',
    de: '    if (CONTEXT_TOOLS.includes(line.tool)) {',
    a: '    if (false) {',
    rompe: 'X22',
  },
  {
    id: 'X23-INTERSECCION-RECHAZADA-CUENTA',
    porque: 'una intersección del auditor que el comprobador rechaza se queda y cuenta como defecto del material del modelo',
    fichero: 'scripts/audit-surface.mjs',
    de: '        !same(second.defects, result.defects) && `defectos',
    a: '        false && `defectos',
    rompe: 'X23',
  },
  {
    id: 'X23-TODO-NORMALIZADO',
    porque: 'con la huella de hoy igual a la declarada, un texto alterado se da por normalizado sin compararlo',
    fichero: 'scripts/audit-surface.mjs',
    de: "    } else if (f.record.abstract_canonical.replace(SPECIAL_SPACE, ' ') === s.archived.replace(SPECIAL_SPACE, ' ')) {",
    a: '    } else if (true) {',
    rompe: 'X23',
  },
  {
    id: 'X23-HUELLA-DE-HOY-IGNORADA',
    porque: 'la relectura no compara la huella de hoy con la declarada y decide sobre un texto que NCBI ya cambió',
    fichero: 'scripts/audit-surface.mjs',
    de: '    } else if (f.record.abstract_sha256 !== s.declared) {',
    a: '    } else if (false) {',
    rompe: 'X23',
  },
  {
    id: 'X23-PERLAS-SIN-SEPARAR',
    porque: 'las intersecciones no se usan y toda perla no devuelta se da por fuera de la estrategia',
    fichero: 'scripts/audit-surface.mjs',
    de: '  const inSet = new Set(within.flatMap((w) => w.hits));',
    a: '  const inSet = new Set();',
    rompe: 'X23',
  },
  // Revisión de Codex del auditor (02/11, R1-R5): una por protección o comparación nueva.
  {
    id: 'X24-INTERSECCION-SIN-FORMA',
    porque: 'una intersección sin la forma de un recibo de búsqueda se usa igual y tumba el comprobador',
    fichero: 'scripts/dossier-check.mjs',
    de: '  if (shape.length) return { defect: `${at}: forma de recibo de búsqueda no válida',
    a: '  if (false) return { defect: `${at}: forma de recibo de búsqueda no válida',
    rompe: 'X24',
  },
  {
    id: 'X24-SEGUNDA-SIN-INVARIANTE',
    porque: 'la comprobación con las intersecciones del auditor sustituye a la base aunque cambie los defectos del material',
    fichero: 'scripts/audit-surface.mjs',
    de: '      if (changed.length) {',
    a: '      if (false) {',
    rompe: 'X24',
  },
  {
    id: 'X25-FALLIDAS-NO-LIMITAN',
    porque: 'una pasada fallida, sin conjunto medido, no limita la conclusión sobre las perlas',
    fichero: 'scripts/audit-surface.mjs',
    de: '  const notMeasured = result.passes.filter((p) => !measured.has(passKey(p)))',
    a: '  const notMeasured = result.passes.filter((p) => p.attempts_valid.length && !measured.has(passKey(p)))',
    rompe: 'X25',
  },
  {
    id: 'X25-SIN-CONJUNTO-CONCLUYE',
    porque: 'sin ningún conjunto medido se concluye igualmente qué perlas no estaban en ninguno',
    fichero: 'scripts/audit-surface.mjs',
    de: "    status: !within.length ? 'not_measured' : notMeasured.length",
    a: '    status: notMeasured.length',
    rompe: 'X25',
  },
  {
    id: 'X25-SIN-COMPARAR-COMO-IGUAL',
    porque: 'un recuento de hoy que no se pudo obtener se da por igual al del recibo',
    fichero: 'scripts/audit-surface.mjs',
    de: "count_status: 'not_compared', intersection: null",
    a: "count_status: 'equal', intersection: null",
    rompe: 'X25',
  },
  {
    id: 'X26-SIN-RETMAX',
    porque: 'el tamaño pedido de la búsqueda archivada no se compara con el acreditado',
    fichero: 'scripts/audit-surface.mjs',
    de: "      check('retmax', asked.retmax ?? 0, p.request.retmax_requested);",
    a: '      // retmax sin comparar',
    rompe: 'X26',
  },
  {
    id: 'X26-ACOTADO-COMO-DISTINTO',
    porque: 'el tamaño pedido se compara con el acotado por el servidor, y una página legítima al final de la ventana sale distinta',
    fichero: 'scripts/audit-surface.mjs',
    de: 'asked.retmax ?? 0, p.request.retmax_requested',
    a: 'asked.retmax ?? 0, p.request.retmax_sent',
    rompe: 'X26',
  },
  {
    id: 'X26-SIN-RETSTART',
    porque: 'el desplazamiento de la búsqueda archivada no se compara con el acreditado',
    fichero: 'scripts/audit-surface.mjs',
    de: "      check('retstart', Object.hasOwn(asked, 'retstart') ? asked.retstart : 0, p.request.retstart);",
    a: '      // retstart sin comparar',
    rompe: 'X26',
  },
  {
    id: 'X26-SIN-ORDEN',
    porque: 'el orden de la búsqueda archivada no se compara con el acreditado',
    fichero: 'scripts/audit-surface.mjs',
    de: "      else check('sort', asked.sort ?? null, p.request.sort);",
    a: '      // orden sin comparar',
    rompe: 'X26',
  },
  {
    id: 'X26-SIN-REGISTRO',
    porque: 'el registro de selección archivado no se compara con la huella que acredita el recibo',
    fichero: 'scripts/audit-surface.mjs',
    de: "    else if (await sha256(JSON.stringify(asked.selection_record)) !== p.selection_record.sha256) mismatched.push('selection_record');",
    a: "    else if (false) mismatched.push('selection_record');",
    rompe: 'X26',
  },
  {
    id: 'X26-SIN-CONTEXTO',
    porque: 'el contexto archivado de una lectura no se compara con el acreditado',
    fichero: 'scripts/audit-surface.mjs',
    de: "    check('context', asked.context, p.request?.context, sameFields);",
    a: '    // contexto sin comparar',
    rompe: 'X26',
  },
  {
    id: 'X27-RELECTURA-SIN-VALIDAR',
    porque: 'una relectura fallida, de otro PMID o con un texto que no es el de su huella decide igualmente',
    fichero: 'scripts/audit-surface.mjs',
    de: '    fresh.set(pmid, reason ? { reason } : { record });',
    a: "    fresh.set(pmid, record?.record_status === 'with_abstract' ? { record } : { reason: 'sin abstract' });",
    rompe: 'X27',
  },
  {
    id: 'X27-HUELLA-SIN-RECALCULAR',
    porque: 'el abstract releído no se comprueba contra su propia huella antes de compararlo',
    fichero: 'scripts/audit-surface.mjs',
    de: '          : !abstract?.ok ? `abstract releído no íntegro',
    a: '          : false ? `abstract releído no íntegro',
    rompe: 'X27',
  },
  {
    id: 'X28-REFERENCIA-SIN-VALIDAR',
    porque: 'una referencia declarada con forma inválida se acepta sin validar',
    fichero: 'scripts/audit-surface.mjs',
    de: '  const checked = referenceFrom(ref);',
    a: '  const checked = {};',
    rompe: 'X28',
  },
  // Revisión de Codex del delta (02/11, Δ1-Δ2).
  {
    id: 'X29-CONTEXTO-POR-ORDEN',
    porque: 'el contexto se compara por el orden de sus claves y una petición válida sale distinta',
    fichero: 'scripts/audit-surface.mjs',
    de: "    check('context', asked.context, p.request?.context, sameFields);",
    a: "    check('context', asked.context, p.request?.context);",
    rompe: 'X29',
  },
  {
    id: 'X29-SORT-NULO-COMO-OMITIDO',
    porque: 'un sort nulo, que el servidor rechaza, se da por igual a omitirlo',
    fichero: 'scripts/audit-surface.mjs',
    de: "      if (asked.sort === null) mismatched.push('sort');",
    a: "      if (false) mismatched.push('sort');",
    rompe: 'X29',
  },
  {
    id: 'X29-FILTROS-NULOS-COMO-OMITIDOS',
    porque: 'un filters_used nulo, que el servidor rechaza, se da por igual a no declarar filtros',
    fichero: 'scripts/audit-surface.mjs',
    de: '      : !Array.isArray(asked.filters_used) || !same(asked.filters_used, declared)',
    a: '      : !same(asked.filters_used, declared)',
    rompe: 'X29',
  },
  {
    id: 'X30-REGISTRO-ANTES-DE-VALIDAR',
    porque: 'se buscan registros en una relectura que el validador ya rechazó, y una forma ilegible interrumpe el informe',
    fichero: 'scripts/audit-surface.mjs',
    de: '    const record = check.usable ? payload.results.find((r) => r.requested_pmid === pmid) : null;',
    a: '    const record = payload?.results?.find?.((r) => r?.requested_pmid === pmid);',
    rompe: 'X30',
  },
  {
    id: 'F10-CARACTERES-LIBRES',
    porque: 'un carácter que XML no admite (un nulo literal) se entrega como texto',
    fichero: 'scripts/xml-lite.mjs',
    de: '  if (bad) throw new XmlError(`carácter no admitido',
    a: '  if (false) throw new XmlError(`carácter no admitido',
    rompe: 'F10',
  },
  {
    id: 'F10-DECLARACION-SALTADA',
    porque: 'la declaración XML se salta hasta «?>» sin comprobarla',
    fichero: 'scripts/xml-lite.mjs',
    de: "    const decl = XML_DECL.exec(s);\n    if (!decl) throw new XmlError('declaración XML mal formada', i);",
    a: "    const decl = XML_DECL.exec(s) ?? [s.slice(0, s.indexOf('?>') + 2)];",
    rompe: 'F10',
  },
  {
    id: 'F11-ERROR-COMO-REGISTRO',
    porque: 'un <ERROR> de NCBI dentro del conjunto se trata como un registro desconocido más',
    fichero: 'scripts/fetch-core.mjs',
    de: '  if (ncbiErrors.length) {',
    a: '  if (false) {',
    rompe: 'F11',
  },
  {
    id: 'F12-DIAGNOSTICO-SIN-ACOTAR',
    porque: 'un nombre de elemento enorme entra entero en el diagnóstico del registro y rompe el presupuesto',
    fichero: 'scripts/fetch-core.mjs',
    // Desde la 1.16.0 el registro se acota en `interpret`, por `diag`, después de ocultar (38- D9): la
    // mutación quita el recorte y conserva la ocultación, para que caiga el presupuesto y no la clave.
    de: 'results.set(pmid, errorRecord(pmid, e.reason, diag(e.detail), pmid));',
    a: 'results.set(pmid, errorRecord(pmid, e.reason, clean(String(e.detail)), pmid));',
    rompe: 'F12',
  },
  // Canal de llegada a la superficie (1.14.1). Medido el 26/10: las cuatro reglas de la
  // 1.14.1 estaban escritas donde ningún canal del servidor las servía. Cada forma de volver a eso.
  {
    id: 'M27-GUIA-SIN-ORDEN',
    porque: 'la regla de qué esconde cada orden deja de viajar en guidance y el inventario sigue diciendo que viaja',
    fichero: 'scripts/filter-source.mjs',
    de: "order_hides_by_age: 'reading_and_drilldown.order_hides_by_age',",
    a: '',
    rompe: 'M27',
  },
  {
    id: 'M27-RUTA-ROTA',
    porque: 'una ruta de guidance apunta a una clave que no existe y la regla sale como null, en silencio',
    fichero: 'scripts/filter-source.mjs',
    de: "'saturation_policy.recency_before_closing',",
    a: "'saturation_policy.recency_before_close',",
    rompe: 'M27',
  },
  {
    id: 'M27-REGLA-SIN-CANAL',
    porque: 'una regla del router cambia de nombre (o nace) sin declarar por qué canal llega a la superficie',
    fichero: 'neurosymbolic_router.json',
    de: '"drill_down_decision_owner":',
    a: '"drill_down_owner":',
    rompe: 'M27',
  },
  {
    id: 'M27-INVENTARIO-FANTASMA',
    porque: 'el inventario declara una regla que el router no tiene y deja sin canal la que sí tiene',
    fichero: 'mcp/surface-channels.json',
    de: '"saturation_policy.recency_before_closing": {',
    a: '"saturation_policy.recency_before_closing_x": {',
    rompe: 'M27',
  },
  {
    id: 'M27-SORT-SIN-AVISO',
    porque: 'el parámetro sort vuelve a avisar en un solo sentido, que es donde se decide el orden',
    fichero: 'mcp/protocol.mjs',
    de: "+ ' order makes a truncated list representative of the set. ' + ORDER_HIDES_BY_AGE,",
    a: "+ ' order makes a truncated list representative of the set.',",
    rompe: 'M27',
  },
  {
    id: 'M27-DESCRIPCION-SIN-AVISO',
    porque: 'la descripción de la búsqueda pierde qué esconde cada orden y el inventario sigue declarándolo',
    fichero: 'mcp/protocol.mjs',
    de: '    ORDER_HIDES_BY_AGE,',
    a: '',
    rompe: 'M27',
  },
  // Cribado por PMID con recibo (1.15.0). Una por cada forma de equivocarse que S1-S11, M28,
  // M29, W10 y K10 dicen vigilar.
  {
    id: 'S1-CINCUENTA-Y-UNO',
    porque: 'el tope de 50 PMID por llamada se afloja en uno',
    fichero: 'scripts/summary-core.mjs',
    de: 'if (pmids.length < 1 || pmids.length > MAX_SUMMARY_PMIDS)',
    a: 'if (pmids.length < 1 || pmids.length > MAX_SUMMARY_PMIDS + 1)',
    rompe: 'S1',
  },
  {
    id: 'S1-CORRIGE-PMID',
    porque: 'un número o un PMID con cero a la izquierda se aceptan en vez de rechazarse',
    fichero: 'scripts/summary-core.mjs',
    de: "    if (typeof p !== 'string' || !PMID_PATTERN.test(p)) {",
    a: "    if (typeof p !== 'string' && !/^[0-9]+$/.test(String(p))) {",
    rompe: 'S1',
  },
  {
    id: 'S1-CONTEXTO-LIBRE',
    porque: 'el contexto admite claves ajenas',
    fichero: 'scripts/summary-core.mjs',
    de: "  if (extra.length) return `context: claves no admitidas ${describeKeys(extra)}`;",
    a: '',
    rompe: 'S1',
  },
  {
    id: 'S2-GET',
    porque: 'la lista viaja por GET, en la URL, en vez de en el cuerpo de un POST',
    fichero: 'scripts/esummary.mjs',
    de: 'response = await fetcher(ESUMMARY_URL, { method: ESUMMARY_TRANSPORT, body, ...(signal ? { signal } : {}) });',
    a: "response = await fetcher(`${ESUMMARY_URL}?${body}`, { method: 'GET', ...(signal ? { signal } : {}) });",
    rompe: 'S2',
  },
  {
    id: 'S2-RECORTA',
    porque: 'la lista se recorta DESPUÉS de construir la petición: se piden menos PMID de los que dice el recibo',
    fichero: 'scripts/esummary.mjs',
    de: "id: pmids.join(',') });",
    a: "id: pmids.slice(0, 20).join(',') });",
    rompe: 'S2',
  },
  {
    id: 'S3-POSICION',
    porque: 'cada PMID se asocia a la entrada que ocupa su posición en uids, no a la de su clave',
    fichero: 'scripts/summary-core.mjs',
    de: '    const entry = doc.result[pmid];',
    a: '    const entry = doc.result[uids[pmids.indexOf(pmid)]];',
    rompe: 'S3',
  },
  {
    id: 'S3-SIN-UID',
    porque: 'no se comprueba que el uid de la entrada sea el PMID de su clave',
    fichero: 'scripts/summary-core.mjs',
    de: '    if (entry.uid !== pmid) {',
    a: '    if (false) {',
    rompe: 'S3',
  },
  {
    id: 'S4-MARCA-LAXA',
    porque: 'cualquier error de NCBI en un registro se toma por «no encontrado»',
    fichero: 'scripts/summary-core.mjs',
    de: '      const exact = entry.error === NOT_FOUND_MARK && Object.keys(entry).length === 2;',
    a: '      const exact = true;',
    rompe: 'S4',
  },
  {
    id: 'S4-CALLADO-ES-CERO',
    porque: 'un PMID del que NCBI no dice nada se presenta como no encontrado, un cero medido que nadie midió',
    fichero: 'scripts/summary-core.mjs',
    de: "      results.set(pmid, errorRecord(pmid, 'absent_from_response', 'ESummary no devolvió ni registro ni error para este PMID'));",
    a: '      results.set(pmid, notFound(pmid));',
    rompe: 'S4',
  },
  {
    id: 'S4-SIN-ERROR-GLOBAL',
    porque: 'un error global de NCBI deja de reconocerse como tal antes de atribuir registros',
    fichero: 'scripts/summary-core.mjs',
    de: '  if (globalErrors.length) {',
    a: '  if (false) {',
    rompe: 'S4',
  },
  {
    id: 'S5-CLAVE-REPETIDA',
    porque: 'el analizador acepta claves repetidas y se queda con la última, como JSON.parse',
    fichero: 'scripts/summary-core.mjs',
    de: '        if (Object.hasOwn(obj, key)) fail(`clave repetida «${describe(key)}»`);',
    a: '',
    rompe: 'S5',
  },
  {
    id: 'S5-AJENO',
    porque: 'un registro no pedido en la respuesta no impide certificar la correspondencia',
    fichero: 'scripts/summary-core.mjs',
    de: "    if (foreign.length) identity.push(`registro no pedido: ${foreign.map((u) => diag(u, 20)).join(', ')}`);",
    a: '',
    rompe: 'S5',
  },
  {
    id: 'S6-SIN-FORMA',
    porque: 'un resumen con campos ausentes o de otro tipo se entrega como found',
    fichero: 'scripts/summary-core.mjs',
    de: "  if (bad.length) return errorRecord(pmid, 'unsupported_record',",
    a: "  if (false) return errorRecord(pmid, 'unsupported_record',",
    rompe: 'S6',
  },
  {
    id: 'S6-CABECERA',
    porque: 'una respuesta que no es de ESummary, o con claves de más en la raíz, se interpreta igual',
    fichero: 'scripts/summary-core.mjs',
    de: "  if (extraTop.length || doc.header?.type !== 'esummary' || !isObj(doc.result)) {",
    a: '  if (!isObj(doc.result)) {',
    rompe: 'S6',
  },
  {
    id: 'S7-TITULO-CORTADO',
    porque: 'un título largo se corta para que quepan más registros',
    fichero: 'scripts/summary-core.mjs',
    de: "    title: entry.title === '' ? null : entry.title,",
    a: "    title: entry.title === '' ? null : entry.title.slice(0, 500),",
    rompe: 'S7',
  },
  {
    id: 'S7-SIN-RESERVA',
    porque: 'el presupuesto no descuenta el pendiente que sale de la lista: quedan pendientes registros que cabían',
    fichero: 'scripts/summary-core.mjs',
    de: '      - jsonBytes({ pmid: p, reason: PENDING_REASON }) - (inPending > 1 ? 1 : 0);',
    a: '      + jsonBytes({ pmid: p, reason: PENDING_REASON });',
    rompe: 'S7',
  },
  {
    id: 'S7-SIN-TOO-LARGE',
    porque: 'un registro que no cabe ni solo queda pendiente para siempre en vez de ser record_too_large',
    fichero: 'scripts/summary-core.mjs',
    de: '    if (alone > max) {',
    a: '    if (false) {',
    rompe: 'S7',
  },
  {
    id: 'S8-SIN-LIMITE',
    porque: 'el cuerpo de ESummary se lee entero sin tope de bytes',
    fichero: 'scripts/esummary.mjs',
    de: '      if (total > maxBytes) {',
    a: '      if (false) {',
    rompe: 'S8',
  },
  {
    id: 'S8-HTTP',
    porque: 'un 429 de NCBI se lee como cuerpo en vez de como fallo de transporte',
    fichero: 'scripts/esummary.mjs',
    de: '  if (response.status !== 200) {',
    a: '  if (response.status >= 500) {',
    rompe: 'S8',
  },
  {
    id: 'S9-SIN-CUENTA',
    porque: 'el recibo deja de decir que cuenta títulos cribados, aparte de los abstracts obtenidos',
    fichero: 'scripts/summary-core.mjs',
    de: '    counts_as: COUNTS_AS,',
    a: '',
    rompe: 'S9',
  },
  {
    id: 'S9-AÑO-AMBIGUO',
    porque: 'una fecha con dos años da el primero en vez de null',
    fichero: 'scripts/summary-core.mjs',
    de: '    year: years.length === 1 ? Number(years[0]) : null,',
    a: '    year: years.length >= 1 ? Number(years[0]) : null,',
    rompe: 'S9',
  },
  {
    id: 'S10-SIN-TOPE',
    porque: 'el analizador JSON pierde el tope de anidamiento',
    fichero: 'scripts/summary-core.mjs',
    de: "      if (depth >= maxDepth) fail('anidamiento excesivo');",
    a: '',
    rompe: 'S10',
  },
  {
    id: 'S10-PROTO',
    porque: 'una clave «__proto__» cambia el prototipo del objeto en vez de ser una clave',
    fichero: 'scripts/summary-core.mjs',
    de: '        Object.defineProperty(obj, key, { value: value(depth + 1), enumerable: true, writable: true, configurable: true });',
    a: '        obj[key] = value(depth + 1);',
    rompe: 'S10',
  },
  {
    id: 'S11-OTRA-RUTA',
    porque: 'el comprobador de dossier deja de reconocer una ruta declarada como otra y la trata como recibo ilegible',
    fichero: 'scripts/dossier-check.mjs',
    de: "    if (a.tool === 'other') { entry.kind = 'alternative_route'; continue; }",
    a: '',
    rompe: 'S11',
  },
  {
    id: 'C12-ESUMMARY-FUERA',
    porque: 'el núcleo del cribado vuelve a hablar con ESummary por su cuenta, fuera de su módulo',
    fichero: 'scripts/summary-core.mjs',
    de: "import { esummary, ESUMMARY_URL, ESUMMARY_TRANSPORT, SummaryTransportError } from './esummary.mjs';",
    // La URL va partida en el literal, por lo mismo que en T1-FUERA: entera, C12 cazaría este fichero.
    a: "import { esummary, ESUMMARY_URL, ESUMMARY_TRANSPORT, SummaryTransportError } from './esummary.mjs';\n"
      + 'export async function esummaryPropio(ids) {\n'
      + "  const body = new URLSearchParams({ db: 'pubmed', retmode: 'json', id: ids.join(',') });\n"
      + "  return (await fetch('https://eutils" + ".ncbi.nlm.nih.gov/entrez/eutils/esummary" + ".fcgi', { method: 'POST', body })).json();\n"
      + '}',
    rompe: 'C12',
  },
  {
    id: 'M28-TOPE-ESQUEMA',
    porque: 'el esquema anunciado admite más PMID de los que acepta el núcleo',
    fichero: 'mcp/protocol.mjs',
    de: '        type: \'array\', minItems: 1, maxItems: MAX_SUMMARY_PMIDS, uniqueItems: true,',
    a: '        type: \'array\', minItems: 1, maxItems: 100, uniqueItems: true,',
    rompe: 'M28',
  },
  {
    id: 'M28-CLAVES-LIBRES',
    porque: 'una clave ajena (include_abstract) pasa la interfaz y la petición llega a NCBI',
    fichero: 'mcp/protocol.mjs',
    de: '      : Object.keys(args).filter((k) => !Object.hasOwn(SUMMARY_TOOL.inputSchema.properties, k));',
    a: '      : [];',
    rompe: 'M28',
  },
  {
    id: 'M28-BUSQUEDA-SIN-CRIBADO',
    porque: 'la descripción de la búsqueda deja de decir cómo cribar la lista entera por título',
    fichero: 'mcp/protocol.mjs',
    de: '    TITLE_SCREEN,',
    a: '',
    rompe: 'M28',
  },
  {
    id: 'M29-COLA-PROPIA',
    porque: 'el cribado se salta la cola compartida y suma su propio ritmo a NCBI',
    fichero: 'mcp/protocol.mjs',
    de: '    if (!(await throttle())) {\n      const busy = await summaryFailureReceipt(',
    a: '    if (false) {\n      const busy = await summaryFailureReceipt(',
    rompe: 'M29',
  },
  {
    id: 'W10-SELLO',
    porque: 'el sello del despliegue deja fuera los ficheros del cribado',
    fichero: 'mcp/stamp.mjs',
    de: "'scripts/abstract-canonical.mjs', 'scripts/summary-core.mjs', 'scripts/esummary.mjs'];",
    a: "'scripts/abstract-canonical.mjs'];",
    rompe: 'W10',
  },
  {
    id: 'K10-CRIBAR-ES-DESTACAR',
    porque: 'la regla del cribado deja de decir que title_only_selection_forbidden gobierna lo que se destaca, no lo que se lee',
    fichero: 'neurosymbolic_router.json',
    de: ' title_only_selection_forbidden governs what is reported, not what is read.',
    a: '',
    rompe: 'K10',
  },
  {
    id: 'K10-APARTADO-COMO-LEIDO',
    porque: 'lo apartado por título deja de contarse aparte de lo leído y descartado',
    fichero: 'neurosymbolic_router.json',
    de: 'counted apart, as titles screened: never as read and discarded, never as abstracts obtained.',
    a: 'counted as read and discarded.',
    rompe: 'K10',
  },
  {
    id: 'M27-GUIA-SIN-CRIBADO',
    porque: 'la regla del cribado deja de viajar en guidance y el inventario sigue diciendo que viaja',
    fichero: 'scripts/filter-source.mjs',
    de: "  title_screen: 'reading_and_drilldown.title_screen',",
    a: '',
    rompe: 'M27',
  },
  // Ocultación en diagnósticos, rechazos acotados e identidad en articleids: cada una con la forma concreta de volver atrás.
  {
    id: 'S12-SIN-OCULTAR',
    porque: 'los diagnósticos que vienen de la respuesta dejan de ocultar la clave y el contacto',
    fichero: 'scripts/summary-core.mjs',
    de: '  const diag = (text, max = MAX_DIAGNOSTIC) => clip(clean(String(text)), max);',
    a: '  const diag = (text, max = MAX_DIAGNOSTIC) => clip(String(text), max);',
    rompe: 'S12',
  },
  {
    id: 'S12-RECORTA-ANTES',
    porque: 'se recorta antes de ocultar, y un recorte en mitad del secreto deja su principio a la vista',
    fichero: 'scripts/summary-core.mjs',
    de: '  const diag = (text, max = MAX_DIAGNOSTIC) => clip(clean(String(text)), max);',
    a: '  const diag = (text, max = MAX_DIAGNOSTIC) => clean(clip(String(text), max));',
    rompe: 'S12',
  },
  {
    id: 'S13-SIN-ARTICLEIDS',
    porque: 'un articleids pubmed que contradice clave y uid vuelve a certificarse como found',
    fichero: 'scripts/summary-core.mjs',
    de: '      if (other.length) {\n        identity.push(`la entrada',
    a: '      if (false) {\n        identity.push(`la entrada',
    rompe: 'S13',
  },
  {
    id: 'S13-EXIGE-PUBMED',
    porque: 'se exige un articleids pubmed que NCBI no siempre trae: un registro legítimo sin él se rechaza',
    fichero: 'scripts/summary-core.mjs',
    de: '      if (other.length) {\n        identity.push(`la entrada',
    a: "      if (other.length || !doc.result[u].articleids.some((a) => a.idtype === 'pubmed')) {\n        identity.push(`la entrada",
    rompe: 'S13',
  },
  {
    id: 'M30-SIN-COTA',
    porque: 'el rechazo vuelve a copiar enteras las claves ajenas: una clave de 30.000 letras lo lleva fuera del presupuesto o sin motivo útil',
    // Desde la 1.16.0 vive junto a `clip`, para que la lectura la use sin importar del cribado (38- D9).
    fichero: 'scripts/xml-lite.mjs',
    de: "export const describeKeys = (keys) => `${keys.slice(0, 5).map((k) => clip(k, 40)).join(', ')}${keys.length > 5 ? ` y ${keys.length - 5} más` : ''}`;",
    a: "export const describeKeys = (keys) => keys.join(', ');",
    rompe: 'M30',
  },
  // 1.16.0, 38- D9: la lectura oculta antes de recortar, como el cribado, y los rechazos que quedaban acotan las claves ajenas.
  {
    id: 'F13-SIN-OCULTAR',
    porque: 'los diagnósticos de la lectura que vienen de la respuesta dejan de ocultar la clave y el contacto',
    fichero: 'scripts/fetch-core.mjs',
    de: '  const diag = (text, max = MAX_DIAGNOSTIC) => clip(clean(String(text)), max);',
    a: '  const diag = (text, max = MAX_DIAGNOSTIC) => clip(String(text), max);',
    rompe: 'F13',
  },
  {
    id: 'F13-RECORTA-ANTES',
    porque: 'la lectura vuelve a recortar antes de ocultar: un <ERROR> cortado en mitad de la clave deja su principio a la vista',
    fichero: 'scripts/fetch-core.mjs',
    de: '  const diag = (text, max = MAX_DIAGNOSTIC) => clip(clean(String(text)), max);',
    a: '  const diag = (text, max = MAX_DIAGNOSTIC) => clean(clip(String(text), max));',
    rompe: 'F13',
  },
  {
    id: 'F13-ERROR-CRUDO',
    porque: 'el texto de <ERROR> vuelve a recortarse a 200 sin ocultar, como en la 1.15.0: el mensaje lo oculta tarde y no encuentra la clave entera',
    fichero: 'scripts/fetch-core.mjs',
    de: 'const said = ncbiErrors.map((c) => diag(textOf(c), 200)).join',
    a: 'const said = ncbiErrors.map((c) => clip(textOf(c), 200)).join',
    rompe: 'F13',
  },
  {
    id: 'F13-REGISTRO-CRUDO',
    porque: 'el detalle de un registro vuelve a salir sin ocultar: hasta la 1.15.0 nada ocultaba los diagnósticos por PMID',
    fichero: 'scripts/fetch-core.mjs',
    de: 'results.set(pmid, errorRecord(pmid, e.reason, diag(e.detail), pmid));',
    a: 'results.set(pmid, errorRecord(pmid, e.reason, clip(e.detail, MAX_DIAGNOSTIC), pmid));',
    rompe: 'F13',
  },
  {
    id: 'F13-AJENO-CRUDO',
    porque: 'el nombre de un elemento ajeno sin PMID vuelve a acotarse sin ocultar antes',
    fichero: 'scripts/fetch-core.mjs',
    de: 'unknownUnattributed.push(diag(c.name, 80));',
    a: 'unknownUnattributed.push(clip(c.name));',
    rompe: 'F13',
  },
  {
    id: 'M32-CONTEXTO-LECTURA-CRUDO',
    porque: 'el contexto de la lectura vuelve a copiar enteras sus claves ajenas',
    fichero: 'scripts/fetch-core.mjs',
    de: "  if (extra.length) return `context: claves no admitidas ${describeKeys(extra)}`;",
    a: "  if (extra.length) return `context: claves no admitidas ${extra.join(', ')}`;",
    rompe: 'M32',
  },
  {
    id: 'M32-LECTURA-CRUDA',
    porque: 'los argumentos ajenos de la lectura vuelven a copiarse enteros en el rechazo',
    fichero: 'mcp/protocol.mjs',
    de: 'const invalid = extra.length ? `argumentos no admitidos: ${describeKeys(extra)}` : fetchRequestError(args.pmids, args.context);',
    a: "const invalid = extra.length ? `argumentos no admitidos: ${extra.join(', ')}` : fetchRequestError(args.pmids, args.context);",
    rompe: 'M32',
  },
  {
    id: 'M32-FUENTE-CRUDA',
    porque: 'catálogo y filtro vuelven a copiar enteras las claves ajenas (protocol.mjs, rechazo de la fuente simbólica)',
    fichero: 'mcp/protocol.mjs',
    de: 'if (extra.length) return toolError({ error: `argumentos no admitidos: ${describeKeys(extra)}` });',
    a: "if (extra.length) return toolError({ error: `argumentos no admitidos: ${extra.join(', ')}` });",
    rompe: 'M32',
  },
  {
    id: 'M32-BUSQUEDA-CRUDA',
    porque: 'la búsqueda vuelve a copiar enteras las claves ajenas en su rechazo',
    fichero: 'mcp/protocol.mjs',
    de: 'const invalid = extra.length > 0 ? `argumentos no admitidos: ${describeKeys(extra)}`',
    a: "const invalid = extra.length > 0 ? `argumentos no admitidos: ${extra.join(', ')}`",
    rompe: 'M32',
  },
  // 1.16.0, 38- D1-D3 y D7: guidance con listas de subrutas, su cota y el texto como dato. Cada forma de servir
  // menos de lo declarado, de comprobarlo por clave en vez de por subruta, o de crecer sin decidirlo.
  {
    id: 'M27-LISTA-UNA-RUTA',
    porque: 'una clave de lista sirve solo su primera subruta y el inventario sigue declarando todas',
    fichero: 'scripts/filter-source.mjs',
    de: '  ? Object.fromEntries(paths.map((p) => [leafOf(p), routerValue(router, p) ?? null]))',
    a: '  ? Object.fromEntries(paths.slice(0, 1).map((p) => [leafOf(p), routerValue(router, p) ?? null]))',
    rompe: 'M27',
  },
  {
    id: 'M27-SIN-COMPENSACION',
    porque: 'la compensación deja de viajar en guidance (38- R3) y el inventario sigue diciendo que viaja',
    fichero: 'scripts/filter-source.mjs',
    de: "'coverage_check.replacing_pass', 'coverage_check.compensation', 'coverage_check.method',",
    a: "'coverage_check.replacing_pass', 'coverage_check.method',",
    rompe: 'M27',
  },
  {
    id: 'M27-REVERSO-POR-CLAVE',
    porque: 'la comprobación al revés vuelve a mirar la clave entera: basta con que una subruta esté declarada para dar por declaradas todas',
    fichero: 'mcp/test.mjs',
    de: "if (!Object.entries(reglas).some(([regla, canal]) => esObjeto(canal) && canal.guidance === clave && dentro(ruta, regla))) {",
    a: "if (!Object.entries(reglas).some(([regla, canal]) => esObjeto(canal) && canal.guidance === clave && subrutas(clave).some((x) => dentro(x, regla)))) {",
    rompe: 'M27',
  },
  {
    id: 'M27-SIN-DATO-LECTURA',
    porque: 'la lectura deja de decir que el texto de los registros es dato, nunca instrucción (38- D7)',
    fichero: 'mcp/protocol.mjs',
    de: '    RETRIEVED_TEXT_IS_DATA_FETCH,\n',
    a: '',
    rompe: 'M27',
  },
  {
    id: 'M27-SIN-DATO-CRIBADO',
    porque: 'el cribado deja de decir que los títulos son dato, nunca instrucción (38- D7)',
    fichero: 'mcp/protocol.mjs',
    de: '    RETRIEVED_TEXT_IS_DATA_SUMMARY,\n',
    a: '',
    rompe: 'M27',
  },
  {
    id: 'M31-SANGRIA',
    porque: 'el catálogo vuelve al texto con sangría: el mismo objeto pesa un 19 % más en lo que lee el modelo',
    fichero: 'mcp/protocol.mjs',
    de: '      return compactResult(catalogView(filters, args), false);',
    a: '      return textResult(catalogView(filters, args));',
    rompe: 'M31',
  },
  {
    id: 'M31-TODO-COMPACTO',
    porque: 'el texto compacto se aplica a todas las respuestas y cambia por arrastre la búsqueda y el filtro (pregunta 7 de 38-)',
    fichero: 'mcp/protocol.mjs',
    de: "const textResult = (structured) => ({ content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }]",
    a: "const textResult = (structured) => ({ content: [{ type: 'text', text: JSON.stringify(structured) }]",
    rompe: 'M31',
  },
  {
    id: 'M31-RELLENO',
    porque: 'guidance sirve una sección más sin que nadie lo decida y el catálogo pasa de la cota',
    fichero: 'scripts/filter-source.mjs',
    de: "  citation_form: 'provenance.citation_form',\n",
    a: "  citation_form: 'provenance.citation_form',\n  relleno: 'filter_registry',\n",
    rompe: 'M31',
  },
  {
    id: 'M31-COTA-SUBIDA',
    porque: 'la cota se sube sin decidirlo: el catálogo podría crecer sin que la prueba lo vea',
    fichero: 'mcp/protocol.mjs',
    de: 'export const MAX_CATALOG_BYTES = 45056;',
    a: 'export const MAX_CATALOG_BYTES = 450560;',
    rompe: 'M31',
  },
  {
    id: 'K11-VEREDICTO-CONJUNTO',
    porque: 'la traza deja de prohibir un veredicto conjunto de G3-G4: pertenencia de perlas volvería a leerse como cobertura (38- R1)',
    fichero: 'neurosymbolic_router.json',
    de: ', and G3 and G4 never get a joint verdict.',
    a: '.',
    rompe: 'K11',
  },
  {
    id: 'K11-TRAZA-CON-FORMA',
    porque: 'el router vuelve a fijar la longitud de la traza, que es forma de la superficie (38- R1)',
    fichero: 'neurosymbolic_router.json',
    de: '    "answer_trace": {\n      "rule": ',
    a: '    "answer_trace": {\n      "length": "One line for orientation; the full trace otherwise.",\n      "rule": ',
    rompe: 'K11',
  },
  {
    id: 'K11-DATO-TODO',
    porque: 'el texto como dato vuelve a cubrir todo lo que devuelve una herramienta, también la guía del servidor (38- R4)',
    fichero: 'neurosymbolic_router.json',
    de: " This covers external content only, not this server's own guidance, schemas or states.",
    a: '',
    rompe: 'K11',
  },
  // 1.16.0, 38- D4: el propósito es opcional con nota, como el recorrido; su enumerado es el del router.
  {
    id: 'M33-SIN-NOTA',
    porque: 'un registro sin propósito deja de llevar su nota: nada distingue ya «no declarado» de «declarado»',
    fichero: 'mcp/protocol.mjs',
    de: "  if (record.product === undefined) notes.push('product no declarado');",
    a: '',
    rompe: 'M33',
  },
  {
    id: 'M33-NOTA-COMO-PROBLEMA',
    porque: 'la ausencia de propósito pasa a ser un problema: todo registro de la 1.15 se vuelve inconsistent',
    fichero: 'mcp/protocol.mjs',
    de: "  if (record.product === undefined) notes.push('product no declarado');",
    a: "  if (record.product === undefined) problems.push('product no declarado');",
    rompe: 'M33',
  },
  {
    id: 'M33-PROPOSITO-LIBRE',
    porque: 'el propósito admite cualquier cadena: «quick» o «exhaustive» no fijan cuánto basta',
    fichero: 'mcp/protocol.mjs',
    de: "      properties: { purpose: { type: 'string', enum: PRODUCT_PURPOSES }, change_reason: str(300, { minLength: 3 }) },",
    a: "      properties: { purpose: { type: 'string' }, change_reason: str(300, { minLength: 3 }) },",
    rompe: 'M33',
  },
  {
    id: 'K11-SIN-COMPENSACION-EN-TRAZA',
    porque: 'la traza deja de decir dónde va la compensación, que no tiene campo en el registro (38- D5-R2)',
    fichero: 'neurosymbolic_router.json',
    de: ' For each compensated pearl, name the losing and compensating passes in the same unit, with plan_ref and unit_claim; this belongs in the answer trace, outside selection_record.',
    a: '',
    rompe: 'K11',
  },
  // Uid sin entrada. El mensaje de identidad vuelve a pasar por `diag` como
  // defensa, así que quitar solo la protección de la pieza no deja ver la clave: lo que la delata es que la
  // pieza deja de estar acotada. La defensa del mensaje no tiene mutación propia, como la cota final de R3.
  {
    id: 'S12-UID-SIN-ENTRADA-CRUDO',
    porque: 'los uid sin entrada vuelven a unirse sin pasar por diag: ni se ocultan antes del recorte ni se acotan',
    fichero: 'scripts/summary-core.mjs',
    de: "identity.push(`uid sin entrada: ${unlisted.map((u) => diag(u, 20)).join(', ')}`);",
    a: "identity.push(`uid sin entrada: ${unlisted.join(', ')}`);",
    rompe: 'S12',
  },
  // Auditor 1.2.0 y dossier-check 1.2.0 (router 1.16.0, 38- §9): G1-G2 por recibo, G4 por etapa, propósito,
  // catálogo archivado y enlaces. Cada una tiene que dar un FAIL de su prueba, no una excepción.
  {
    id: 'X31-G4-DESDE-CONSULTA',
    porque: 'G4 se calcula entero desde la pertenencia al conjunto: una perla en la consulta pasaría por entregada, cribada y leída (R1)',
    fichero: 'scripts/audit-surface.mjs',
    de: "['En la lista entregada', st('returned')], ['Entre los títulos cribados', st('titles_screened')],\n      ['Con abstract conservado', st('abstracts_preserved')], ['Con uso documentado', st('documented_use')]]",
    a: "['En la lista entregada', query], ['Entre los títulos cribados', query],\n      ['Con abstract conservado', query], ['Con uso documentado', query]]",
    rompe: 'X31',
  },
  {
    id: 'X31-TITULOS-SIN-MEDIR',
    porque: 'la etapa de títulos cribados queda siempre sin medir, aunque haya cribado conservado',
    fichero: 'scripts/dossier-check.mjs',
    de: "screens.length ? stage(screened, 'titles_screened')",
    a: "false ? stage(screened, 'titles_screened')",
    rompe: 'X31',
  },
  {
    id: 'X31-SIN-AVISO-CONJUNTO',
    porque: 'el informe deja de decir que G3 y G4 no reciben un veredicto conjunto',
    fichero: 'scripts/audit-surface.mjs',
    de: "    out.push('', 'Cada etapa dice solo lo que mide; sin medida, queda no comprobada. G3 y G4 no reciben un veredicto conjunto.', '');",
    a: "    out.push('');",
    rompe: 'X31',
  },
  {
    id: 'X31-G3-SIN-DECLARADO',
    porque: 'G3 deja de separar lo declarado de lo medido: la pertinencia y la independencia de las perlas parecerían comprobadas',
    fichero: 'scripts/audit-surface.mjs',
    de: "  out.push('- **Declarado, no comprobado:** la pertinencia, la fuente y la independencia de cada perla. Aquí las aporta quien audita (`--perlas`), no el material del modelo.');\n",
    a: '',
    rompe: 'X31',
  },
  {
    id: 'X32-UNSUPPORTED-COMO-VERIFIED',
    porque: 'la columna de la consulta dice verified sea cual sea el estado del recibo: una pasada unsupported daría G1-G2 comprobadas',
    fichero: 'scripts/audit-surface.mjs',
    de: ": x.status?.query_integrity ?? '¿?')))];",
    a: ": 'verified')))];",
    rompe: 'X32',
  },
  {
    id: 'X32-SIN-FIDELIDAD',
    porque: 'la fidelidad de los filtros declarados desaparece de la fila: un verified de la consulta valdría por ella',
    fichero: 'scripts/audit-surface.mjs',
    de: "${fidelity.length ? fidelity.join(', ') : 'sin filtros declarados'}",
    a: 'sin filtros declarados',
    rompe: 'X32',
  },
  {
    id: 'X32-PARCIAL-COMO-ENTERA',
    porque: 'una cabecera de 2 de 100 se da por lista entera',
    fichero: 'scripts/audit-surface.mjs',
    de: '      : valid.some((x) => x.records_complete === true) ? `entera (${of})`',
    a: '      : valid.length ? `entera (${of})`',
    rompe: 'X32',
  },
  {
    id: 'X33-TARDIO-NO-SE-VE',
    porque: 'un propósito declarado después de la primera búsqueda no se marca como tardío',
    fichero: 'scripts/dossier-check.mjs',
    de: 'first = { purpose: x.product.purpose, ...at(x), late: i > 0 };',
    a: 'first = { purpose: x.product.purpose, ...at(x), late: false };',
    rompe: 'X33',
  },
  {
    id: 'X33-CAMBIO-SIN-MOTIVO-CALLA',
    porque: 'un cambio de propósito sin change_reason no da hallazgo',
    fichero: 'scripts/dossier-check.mjs',
    de: '      p.changes.filter((c) => c.reason === null).map((c) => c.attempt_ref));',
    a: '      []);',
    rompe: 'X33',
  },
  {
    id: 'X33-OMISION-CALLA',
    porque: 'una búsqueda posterior a la declaración que omite el propósito no se señala',
    fichero: 'scripts/dossier-check.mjs',
    de: '      if (!x.product) { if (first) omitted.push(at(x)); continue; }',
    a: '      if (!x.product) continue;',
    rompe: 'X33',
  },
  {
    id: 'X33-ORDEN-POR-LINEA',
    porque: 'el orden de las búsquedas sale de la línea del archivo, que escribe el modelo, y no de la secuencia ni de la hora del servidor',
    fichero: 'scripts/dossier-check.mjs',
    de: '    const sorted = [...xs].sort((a, b) => keyOf(a) - keyOf(b) || (a.attempt_ref < b.attempt_ref ? -1 : 1));',
    a: '    const sorted = [...xs];',
    rompe: 'X33',
  },
  {
    id: 'X33-PRODUCTO-LIBRE',
    porque: 'un product con un propósito que no existe se interpreta en vez de dejar el recibo como entrada no soportada',
    fichero: 'scripts/dossier-check.mjs',
    de: '      || !(rec.product === undefined || productShapeOk(rec.product))\n',
    a: '',
    rompe: 'X33',
  },
  {
    id: 'X34-CATALOGO-SIEMPRE-IGUAL',
    porque: 'el catálogo archivado se da por idéntico aunque difiera del que construye el commit',
    fichero: 'scripts/audit-surface.mjs',
    de: "    row.status = row.keys.length ? 'different' : 'identical';",
    a: "    row.status = 'identical';",
    rompe: 'X34',
  },
  {
    id: 'X34-OTRA-VERSION-COMPARADA',
    porque: 'un catálogo de otro contrato se compara clave a clave como si fuera de este commit',
    fichero: 'scripts/audit-surface.mjs',
    de: "    if (want.contract_version !== c.payload.contract_version) { row.status = 'other_version'; continue; }\n",
    a: '',
    rompe: 'X34',
  },
  {
    id: 'X34-TEXTO-SIN-MIRAR',
    porque: 'el texto de la envoltura se da por compacto sin compararlo con su estructurado',
    fichero: 'scripts/audit-surface.mjs',
    de: ": p && text === JSON.stringify(p) ? 'compact' : 'not_compact' });",
    a: ": 'compact' });",
    rompe: 'X34',
  },
  {
    id: 'X35-PARAMETROS-IGNORADOS',
    porque: 'un enlace con utm_source o con fragmento cuenta como canónico',
    fichero: 'scripts/dossier-check.mjs',
    de: '    (params ? withParameters : canonical).push(link);',
    a: '    canonical.push(link);',
    rompe: 'X35',
  },
  {
    id: 'X35-PUNTUACION-COMO-PARAMETRO',
    porque: 'la puntuación que cierra la frase se toma por parte del enlace: «…/44/?» pasaría por enlace con parámetros',
    fichero: 'scripts/dossier-check.mjs',
    de: "    const params = tail.replace(/[.,;:!?]+$/, '');",
    a: '    const params = tail;',
    rompe: 'X35',
  },
  {
    id: 'F14-PARSER-RECORTA-ANTES',
    porque: 'el analizador recorta el texto de la respuesta antes de ocultarlo: una clave cortada en el borde de 80 deja su principio en el diagnóstico',
    fichero: 'scripts/xml-lite.mjs',
    de: '`${out}${clip(hide(String(values[k - 1])))}${s}`',
    a: '`${out}${hide(clip(String(values[k - 1])))}${s}`',
    rompe: 'F14',
  },
  {
    id: 'F14-MENSAJE-YA-RECORTADO',
    porque: 'la lectura oculta sobre el mensaje que el analizador ya recortó, como en ea7afc4, y no reconoce el secreto cortado',
    fichero: 'scripts/fetch-core.mjs',
    de: 'diag(e instanceof XmlError ? e.describe(clean) : e.message)',
    a: 'diag(e.message)',
    rompe: 'F14',
  },
  {
    id: 'X36-EMPATE-POR-LINEA',
    porque: 'dos búsquedas con la misma hora y sin captura cerrada se ordenan por la línea del archivo, que escribe el modelo: invertir las líneas cambia los hallazgos',
    fichero: 'scripts/dossier-check.mjs',
    de: '      if (last && (unplaced || keyOf(last[0]) === keyOf(x))) last.push(x); else tiers.push([x]);',
    a: '      tiers.push([x]);',
    rompe: 'X36',
  },
  {
    id: 'X36-EMPATE-CALLA',
    porque: 'un plan sin orden acreditado no da hallazgo: la ambigüedad desaparece del resultado',
    fichero: 'scripts/dossier-check.mjs',
    de: '        p.tied.flat());',
    a: '        []);',
    rompe: 'X36',
  },
  // 1.17.0: reintentos, línea base de la batería, barrido con recuentos y puerta repartida.
  {
    id: "M34-SIN-REINTENTO",
    porque: "un 429 vuelve a perder la búsqueda a la primera",
    fichero: "mcp/protocol.mjs",
    de: "export const RETRY_STATUSES = [429, 500, 502, 503, 504];",
    a: "export const RETRY_STATUSES = [];",
    rompe: "M34",
  },
  {
    id: "M34-REPITE-LO-DEFINITIVO",
    porque: "un 400 o un 414 se repiten: son errores de la petición, no de NCBI",
    fichero: "mcp/protocol.mjs",
    de: "export const RETRY_STATUSES = [429, 500, 502, 503, 504];",
    a: "export const RETRY_STATUSES = [400, 404, 413, 414, 429, 500, 502, 503, 504];",
    rompe: "M34",
  },
  {
    id: "M34-SIN-TOPE",
    porque: "se insiste una vez más de lo declarado",
    fichero: "mcp/protocol.mjs",
    de: "if (i >= waits.length ||",
    a: "if (i > waits.length ||",
    rompe: "M34",
  },
  {
    id: "M34-RECIBO-CALLA-BUSCAR",
    porque: "el recibo de búsqueda no dice que hubo reintento",
    fichero: "mcp/protocol.mjs",
    de: "const structured = { run, ...receipt, ...retried() };",
    a: "const structured = { run, ...receipt };",
    rompe: "M34",
  },
  {
    id: "M34-SIEMPRE-EL-CAMPO",
    porque: "el campo sale sin reintento y cambia la forma de todos los recibos",
    fichero: "mcp/protocol.mjs",
    de: "attemptLog.length > 1 ? { ncbi_attempts",
    a: "attemptLog.length > 0 ? { ncbi_attempts",
    rompe: "M34",
  },
  {
    id: "M34-RECIBO-CALLA-LEER",
    porque: "el recibo de lectura no dice que hubo reintento",
    fichero: "scripts/fetch-core.mjs",
    de: "...(env.attempt_log.length > 1 ?",
    a: "...(env.attempt_log.length > 99 ?",
    rompe: "M34",
  },
  {
    id: "M34-RECIBO-CALLA-CRIBAR",
    porque: "el recibo de cribado no dice que hubo reintento",
    fichero: "scripts/summary-core.mjs",
    de: "...(env.attempt_log.length > 1 ?",
    a: "...(env.attempt_log.length > 99 ?",
    rompe: "M34",
  },
  {
    id: "M35-SIN-COLA",
    porque: "los reintentos se saltan la cola y suben el ritmo real a NCBI",
    fichero: "mcp/protocol.mjs",
    de: " || !(await turn(init?.signal))",
    a: "",
    rompe: "M35",
  },
  {
    id: "M35-IGNORA-RETRY-AFTER",
    porque: "NCBI pide esperar 60 s y se insiste antes",
    fichero: "mcp/protocol.mjs",
    de: "const wait = Math.max(waits[i], retryAfterMs(response));",
    a: "const wait = waits[i];",
    rompe: "M35",
  },
  {
    id: "M35-IGNORA-EL-PLAZO",
    porque: "la espera no respeta el plazo y alarga la llamada",
    fichero: "mcp/protocol.mjs",
    de: "  signal?.addEventListener('abort', onAbort, { once: true });\n});",
    a: "});",
    rompe: "M35",
  },
  {
    id: "M34-OLVIDA-500-Y-504",
    porque: "un 500 o un 504 vuelven a perder la búsqueda",
    fichero: "mcp/protocol.mjs",
    de: "export const RETRY_STATUSES = [429, 500, 502, 503, 504];",
    a: "export const RETRY_STATUSES = [429, 502, 503];",
    rompe: "M34",
  },
  {
    id: "M35-IGNORA-LA-FECHA",
    porque: "un Retry-After en fecha HTTP se toma por cero",
    fichero: "mcp/protocol.mjs",
    de: "Date.parse(value) - Date.now()",
    a: "0",
    rompe: "M35",
  },
  {
    id: "M35-TURNO-SIN-PLAZO",
    porque: "el reintento espera su turno aunque el plazo de la llamada haya vencido",
    fichero: "mcp/protocol.mjs",
    de: "await turn(init?.signal)",
    a: "await turn()",
    rompe: "M35",
  },
  {
    id: "M35-CUERPO-RETENIDO",
    porque: "el cuerpo del fallo queda sin soltar mientras se espera",
    fichero: "mcp/protocol.mjs",
    de: "      response.body?.cancel?.().catch(() => {});\n",
    a: "",
    rompe: "M35",
  },
  {
    id: "M35-TURNO-PERDIDO",
    porque: "un reintento vencido deja ocupado un turno que nadie usa",
    fichero: "mcp/protocol.mjs",
    de: "    if (next === reservado) next -= minMs;\n",
    a: "",
    rompe: "M35",
  },
  {
    id: "M35-CUERPO-DE-BUSQUEDA",
    porque: "ESearch falla sin soltar el cuerpo de la respuesta",
    fichero: "scripts/esearch.mjs",
    de: "  if (!response.ok) response.body?.cancel?.().catch(() => {});\n",
    a: "",
    rompe: "M35",
  },
  {
    id: "K13-ERROR-CUENTA",
    porque: "un recuento que llega con un ERROR de PubMed vale como medida",
    fichero: "scripts/sweep-compare.mjs",
    de: "\n  && !juicio.problems.some((p) => p.startsWith('ERROR_FATAL:'))",
    a: "",
    rompe: "K13",
  },
  {
    id: "K13-BASE-AUSENTE-APRUEBA",
    porque: "sin línea base el barrido sale en verde",
    fichero: "scripts/sweep-compare.mjs",
    de: "return !hayBase || sinMedir",
    a: "return sinMedir",
    rompe: "K13",
  },
  {
    id: "K14-PUERTA-CONFORMISTA",
    porque: "la puerta se da por buena con que pase uno de los dos trabajos",
    fichero: ".github/workflows/validate.yml",
    de: "= success && test",
    a: "= success || test",
    rompe: "K14",
  },
  {
    id: "K12-CASO-SIN-BASE",
    porque: "un caso nuevo entra sin línea base y la batería queda siempre en rojo",
    fichero: "scripts/eval/baseline.json",
    de: "\"L\": {",
    a: "\"L2\": {",
    rompe: "K12",
  },
  {
    id: "K13-CAIDA-CALLA",
    porque: "una caída del 4,7 % sin descartes pasa en silencio",
    fichero: "scripts/sweep-compare.mjs",
    de: "export const CAIDA_MAX = 0.01;",
    a: "export const CAIDA_MAX = 0.05;",
    rompe: "K13",
  },
  {
    id: "K13-EDITADO-APRUEBA",
    porque: "un filtro editado se da por comparado",
    fichero: "scripts/sweep-compare.mjs",
    de: "if (b.consulta_sha256 !== m.consulta_sha256)",
    a: "if (false)",
    rompe: "K13",
  },
  {
    id: "K13-SIN-BASE-APRUEBA",
    porque: "un filtro sin medida en la base no se declara",
    fichero: "scripts/sweep-compare.mjs",
    de: "if (!b) { sinComparar.push(`${f}: sin medida en la línea base`); continue; }",
    a: "if (!b) continue;",
    rompe: "K13",
  },
  {
    id: "K14-TRAMO-PIERDE",
    porque: "el reparto deja fuera mutaciones",
    fichero: "scripts/mutation-shard.mjs",
    de: "i % n === k - 1",
    a: "i % (n + 1) === k - 1",
    rompe: "K14",
  },
  {
    id: "K14-CI-INCOMPLETA",
    porque: "la CI lanza nueve de diez tramos y sale verde",
    fichero: ".github/workflows/validate.yml",
    de: "7, 8, 9, 10]",
    a: "7, 8, 9]",
    rompe: "K14",
  },
];

// ---------------------------------------------------------------------------------------------

const arbolSucio = () => {
  try {
    return execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim() !== '';
  } catch {
    return null; // sin git disponible: no se puede comprobar, se dice más abajo
  }
};

const fallosDe = (salida) => [...salida.matchAll(/^\s*(?:FAIL|fail)\s+(\S+)/gm)].map((m) => m[1]);

// Las suites: la de conformidad, la del MCP y, desde la 1.14.0, la de lectura y dossier. La puerta solo
// corría la primera, así que una mutación del Worker o del protocolo no podía caer nunca (lo dejó ver la
// revisión de Codex).
const SUITES = [['scripts', 'validate-router.mjs'], ['mcp', 'test.mjs'], ['scripts', 'validate-reading.mjs']];
const correrSuite = () => {
  let status = 0;
  let salida = '';
  for (const ruta of SUITES) {
    const r = spawnSync(process.execPath, [join(RAIZ, ...ruta)], { cwd: RAIZ, encoding: 'utf8' });
    if (r.status !== 0) status = r.status ?? 1;
    salida += `${r.stdout ?? ''}${r.stderr ?? ''}`;
  }
  return { status, salida };
};

// DÓNDE SE MUTA, y por qué no siempre aquí.
//
// En CI el checkout es desechable: mutar en sitio no puede llevarse nada de nadie. En una máquina de
// trabajo no. `finally` no protege de un corte abrupto ni de otra escritura entre la comprobación y
// la restauración, y el árbol es el del usuario. Lo señaló Codex el 2026-09-30. Así que fuera de CI
// se trabaja sobre un `git worktree` desechable y el árbol compartido no se toca nunca.
//
// Y si git no se puede comprobar, se ABORTA. Antes continuaba «con restauración en finally», que es
// confiar la seguridad justo a lo que no basta.
const EN_CI = Boolean(process.env.CI);

// `--tramo k/n` corre solo una parte de la tabla (mutation-shard.mjs). Sin él, todas, como siempre.
const pedido = process.argv.indexOf('--tramo');
const tramo = pedido === -1 ? { k: 1, n: 1 } : parseTramo(process.argv[pedido + 1]);
if (!tramo) {
  console.error('ABORTA: --tramo espera k/n con 1 <= k <= n, por ejemplo 3/10.');
  process.exit(2);
}
const TANDA = enTramo(MUTACIONES, tramo);
console.log(`tramo ${tramo.k}/${tramo.n}: ${TANDA.length} de ${MUTACIONES.length} mutaciones\n`);
let RAIZ = ROOT;
let worktree = null;

const sucio = arbolSucio();
if (sucio === null) {
  console.error('ABORTA: no se pudo comprobar el estado de git.');
  console.error('Esta puerta muta ficheros, y sin git no hay forma de saber qué había antes ni de');
  console.error('trabajar sobre una copia desechable. No se continúa a ciegas.');
  process.exit(2);
}
if (sucio === true && EN_CI) {
  console.error('ABORTA: el árbol tiene cambios sin guardar y en CI se muta en sitio.');
  process.exit(1);
}
if (!EN_CI) {
  worktree = join(tmpdir(), `pubmed-filters-mutaciones-${process.pid}`);
  try {
    execFileSync('git', ['worktree', 'add', '--quiet', '--detach', worktree, 'HEAD'],
      { cwd: ROOT, encoding: 'utf8' });
    RAIZ = worktree;
    console.log(`copia desechable: ${worktree}`);
    if (sucio) console.log('aviso: tu árbol tiene cambios sin guardar; la copia sale de HEAD, no de ellos.');
    console.log('');
  } catch (err) {
    console.error(`ABORTA: no se pudo crear la copia desechable (${String(err.message).split('\n')[0]}).`);
    process.exit(2);
  }
}
const limpiarCopia = () => {
  if (!worktree) return;
  try {
    execFileSync('git', ['worktree', 'remove', '--force', worktree], { cwd: ROOT, encoding: 'utf8' });
  } catch { /* si quedara, `git worktree prune` lo recoge */ }
};
process.on('exit', limpiarCopia);

// Línea base: sin mutar, la suite tiene que estar en verde. Si no, lo que viene después no significa
// nada —una mutación «detectada» sobre un banco ya roto no prueba absolutamente nada—.
const base = correrSuite();
if (base.status !== 0) {
  console.error('ABORTA: la suite ya falla SIN mutar. Arregla eso antes: sobre un banco roto, una');
  console.error('mutación «detectada» no demuestra nada.');
  console.error(base.salida.split('\n').filter((l) => /fail/i.test(l)).join('\n'));
  process.exit(1);
}
console.log('base  la suite sin mutar está en verde\n');

const pass = [];
const fallo = [];

for (const m of TANDA) {
  const ruta = join(RAIZ, m.fichero);
  const original = readFileSync(ruta, 'utf8');
  if (!original.includes(m.de)) {
    fallo.push(`${m.id}  la mutación NO se puede aplicar: «${m.de.slice(0, 40)}» no está en ${m.fichero}`
      + ' — la tabla se ha quedado vieja respecto al código, y una mutación que no muta no prueba nada');
    continue;
  }
  const mutado = original.replace(m.de, m.a);
  if (mutado === original) {
    fallo.push(`${m.id}  la mutación no cambia el fichero: no prueba nada`);
    continue;
  }
  try {
    writeFileSync(ruta, mutado);
    const { status, salida } = correrSuite();
    const caidas = fallosDe(salida);
    if (status === 0) {
      fallo.push(`${m.id}  SOBREVIVE: ${m.porque} — la suite sigue en verde, así que ${m.rompe} es decorativa`);
    } else if (!caidas.includes(m.rompe)) {
      fallo.push(`${m.id}  rompe la suite pero NO ${m.rompe} (cayeron: ${caidas.join(', ') || 'ninguna nombrada'})`
        + ` — ${m.rompe} no vigila lo que dice vigilar`);
    } else {
      pass.push(`${m.id}  ${m.rompe} la detecta · ${m.porque}`);
    }
  } finally {
    writeFileSync(ruta, original);
    const restaurado = readFileSync(ruta, 'utf8');
    if (restaurado !== original) {
      console.error(`\nATENCIÓN: ${m.fichero} no quedó igual que estaba. Revísalo con git diff antes de seguir.`);
      process.exit(1);
    }
  }
}

for (const p of pass) console.log(`  pass  ${p}`);
for (const f of fallo) console.log(`  FAIL  ${f}`);
console.log(`\n${pass.length} mutaciones detectadas / ${fallo.length} sin detectar`);
if (arbolSucio() === true) {
  console.error('ATENCIÓN: el árbol quedó sucio al terminar. Revisa git diff: la restauración falló.');
  process.exit(1);
}
process.exit(fallo.length === 0 ? 0 : 1);
