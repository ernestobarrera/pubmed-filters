# MCP: búsqueda PubMed literal con recibo

Un servidor MCP con cinco herramientas de solo lectura. La central es `pubmed_search_exact`;
`pubmed_fetch_exact` lee por PMID con recibo (contrato 1.14.0), `pubmed_summary_exact` criba por título
(contrato 1.15.0), y las otras dos sirven la **fuente simbólica** para que una superficie sin terminal no
tenga que extraer filtros a mano ni pueda reconstruirlos de memoria:

- `pubmed_fetch_exact` (1.14.0, especificación 29-): de 1 a 5 PMID en cadena y un `context` con `plan_ref` y
  `read_id`. Cada PMID sale `with_abstract` (abstract completo en `abstract_canonical`, con su SHA-256),
  `without_abstract`, `not_found` (en **esta** respuesta) o `error` con `reason`; el que no cabe en lo que
  queda del recibo (24 KiB) va a `pending_pmids`, y el que no cabe ni solo es `record_too_large`. Nada se
  corta. `status.record_identity` (`verified` | `failed` | `unsupported`) y `status.delivery` (`complete` |
  `partial` | `failed`); nunca `query_integrity`, que es de la búsqueda. Comparte la cola de la búsqueda y
  su `run`. Su texto es el mismo JSON compacto que `structuredContent`, así que el mensaje entero lleva el
  recibo dos veces (medido: unos 40 KB para cinco abstracts de 3.000 caracteres). Detalle y comprobador de
  dossier en el [README principal](../README.md).
- `pubmed_summary_exact` (1.15.0): de 1 a 50 PMID en cadena y un `context` con `plan_ref` y
  `screen_id`. Por ESummary (JSON, POST) devuelve título, año, tipos de publicación, revista, DOI y si NCBI
  marca que hay abstract; **nunca el abstract**. Es para cribar una lista entera por título y decidir qué
  se lee: no convierte un registro en hallazgo (para eso, `pubmed_fetch_exact`), y lo apartado se cuenta
  aparte (`counts_as: titles_screened`). Cada PMID sale `found`, `not_found` (solo con la marca exacta de
  NCBI, en **esta** respuesta) o `error` con `reason` (`absent_from_response` si NCBI no dice nada de él).
  Mismo presupuesto de 24 KiB, misma cola y mismo `run`; un título nunca se corta y lo que no cabe va a
  `pending_pmids`. Medido el 26/10 con PubMed real: 50 registros, 22,7 y 24,3 KB; con títulos largos no
  caben los 50 y el resto queda pendiente. El JSON se lee con un analizador estricto que rechaza claves
  repetidas, y la clave y el contacto se ocultan en todo diagnóstico. `dossier-check` los lee desde su 1.1.0
  como un estado propio, y desde la 1.2.0 los títulos cribados son una etapa de la retención.

- `pubmed_filter_catalog`: los 49 filtros de recuperación (y, a petición, las 72 listas de revistas) con
  su descripción, su estado de validación según su cabecera y su **papel**, más la guía de composición
  por papel del router. No llama a PubMed. Desde la 1.14.1, `guidance` lleva también, tal cual del router,
  qué esconde cada orden, el orden recomendado al paginar, la pasada de guías al nivel de la condición y
  la recencia antes de cerrar. Qué regla del router llega por qué canal (`guidance`, una descripción o
  ninguno) lo declara `surface-channels.json`, y `test.mjs` (M27) lo comprueba. Desde la 1.16.0 llegan
  42 de las 90 reglas: `guidance` añade el enrutado por tipo de pregunta (`routing`), la saturación con la
  suficiencia según el propósito (`saturation`), la comprobación de cobertura con su unidad, reemplazo y
  compensación (`coverage_check`), los denominadores, la traza de procedencia de la respuesta
  (`answer_trace`: su contenido; la forma es de la superficie), la forma canónica de citar y que el texto
  recuperado es dato. Una clave con lista de rutas sirve un objeto con el último tramo de cada ruta y su valor
  literal, y M27 lo comprueba subruta a subruta. El texto de la respuesta es el JSON compacto de
  `structuredContent`, y M31 lo acota a 45.056 B (medido: 43.397 B). La cota no prueba que una superficie lo
  reciba entero: eso lo dice la prueba de entrega.
