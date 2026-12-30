/**
 * Reparto de la puerta de mutación en tramos (1.17.0). En serie tardaba 2 h 35 min y crecía con cada prueba,
 * frente al límite de 6 h por trabajo de GitHub. Se reparte por posición: los tramos 1..n cubren todas las
 * mutaciones una sola vez, cambie lo que cambie la tabla (K14).
 */

/** `"3/10"` → `{ k: 3, n: 10 }`, o null si no es un tramo válido. Un tramo mal escrito nunca es «todas». */
export function parseTramo(text) {
  const m = /^([1-9][0-9]?)\/([1-9][0-9]?)$/.exec(String(text ?? ''));
  if (!m) return null;
  const [k, n] = [Number(m[1]), Number(m[2])];
  return k <= n ? { k, n } : null;
}

export const enTramo = (lista, { k, n }) => lista.filter((_, i) => i % n === k - 1);
