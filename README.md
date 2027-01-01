# 🔍 Filtros PubMed

[![Estado](https://img.shields.io/badge/estado-activo-success.svg)](https://github.com/ernestobarrera/pubmed-filters)
[![Licencia](https://img.shields.io/badge/licencia-MIT-blue.svg)](LICENSE)
[![Issues](https://img.shields.io/github/issues/ernestobarrera/pubmed-filters)](https://github.com/ernestobarrera/pubmed-filters/issues)

Colección curada de filtros metodológicos para optimizar búsquedas bibliográficas en PubMed. Este repositorio contiene estrategias de búsqueda validadas que se integran con el [Buscador PubMed Avanzado](https://ernestobarrera.github.io/buscar-pubmed.html).

## 📚 Contenido

El repositorio organiza los filtros en tres categorías principales:

```
filters/
├── methodology/  # Filtros metodológicos
│   ├── mbe.txt
│   ├── gpc.txt
│   └── ...
├── clinical/     # Filtros de enfoque clínico
│   ├── diagnosis_sensible.txt
│   ├── diagnosis_especifico.txt
│   └── ...
└── scope/        # Filtros de ámbito
    ├── primary_sensible.txt
    ├── primary_especifico.txt
    └── ...
```

## 🤖 Uso por agentes

`neurosymbolic_router.json` es la capa de orquestación del repositorio: traduce una intención clínica o científica en un plan de búsqueda componiendo los filtros de `filters/`, sin reconstruir sus booleanos. No es un filtro y no sustituye a ninguno.

Servido en `https://ernestobarrera.github.io/pubmed-filters/neurosymbolic_router.json`.

Reparto de responsabilidades, declarado en `layers` y `pipeline`:

```
INTENCIÓN → FILTRO SIMBÓLICO → BÚSQUEDA → ABSTRACTS/FUENTES → LECTURA CRÍTICA → ÚLTIMA MILLA
\________________ router ________________/  \_________ superficie _________/
```

Cinco bloques que conviene leer antes de consumirlo, porque evitan errores que no hacen ruido:

- **`filter_catalog`** y **`filters/catalog.json`** — los 49 filtros de recuperación y las 72 listas de revistas, con descripción, referencia y **papel**. El registro del router solo nombra 32 filtros, los de sus rutas por tipo de pregunta, y GitHub Pages no lista carpetas: el catálogo es la forma de descubrir el resto. La carpeta no dice cómo componer un filtro (`scope/` mezcla geografía, diseños, dominios, una lista de revistas y exclusiones); el papel sí lo dice, y su significado está en `composition.roles`. Se genera con `node scripts/catalog.mjs` y la suite falla si no coincide con los ficheros.
- **`composition.scope_roles`** y **`composition.catalog_check`** — un ámbito que *define la población* («prevalencia en niños españoles») va con `AND`; uno que solo *condiciona la aplicabilidad* («qué rescate usar en España») va en una pasada paralela, a menudo con su propia subpregunta. Toda faceta de la pregunta se contrasta con el catálogo, y no usar un filtro que encaja exige un motivo en `provenance.selection_record`.
- **`filter_file_contract`** — cómo se extrae la consulta de un `.txt`. Tomar solo la primera línea no comentada trunca los filtros multilínea y devuelve recuentos plausibles pero falsos.
- **`composition.negation_filters`** — los filtros que empiezan por `NOT` (`humans`, `adults`, `ocde`) se añaden **sin** `AND`. Componerlos con `AND` invierte el filtro: PubMed traduce `AND (NOT X)` como `AND X` y devuelve justo lo que se quería excluir.
- **`registry_validation`** — qué entradas son de elaboración propia y no están validadas, y por qué las listas de revistas no son filtros validados.
- **`query_execution_contract`** — una consulta que devuelve resultados no es una consulta que se ejecutó entera. PubMed descarta en silencio un término que no existe y el recuento sigue pareciendo razonable. Inspecciona `querytranslation` y `warninglist` **antes** de usar el resultado, no después, y léelos de la respuesta de PubMed: el eco de la consulta enviada o un aviso resumido que devuelva una herramienta no los sustituyen. La consulta viaja por POST; un GET con un filtro compuesto termina en HTTP 414.
- **`surface_profiles`** — qué secciones aplican según lo que la superficie sepa hacer realmente: ejecutar PubMed literal, ver su diagnóstico, transportar consultas largas, leer abstracts, deduplicar por PMID, registrar procedencia. Lo que no pueda hacer se dice, no se simula. Ejecutar PubMed sin poder ver qué ejecutó es un perfil propio: devuelve registros reales, pero sus pasadas no cuentan como cobertura.

Cada sección del router tiene un único dueño declarado en `rule_classification`: contrato mecánico
(propiedad de este repositorio), política de recuperación (propiedad del router) o frontera. Lo que
pertenece a la superficie que invoca —lectura crítica, umbral clínico, última milla, idioma de la
respuesta— está nombrado en `surface_policy_not_owned_here` para que su ausencia se lea como una
decisión y no como un olvido. La dependencia va en una sola dirección: una superficie puede endurecer
una regla, nunca redefinirla en silencio.

### Inicio rápido reproducible

Con Node.js 18 o posterior, este ejemplo carga el filtro real de tratamiento específico, lo compone
con un tema, ejecuta ESearch por POST con `retmax=0` y rechaza la respuesta si PubMed omite o
descarta algo:

```
node scripts/quickstart.mjs
```

La salida conserva la consulta literal, el recuento y el juicio de integridad. Para una ejecución
auditable añade el commit del repositorio y conserva la respuesta o su SHA-256 según
`provenance` en `neurosymbolic_router.json`.

### Ejecutor de referencia con recibo

Cualquier superficie con shell y red puede ejecutar una consulta PubMed **literal** y quedarse con
su recibo, sin otro motor ni MCP intermedio:

```
node scripts/pubmed-exact.mjs '(asthma[tiab]) AND (systematic[sb])' --retmax 200
node scripts/pubmed-exact.mjs '(asthma[tiab]) AND (systematic[sb])' --retmax 200 --retstart 200 --sort relevance
node scripts/pubmed-exact.mjs --file consulta.txt
node scripts/page-union.mjs recibo-p1.json recibo-p2.json   # recibos del MCP, con registro de selección
```

Desde la 1.13.0 se puede pedir el orden por relevancia (`--sort relevance`; omitido, PubMed usa el suyo,
lo más reciente primero) y otra página (`--retstart`). El recibo dice la página siguiente o por qué no la
hay, y `page-union.mjs` une las páginas de un recorrido con seis controles de deriva, más el de que cada
página se sirvió en la posición pedida. Lo mejor que puede decir de la unión es «recuperación operativa sin
instantánea fijada»: sin el historial de NCBI, un conjunto que cambie entre páginas sin cambiar su recuento
no se detecta. **Límite de esta versión:** solo une recibos con registro de selección (`plan_ref` y
`pass_id`), es decir, los del MCP. Los del CLI no llevan registro y no se pueden unir con él; un registro
añadido después de los resultados no serviría.

El recibo guarda la consulta enviada y su SHA-256, el transporte (POST), `querytranslation`,
`warninglist`, `errorlist` y `ERROR` **tal como los devolvió PubMed**, el recuento crudo y el
interpretado (`null`, nunca 0, si no es un recuento), los PMIDs y su hash, el SHA-256 del cuerpo
crudo de la respuesta, el commit y el hash del router. `status.query_integrity` es `verified`
(diagnóstico limpio), `failed` (el diagnóstico muestra que la consulta no se ejecutó como se
escribió) o `unsupported` (no hay diagnóstico verificable). No reescribe, sanea ni trocea la
consulta, y si recupera menos registros de los que hay, o el resultado supera la ventana de 9.999
de ESearch, lo dice. Con `NCBI_API_KEY` en el entorno la usa sin escribirla: da cuota, no integridad.

Lo que PubMed **no** avisa y el ejecutor sí, todo medido contra E-utilities el 2026-10-08. En
cada caso PubMed devuelve un recuento plausible con el diagnóstico limpio:

- una etiqueta de campo que no existe, también con un espacio delante (`asthma [tiabb]`: 246.024
  registros, porque PubMed tira la etiqueta y reinterpreta el término);
- una etiqueta sobre un grupo con operadores: `(asthma OR copd)[tiab]` busca en todos los campos;
- un modificador en un campo que no lo admite: `asthma[mh:~3]` se busca como MeSH normal;
- una proximidad que no va sobre una frase entrecomillada de dos o más palabras sin comodines:
  `"asthma* control"[tiab:~2]` pierde la proximidad;
- un asterisco tipográfico copiado de un PDF, también dentro de una frase: `intervent∗[ti]` da 9
  registros, e `intervent*[ti]` da 269.566;
- una página fuera de la ventana de 9.999 registros, cuyo ERROR llega como JSON inválido y que un
  adaptador descuidado convierte en cero.

Detrás de un proxy (como en los entornos cloud), `fetch` de Node no lo usa por defecto:

```
NODE_USE_ENV_PROXY=1 node scripts/pubmed-exact.mjs '…'
```

### Lectura por PMID con recibo y comprobador de dossier (1.14.0)

```
node scripts/pubmed-fetch-exact.mjs --plan-ref plan-1/r1 --read-id lectura-1 12848631 16040284
node scripts/dossier-check.mjs dossier/manifiesto.json
```

`pubmed-fetch-exact.mjs` (y `pubmed_fetch_exact` en el MCP) lee de 1 a 5 PMID por EFetch, por POST y en
XML, y devuelve cada uno **entero o con el motivo de que no**: `with_abstract` (el abstract completo en
`abstract_canonical`, formato `pubmed-abstract-v1`: todos los bloques y secciones en orden, los
`OtherAbstract` aparte, superíndices `^(...)` y subíndices `_(...)`, con su SHA-256), `without_abstract`,
`not_found` (no vino en **esta** respuesta, que no prueba que no exista) o `error` con `reason`. Nunca
asocia por posición ni convierte un error en una ausencia. El recibo estructurado cabe en 24 KiB: lo que no
cabe en lo que queda va a `pending_pmids`, y lo que no cabe ni solo es `record_too_large`; nada se corta y no
hay continuación por tramos. Lleva el mismo `run` que la búsqueda y comparte su cuota. Acredita lo que NCBI
devolvió y lo que se entregó, **nunca** que se leyera o se entendiera. No lee texto completo de PMC.

### Cribado por PMID con recibo (1.15.0)

`pubmed_summary_exact`, solo en el MCP, criba de 1 a 50 PMID por ESummary (JSON, POST): título, año, tipos,
revista, DOI y si NCBI marca que hay abstract, nunca el abstract. Sirve para mirar la lista entera de una
pasada por título y decidir qué leer. Una pasada de síntesis de 59 registros son al menos dos
llamadas (más si quedan pendientes), donde antes hacían falta unas 12 lecturas de abstracts. Un título cribado **no** es un registro leído: destacarlo exige leerlo con
`pubmed_fetch_exact`, y lo apartado se cuenta aparte (`reading_and_drilldown.title_screen`, quinto recuento
en `provenance.denominators`). Mismas reglas de recibo que la lectura: por PMID, nunca cortado, pendientes
explícitos, `run` y cuota compartidos. Desde la versión 1.1.0, `dossier-check.mjs` lee estos recibos como
un estado propio: suman el quinto recuento (`titles_screened`) y el embudo de cada pasada, y nunca suman a
D3 ni a D4. Declarados como búsqueda o como lectura son un defecto de herramienta; declarados como otra
ruta, se anotan como tal.

`dossier-check.mjs` es local y sin red, hermano de `page-union.mjs`. Une recibos de búsqueda y de lectura,
la respuesta final y sus usos documentados, y mide sobre **lo conservado** los cuatro denominadores (D1
encontrados por pasada, sin sumar pasadas; D2 PMID únicos devueltos; D3 abstracts íntegros conservados; D4
documentos con uso anclado en la respuesta), la procedencia de cada PMID (`returned`, `known_only`, `both`
o `unattributed`, que es «sin procedencia acreditable», no memoria del modelo), su temporalidad y la
retención frente a una referencia. Sale 0 `consistent`, 1 `incomplete` (un defecto demostrado: huella o
archivo que falta, hueco de texto, conflicto, lectura pedida sin resolver, recuperación completa que no pasa
la unión) o 2 `inconclusive` (sin defecto, pero sin cierre de captura acreditado, sin D4 medible o con
entradas ilegibles).

Cada pasada lleva su embudo: encontrados, devueltos, cribados, abstracts obtenidos y usados. La lista
`findings` recoge huecos del procedimiento que no son defectos del material y no cambian el veredicto:
- `read_without_origin`: leído sin estar en ninguna lista válida ni declarado en `known_pmids`;
- `screened_without_origin`: lo mismo para un título cribado;
- `mentioned_without_reading`: PMID mencionado en la respuesta sin abstract íntegro conservado;
- `reference_not_returned`: PMID de la referencia que no llegó a ninguna lista devuelta;
- `link_with_parameters`: enlace a PubMed con consulta o fragmento (`?utm_source=…`, `#…`) en la
  respuesta, en vez de la cita canónica `https://pubmed.ncbi.nlm.nih.gov/<PMID>/` (desde la 1.2.0);
- `purpose_late`, `purpose_changed_without_reason` y `purpose_omitted`: el propósito declarado en
  `selection_record.product` llegó después de la primera búsqueda del plan, cambió sin `change_reason` o
  faltó en una búsqueda posterior (desde la 1.2.0). Estos señalan búsquedas (`attempts`), no PMID;
- `purpose_order_unknown`: búsquedas del plan con la misma hora del servidor, o sin hora legible, y sin captura
  cerrada, cuyo orden cambiaría lo que se deduce. En ese plan no se afirma tardanza, cambio ni omisión.

Desde la 1.2.0, `purposes` da por plan el primer propósito conocido, sus cambios y sus omisiones, en el
orden de la secuencia de una captura cerrada o, sin ella, de la hora del servidor al recibir el registro;
nunca en el de las líneas del archivo. Con horas iguales se prueban todos los órdenes: si no dan lo mismo,
el plan sale con `order: 'unknown'`, las búsquedas empatadas (`tied`) y los propósitos declarados, sin
primero, cambios ni omisiones. Un `product` mal formado deja el recibo como entrada no soportada. La
retención va por etapas: lista devuelta, títulos cribados (sin cribado, `not_measured`), abstracts
conservados y uso documentado. `links` cuenta los enlaces canónicos y lista los que llevan parámetros.

Cuatro formatos JSON, todos con `format` y `format_version: 1`:

- **`pubmed-dossier-manifest`**: `dossier_id`, `case`, `condition`, `profile` (`bench` | `surface`),
  `capture` (`method`, `inventory_by`, `closure` y `clock`), `plans` admitidos con sus pasadas y
  `attempts`, uno por llamada, con `tool`, `external_id`, `file` + `sha256` + `captured` (`on_receipt` |
  `transcribed`) o `absent_reason`, y, para recibos sin registro de selección, `plan_ref` y `pass_id`
  (`walk_id` separa dos recorridos con la misma etiqueta). Una lectura sin respuesta lleva su `request`
  (`{ pmids }`) si se conservó: sus PMID quedan por resolver; sin ella, el dossier no puede aprobar. Opcionales: `response`, `citations`, `usage_log`,
  `reference` (con `case_id` si es `scripts/eval/cases.json`) e `intersections`. Rutas relativas a la
  carpeta del manifiesto, sin salir de ella.
- **`pubmed-dossier-capture-log`**: la evidencia externa de cierre (`dossier_id`, `closed: true`, `calls`
  con `external_id`, `tool` y `sequence`). Sin ella, o si no coincide llamada a llamada con el inventario,
  no hay `consistent`, diga lo que diga `profile`. `clock` (`skew_bound_ms` con `justification`) solo
  permite ordenar sucesos separados por más que esa cota; sin cota, el orden es `unknown`.
- **`pubmed-dossier-uses`**: citas nativas resueltas (`declared_by: native_export`) o registro lateral
  (`agent` | `human`), atado a la respuesta por `response_sha256`, con `uses` (`source` pmid | doi | url,
  `fragment` exacto y, si se quiere, `start`/`end` en unidades UTF-16 y `abstract_ref`) e `identity_links`
  PMID-DOI. Una mención de un PMID en la respuesta es un candidato, no un uso: sin esto, D4 no se mide.
  `uses: []` declara cero usos; un uso sin `fragment` queda sin comprobar y deja D4 no medido o parcial.
- **`pubmed-dossier-reference`**: `reference_id`, `version`, `source`, `partial`, `target_pmids` y
  `synthesis_pmids` aparte.

Antes de usar un recibo, el comprobador valida su forma (lo que no la tiene es una entrada no soportada) y
recalcula sus relaciones (recuento, lista, posición, tamaño, completitud y continuación, con el criterio del
ejecutor; en la lectura, entrega, fallo, transporte y tiempos). Solo suma D3 el abstract íntegro atribuible
a su PMID.

Pruebas, sin red: `node scripts/validate-reading.mjs` (F1-F14 lectura, S1-S13 cribado, X1-X36 dossier y
auditor de superficie; también en la CI y en la puerta de mutación).

### Auditoría de una superficie

```
node scripts/audit-surface.mjs recibos.jsonl --respuesta respuesta.md --perlas perlas.json --salida carpeta/ [--en-linea]
```

Cuando la ejecución se hace desde un chat (ChatGPT, claude.ai), el archivo de recibos lo conserva el propio
modelo. Es un JSONL con una línea por llamada, en una de dos formas: `{ tool, request, response }` o solo la
respuesta, `{ structuredContent, content }`, en cuyo caso la herramienta se deduce del recibo.

`audit-surface.mjs` convierte ese archivo en un dossier y lo pasa por `dossier-check.mjs`. En la carpeta de
salida deja el manifiesto, un fichero por recibo, `dossier-check.json`, `catalogo.json` e `informe.md`.
Desde la 1.2.0 (router 1.16.0), el informe sigue los niveles de garantía de `provenance.answer_trace`:
- **G1–G2 por recibo:** por pasada, el estado de la consulta, la fidelidad de los filtros declarados y si
  la lista es entera, parcial con páginas pendientes o no entra; y el estado de cada lectura y cribado. Un
  `verified` no vale por los demás, y una pasada `unsupported` no sale comprobada;
- el catálogo archivado;
- embudo por pasada;
- procedencia de lo leído;
- el propósito declarado;
- **G3:** lo medido (qué perlas contiene cada conjunto) aparte de lo declarado (su pertinencia, su fuente y
  su independencia);
- **G4 por etapa:** en el conjunto de la consulta, en la lista entregada, entre los títulos cribados, con
  abstract conservado y con uso documentado. Una etapa sin medida queda «no comprobada», y G3 y G4 nunca
  reciben un veredicto conjunto;
- los enlaces a PubMed de la respuesta;
- lo que no acredita.

Cada llamada a `pubmed_filter_catalog` archivada se compara, sin red, con la que da el manejador del MCP con
los filtros de este commit para los mismos argumentos: idéntica, distinta (con las claves que difieren), de
otra versión del contrato (no se compara) o sin comparar (por ejemplo, sin la petición archivada). Si trae
texto, se comprueba que es el JSON compacto de su estructurado. Dice si lo archivado es lo que sirve este
commit, no que el modelo lo leyera.

Además compara la petición archivada con la que acredita su recibo, campo a campo y con los valores por
defecto del MCP:
- en una búsqueda, consulta, tamaño pedido, desplazamiento, orden, filtros declarados y registro de selección;
- en una lectura o un cribado, PMID y contexto.

El contexto se compara por campos y valores, no por el orden de sus claves. Un `null` no equivale a omitir
el campo, salvo en `retmax`, porque el servidor lo rechaza. Un campo archivado que el recibo no refleja se
declara como no comparable. El catálogo y el filtro se listan aparte, y una línea ilegible se cuenta.

Las perlas son una lista de PMID o un `pubmed-dossier-reference`. Sin registro de cierre externo, una
superficie no pasa de `inconclusive`: nada prueba que el archivo tenga todas las llamadas. Sin `--en-linea`,
es local y sin red.

Una huella declarada que no coincide con el texto archivado suele ser una normalización de la copia, al
archivar o al exportar, como cambiar espacios especiales por espacios normales. Ese abstract no cuenta como
íntegro, porque lo conservado no es lo que llegó.

Con `--en-linea`, el auditor hace dos comprobaciones con NCBI. Sus llamadas, sus fallos y su incertidumbre
quedan aparte del material del modelo: no cambian su veredicto, sus defectos ni sus denominadores.
- **Perlas dentro del conjunto.** Por cada pasada válida lanza `(<su consulta>) AND (<las perlas en OR con
  [pmid]>)` y, aparte, su recuento de hoy. La intersección verificada entra en el manifiesto como
  `intersections`. El informe separa la perla que estaba en un conjunto, pero fuera de toda cabecera traída,
  de la que no estaba en ninguno de los medidos.
  - Una pasada sin intersección, también una fallida, deja esa conclusión en parcial; sin ningún conjunto
    medido, no se concluye.
  - Mide el conjunto de hoy: el recuento dice si es el mismo, si cambió o si no se pudo comparar.
  - Si una intersección cambia la comprobación del material, se descarta y se guarda aparte.
- **Relectura de las huellas que no cuadran.** Solo decide una relectura íntegra y atribuible, comprobada como
  una lectura del dossier. Si la huella de hoy es la declarada y el texto solo difiere en espacios especiales,
  la copia se normalizó. Si la huella coincide y el texto difiere en algo más, se alteró. Si la huella de hoy
  es otra, no se decide. Dice qué le pasó a la copia, no quién la hizo.

Deja sus recibos en `en-linea/` y el resumen en `en-linea.json`. Usa `NCBI_API_KEY` y `NCBI_EMAIL` si están
en el entorno, sin escribirlos.

### Desde un chat sin terminal: MCP

`mcp/` envuelve este mismo ejecutor en un servidor MCP (`pubmed_search_exact` y, desde la 1.14.0,
`pubmed_fetch_exact` y, desde la 1.15.0, `pubmed_summary_exact`, más el catálogo de filtros), que devuelve
los mismos recibos. Funciona en local (Claude Desktop, Claude Code, VS Code) o en Cloudflare
Workers, y en ese caso claude.ai o ChatGPT se conectan con una URL. Instrucciones paso a paso en
[`mcp/README.md`](mcp/README.md). No forma parte del router: es un adaptador más.

### Conformidad

```
node scripts/validate-router.mjs
```

- `scripts/parse-filter.mjs` es la **implementación de referencia** del contrato de lectura de un
  filtro. Puede reimplementarse en cualquier lenguaje. Esta suite certifica esa implementación y
  la coherencia del repositorio; un adaptador externo debe declarar qué secciones implementa y
  ejecutar los vectores publicados contra su propio código antes de afirmar conformidad.
- `scripts/fixtures/` son casos adversariales: filtros multilínea, el marcador citado dentro de un
  comentario, una cláusula que empieza por `NOT`, un recorte temporal escondido en la propia cadena
  y un fichero con saltos CRLF. Y `respuestas-pubmed.json`, con respuestas **reales** de
  E-utilities: un encabezado MeSH inexistente que PubMed descarta sin dar error, un cero legítimo
  y la misma consulta rota pedida con `rettype=count`, donde el aviso ya no viene.
- `inspectResponse()` juzga una respuesta de ESearch antes de usar su recuento, y distingue tres
  estados que no son lo mismo: utilizable, rota y **no verificable**.
- `scripts/esearch.mjs` es la única forma en que el repositorio llama a ESearch: por POST, con la
  consulta en el cuerpo. La suite no se fía del código que construye la petición; observa la que se
  entrega, con una consulta corta y otra que supera lo que un GET transporta, y exige que llegue
  íntegra. Un HTTP 414 es un fallo de transporte declarado, nunca un cero.

Y una comprobación que necesita red, y por eso no está en la CI:

```
node scripts/sweep-filters.mjs
```

Pasa cada filtro del repositorio por PubMed y enseña qué términos descarta el motor. Un filtro
curado es fuente de intención metodológica, **no autoridad sobre la sintaxis actual de PubMed**.
Desde la 1.17.0 la línea base guarda también el recuento de cada filtro, la huella de su traducción y la
versión diaria de PubMed. Así avisa de un filtro que cambia de significado sin perder ningún término: una caída
de más del 1 % o una subida anómala salen con código 1, y lo que no se puede comparar, con código 2. La
puerta de mutación admite `--tramo k/n` para repartirla; sin él corre entera.

Barrido del 16/09/2026: 45 de 49 limpios, 4 con términos descartados, con impacto medido entre cero
y 28 registros. Están declarados en `registry_validation.terms_pubmed_drops`.
- La suite incluye una autoprueba: **rechaza** los tres parsers equivocados conocidos y acepta el de
  referencia. Una suite que no sabe rechazar una implementación mala no prueba nada.
- Lo que la suite **no** prueba, dicho para que nadie confíe de más: no comprueba que una superficie
  componga una buena búsqueda, ni que lea bien la evidencia, ni que aplique los principios. Detecta
  contradicciones entre lo declarado y lo que el repositorio contiene, que es un subconjunto.

### Si añades o cambias un filtro

Instala el gancho una vez por clon y la suite correrá sola antes de cada commit:

```
git config core.hooksPath .githooks
```

La suite **falla** si una cláusula que empieza por `NOT` o un recorte temporal embebido entran sin
declararse, si una ruta del registry deja de existir, si un filtro cambia de estado de validación o
si una lista de revistas deja de coincidir con `journal_filters_data.js`. Es deliberado: son los
cambios que producen consultas plausibles y falsas.

Un filtro nuevo necesita además su **papel** en `filter_catalog.role_of` y el catálogo regenerado
(`node scripts/catalog.mjs`); sin las dos cosas la suite falla (K1, K2).

### Batería de evaluación de la selección

```
node scripts/eval/run-eval.mjs                 # compara con la línea base
node scripts/eval/run-eval.mjs --fijar-base    # la reescribe
```

La suite comprueba que las reglas están escritas; esto mide **qué recuperan**. Cada caso de
`scripts/eval/cases.json` fija antes de ejecutar la pregunta, el papel esperado de cada faceta y los
estudios **incluidos** por una revisión sistemática independiente, y compara la retención de tres
lecturas: el riesgo que una ambigüedad de 1.10 permitía, lo que haría un lector cuidadoso de 1.10 y lo
que prescribe 1.11. Incluye un control negativo (no activar filtros por quién pregunta) y uno positivo
(activar la geografía cuando define la población). Falla si una pasada no está verificada, si cambia
una consulta, la retención o las activaciones, o si los registros se doblan o se reducen a la mitad. Que
las estrategias 1.11 respeten el papel declarado de cada faceta lo comprueba la suite sin red (K6).
Necesita red, así que no corre en la CI. No mide lo que hace una superficie conversacional: las
estrategias se componen a mano desde el texto del contrato.

La suite **no** puede decidir si un filtro nuevo merece entrar en el registry del router, porque eso
es una decisión editorial. Para ver qué hay en el repositorio que el router todavía no conoce:

```
node scripts/validate-router.mjs --inventory
```

## 🤝 Contribuciones

Damos la bienvenida a contribuciones que mejoren la calidad y utilidad de los filtros.

### Cómo contribuir

1. **Proponer nuevo filtro**:

   - Revisa las [issues abiertas](https://github.com/ernestobarrera/pubmed-filters/issues)
   - Crea una nueva issue usando la plantilla correspondiente
   - Describe el filtro y su validación

2. **Mejorar filtro existente**:
   - Fork del repositorio
   - Crea una rama (`git checkout -b mejora/nombre-filtro`)
   - Realiza tus cambios
   - Envía un Pull Request

### Guías de contribución

Ver [CONTRIBUTING.md](CONTRIBUTING.md) para detalles sobre:

- Estructura de los filtros
- Proceso de validación
- Guías de estilo
- Flujo de trabajo con Git

## 🔧 Uso

Los filtros se integran automáticamente en el [Buscador PubMed Avanzado](https://ernestobarrera.github.io/buscadores-pubmed.html), pero también pueden usarse directamente en PubMed:

1. Selecciona el filtro deseado
2. Copia el contenido
3. Pega en el builder avanzado de PubMed
4. Combina con tus términos de búsqueda

## 📊 Validación

Cada filtro documenta en su propia cabecera, cuando procede, su estrategia, su referencia de origen,
su validación y sus métricas de rendimiento.

**No todos los filtros del repositorio son filtros metodológicos validados.** Algunos son de
elaboración propia y lo dicen en su cabecera. Otros están **adaptados** de una fuente publicada: la
cabecera dice qué se cambió, cuándo y por qué, y el bloque `maintenance` lo repite para el catálogo, el
router y el MCP. Un filtro adaptado no se presenta como validado aunque su original lo esté. El generador
del catálogo no acepta una consulta que cambia sin versión nueva y motivo, y la CI lo comprueba contra lo
publicado. En cinco filtros el repositorio no conserva qué se adaptó en 2022, y su cabecera lo dice. Las listas de `journals/` no son filtros validados,
sino agrupaciones de revistas por especialidad derivadas del índice h5. El router marca esa
diferencia de forma explícita en `registry_validation`, y la suite comprueba que lo declarado
coincide con lo que los ficheros dicen de sí mismos.

## 🌟 Recursos

- [Base de datos MeSH](https://www.ncbi.nlm.nih.gov/mesh)
- [Búsqueda avanzada PubMed](https://pubmed.ncbi.nlm.nih.gov/advanced/)
- [Tutorial PubMed](https://www.nlm.nih.gov/bsd/disted/pubmedtutorial/cover.html)

## 📄 Licencia

Este proyecto está bajo la Licencia MIT - ver el archivo [LICENSE](LICENSE) para detalles.

## ✨ Reconocimientos

- Contribuidores de la comunidad
- National Library of Medicine
- PubMed Clinical Queries

---

Desarrollado y mantenido por [@ernestob](https://github.com/ernestobarrera)