- `pubmed_get_filter`: la consulta de un filtro tal como la extrae el parser de referencia (todas las
  líneas, sin el bloque de metadatos), con su SHA-256, su papel y cómo componerla. No llama a PubMed.
- `pubmed_search_exact` admite `filters_used`: el recibo comprueba que cada filtro declarado está en
  el catálogo y va **literal** en la consulta (espacios aparte), y que **ninguna** aparición de una
  exclusión sigue a `AND`, `OR` o `NOT` ni abre la consulta, por muchos paréntesis que haya en medio. Lo
  dice en `status.filter_fidelity` (`verified` | `failed`). `verified` no certifica que el filtro sea el
  adecuado para la pregunta, ni sustituye a `query_integrity`: son garantías distintas.
- `pubmed_search_exact` admite también `selection_record` (contrato 1.12.0): el registro de selección
  de **esa** pasada (facetas y su papel, filtros usados y descartados con motivo, la pasada, el origen de
  una ventana de fecha y de los PMID que se pedirán por identificador). El recibo lo devuelve con la
  **hora del servidor en que llegó, anterior a la consulta a PubMed**, su SHA-256 y un contraste mecánico
  con el catálogo y `filters_used`: `status.selection_record` = `declared` | `inconsistent` (con
  `problems`) | `not_declared`. Una ventana de fecha por política del agente **sin declarar un
  identificador de pasada sin ventana** (distinta de la propia) sale `inconsistent`
  (`adaptation.date_window_check`); el recibo comprueba la referencia declarada, no que esa pasada se
  ejecutara ni que se compararan sus resultados. Una ventana «de filtro» exige un filtro con fecha
  embebida usado y literal en la consulta; una ventana «del usuario» es una declaración que el servidor
  no puede comprobar. Se detectan las etiquetas de fecha explícitas fuera de comillas, no rangos sin
  etiqueta. Es una **declaración del agente**: no toca
  `query_integrity` ni `filter_fidelity`, no certifica la estrategia y prueba que el registro existía antes
  de esa ejecución, no antes de búsquedas anteriores de la conversación. El servidor no lo guarda: vuelve
  en el recibo. Motivo, medido el 2026-10-17/18: con la instrucción sola, ChatGPT lo escribió después de
  los resultados en cinco de cinco casos.
- **Orden, páginas y recorrido de lectura (contrato 1.13.0).** `sort: "relevance"` pide el orden por
  relevancia; omitido, no se envía y PubMed usa el suyo (lo más reciente primero). `retstart` (omitido
  = 0) pide otra página; una petición que cruza la ventana de 9.999 se acota antes de enviarla, y el
  recibo dice lo pedido y lo enviado (`request.retmax_requested`, `request.retmax_sent`; `request.retmax`
  se conserva como alias del primero). El recibo añade `page` (tramo de la posición pedida, `null` con
  lista vacía), `next_retstart` y, cuando es `null`, `next_retstart_reason`: `not_verified`,
  `count_only`, `page_adjusted`, `empty_page`, `end_of_set` o `window_limit`. Que no haya página
  siguiente nunca significa que se haya recuperado todo, y `records_complete` sigue siendo por llamada.
  Cada página es una llamada independiente: unirlas es de `scripts/page-union.mjs`, fuera del servidor,
  y lo mejor que puede decir es «recuperación operativa sin instantánea fijada». El registro de selección
  admite `pass.reading_path` (`complete_retrieval` | `focused_selection` | `exploration_only`) y
  `pass.selection_reason`, obligatoria con `focused_selection`; sin `reading_path` el registro sigue
  `declared` y el recibo lo anota en `selection_record.notes`, aparte de `problems`. Desde la 1.16.0 admite
  también `product` (`{ purpose: orientation | report | decision | corpus, change_reason }`), el propósito que
  fija cuánta búsqueda basta. Sin él el registro sigue `declared`, con su nota. El servidor no guarda estado:
  un cambio de propósito entre pasadas lo ve el auditor, no el recibo.

El catálogo y los filtros los construye `scripts/filter-source.mjs`: el MCP local los lee del disco al
arrancar y `stamp.mjs` los sella en `mcp/filters-bundle.mjs` para el Worker, que no tiene disco (su
hash va en `build-info`). Sin ese paquete, el servidor solo ejecuta y no anuncia las otras dos.

