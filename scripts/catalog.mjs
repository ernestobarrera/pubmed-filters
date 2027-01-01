#!/usr/bin/env node
/**
 * Genera el catálogo de filtros: qué existe en el repositorio y qué papel juega cada uno.
 *
 *   node scripts/catalog.mjs            escribe filters/catalog.json
 *   node scripts/catalog.mjs --check    sale 1 si el fichero no coincide con lo que se generaría
 *   node scripts/catalog.mjs --desde origin/main   sale 1 si una consulta es otra que en esa referencia y no lo dice
 *
 * POR QUÉ EXISTE. El registro del router cubre 32 de 49 filtros de recuperación y su regla
 * `registry_is_a_subset` mandaba «leer el índice del repositorio» antes de concluir que no hay filtro.
 * Ese índice no existía, y GitHub Pages no lista carpetas: desde una superficie conversacional, un
 * filtro no registrado era inencontrable (medido el 2026-10-16). Y aunque se encontrara, la carpeta no
 * dice cómo componerlo: `scope/` mezcla geografía, diseño, dominio, una lista de revistas y
 * exclusiones. Este catálogo da las dos cosas: qué hay, y su papel por defecto.
 *
 * QUÉ ES GENERADO Y QUÉ NO. Todo sale de los ficheros (cabecera `#`, bloque de metadatos, consulta) y
 * de `journal_filters_data.js`, salvo el papel, que no se puede deducir: lo declara el router en
 * `filter_catalog.role_of` y su significado en `composition.roles`. Un solo dueño por dato.
 *
 * QUÉ NO AFIRMA. `validation` resume lo que dice la cabecera (elaboración propia, adaptado de una
 * referencia, o referencia citada). Una referencia citada no prueba que el fichero sea la versión
 * validada: para eso hay que leer el filtro y su artículo.
 *
 * NINGUNA CONSULTA CAMBIA EN SILENCIO. Si la consulta cambia y el filtro no declara una versión nueva con
 * su fecha, su cambio y su motivo, el catálogo no se escribe. Como el catálogo se puede editar a mano, la CI
 * lo repite contra git (--desde). No juzga si la explicación es cierta. Nace el
 * 2027-01-01: cuatro filtros se habían corregido el 2026-10-01 y su cabecera no lo decía.
 */

import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseFilter, parseMetadata, isNegation, hasEmbeddedDateLimit } from './parse-filter.mjs';

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const CATALOG_PATH = 'filters/catalog.json';
export const RETRIEVAL_DIRS = ['methodology', 'clinical', 'scope'];

const header = (text, key) => {
  const re = new RegExp(`^\\s*#\\s*${key}\\s*:\\s*(.*)$`, 'im');
  return (text.match(re)?.[1] ?? '').trim() || null;
};

const pairOf = (path, all) => {
  const m = path.match(/^(.*)_(sensible|especifico)\.txt$/);
  if (!m) {
    const narrow = path.replace(/\.txt$/, '_especifico.txt');
    return all.includes(narrow) ? narrow : null;
  }
  const other = `${m[1]}_${m[2] === 'sensible' ? 'especifico' : 'sensible'}.txt`;
  if (all.includes(other)) return other;
  // gpc.txt es la versión amplia y conserva su nombre: lo llevan enlaces y búsquedas guardadas
  return m[2] === 'especifico' && all.includes(`${m[1]}.txt`) ? `${m[1]}.txt` : null;
};

