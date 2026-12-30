/**
 * Compara un barrido de los filtros con su línea base (1.17.0). Función pura, sin red ni disco: la usa
 * `sweep-filters.mjs` y la prueba la suite (K13).
 *
 * POR QUÉ. Hasta la 1.16 la base solo guardaba los términos que PubMed descartaba, así que un filtro que
 * cambia de significado SIN perder ningún término pasaba en silencio. El caso real: MeSH 2027 retira el tipo
 * «Clinical Conference» y lo funde con «Case Reports»; simulado el 2026-12-30, `horizon.txt` pasaba de
 * 425.292 a 405.479 registros con el diagnóstico limpio. Ahora la base guarda también el recuento, la huella
 * de la traducción y la versión diaria de PubMed.
 *
 * Qué es aviso y qué no:
 *  - una CAÍDA de más del 1 % (y de más de 20 registros) es aviso: un filtro que nadie toca casi solo crece;
 *  - una SUBIDA de más del 25 % por encima de lo que creció PubMed es aviso, por si un término se ha abierto;
 *  - una TRADUCCIÓN distinta sin cambio de recuento solo se cuenta: tras el cambio anual de MeSH es normal;
 *  - un filtro editado, nuevo o sin medida en la base no se puede comparar. No es un aprobado: es inconcluso.
 */

export const CAIDA_MAX = 0.01;
export const CAIDA_MIN_REGISTROS = 20;
export const SUBIDA_MAX = 0.25;

/**
 * ¿Sirve de medida esta respuesta? `juicio` es lo que devuelve inspectResponse. Un recuento que llega junto a un
 * ERROR de PubMed, o sin la traducción que ejecutó, no mide el filtro aunque sea un número (Codex, 2026-12-30).
 */
export const esMedible = (juicio) => juicio.countIsValid && juicio.verifiable
  && !juicio.problems.some((p) => p.startsWith('ERROR_FATAL:'));

/** 1 = algo ha cambiado; 2 = no se pudo comprobar, tampoco si falta la línea base; 0 = comparado y sin cambios. */
export function codigoDeSalida({ hayBase, cambios, sinMedir, sinComparar }) {
  if (hayBase && cambios > 0) return 1;
  return !hayBase || sinMedir > 0 || sinComparar > 0 ? 2 : 0;
}

export function compararMedidas(base, hoy) {
  const avisos = [];
  const traducciones = [];
  const sinComparar = [];
  const crecimiento = base?.pubmed?.count > 0 && hoy?.pubmed?.count > 0 ? hoy.pubmed.count / base.pubmed.count : 1;
  const antes = base?.medidas ?? {};
  const ahora = hoy?.medidas ?? {};
  for (const [f, m] of Object.entries(ahora)) {
    const b = Object.hasOwn(antes, f) ? antes[f] : null;
    if (!b) { sinComparar.push(`${f}: sin medida en la línea base`); continue; }
    if (b.consulta_sha256 !== m.consulta_sha256) { sinComparar.push(`${f}: el filtro se ha editado desde la línea base`); continue; }
    if (!Number.isSafeInteger(m.recuento) || !Number.isSafeInteger(b.recuento)) { sinComparar.push(`${f}: recuento no válido`); continue; }
    const caida = b.recuento - m.recuento;
    if (caida > CAIDA_MIN_REGISTROS && caida > b.recuento * CAIDA_MAX) {
      avisos.push(`${f}: cae de ${b.recuento} a ${m.recuento} (${(-100 * caida / b.recuento).toFixed(1)} %)`);
    } else if (m.recuento > b.recuento * crecimiento * (1 + SUBIDA_MAX) + CAIDA_MIN_REGISTROS) {
      avisos.push(`${f}: sube de ${b.recuento} a ${m.recuento} (+${(100 * (m.recuento / Math.max(1, b.recuento) - 1)).toFixed(1)} %)`);
    }
    if (b.traduccion_sha256 !== m.traduccion_sha256) traducciones.push(f);
  }
  for (const f of Object.keys(antes)) if (!Object.hasOwn(ahora, f)) sinComparar.push(`${f}: estaba en la línea base y hoy no se ha medido`);
  return { avisos, traducciones, sinComparar };
}