`pubmed_search_exact` ejecuta una consulta PubMed **tal
cual** (por POST, sin reescribirla, sanearla ni trocearla) y devuelve el mismo **recibo** que
`scripts/pubmed-exact.mjs`: consulta enviada y su hash, diagnóstico de PubMed tal como llega, recuento,
PMIDs y `status.query_integrity`. Ese campo puede valer:

- `verified`: PubMed devolvió su diagnóstico y no descartó nada;
- `failed`: la consulta **no** se ejecutó como se escribió (término descartado, etiqueta de campo
  inexistente…). No uses el recuento;
- `unsupported`: no se puede verificar.

Es la pieza que permite usar el router desde un chat sin terminal. **No forma parte del router**: es un
adaptador más, y el router no sabe que existe.

Hay dos formas de usarlo, que no se excluyen:

| | Local (tu ordenador) | Remoto (Cloudflare Workers) |
|---|---|---|
| Desde dónde | Claude Desktop, Claude Code, VS Code | claude.ai, ChatGPT, Claude Desktop, móvil |
| Instalar | Node 18+ y nada más (sin `npm install`) | Una cuenta gratuita de Cloudflare, solo quien lo despliega |
| Compañeros | Cada uno lo instala | **Solo pegan una URL**; no necesitan Cloudflare |
| Exposición | Ninguna: no abre puertos | URL pública protegida por una clave en la propia URL |

---

## A. Local, en tu ordenador (10 minutos)

Requisito: [Node.js](https://nodejs.org) 18 o posterior (`node --version`) y una copia del repositorio.

**Claude Desktop.** Ajustes → *Developer* → *Edit Config*. Añade esto a `claude_desktop_config.json` con la
ruta real (en Windows, con barras dobles: `C:\\Users\\tu\\pubmed-filters\\mcp\\stdio.mjs`):

```json
{
  "mcpServers": {
    "pubmed-exact": {
      "command": "node",
      "args": ["/ruta/a/pubmed-filters/mcp/stdio.mjs"],
      "env": { "NCBI_API_KEY": "tu-clave-de-ncbi-opcional" }
    }
  }
}
```

Cierra Claude Desktop por completo y vuelve a abrirlo.

**Claude Code** (terminal o extensión de VS Code):

```
claude mcp add pubmed-exact -e NCBI_API_KEY=tu-clave -- node /ruta/a/pubmed-filters/mcp/stdio.mjs
```

**VS Code (modo agente de Copilot).** Crea `.vscode/mcp.json` en tu copia del repositorio. La clave se
pide al arrancar y no se guarda en el fichero:

```json
{
  "inputs": [{ "type": "promptString", "id": "ncbi-key", "description": "Clave de NCBI (opcional)", "password": true }],
  "servers": {
    "pubmed-exact": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/mcp/stdio.mjs"],
      "env": { "NCBI_API_KEY": "${input:ncbi-key}" }
    }
  }
}
```

**Comprobarlo:** pide en el chat *«usa pubmed_search_exact con `asthma [tiabb]`»*. Debe responder
`failed` con `ETIQUETA_IGNORADA`. La errata es a propósito: PubMed la acepta en silencio.

Detrás de un proxy corporativo, añade `"NODE_USE_ENV_PROXY": "1"` a `env`.

---

## B. Remoto, en Cloudflare Workers (unos 20 minutos, una sola vez)

Gratis dentro del plan gratuito (100.000 peticiones al día y 10 ms de CPU por petición; esperar a
PubMed no cuenta como CPU). Sin almacenamiento ni bases de datos: nada que mantener.

### B1. Una cuenta aparte (recomendado si ya usas Cloudflare para otra cosa)

La cuota gratuita es **por cuenta y la comparten todos sus Workers**. Una cuenta propia para esto deja
cualquier otro proyecto (por ejemplo, MedCheck) intacto, pase lo que pase aquí.

1. Abre <https://dash.cloudflare.com/sign-up> **en una ventana privada** (así no se mezcla con la sesión
   de tu otra cuenta) y crea una cuenta gratuita con otro correo. Verifica el correo.