const later = (a, b) => {
  const [x, y] = [a, b].map((v) => String(v).split('.').map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

/** Qué filtros modificados no lo dicen: la consulta es otra y no declaran versión posterior, cambio y motivo. */
export function undeclaredChanges(before, after) {
  const old = new Map((before?.filters ?? []).map((f) => [f.path, f]));
  return after.filters.filter((f) => {
    const was = old.get(f.path);
    if (!was?.query_sha256 || was.query_sha256 === f.query_sha256) return false;
    const m = f.maintenance, prev = was.maintenance;
    return !m?.reason || !m.change || !later(m.version, prev?.version ?? '0') || !(m.updated >= (prev?.updated ?? ''));
  }).map((f) => f.path);
}

export function buildCatalog(root = HERE) {
  const read = (p) => readFileSync(join(root, p), 'utf8');
  const router = JSON.parse(read('neurosymbolic_router.json'));
  const roleOf = router.filter_catalog?.role_of ?? {};
  const registryKey = {};
  for (const [cat, items] of Object.entries(router.filter_registry)) {
    for (const [k, p] of Object.entries(items)) registryKey[p] = `${cat}.${k}`;
  }

  const paths = RETRIEVAL_DIRS.flatMap((d) => readdirSync(join(root, 'filters', d))
    .filter((f) => f.endsWith('.txt')).sort().map((f) => `filters/${d}/${f}`));

  const filters = paths.map((path) => {
    const text = read(path);
    const query = parseFilter(text);
    const meta = parseMetadata(text);
    const m = meta?.maintenance ?? null;
    const reference = header(text, 'Referencia completa') ?? meta?.validation?.reference ?? null;
    return {
      path,
      family: path.split('/')[1],
      title: header(text, 'Filtro'),
      description: header(text, 'Descripci[oó]n'),
      role: roleOf[path] ?? null,
      registry_key: registryKey[path] ?? null,
      pair: pairOf(path, paths),
      exclusion: isNegation(query),
      embedded_date_limit: hasEmbeddedDateLimit(query),
      validation: /propia/i.test(text) ? 'author_made'
        : m || /adaptad|adaptaci[oó]n|filtro modificado|modificado(:| del?\b)/i.test(text) ? 'adapted_from_reference' : 'reference_cited',
      maintenance: m,
      reference,
      metrics: meta?.validation?.metrics ?? null,
      query_sha256: createHash('sha256').update(query, 'utf8').digest('hex'),
    };
  });

  const js = read('journal_filters_data.js');
  const jr = JSON.parse(js.slice(js.indexOf('{'), js.indexOf('\n};') + 2));
  const journals = Object.entries(jr).sort(([a], [b]) => a.localeCompare(b)).map(([id, j]) => ({
    id,
    path: `filters/journals/${id}.txt`,
    name: j.name ?? null,
    description: j.description ?? null,
    journal_count: j.journalCount ?? null,
    role: 'editorial',
  }));

  return {
    what: 'Every retrieval filter and journal list in this repository, with its default role. Generated by scripts/catalog.mjs; do not edit by hand.',
    contract_version: router.conformance?.contract_version ?? null,
    roles: 'Defined in neurosymbolic_router.json composition.roles. The role is a default: the question decides (composition.facet_roles).',
    validation_values: {
      author_made: 'The header says it is the author\'s own work. Never present it as validated.',
      adapted_from_reference: 'Adapted from a published filter. The stored version is not the validated one: cite it as adapted, with any metrics as those of the original. maintenance says what was changed, when and why; without it, the change was not recorded, and that is what to say.',
      reference_cited: 'The header cites a reference. That alone does not prove the stored version is the validated one.',
    },
    counts: { retrieval_filters: filters.length, journal_lists: journals.length },
    filters,
    journal_lists: journals,
  };
}

export const serialize = (catalog) => `${JSON.stringify(catalog, null, 2)}\n`;

/** Los filtros tal como estaban en una referencia de git. Si es el propio HEAD, en su padre. */
function filtersAt(ref) {
  const git = (...a) => execFileSync('git', a, { cwd: HERE, encoding: 'utf8', maxBuffer: 1 << 26 });
  const base = git('rev-parse', ref).trim() === git('rev-parse', 'HEAD').trim() ? 'HEAD^' : git('merge-base', ref, 'HEAD').trim();
  return { filters: git('ls-tree', '-r', '--name-only', base, ...RETRIEVAL_DIRS.map((d) => `filters/${d}/`)).split('\n')
    .filter((p) => p.endsWith('.txt')).map((path) => {
      const text = git('show', `${base}:${path}`);
      return { path, maintenance: parseMetadata(text)?.maintenance ?? null, query_sha256: createHash('sha256').update(parseFilter(text), 'utf8').digest('hex') };
    }) };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const fresh = serialize(buildCatalog());
  const target = join(HERE, CATALOG_PATH);
  const desde = process.argv.indexOf('--desde');
  if (desde !== -1) {
    const before = filtersAt(process.argv[desde + 1]);
    const silent = undeclaredChanges(before, JSON.parse(fresh));
    if (!before.filters.length || silent.length) {
      console.error(silent.length ? `Consulta cambiada sin versión nueva, fecha, cambio y motivo: ${silent.join(', ')}` : 'No hay filtros en esa referencia: no se ha podido comparar.');
      process.exit(1);
    }
    console.log(`${before.filters.length} filtros comparados: ninguna consulta ha cambiado sin decirlo.`);
  } else if (process.argv.includes('--check')) {
    const current = existsSync(target) ? readFileSync(target, 'utf8').replace(/\r\n/g, '\n') : '';
    if (current !== fresh) {
      console.error(`${CATALOG_PATH} no coincide con lo generado: node scripts/catalog.mjs`);
      process.exit(1);
    }
    console.log(`${CATALOG_PATH} al día.`);
  } else {
    const before = existsSync(target) ? JSON.parse(readFileSync(target, 'utf8')) : null;
    const silent = undeclaredChanges(before, JSON.parse(fresh));
    if (silent.length) {
      console.error(`La consulta cambió y el filtro no lo dice. Sube maintenance.version y escribe updated, change y reason en: ${silent.join(', ')}`);
      process.exit(1);
    }
    writeFileSync(target, fresh);
    console.log(`${CATALOG_PATH}: ${JSON.parse(fresh).counts.retrieval_filters} filtros y ${JSON.parse(fresh).counts.journal_lists} listas de revistas.`);
  }
}