2. En esa cuenta: menú **Workers & Pages** → la primera vez te pide elegir un **subdominio**
   `*.workers.dev`. Elige uno, por ejemplo `tunombre-pubmed`.
3. Crea un **token** solo para esta cuenta, para no tocar el inicio de sesión que ya uses en tu
   ordenador: icono de perfil → **My Profile** → **API Tokens** → **Create Token** → plantilla **Edit
   Cloudflare Workers** → en *Account Resources* elige **esta** cuenta → **Continue to summary** →
   **Create Token**. Copia el token; solo se muestra una vez.

### B2. Desplegar (desde el terminal de VS Code, en tu copia del repositorio)

Instala primero las dependencias **sin el token cargado**. Después carga el token solo en la ventana
de despliegue mediante una entrada protegida, sin escribir su valor en una orden ni en el repositorio.
Fija también `CLOUDFLARE_ACCOUNT_ID` en ese proceso con el ID verificado de la cuenta dedicada; no
incluyas tu ID personal en `wrangler.toml`. El despliegue se niega si falta cualquiera de las dos
variables, si el ID no tiene formato válido o si el árbol está sucio. Esto evita usar una sesión OAuth
de respaldo, pero **no sustituye** comprobar que la cuenta y el alcance del token son los correctos.

```
# macOS / Linux: identificador de cuenta, no una credencial
export CLOUDFLARE_ACCOUNT_ID="<ID_DE_LA_CUENTA_DEDICADA>"

# Windows (PowerShell): identificador de cuenta, no una credencial
$env:CLOUDFLARE_ACCOUNT_ID="<ID_DE_LA_CUENTA_DEDICADA>"
```

Después:

```
cd mcp
npm ci                         # instala wrangler 4.150.0, la versión fijada; sin token cargado
# Carga ahora el token por entrada protegida y fija CLOUDFLARE_ACCOUNT_ID.
npx wrangler whoami            # COMPRUEBA el ID de cuenta y el alcance del token, no solo el correo
npm run deploy                 # exige token + ID explícitos y árbol limpio; después sella y despliega
```

Al terminar te dice la URL base, del tipo `https://pubmed-filters-exact.tunombre-pubmed.workers.dev`.
**Todavía no responde a nadie**: falta la clave de acceso (paso B3), y sin ella devuelve 503.

### B3. Secretos

Una **clave de acceso por persona**, de 32 caracteres o más. Genera una por cada persona que vaya a
usarlo (tú incluido):

```
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

Ponlas todas juntas, separadas por comas, en un solo secreto:

```
npx wrangler secret put ACCESS_KEY      # pega: clave1,clave2,clave3
```

Apunta qué clave es de quién **fuera del repositorio** (por ejemplo, en tu carpeta privada de OneDrive).
Sin ninguna clave válida, o con alguna de menos de 32 caracteres, el Worker no atiende (503).

La URL de cada persona es la suya (**quien la tenga, puede usarlo**):

```
https://pubmed-filters-exact.tunombre-pubmed.workers.dev/mcp/<su-clave>
```

Opcionales:

```
npx wrangler secret put NCBI_EMAIL      # un correo de contacto para NCBI (ver Seguridad)
npx wrangler secret put NCBI_API_KEY    # NO tu clave personal (ver Seguridad)
```

### B4. Conectarla

- **claude.ai** (también en el plan gratuito, que admite un conector personalizado): botón **+** →
  **Connectors** → **Add custom connector** → pega la URL → **Add**. Actívalo en el chat.
- **ChatGPT** (planes de pago): Ajustes → Connectors → Advanced → **Developer mode**. Después **Create
  connector**, pega la URL, autenticación **No authentication**, marca que confías en él → crear.
  Actívalo en el chat. Los nombres de los menús cambian entre versiones.

Comprueba con `asthma [tiabb]`, como en A. La errata es a propósito: PubMed la acepta en silencio y
devuelve 246.024 registros como si nada, y el conector debe responder `failed`. Además, prueba una
búsqueda normal, que debe dar `verified`.

**Sin probar todavía en ningún chat real.** El servidor cumple la versión 2025-06-18 del protocolo y
pasa sus pruebas, pero que claude.ai y ChatGPT lo acepten se comprueba al conectarlo. Si un chat
rechaza la conexión por el origen (403), añade ese origen a `ALLOWED_ORIGINS`
(`npx wrangler secret put ALLOWED_ORIGINS`, por ejemplo `https://claude.ai`).

### B5. Compartirlo con compañeros

Envía a cada uno **su** URL. Solo tienen que hacer B4. No necesitan Cloudflare, Node ni el repositorio.

- **Retirar el acceso a una persona:** vuelve a poner `ACCESS_KEY` sin su clave. Las demás siguen.
- **Actualizar** tras cambios en el repositorio: `git pull` y `npm run deploy` (con el token puesto).
  El despliegue **se niega** si hay cambios sin commit, y los recibos dicen qué commit y qué ficheros
  (`code_sha256`) están desplegados.

---

## Seguridad: qué viaja y qué no

- **A PubMed** solo llega la consulta, `tool=pubmed-filters-mcp` y, si los pusiste, `NCBI_EMAIL` y
  `NCBI_API_KEY`. Ninguno de los dos aparece en ningún recibo (pruebas M8 y M9).
- **`NCBI_EMAIL`**: NCBI pide un contacto junto a `tool` para poder avisar antes de bloquear un
  servicio que abuse. Es recomendable y no es obligatorio. Usa un correo de contacto del servicio, no uno
  que no quieras ver en los registros de NCBI. Nunca se escribe en el repositorio.
- **`NCBI_API_KEY`: no pongas tu clave personal.** La cuota de NCBI es **por clave**, y la compartirían
  el Worker y cualquier otra herramienta tuya que la use: un abuso desde una URL filtrada te dejaría sin
  cuota también en ellas. Una cuenta de Cloudflare aparte no lo aísla. Dos opciones seguras:
  1. **Sin clave** (recomendado para empezar): funciona igual, a 3 peticiones por segundo.
  2. **Una clave solo para esto**: crea una cuenta de NCBI aparte y genera allí la clave. Así un
     abuso solo afecta al Worker.
- **Qué guarda el servidor:** nada. No escribe registros ni almacena consultas, y los registros de
  Cloudflare están desactivados en `wrangler.toml`, porque la clave de acceso viaja en la ruta de la URL.
- **Solo lectura:** la herramienta no puede escribir en ningún sitio.
- **Cerrado por defecto:** sin claves válidas no atiende (503). Una ruta o clave desconocida devuelve 404,
  sin pistas. Una petición de navegador desde un origen no declarado, 403. Un cuerpo de más de 64 KiB,
  413, sin llegar a leerlo entero. Una ráfaga que no cabe en la cola se rechaza.
- **Reintentos (1.17.0):** si NCBI contesta 429, 500, 502, 503 o 504, el servidor repite la misma petición
  hasta dos veces, sin alargar el tiempo máximo de la llamada y respetando `Retry-After`. El recibo dice el
  desenlace de cada envío en `ncbi_attempts`, que solo aparece si hubo reintento. Agotados, llega como error
  declarado, nunca como un cero.
- **Límites conocidos:** el espaciado entre llamadas a NCBI es por instancia, no global.

## Pruebas

```
node mcp/test.mjs     # protocolo y transporte HTTP, sin red (también corre en la CI y en la puerta de mutación)
```

La fuente simbólica (catálogo, filtro canónico y `filter_fidelity`) se prueba en M12-M17 y W8, también
sin red; el registro de selección en el recibo, en M18-M20; orden, páginas y recorrido de lectura, en
M21-M22; la lectura por PMID, en M23-M26 y W9; el cribado por PMID, en M28-M29 y W10 (y su núcleo en
S1-S11 de `scripts/validate-reading.mjs`). Probado desde ChatGPT el 2026-10-17/18 con el contrato 1.11 (sin
`selection_record`) y el 2026-10-19 con la 1.12 (caso P); la 1.13 no se ha probado todavía desde ninguna
superficie. La 1.14.0 se desplegó el 2026-10-26 y ChatGPT leyó un PMID con ella. La 1.15 (cribado) no está
desplegada ni probada desde ninguna superficie.

Probado a mano el 2026-10-08 con el cliente oficial del SDK de MCP (1.32.1), por stdio y por HTTP,
contra PubMed real. Sin probar todavía dentro de `workerd` contra PubMed, ni desde claude.ai o ChatGPT.
