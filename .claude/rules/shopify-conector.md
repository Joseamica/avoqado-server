---
paths:
  - '**/src/services/commerce-channels/shopify/**'
  - '**/prisma/migrations/*shopify*/**'
  - '**/src/services/**/inventory*.ts'
  - '**/src/services/**/*Inventory*.ts'
  - '**/src/services/dashboard/productWizard.service.ts'
  - '**/src/services/mobile/inventory.mobile.service.ts'
  - '**/src/services/dashboard/stockCountAudit.service.ts'
  - '**/src/mcp/tools/inventory.ts'
  - '**/src/jobs/shopify-*.ts'
  - '**/src/mcp/tools/shopify.ts'
  - '**/src/routes/dashboard/shopify.routes.ts'
  - '**/src/controllers/**/shopify*.ts'
  - '**/tests/integration/shopify/**'
  - '**/src/services/inventory/**'
  - '**/src/services/dashboard/purchaseOrder*'
  - '**/src/services/dashboard/menu.dashboard.service.ts'
  - '**/src/services/mobile/areaTicketV7.mobile.service.ts'
  - '**/src/services/dashboard/chatbot-actions/definitions/product-stock.actions.ts'
---

# Conector Shopify: el guardia del stock, la marca de origen, el espejo y los envíos en camino

Spec y contrato viven en `docs/superpowers/` del workspace (hoy en la rama `docs/precedente-shopify-inventario`, worktree
`.claude/worktrees/precedente-shopify-inventario`): `specs/2026-10-07-conector-shopify-design.md` (manda su §12 bis) y
`plans/2026-10-07-conector-shopify-v2-indice.md` (mandan sus §9, §10, §11 y §12, en ese orden de precedencia: la más nueva gana), con los
planes A, B y C a su lado. **Esta regla describe lo ENTREGADO en el código**: donde el plan y el código discrepan, gana el código. La prueba
`tests/unit/architecture/shopifyConectorRule.test.ts` fija las afirmaciones clave de abajo, en el texto y, cuando se puede, en el código: si
cambias el comportamiento, cambia aquí la frase y su aserción en el mismo commit.

## 0. Fase 1: piloto por invitación, NO se vende

| Pieza                                                                            | Dónde                                                                                                                       | Efecto                                                                                                          |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `SHOPIFY_PILOTO_SHOPS` (dominios `.myshopify.com`, coma; se lee en cada llamada) | `startShopifyConnect(…)` (`shopify.connect.service.ts:117`; la lista, `tiendasPiloto`, en `:72`)                            | otra tienda ⇒ 409 `SHOPIFY_SOLO_PILOTO` (con la invitación de la app propia, `SHOPIFY_USA_APP_PROPIA`, §4 ter)  |
| `SHOPIFY_INTEGRATION` en `PREMIUM_ONLY_SIN_CATALOGO`                             | `basePlan.service.ts:93`                                                                                                    | Premium por regla pero SIN entrada de catálogo ni precio; `shopifyTierMirror.test.ts` falla si queda en los dos |
| Nunca se contrata suelta                                                         | `addFeaturesToVenue(…)` (`venueFeature.dashboard.service.ts:190`) y `createTrialSubscriptions(…)` (`stripe.service.ts:303`) | 400 `FEATURE_NO_SE_VENDE_SUELTA`; la segunda es el embudo de venta suelta, conversión de demo y onboarding      |

Ningún texto (página, avisos, MCP, la razón del movimiento de un conteo) manda a comprar ni a subir de plan para tener Shopify. El MCP usa
su texto de piloto y no `planGateMessage` (`mcp/tools/shopify.ts`, `SOLO_PILOTO`); `SHOPIFY_SIN_PLAN` ya sale del servidor con texto de
piloto (`TEXTO_SIN_ACCESO`: «El conector con Shopify no está activo en este local (piloto por invitación).», sin «plan» ni «actívalo», M2) y
cada cliente lo traduce a su mismo texto de piloto por el código, nunca por el mensaje. Un Premium ya pagado pasa el candado y choca con
`SHOPIFY_SOLO_PILOTO` al conectar. La Fase 5 (app pública) la mueve a `PREMIUM_ONLY_CODES` con su entrada de catálogo.

## 1. Entradas HTTP: webhook y callback

- **Webhook** (`SHOPIFY_WEBHOOK_ROUTE`, `app.ts:165`): `express.raw` de 1 MB (`SHOPIFY_WEBHOOK_MAX_BYTES`) montado ANTES del router genérico
  de `/api/v1/webhooks`. El del router genérico usa `express.raw({ type: 'application/json' })`: el límite por omisión es de 100 KB (un
  `products/update` con muchas variantes lo rebasa) y su tipo NO es comodín (cualquier otro Content-Type deja `req.body = {}`); el HMAC es
  del cuerpo CRUDO. `persistShopifyWebhook(…)` sólo guarda y contesta; lo procesa el worker. Guarda SÓLO lo que el procesador lee
  (`cargaMinima(…)`: el `id`, el artículo y la ubicación del inventario, y el `variant_id` de cada renglón; M7): un pedido o un reembolso
  trae el nombre, el correo, el teléfono y las direcciones del cliente, y nada de eso se queda. Si un procesador empieza a leer otro campo,
  agrégalo ahí en el mismo cambio. Pruebas: `tests/unit/routes/shopify.webhook.app.test.ts` y
  `tests/integration/shopify/webhook-app.integration.test.ts` (un POST firmado por la `app` real deja un evento).
- **Pedidos y reembolsos, por tandas (P2-3):** el worker relee los niveles de las variantes de un pedido o reembolso de 50 en 50
  (`TANDA_PEDIDO`, una página de `fetchLevels(…)`), en orden fijo, y anota en el evento lo que ya quedó (`_avoqadoAvance`, con
  `guardarAvanceEvento`, como el sync del catálogo; la llave lleva sucursal y generación). Sin tiempo, la pasada vuelve a la fila sin gastar
  intento y la siguiente sigue desde ahí; lo que quedó en vuelo o incierto no se anota y el reintento lo repite. Antes se leía todo de una
  vez y cada pasada empezaba desde la primera pareja: un pedido de ~150 variantes no avanzaba nunca y, como el reclamo es del más viejo
  primero, detenía la entrada de webhooks de todas las tiendas.
- **Callback OAuth** (`SHOPIFY_OAUTH_CALLBACK_PATH`, `app.ts:204`): público, sin sesión; la prueba de origen es el `hmac` más el `state`
  firmado. `handleShopifyCallback(…)` recibe `req.query` INTACTO: un parámetro repetido (llega como arreglo) no es algo que Shopify firmó y
  da `?error=FIRMA`; no se filtra antes.
- **HMAC del callback** (`formaDeFirmaOAuth(…)`, `shopify.crypto.ts:34`; `verifyOAuthQueryHmac(…)`, `:49`): se aceptan DOS formas de firma,
  las dos en tiempo constante y las dos exigiendo el secreto: la de la biblioteca oficial de Shopify (valores codificados con
  `URLSearchParams`, `+` → `%20`) y la unión decodificada del ejemplo de su doc. Un `host` terminado en `==` firmado como la biblioteca
  oficial sólo cuadra con la forma codificada; con una sola forma (la decodificada), el piloto daría `?error=FIRMA`. Se registra cuál pegó
  (`callback OAuth: firma válida en la forma …`, nunca el hmac). CONFIRMADO en vivo (C10, 9-oct-2026): tres callbacks reales de la tienda de
  prueba, los tres en la forma codificada, con un `host` sin el relleno `=` de base64; no quites la forma codificada. `hmac` está en
  `PARAMS_SENSIBLES` del logger.
- **Búsqueda de Shopify en minúsculas** (`FILTRO_ESTADO`, `catalog.service.ts:71`): los valores de `product_status:` van en minúsculas y se
  unen con OR, `(product_status:active OR product_status:draft)`. En mayúsculas Shopify devuelve 0 variantes sin error: medido en vivo (C10,
  API 2026-10, 0 contra 25) y confirmado por personal de Shopify, con la doc de `productVariants` equivocada
  ([community.shopify.dev/t/21623](https://community.shopify.dev/t/bug-report-graphql-api-productvariants-product-status-query-not-working/21623)).
  Ningún otro código escribe `product_status:` a mano (lo vigila `tests/unit/shopify/shopify.filtro-estado.test.ts`). Si la tienda tiene
  variantes y el filtro no trae ninguna, la importación lo dice en el log (`0 variantes activas o en borrador de N`).

## 2. El guardia ve TODO cambio de `"Inventory"."currentStock"`: no le avises a Shopify desde tu servicio

El trigger `"Inventory_guardia_shopify"` (`AFTER INSERT OR UPDATE OF "currentStock"`, migración `shopify_conector`) encola el delta en
`ShopifyStockOutbox` en la MISMA transacción del cambio, también desde SQL crudo y desde caminos que se agreguen. Encola según la **fase
efectiva** de la sucursal (si está PAUSED, manda `pausedFrom`; por eso una pausa por plan no pierde ventas):

| Fase efectiva             | Qué encola                                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------------------------- |
| CONNECTING · REVIEWING    | cualquier producto de la sucursal, tenga o no pareja (12 bis.2)                                           |
| ACTIVE                    | productos con pareja no suspendida: iniciada, o sin iniciar que el conector creó (`createdProduct`, P1-1) |
| DISCONNECTED o sin enlace | nada                                                                                                      |

**La pareja sin iniciar que creó el conector (P1-1):** el catálogo la crea activa (si tiene precio) con `Inventory` en 0, y el barrido del
cuadre la inicia hasta su etapa de stock (decenas de minutos en un catálogo grande): una venta, un ajuste o una recepción en esa ventana se
perdía en silencio, porque TOMAR pone `Inventory = S + Σ vivas` y el cuadre no ve la diferencia. Ahora el guardia la encola y la fila se
RETIENE: el reclamo exige pareja iniciada, así que no sale hasta que TOMAR inicia la pareja y la suma (`Inventory = S − 1`, espejo `S`, la
fila `−1` sale después). La limpieza horaria (M4, §10) la cuenta como viva; si la pareja se suspende al iniciar, `suspendPair(…)` la
descarta como a cualquier otra.

No encola: un cambio con la marca de origen `shopify`, un delta 0, ni un `DELETE` de la fila (ver §5). El buzón lo llenan SÓLO el guardia,
la resolución «usar Avoqado» (`reconcile.service.ts:1291`) y «Usar el de Avoqado» al conectar (D1, `initializePair(…)`, §4 bis).

## 3. La marca de origen: si aplicas en Avoqado algo que VINO de Shopify

Abre la transacción con `marcarOrigenShopify(tx)`, que hace `SELECT set_config('avoqado.stock_origen', 'shopify', true)`. Sin eso el cambio
regresa a Shopify y se cuenta doble. Con `true` la marca vive sólo en esa transacción. Es la primera vez que el repo pasa contexto a un
trigger: no la uses para nada más.

## 4. El invariante, los cuatro escritores del espejo y el orden de candados

**Invariante operativo (§9.3):** `Inventory = espejo + Σ vivas + Σ DEAD_LETTER sin resolver + offset de la revisión OPEN`

- «Vivas» = filas PENDING, IN_PROGRESS y FAILED (`LIVE_OUTBOX_STATUSES = ['PENDING', 'IN_PROGRESS', 'FAILED']`). El invariante vale para una
  pareja iniciada y no suspendida, y TODAS sus sumas son de la generación vigente de la sucursal (T3): Σ vivas y Σ DEAD_LETTER por igual.
  Las filas de una generación vieja y las `RELIGADA_A_OTRA_TIENDA` (que quedan en la generación anterior) NO entran en la cuenta; el filtro
  por `generation` vive en `productBlocked(…)`, `liveOutboxSum(…)`, `bloquearFilasDelProducto` y `abrirRevision` (`mirror.service.ts:5`,
  `reconcile.service.ts:736`).
- Una DEAD_LETTER (de la generación vigente) conserva su delta en la cuenta hasta que la resolución la descarte. Una venta que dejó
  `Inventory = 9`, espejo 10 y su `−1` en DEAD_LETTER es un estado CORRECTO, no algo que «arreglar».
- COMPARAR con diferencia abre `REACTIVADA` con `offset = Inventory − S`; si los saldos ya coinciden, cierra en la misma tx la revisión OPEN
  del producto (`offset = 0`, §11.8). La revisión guarda `firstPairing` (W5): la pareja nunca se había iniciado y el producto NO lo creó el
  conector, o sea, ya existía en Avoqado y acaba de aparecer en Shopify con el mismo SKU (una creada por el conector, suspendida en su
  primer inicio y reactivada después, no lo es). Sigue siendo `REACTIVADA` (mismo motivo, misma sugerencia, mismos filtros); sólo cambia el
  texto: la página (`primeraVez` en la lista, sólo en una `REACTIVADA`) y el correo no dicen «se volvió a emparejar».
- El cuadre calcula `total = Inventory − espejo − Σ vivas − Σ DEAD_LETTER` (`abrirRevision`, `reconcile.service.ts:736`) y decide en este
  orden:
  - con DEAD_LETTER (aunque `total = 0`, que es el caso normal de un ATORADO): abre o actualiza `ATORADO` (`INCIERTO` si alguna es ambigua)
    con `offset = total`; nunca cierra;
  - sin DEAD_LETTER y `total = 0`: cierra la revisión OPEN (offset 0) o no hace nada;
  - sin DEAD_LETTER y `total ≠ 0`: con un envío en camino sale `EN_CAMINO` sin escribir; si la OPEN ya lo explica (`total − offset = 0`), no
    hace nada; si no, abre o actualiza `DIFERENCIA` con `offset = total`, y una OPEN que ya existía conserva su motivo (sólo ATORADO e
    INCIERTO se lo pisan).
- Se compara con `Prisma.Decimal`, nunca con `Number`.

El espejo (`mirrorAvailable` / `mirrorCommitted`) tiene CUATRO escritores, y nadie más:

| Escritor                              | Qué hace                                                                                                                                                                                                                                                                                                                                                                                                                                 | Atomicidad                                    |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| mensajero, `runShopifyOutboxRow(…)`   | al confirmar un envío: SENT y `espejo += delta` (NUNCA `quantityAfterChange`), sólo si la pareja existe y su generación coincide con la de la fila                                                                                                                                                                                                                                                                                       | misma tx que marcar SENT                      |
| aplicador, `applyShopifyLevel(…)`     | frescura (`mirrorAt > fetchedAt`) y `productBlocked(…)` ANTES de actuar, también sobre un nivel no OK; luego espejo ← lectura vigente y `Inventory += S − espejo` con la marca                                                                                                                                                                                                                                                           | una tx; sin acceso ⇒ `PAUSADO` sin tocar nada |
| inicio de pareja, `initializePair(…)` | TOMAR_SHOPIFY: espejo = S e `Inventory = S + Σ vivas` (en ACTIVE sólo con `createdProduct = true`; en REVIEWING con `applyRequestedAt`, para todas); COMPARAR: espejo = S, `Inventory` no se toca y, si difiere, `REACTIVADA` con su offset; con una elección D1 (§4 bis), «Avoqado» deja `Inventory`, espejo = S y encola `A − S − Σ vivas`                                                                                             | una tx; sin acceso ⇒ `NO_APLICA`              |
| resolución, `resolveShopifyReview(…)` | revalida las cantidades mostradas y las VIGENTES (Avoqado bajo candado, Shopify recién leído). «Usar Shopify»: espejo e `Inventory` a la lectura vigente, con la marca. «Usar Avoqado»: descarta las DEAD_LETTER, en la misma tx pone el espejo en `S` (la lectura recién hecha, con su `committed` y `mirrorAt`) y encola `A − S` (entero) como fila nueva; al quedar SENT esa fila, el mensajero suma su delta como con cualquier otra | una tx; 409/422 si no                         |

Por qué «usar Avoqado» pone el espejo en `S` y no espera al mensajero: con `A = 12`, `S = 11` y espejo viejo `10`, encolar `+1` sin mover el
espejo dejaría la cuenta en 11 contra las 12 piezas de Avoqado. Si hay filas vivas, la resolución contesta 409 `SHOPIFY_CAMBIOS_EN_CAMINO`.

**Orden de candados (índice §10.3, con el evento de §11.2), siempre éste:** Product (si se toca) → sucursal (`FOR SHARE`) → tienda
(`FOR SHARE`) → pareja (`FOR UPDATE`) → `Inventory` → buzón/revisión → evento (`FOR SHARE`, al final). Con una talla agrupada que se archiva
o se restaura, el negocio y su familia van ANTES del Product (§4 quater).

- **Product se bloquea `FOR NO KEY UPDATE`** (K11): serializa con otros escritores del catálogo sin frenar el `FOR KEY SHARE` de una venta
  que inserta un renglón con llave foránea al producto. Catálogo y archivo lo piden explícito (`bloquearProductos`,
  `catalog.service.ts:435`; `archivarPareja(…)`, `:1331`); `switchInventoryMethod(…)` y `setProductInventoryMethod(…)` lo toman con el
  `product.update` que ya hacen (no toca llaves) y llaman a `suspenderParejaPorReceta(…)` DESPUÉS, nunca antes.
- **El mensajero**, con o sin cerco, toma el orden general sin Product: sucursal y tienda `FOR SHARE`, pareja `FOR UPDATE`, la fila del
  buzón `FOR UPDATE` (releída: sigue `IN_PROGRESS` con su `claimToken`) y, con cerco de evento, el evento `FOR SHARE` al final
  (`conFilaPropia`, `outbox.service.ts:169`). Nunca la fila primero, ni con `SKIP LOCKED`: `claimShopifyOutbox(…)` ELIGE su candidata sin
  candado y la revalida ya con los candados puestos.
- Los cierres por falla (devolver a la fila, FAILED, DEAD_LETTER) van sin cerco, con los candados en orden, y se protegen con el
  `claimToken` de la fila: si ya no es suya, no escriben. No le exijas al mensajero revisar el cerco antes de esos cierres. Un 401 sólo
  revoca la tienda si el token sigue siendo el vigente (`tokenVersion`), y lo hace por `revocarTiendaSiVigente(…)` como toda revocación
  (deja `SHOPIFY_STORE_REVOKED` en `ActivityLog` y avisa REVOCADA, M5). En una tienda `COMERCIO` decide antes
  `resolverRechazoDelComercio(…)` (§4 ter): una llave de 24 h vencida no es una desconexión.
- **Lo que no es un intento no gasta intento (M6):** `THROTTLED` (429, o THROTTLED en un 200) y un token que no se puede descifrar (antes de
  salir; `leerToken(…)` lo deja en el log de errores) devuelven la fila sin sumar `attempts` y sin tocar su duda, como la importación y el
  cuadre. Una `SHOPIFY_TOKEN_KEY` mal puesta no manda el buzón a DEAD_LETTER; una fila ambigua sigue acotada por su ventana de 23 h.
- **`marcarFaltaPermiso(…)`** bloquea `FOR NO KEY UPDATE` SÓLO la sucursal que recibe (`locationLinkId`; sin ella, las de la tienda, por id)
  y después la tienda `FOR SHARE` (`mirror.service.ts:372`). Quien la llame lo hace antes de cualquier candado de pareja, fila o cerco, o en
  una tx propia (el mensajero: tx de 15 s, porque avisa por dentro). `FOR NO KEY UPDATE` y no `FOR UPDATE`: no frena el `FOR KEY SHARE` de
  quien inserte una pareja con llave foránea a la sucursal.
- **Desconectar** (`disconnectShopify(…)`, `connect.service.ts:1732`) bloquea primero TODAS las sucursales de la tienda por id (la propia
  `FOR UPDATE`, las hermanas `FOR NO KEY UPDATE`), después las parejas de ESA sucursal, ordenadas por id, y sólo entonces sube la
  generación. Nunca la propia y luego una hermana de id menor: se cruzaría con quien las toma por id (el drenado, diferir, renovar la
  credencial). `renovarCredencial` (reconectar o reautorizar) también bloquea todas las sucursales de la tienda por id ANTES de la tienda.
- **Conectar** (`confirmShopifyConnect(…)`): sucursales afectadas por id `FOR UPDATE` (la propia y la que ocupaba la ubicación) → tienda
  `FOR SHARE` → sus parejas por id. La credencial nueva se guarda ANTES, en su propia tx (K9), para que un 409 de la barrera no impida
  reconectar.
- Así una pausa, desconexión o revocación espera a que termine quien tiene la sucursal y la tienda en `FOR SHARE`, sin trabarse con él.
- **Confirmaciones del MCP (P2-4):** `shopify_connect_apply` y `shopify_disconnect` atan su confirmación a la tienda, la ubicación, el
  enlace y la generación que se vieron, y el servicio vuelve a comparar enlace y generación DENTRO de su escritura:
  `requestApplyShopifyConnect(…)` en el `where` de su `updateMany`, `disconnectShopify(…)` con la sucursal ya bloqueada. Reconectar la MISMA
  tienda y ubicación sube la generación: un confirm viejo contesta 409 `SHOPIFY_CONEXION_CAMBIO` (el MCP pide otra vista previa) y no aplica
  ni desconecta la conexión nueva. La ruta del dashboard no manda la generación (la página sondea el estado) y se comporta como antes. D1:
  la huella también lleva la credencial (`tokenVersion`), porque reautorizar no cambia la generación; `shopify_connect_apply` guarda las
  elecciones (o `todos`) con la conexión vista (`vista` de `saveConnectChoices(…)`) y ata las cantidades vistas en `expectedElecciones`
  (`catalog.ts`).

## 4 bis. Elegir por producto al conectar (D1)

Spec: `specs/2026-10-10-conector-shopify-d1-eleccion-por-producto-design.md`. Al conectar o reconectar, un producto que YA existía en
Avoqado (`createdProduct = false`), sin iniciar ni suspendido, con `Inventory`, y cuyo stock no es `importedAvailable + Σ vivas` (también
con cero, y también en la primera conexión) pide que el dueño elija: «Usar el de Avoqado» o «Usar el de Shopify», sin preselección (o «Usar
Avoqado en los que faltan» / «Usar Shopify en los que faltan»). Los productos que creó la importación toman Shopify sin preguntar.

- **Dónde vive:** en la pareja (`connectChoice`, `connectChoiceGeneration`, `connectChoiceTokenVersion`, `connectSeenAvoqadoQty`,
  `connectSeenShopifyQty`, `connectChoiceById`), migración `…_shopify_eleccion_conexion`. Vale sólo en la generación y con la credencial con
  que se eligió, y mientras Avoqado y lo de Shopify al importar sigan en los números vistos (`sqlDeVista`, el mismo SQL para la vista
  previa, guardar y contar): una venta durante la vista previa, reconectar o reautorizar la invalidan sin borrar nada.
- **Guardar** (`saveConnectChoices(…)`, `POST /connect/choices`, a lo más 50 por llamada o `todos`): Guardar exige la conexión que se vio
  (`linkId`, `generation`, `tokenVersion`, que devuelve la vista previa) y la compara bajo la sucursal y la tienda `FOR SHARE` (409
  `SHOPIFY_CONEXION_CAMBIO`: «vuelve a cargar»); después bloquea las parejas por id (§10.3). Por producto, lo visto debe ser lo vigente (409
  `SHOPIFY_REVISION_CAMBIO`) y «Avoqado» exige Avoqado entero Y la diferencia entera (422 `SHOPIFY_DIFERENCIA_NO_ENTERA`, con el porqué):
  `motivoAvoqadoNoSeManda(…)` (`shopify.constants.ts`) es el único predicado, el mismo al guardar, en `todos`, al aplicar y en la vista
  previa del MCP. La diferencia sola no basta: con Avoqado 4.5, Shopify 6 y −0.5 pendiente sale −1 (entera), pero el mensajero rechaza el
  pendiente decimal y Shopify quedaría en 5, no en 4.5 (P2-a, Codex). `todos` llena sólo las que no tienen una elección vigente y, con
  «Avoqado», se salta las que no darían piezas enteras. Sólo en REVIEWING sin «Aplicar» pedido. No toca stock ni espejo. La forma la valida
  Zod (ruta y MCP).
- **La vista previa del MCP** (`shopify_connect_apply`, sin nada por elegir) no dice que cada producto tomará Shopify: dice que se respetan
  las elecciones ya guardadas (también «Avoqado») y que el número de Shopify se aplica donde nadie tuvo que elegir (P2-b, Codex).
- **Aplicar se niega** mientras falte alguna, también de páginas que nadie abrió: `requestApplyShopifyConnect(…)` cuenta con
  `contarPorDecidir(…)` y contesta 422 `SHOPIFY_FALTAN_DECISIONES` con cuántas faltan.
- **Al aplicar** (`initializePair(…)` en TOMAR, ya con la pareja, `Inventory` y sus filas bloqueadas): `decisionBajoCandado` compara la
  lectura fresca de Shopify con lo que se vio al importar antes de cualquier salida automática, también cuando el catálogo no vio un nivel
  OK (`importedAvailable` nulo) (P1-1: un 5/5 que llega como 6 no se aplica en silencio; `importedAvailable` toma el 6 y la fila vuelve a la
  vista previa; si con el número nuevo ya no hay nada que decidir, sigue con TOMAR, que deja `Inventory` igual), y después la elección
  contra lo de ahora. Sin una elección vigente, `POR_DECIDIR`: nada se escribe (tampoco con «Avoqado» si Avoqado o el ajuste no son enteros:
  P2-a). «Shopify» es la mecánica de siempre, `Inventory = S + Σ vivas`. «Avoqado» deja `Inventory` igual, pone el espejo en la lectura
  fresca y encola en la MISMA tx `A − S − Σ vivas` (entero; su id es la llave): `A = S + Σ vivas + ajuste` (N3). Restar las vivas es lo que
  evita descontar dos veces una venta hecha mientras se conectaba. El `SHOPIFY_STOCK_INITIALIZED` del producto lleva la elección y quién la
  hizo.
- **Al primer `POR_DECIDIR`** de una tanda, la tanda termina y la conexión vuelve a «Así quedará tu stock» (`devolverAVistaPrevia(…)`:
  sucursal `FOR UPDATE`, aplicación todavía pedida y `cercoVigente(…)` completo; `applyRequestedAt = null`, `SHOPIFY_APPLY_RETURNED`). Ya de
  regreso, refresca `importedAvailable` de las DEMÁS filas de la tanda ya leída cuyo nivel cambió (`refrescarLoImportado(…)`: sólo la
  pareja, con el mismo cerco, sin stock ni espejo; lo que no alcance el tiempo lo ve el siguiente «Aplicar»; un fallo de UNA fila se
  registra en el log y se sigue: es mejor esfuerzo, el regreso ya ocurrió y la unidad no se cuenta como fallida), para que un regreso enseñe
  todo lo que hay que volver a elegir. Lo ya aplicado no se repite: su ajuste conserva su única fila.
- **ACTIVE no espera a que los ajustes lleguen:** `terminarAplicacion` no cambia; el ajuste es una fila PENDING no ambigua de una pareja ya
  iniciada (no la frena `envioEnCamino(…)` ni la descarta `SIN_PAREJA`) y sale con el mensajero en cuanto la sucursal está ACTIVE.

## 4 ter. App del comercio (Fase 5a)

Spec: `specs/2026-10-11-conector-shopify-app-del-comercio-design.md`. La App Store no acepta un conector de un POS externo (1.1.8): el
comercio crea SU app en su Dev Dashboard y pega Client ID y Client Secret. Sólo cambia cómo entra la llave: espejo, buzón, vista previa, D1,
cuadre y conteo no cambian, y el piloto (`PILOTO`, OAuth) convive igual.

- **Candado propio** (`puedeConectarConAppPropia(…)`): `venueHasFeatureAccess` deja pasar al trato preferente y a las demos (casi todo
  producción); aquí sólo una concesión explícita y vigente de `SHOPIFY_INTEGRATION` (su fila `VenueFeature` en ventana activa, la de
  `isActiveWindow`: la cortesía de superadmin; una capability grant sola no basta) y nunca un negocio en `DEMO_VENUE_STATUSES`. Premium no
  basta todavía. Una tienda fuera de `SHOPIFY_PILOTO_SHOPS` con la cortesía recibe 409 `SHOPIFY_USA_APP_PROPIA` en el piloto (el dashboard
  abre el bloque de llaves); sin ella, el `SHOPIFY_SOLO_PILOTO` de siempre.
- **Conectar o cambiar llaves** (`conectarConAppDelComercio(…)`, `POST /connect/credentials` y `POST /reauthorize/credentials`, con el
  candado, el dominio y el propósito de hoy): ANTES de crear nada pide la llave de 24 h (`pedirLlaveDelComercio(…)`: form-urlencoded,
  `grant_type=client_credentials`, sin seguir redirecciones) y revisa los permisos con `faltanPermisos` (422 `SHOPIFY_APP_FALTAN_PERMISOS`).
  Llaves rechazadas ⇒ 422 con su código (`SHOPIFY_APP_SECRET_INVALIDO`, `SHOPIFY_APP_CLIENT_ID_INVALIDO`, `SHOPIFY_APP_OTRA_ORGANIZACION`,
  `SHOPIFY_TIENDA_NO_EXISTE`, `SHOPIFY_APP_RECHAZADA`, éste sólo si su `error` ES un código de Shopify); Shopify sin contestar, o un 4xx sin
  `error` o con texto libre en él (un proxy), ⇒ 503 `SHOPIFY_NO_RESPONDE`: no prueba nada de las llaves. El intent nace `COMERCIO` con las
  llaves cifradas (`SHOPIFY_TOKEN_KEY`): CONNECT sigue como tras el callback (ubicación → confirmar); REAUTHORIZE pasa en el acto por
  `reautorizar` y `renovarCredencial`. Confirmar, `tiendaDe` y `renovarCredencial` copian `clientId`, `clientSecretCiphertext` y el
  vencimiento a la tienda; al volver a `PILOTO` quedan en null. El secret nunca sale en una respuesta, en `ActivityLog` ni en el log, y la
  limpieza horaria lo borra del intent junto con el token. Si la llave del intent vence a medio asistente (menos de un minuto, o un 401),
  ubicaciones y confirmar piden otra con las llaves del intent y repiten UNA vez. Confirmar un intent `COMERCIO` creado ANTES del último
  cambio de llaves de la tienda (otra sucursal usó «Cambiar llaves» con este asistente abierto) contesta 409 `SHOPIFY_LLAVES_CAMBIARON` sin
  escribir nada: copiar sus llaves restauraría las viejas. Se decide con la tienda bloqueada; el mismo intent ya aplicado sí sigue.
- **La llave de 24 h y `tokenVersion`:** `tokenVersion` sigue siendo la credencial (la app y su autorización) y sólo sube cuando el dueño
  cambia las llaves. Renovar la llave de 24 h NO la sube ni toca `webhooksAt`: `guardarLlaveSiVigente(…)` es CAS sobre `tokenVersion` (una
  renovación tardía no pisa las llaves nuevas del dueño) y el cerco, las elecciones D1 y la huella del MCP siguen valiendo. Tampoco mueve
  `authorizedAt`: un `app/uninstalled` posterior a la autorización revoca igual.
- **Renovar a tiempo** (`renovarLlavesPorVencer(…)`, fase `llaves` del worker, antes del buzón): las tiendas `COMERCIO` ACTIVE con alguna
  sucursal no desconectada cuya llave vence en menos de 60 s, 20 por vuelta, las que vencen primero. Shopify devuelve la MISMA llave hasta
  que vence: una vuelta antes sólo mueve el vencimiento y la siguiente trae la nueva. Llaves rechazadas ⇒ revoca con su `motivo` (y el
  código de Shopify, si lo dio); Shopify sin contestar ⇒ aviso en el log y la siguiente vuelta. Es rutina: sin `ActivityLog` (la revocación
  sí, `SHOPIFY_STORE_REVOKED`).
- **Un 401 nunca revoca de golpe una tienda `COMERCIO`** (una llave vencida no es una desconexión): `atenderFalla(…)`, el mensajero y la
  sonda de desinstalación pasan por `resolverRechazoDelComercio(…)`, que relee la tienda (no ACTIVE o credencial distinta ⇒ REINTENTAR),
  pide la llave (rechazada ⇒ revoca; sin contestar o el secret ilegible ⇒ ESPERAR), guarda una llave distinta ⇒ REINTENTAR y, con LA MISMA a
  5 s o menos de vencer, ESPERAR sin sonda (su 401 sería del vencimiento diario); si no, prueba `{ shop { id } }`: 200 ⇒ quien llamó traía
  una vieja (REINTENTAR); 401 ⇒ acceso retirado o app desinstalada, revoca (`ACCESO_RETIRADO`). La vida de la llave se cuenta desde que
  SALIÓ la petición (Shopify contó `expires_in` durante el viaje) y se vuelve a mirar antes de revocar: si la llave ya pudo vencer mientras
  viajaba la sonda, ESPERAR. Con el vencimiento de quien llama, cada petición sale con lo menor entre 5 s y lo que queda y, sin margen,
  REINTENTAR sin preguntar. Con ESPERAR el mensajero devuelve la fila con la espera de una pausa (`devuelta`, sin gastar intento y con su
  duda, como un 429). En `PILOTO` el 401 revoca como siempre.
- **Avisos:** `:appKey` acepta `comercio`. El secret de un aviso `COMERCIO` es el de SU tienda: `X-Shopify-Shop-Domain` (validado) sólo
  elige cuál se usa y la firma sigue decidiendo; sin tienda `COMERCIO`, sin secret legible o con la firma mala ⇒ 401. `PILOTO` sigue con el
  de env. Las suscripciones salen a la ruta de la app de la tienda (`/webhooks/shopify/comercio`) con la llave de 24 h, y los temas de
  pedidos son opcionales (siguiente punto).
- **Avisos de pedidos opcionales:** Shopify niega los temas de pedidos (`ORDERS_CREATE`, `ORDERS_CANCELLED`, `FULFILLMENTS_CREATE`,
  `REFUNDS_CREATE`) a una app sin acceso a datos protegidos de clientes, y la del comercio en una tienda Basic no lo tiene (medido en vivo:
  «This app is not approved to subscribe to webhook topics containing protected customer data»). Antes eso dejaba la sucursal en
  FALTA_PERMISO y en CONNECTING para siempre. Por eso son opcionales (`SHOPIFY_WEBHOOK_TOPICS_OPCIONALES`): `registerShopifyWebhooks(…)`
  crea los obligatorios de uno en uno como siempre y, con ellos puestos, intenta UNA vez cada tema de pedidos en la misma unidad; el que se
  niega por datos protegidos se salta y, si no hubo otro error, marca `webhooksAt` con un aviso en el log y
  `SHOPIFY_AVISOS_DE_PEDIDOS_NO_DISPONIBLES` en `ActivityLog` (con los `temas`). Es seguro: todo aviso es sólo una señal que relee
  `available` y `committed`; un pedido baja `available`, que llega por `inventory_levels/update`, y el cuadre nocturno corrige `committed`.
  Un obligatorio negado, u otro rechazo, sigue en FALTA_PERMISO; cambiar las llaves reinicia `webhooksAt` y los vuelve a intentar.
- **Lo que se ve:** el resumen suma `metodo` (`PILOTO` | `APP_DEL_COMERCIO`) y `clientIdTerminacion` (los 4 últimos del Client ID; la
  tarjeta dice «Conectada con la app de tu tienda (…abcd)» y ofrece «Cambiar llaves»). `shopify_status` del MCP lleva `metodo` y nada de las
  llaves (ni la terminación): un secret nunca pasa por la IA, y conectar no tiene herramienta del MCP.

## 4 quater. Tallas agrupadas: la familia es de Avoqado (variantes, bloque 5)

Spec: `docs/superpowers/specs/2026-10-18-variantes-bloque-5-design.md` del workspace (manda su §0, V1-V8; founder, 18-oct, opción A).
Shopify manda en cada talla su stock, su SKU y su código; la familia (nombre, fotos, opciones, IVA, categoría, extras) es de Avoqado.

- **Se ligan tallas de cualquier familia:** una talla agrupada se liga como cualquier producto; `motivoParaNoLigar` ya no da
  `PRODUCTO_CON_VARIANTES`. El conector nunca crea ni cambia una familia solo, salvo revivirla (V7, abajo).
- **Qué escribe el conector en una talla agrupada:** `actualizarPareja` sólo le escribe `sku` y `gtin` (con sus avisos `SKU_CHOCA` y
  `CODIGO_REPETIDO` de siempre) y la pareja; nunca el nombre ni la foto, que son de su familia (el trigger `Product_zz_grupo_escritor_unico`
  lo rechazaría). Si Shopify renombra el producto o cambia una foto, la talla no cambia (V5). El stock no cambia en nada: una talla agrupada
  se sincroniza (espejo, buzón, guardia) igual que una suelta, y agrupar nunca mueve `Inventory`, movimientos, buzón ni la pareja.
- **`shopifyCatalog`:** cada pareja guarda lo que Shopify dice de su variante (`catalogoDe`: `title`, `options` sin «Default Title»
  —`opcionesReales`—, `productImage` y `variantImage`) al ligar y en cada actualización (importación, aviso y cuadre). Sólo informa: «Desde
  Shopify» arma con eso la propuesta de familia; nada la aplica solo.
- **Sin reescribir lo mismo:** `actualizarPareja` escribe el `Product` sólo si cambia su `sku`, su `gtin` o (en una suelta) su nombre o
  su foto. Reescribir lo mismo subía `updatedAt` con cada aviso o cuadre y volvía vieja la huella de «Desde Shopify».
- **«Desde Shopify» (V3):** `shopifyFamilies.service.ts` arma una propuesta por producto de Shopify con lo que guardó cada pareja, y
  el dueño la aplica una por una o con «Agrupar todas»; las dos llevan vista previa y huella, y con los productos bloqueados vuelven
  a armar la propuesta y comparan la huella (una talla que Shopify ligó en medio ⇒ «Cambió desde que lo viste»). El destino de
  «Agregar a X» es la familia SHOPIFY viva con su llave o, si no hay, la ÚNICA familia viva (de cualquier origen: hecha a mano o por
  el import y ligada por SKU, B8) que ya tiene tallas ligadas a ese producto; con dos o más, bloqueada: «Las tallas de este producto
  están en varias familias: agrúpalas a mano.».
- **`source = SHOPIFY` y `externalId` sólo identifican (V4):** dicen de qué producto de Shopify salió la familia (para las propuestas
  y la llave); no le dan a Shopify ningún mando sobre ella ni apartan el nombre.
- **No lista o bloqueada (V6):** una pareja sin `shopifyCatalog`, o con uno mal formado, deja la propuesta «Este producto se completa
  en la próxima sincronización con Shopify.»; más de 3 opciones, más de 100 valores o más de 250 tallas ⇒ «No se puede agrupar: …»;
  una combinación que ya existe en la familia (viva o archivada) ⇒ esa talla se salta con su motivo.
- **Orden de candados con familia** (el del motor: negocio → familia → producto, y después el de §4): `archivarPareja` de una talla agrupada
  toma el negocio (`Venue FOR SHARE`) y la familia `FOR UPDATE` con `lockGroupForCleanup` (también si ya está archivada: la segunda baja)
  ANTES del producto. La familia se lee sin candado y se re-verifica con el producto bloqueado; si cambió, error «… se reintenta». Antes era
  producto → negocio contra negocio → familia → tallas de quien edita la familia: borrar en Shopify mientras el dueño la editaba se trababa
  (40P01). El upsert por talla no bloquea familias (no las escribe), salvo para restaurar una talla agrupada: la familia de una talla que
  archivó el conector se toma después del cerco de gobierno y antes de `bloquearProductos`, con la misma re-verificación.
- **La variante que vuelve (V7):** una talla agrupada que archivó el conector vuelve sólo si su familia la recibe: viva y con menos de 250
  tallas vivas ⇒ vuelve; archivada por el conector (`deletedBy = SHOPIFY_SYNC`) y sin otra familia viva con su llave
  `(venueId, source, externalId)` ⇒ la familia revive con ella (`reviveGroupTx`, `SHOPIFY_PRODUCT_GROUP_RESTORED` en `ActivityLog`); si no
  (archivada por el dueño, llena o con la llave ocupada), se queda archivada con `PRODUCTO_ARCHIVADO`: «Su familia está archivada o llena:
  restáurala en Avoqado.». Con la restauración rechazada, ni la rama sin pareja ni `actualizarPareja` siguen: no ligan, no borran el aviso,
  devuelven `PROBLEMA` y nadie inicia la pareja (Codex r5 R5-4). Si después la familia sí la recibe (se liberó lugar o la llave), la talla
  vuelve por cualquiera de las dos ramas y ese aviso se borra. Ese aviso sobrevive a la limpieza de `archivarPareja`: cuando termina el
  envío de una pareja retenida y la segunda baja la borra, se borran sus demás avisos pero no el `PRODUCTO_ARCHIVADO` del rechazo de la
  familia (terminar un envío no resuelve una familia).
- **Identidad al revivir (Tarea 4):** «llave libre» la decide `familyIdentityConflict` de `groupWriterTx.ts`, la misma política con la
  que se crea y se renombra una familia: una SHOPIFY sólo por su llave; una MANUAL (B8) también por su nombre, así que una MANUAL
  archivada por el conector no revive si otra MANUAL viva ya tiene su nombre (se queda archivada con el mismo aviso).
- Pruebas: `tests/integration/shopify/familias.integration.test.ts`.

## 5. `Inventory` que desaparece o vuelve ⇒ suspender y reactivar la pareja, NUNCA borrarla

Un `DELETE` de la fila (borrar la sucursal, limpiar una demo) no se manda a Shopify: dejaría la tienda en línea en cero. Pasar un producto a
RECETA ya no borra su fila (hz:7dc9092c:D13): por CUALQUIER camino se conserva, sin tocar `currentStock`, y con ella su historial y su costo
de ventas; sin UPDATE el guardia no encola nada, tampoco en CONNECTING o REVIEWING. Pasar un producto a RECETA, por CUALQUIER camino, llama a `suspenderParejaPorReceta(…)` DESPUÉS de escribir el `Product` y ANTES de
tocar `Inventory`; y volver a CANTIDAD llama a `pedirCuadreAlVolverACantidad(…)`. Los caminos de hoy son CUATRO. Dos cambian el método:
`switchInventoryMethod(…)` (`productWizard.service.ts:569`) y `setProductInventoryMethod(…)` (`productInventoryIntegration.service.ts:612`:
PUT inventory-method, paso 2 del asistente y la tool de recetas del MCP). Los otros dos son los PATCH genéricos del producto, que cambian
`type`, `trackInventory`, `inventoryMethod`, `unit` y `soldByWeight`: la ficha del dashboard (`updateProduct(…)` de
`product.dashboard.service.ts`) y el PATCH móvil (`product.mobile.controller.ts`). Esos dos llaman a `ajustarParejaAlProducto(…)` (P1-2)
entre `product.update` y `ensureQuantityInventoryRow`: si el producto ya no se sincroniza, suspende con el motivo real (por
`suspenderParejaPorReceta(…)`, con su excepción U3); si sí, `pedirCuadreAlVolverACantidad(…)`. Antes no lo hacían: pasar a kilo por la ficha
dejaba la pareja viva y cada kilo entero vendido le quitaba una PIEZA a Shopify (reproducido en vivo, 39 → 38). Si agregas otro camino que
borre o cree filas de `Inventory` de productos ligados, o que cambie esos campos, usa los mismos ayudantes (`shopify.store.service.ts:314`).

- `suspenderParejaPorReceta(…)` toma la pareja con `bloquearPareja(…)` y la suspende con `SIN_INVENTARIO` (`suspendPair(…)`). Excepción: un
  producto que el conector archivó con un envío en camino se queda en `NIVEL_INEXISTENTE`; pisarlo apagaría el reintento que lo borra.
- `pedirCuadreAlVolverACantidad(…)` pide el cuadre (`pedirCuadre(…)`) SÓLO si la pareja está suspendida por `SIN_INVENTARIO`: pedirlo
  siempre armaría un cuadre por cada alta y cada PUT. El cuadre la reactiva solo (`COMPARAR`) cuando el producto vuelve a ser elegible
  (`trackInventory` + `QUANTITY`, por pieza —ni otra unidad ni «se vende por peso»: la venta descuenta kilos aunque la unidad diga pieza— y
  de un tipo con existencias: `motivoNoSincronizable(…)`, la MISMA regla con que el catálogo liga) y hay `Inventory` y nivel en Shopify;
  mientras tanto aparece en «Productos sin pareja».
- Una fila de `Inventory` sola NO basta para reactivar (FF-I1): `switchInventoryMethod(…)` y `setProductInventoryMethod(…)` la conservan al
  pasar a receta, y con ella el cuadre revivía la pareja y Shopify sobrevendía. Por eso `initializePair(…)`, `applyShopifyLevel(…)` y la resolución (U2) leen el producto
  bajo el candado de la pareja (`sincronizableBajoCandado(…)`) y, si ya no se sincroniza, suspenden con `SIN_INVENTARIO` en vez de iniciar,
  aplicar o reactivar (la resolución contesta 409 `SHOPIFY_SIN_INVENTARIO` y la revisión sigue abierta).
- **La pieza que resta su receta (hz:ddfcd1d0:D4):** un producto por pieza con `deductRecipeOnSale` tampoco se sincroniza
  (`motivoNoSincronizable(…)` lo trata como `METODO_RECETA`): una venta en Shopify no pasa por el vale de venta y no restaría sus
  gramos. Prender la casilla con una pareja viva se rechaza; las demás puertas de abajo la suspenden si llegara a pasar.
- **El motivo real (R-M2):** la pareja queda `SIN_INVENTARIO` (es lo que lee el resto del conector), pero la incidencia de «Productos sin
  pareja» lleva el motivo REAL con su propio texto: `METODO_RECETA`, `UNIDAD_NO_PIEZA`, `TIPO_SIN_INVENTARIO` o `SIN_INVENTARIO_EN_AVOQADO`,
  el que devuelve `motivoNoSincronizable(…)` y que `suspendPair(…)` recibe (`suspenderParejaPorReceta(…)` pasa `METODO_RECETA`). El 409
  `SHOPIFY_SIN_INVENTARIO` de la resolución nombra ese mismo motivo. Si el motivo cambia mientras sigue suspendida (de receta a kilos),
  `sincronizableBajoCandado(…)` pone la incidencia al día; al reactivarse se limpian todos (`MOTIVOS_DE_SUSPENSION`).
- **Sin los ayudantes (R-M3):** una pareja VIVA cuyo producto deja de ser elegible por un camino que no los llama (SQL a mano, un camino
  nuevo) también se suspende, por tres puertas: el catálogo (`upsertShopifyVariant(…)` lo ve con el `Product` ya bloqueado y suspende con
  `Inventory` y las filas bloqueadas antes del evento), la tanda de stock del cuadre, que la manda a `applyShopifyLevel(…)` aunque Shopify
  no haya cambiado, y el mensajero (P1-2): una fila NO ambigua de una pareja viva cuyo producto ya no se sincroniza no recibe un envío
  nuevo; `runShopifyOutboxRow(…)` suspende la pareja con el motivo real y descarta la fila (`PAREJA_SUSPENDIDA`), antes de mandar a
  DEAD_LETTER un delta no entero. La ambigua con sus parámetros congelados se sigue resolviendo con su llave. El orden de candados (§10.3)
  no cambia.

## 6. Envíos en camino, dudas y generaciones (§9.1-§9.2, §10.14, §11.3, §11.7)

- `suspendPair(…)` sólo descarta filas vivas NO ambiguas en PENDING/FAILED (nunca se aplicaron). Las filas `IN_PROGRESS` y las ambiguas
  siguen vivas: pueden haber llegado a Shopify.
- **Dos barreras distintas; no las mezcles:**
  - Iniciar o reactivar una pareja (`initializePair(…)`, los dos modos) espera (`REINTENTAR`) mientras `productBlocked(…)` no sea `LIBRE`
    (`EN_VUELO` = una fila IN_PROGRESS; `INCIERTO` = una fila viva o DEAD_LETTER ambigua).
  - Conectar una generación nueva (reconectar la sucursal a la MISMA tienda, con su ubicación u otra, o tomar la ubicación que ocupaba otra
    sucursal desconectada) responde 409 `SHOPIFY_ENVIO_EN_CAMINO` mientras haya filas `IN_PROGRESS` o vivas ambiguas (`envioEnCamino(…)`,
    `store.service.ts:279`) de cualquier generación anterior de esa sucursal o de la que ocupaba la ubicación. Una DEAD_LETTER ambigua no la
    frena: ya no puede llegar.
  - Religar la sucursal a OTRA tienda no es un 409: sus filas `IN_PROGRESS` y vivas ambiguas pasan a DEAD_LETTER con
    `lastError = RELIGADA_A_OTRA_TIENDA` (duda y parámetros congelados conservados; `aCuarentenaPorReligar`, `connect.service.ts:861`),
    porque el reclamo sólo las tomaría con la tienda vieja ACTIVE y la sucursal ya apunta a la nueva: la espera no terminaría nunca. No
    avisan (es una acción deliberada del dueño); queda `religadas` en el `ActivityLog` de `SHOPIFY_CONNECTED`.
  - Desconectar no espera: bloquea (§4), sube la generación y deja esas filas cerrarse con su llave; al llegar no mueven el espejo.
- Una fila ambigua se reclama con su MISMA llave `@idempotent` y con sus parámetros congelados (`sentInventoryItemId`, `sentLocationId`; el
  `delta` no cambia) aunque la pareja esté suspendida o la generación sea vieja, si la tienda está ACTIVE, la sucursal no tiene un error
  terminal y su ventana no venció. Al quedar SENT, el mensajero mueve el espejo sólo si la pareja existe y su generación coincide. Una fila
  de generación vieja cierra así con sus propios parámetros, nunca con los de la conexión nueva; una NO ambigua de generación vieja se
  descarta (`GENERACION_VIEJA`) y nunca viaja.
- Una fila ambigua (timeout, red, 5xx, respuesta ilegible, o un lease vencido: el proceso pudo morir con la petición en el aire) significa
  «no sabemos si Shopify la aplicó». Mientras el producto tenga una, ni el receptor ni el cuadre le aplican nada de Shopify.
- **`userErrors`:** `IDEMPOTENCY_CONCURRENT_REQUEST` (el primer intento sigue en curso: FAILED ambigua), `SERVICE_UNAVAILABLE` y
  `ADJUST_QUANTITIES_FAILED` (reintentables según Shopify 2026-10) quedan FAILED hasta agotar los intentos (`SHOPIFY_OUTBOX_MAX_ATTEMPTS`,
  6; después DEAD_LETTER) y conservan la duda previa. Cualquier otro `userError` en una fila ambigua (incluido
  `IDEMPOTENCY_KEY_PARAMETER_MISMATCH`) la deja DEAD_LETTER ambigua y su revisión es `INCIERTO`. Sólo el éxito validado la limpia.
- La ventana de 23 h sólo pone en cuarentena filas AMBIGUAS (la llave vive 24 h en Shopify): vencida, la fila pasa a DEAD_LETTER y a «Por
  revisar» como INCIERTO. Una fila NO ambigua (429, «inténtalo más tarde») nunca se aplicó: si su ventana venció, se le borra
  `firstAttemptAt` y se manda normal. `firstAttemptAt` lo pone el mensajero justo antes del HTTP: una fila devuelta por pausa o sin acceso
  no abre ventana.
- Permiso insuficiente (HTTP 403 o `errors[].extensions.code = 'ACCESS_DENIED'`) en CUALQUIER ruta se marca con `marcarFaltaPermiso(…)`,
  condicionado a la credencial y la generación vigentes: si no aplica a la vigente devuelve `false` y quien llamó lo trata como
  reintentable; si aplica, pone `importError = 'FALTA_PERMISO'` en las sucursales afectadas y avisa una vez. La fila del buzón va a
  DEAD_LETTER `FALTA_PERMISO` y conserva su duda previa; el reclamo no toma filas de una sucursal con esa marca, y reautorizar la limpia y
  re-encola esas filas (no ambigua ⇒ PENDING; ambigua ⇒ FAILED, para resolverse con su llave). La tienda sigue ACTIVE.

## 7. Cerco, cuadre y conteo (§10.9, §11.1, §11.2, §12.1)

- **Cerco:** `applyShopifyLevel(…)`, `initializePair(…)` y `runShopifyOutboxRow(…)` reciben `deps.cerco` (generación, tienda, ubicación de
  Shopify, `tokenVersion`, y el `workToken` o el reclamo del evento). Se verifica DENTRO de su tx, bajo los candados (`cercoVigente(…)`); si
  no coincide, el resultado es `CONTEXTO_CAMBIO` y no se toca nada. Todo efecto de B lo pasa (catálogo, archivo, aplicar, cuadre, eventos,
  conteo); las escrituras de progreso van por `conCerco(…)`.
- **Cuadre:** pedirlo (`requestShopifyResync(…)`, `pedirCuadre(…)`, el job de la mañana, reanudar o reautorizar) levanta `needsReconcile` o
  sube `reconcileVersion`. La vuelta (`reconcileVenue(…)`) lo consume al empezar (`reconcileDoneVersion = v`, `reconcileVersion = v + 1`) y
  una vuelta se cierra sólo con CAS sobre `reconcileVersion`; `lastReconciledAt` se pone entonces. Si llegó otro pedido a media vuelta,
  empieza otra. El cuadre nunca escribe un `importError` terminal. Lo no concluyente se distingue:
  - esperar un envío en vuelo deja la tanda pendiente (`REINTENTAR` sin dudas: es corto, 60 s);
  - con una fila VIVA ambigua la vuelta no se da por buena: se empieza otra (en 10 min), porque esa fila todavía puede llegar;
  - una DEAD_LETTER no detiene la vuelta: ya no puede llegar y queda en «Por revisar» (`ATORADO` o `INCIERTO`) para que la decida una
    persona.
- **Bajas del barrido (FF-I2, R-I2b):** lo que el barrido completo no vio NO se da por borrado sin más, porque la búsqueda de Shopify puede
  devolver 0 en silencio (C10). La protección es la confirmación por id: cada baja se confirma con una lectura directa por id
  (`confirmarBajas(…)`, la consulta `nodes` por ids, de 50 en 50 y dentro del vencimiento de la unidad, sin búsqueda): sólo se archiva lo
  que Shopify dice que ya no existe o cuyo producto está `ARCHIVED`; lo que sigue se da por visto. Si la lectura falla, no se archiva nada
  (a la 5ª falla, la vuelta sigue sin bajas). Cuando la baja parece masiva (no se vio NINGUNA pareja, o más de 10 y más del 20 %), igual se
  confirma por id, pero la vuelta archiva a lo más `TOPE_BAJAS_CON_DUDA` (20) y deja el resto para las siguientes: una baja masiva de verdad
  se drena en unas vueltas (un catálogo de UN producto borrado también se archiva) y una búsqueda rota no archiva nada. Va al log de errores
  (`BAJA_MASIVA`, «N de M») y avisa `BARRIDO_OMITIDO` sólo si todo lo confirmado sigue en Shopify (la búsqueda parece rota) o si la lectura
  directa no se pudo hacer. La cuenta de lo apartado vive en el mismo cursor (`BAJAS|n`). El sync de un producto (`syncShopifyProduct(…)`)
  confirma igual sus huérfanas. Restaurar mira sólo `deletedBy = SHOPIFY_SYNC` (lo escribe sólo el conector), sin importar `originSystem`:
  el catálogo del piloto lo subió el cargador CSV (`AVOQADO`).
- Qué sucursal cuadra el worker: ACTIVE, con su tienda ACTIVE, con acceso al plan (sin plan se pausa guardando la fase) y sin `importError`
  terminal (`FALTA_PERMISO`, `CATALOGO_MUY_GRANDE`, `CATALOGO_MAESTRO`). Un pedido sobre otra se queda guardado (la bandera es durable) y
  corre cuando vuelva a ser elegible.
- **Conteo** (reemplaza la última regla de §11.1; enmienda §12.1): con un envío en camino no se puede saber si un cambio de apartadas vino
  de un pedido (que también baja el disponible) o de un despacho (que no), así que ninguna fórmula sirve.
  - Producto libre: antes de las líneas se refresca el espejo (`refrescarEspejoParaConteo(…)`: `fetchLevels(…)` + `applyShopifyLevel(…)`, 4
    s para todo el conteo); en la tx de cada línea, bajo los candados (`apartadasBajoCandado(…)`),
    `objetivo = contado − pareja.mirrorCommitted` (el vigente, coherente con `Inventory`).
  - Producto bloqueado (`productBlocked(…)` ≠ `LIBRE`, revisado por tanda ANTES de cualquier HTTP y otra vez bajo candado): la línea NO se
    aplica y el stock no cambia. Se marca en la línea (`shopifyHeldAt`, `shopifyHeldReason`), la respuesta del conteo trae `noAplicados` y
    sale el aviso `CONTEO_NO_APLICADO`. Nunca se aplica un número que podría estar mal.
  - Pareja en retención (no suspendida y sin iniciar): la línea también se retiene con `ENVIO_EN_CAMINO` en dos casos, porque TOMAR va a
    poner `Inventory = S + Σ vivas` y un conteo es ABSOLUTO (una venta, relativa, sí se respeta así: 12 bis.2). Ronda 2 de P1-1: la creó el
    conector (contar 8 con Shopify en 10 encolaría +8 y dejaría 18 en los dos lados). Ronda 3: la fase efectiva (con `pausedFrom`, como el
    guardia) es CONNECTING o REVIEWING, porque el aplicar inicia con TOMAR TODA pareja sin iniciar, también las emparejadas, y reconectar a
    la misma tienda las deja así (con Avoqado 5 y Shopify 10, contar 8 encolaría +3 y dejaría 13). Se vuelve a contar en cuanto la pareja se
    inicia. **El producto SIN pareja contado durante CONNECTING** no se retiene (retenerlo frenaría todo conteo durante la conexión): queda
    `Inventory = contado` con su fila `contado − A₀`, y al ligarse pide elegir (§4 bis). Con «Avoqado», Shopify termina en lo contado
    (`S + (contado − A₀) + (contado − S − (contado − A₀)) = contado`); con «Shopify», la vista previa enseña `S + pendientes` antes de
    aplicar y los dos lados quedan ahí.
  - Dos motivos (enmienda §12.1): `ENVIO_EN_CAMINO` (el producto se estaba sincronizando: vuelve a contarlo cuando termine; el texto es
    genérico porque también cubre la pareja en retención, donde puede no haber nada en camino) y `DUDA_POR_REVISAR` (sólo entre los
    bloqueados: hay una DEAD_LETTER ambigua o una revisión OPEN; recontar no sirve hasta resolverla en «Por revisar»). El motivo viaja en la
    línea, en el aviso (texto y llave distintos) y en `noAplicados`.
  - Pausa, revocada, sin plan, sin permiso o Shopify sin contestar, con el producto libre: sin HTTP, se usa `mirrorCommitted` y el
    movimiento dice la hora (`committedAt`). Nunca se pone cero.
  - Lectura (L5): la línea retenida se expone como `shopifyHeld` (`{ at, motivo }` o `null`) en `mapCountItem(…)` (GET móvil y detalle del
    dashboard, que suma `noAplicadas`) y en `stock_counts` del MCP. En el POS (Android e iOS, C12) lo cuentan la tarjeta «N productos no se
    aplicaron» que queda arriba de la lista de conteos al confirmar, la insignia «No se aplicó» con su motivo en cada línea del detalle, la
    fila de la lista y el comprobante impreso; la tarjeta nace de `noAplicados` y se completa releyendo el GET (`shopifyHeld`), porque el
    reintento `alreadyCompleted` no trae `noAplicados`; el motivo se lee como texto y uno que la app no conoce cae en `DUDA_POR_REVISAR`. Si
    esa relectura falla (sin red, por ejemplo), el POS no inventa que todo se aplicó: enseña la línea ámbar «No se pudo comprobar si todo se
    aplicó; revisa este conteo en el historial cuando vuelva la red.» (degrada y lo dice, ronda 1 de C12).

## 8. Nunca cero por ausencia

Un nivel inexistente o inactivo en la ubicación, o un artículo `tracked = false`, NO es «0 piezas»: la pareja se suspende
(`NIVEL_INEXISTENTE` / `NO_RASTREADO`) y aparece en «Productos sin pareja». Nada de `?.available ?? 0`.

## 9. Avisos y la página

`notifyShopify(venueId, aviso)` avisa a OWNER y ADMIN activos, uno por persona y por día (`CONTEO_NO_APLICADO`, también por producto, y
`DUDA_POR_REVISAR` con su propia llave), con liga a `/venues/:slug/settings/integrations/shopify` (la página la construye el plan C en el
dashboard): REVOCADA, ATORADOS, RETRASO, SOBREVENTA, POR_REVISAR, FALTA_PERMISO, CONTEO_NO_APLICADO y BARRIDO_OMITIDO. Si agregas un aviso,
agrega su explicación en la página (`avisos.items` de `shopify.json` en el dashboard, más `SHOPIFY_AVISOS` en `src/types/shopify.ts`) y en
la guía. La página nunca ofrece comprar Premium para Shopify (§0).

## 10. Mantenimiento y pruebas

- **Limpieza horaria** (`limpiarShopify(…)`, `worker.service.ts:362`): descarta lo que NUNCA salió de una generación vieja y, de una
  sucursal ACTIVE, lo vivo NO ambiguo de la generación vigente cuyo producto no tiene pareja viva con más de 15 min (`SIN_PAREJA_VIVA_MIN`,
  M4: nunca saldría y contaba para siempre en el resumen y en RETRASO; la sin iniciar que creó el conector cuenta como viva, P1-1), borra lo
  cerrado hace 30 días (filas SENT/DISCARDED, eventos terminales, intents) y **las revisiones RESUELTAS hace más de 90 días**
  (`REVISIONES_RESUELTAS_DIAS`) cuya elección ya no está en camino: sin envío, o con su fila SENT, DISCARDED o ya borrada. Nunca se purga
  una revisión OPEN, ni una resuelta cuyo envío siga PENDING, FAILED, IN_PROGRESS o DEAD_LETTER. Sin la purga la tabla crece para siempre (a
  30,000 revisiones en un negocio la lista cuesta 35 ms con Seq Scan); la historia queda en `ActivityLog`. El índice `(status, resolvedAt)`
  va en la misma migración `shopify_conector` (la del conector, `20261008230100_shopify_conector`; las otras dos sólo agregan: la de D1,
  `…_shopify_eleccion_conexion`, columnas nulas a la pareja, y la de 5a, `…_shopify_app_del_comercio`, el valor `COMERCIO` y columnas nulas
  a la tienda y al intent): sin él la purga tarda 201 ms contra 0.04 ms con 1 M de filas.
- **Prueba de volumen:** `tests/integration/shopify/catalogo-volumen.integration.test.ts` (5,000 variantes de punta a punta, ~9 min) está
  APAGADA por defecto (`describe.skip`) para no sumarle minutos al CI de todos. `SHOPIFY_VOLUMEN=1` la enciende, siempre en una base
  desechable:
  `SHOPIFY_VOLUMEN=1 node scripts/run-with-launch-campaigns-test-db.cjs npx jest --selectProjects integration --runInBand --runTestsByPath tests/integration/shopify/catalogo-volumen.integration.test.ts`
  (el runner crea y borra su base y aborta si coincide con `av-db-25`). Córrela a mano si tocas el barrido, la importación o el cuadre.
- **Prueba de arranque del sandbox de la guía:** `tests/unit/scripts/shopify-sandbox-arranque.test.ts` importa la app real con el entorno
  saneado (~30 s) y está APAGADA por defecto; `SHOPIFY_SANDBOX=1` la enciende:
  `SHOPIFY_SANDBOX=1 npx jest --selectProjects=unit --runTestsByPath tests/unit/scripts/shopify-sandbox-arranque.test.ts`. Córrela si tocas
  `scripts/shopify-sandbox-server.ts` o algo que la app exija al importarse.
- **Dónde están las pruebas:** guardia `tests/integration/shopify/guardia.integration.test.ts` (si agregas una forma nueva de escribir
  stock, agrega su caso ahí); espejo, mensajero, avisos, resolución, conteo y worker en `tests/integration/shopify/*.integration.test.ts`;
  esta regla `tests/unit/architecture/shopifyConectorRule.test.ts`; candado `tests/unit/services/access/shopifyTierMirror.test.ts`; rutas,
  webhook y MCP `tests/unit/routes/shopify.*`, `tests/unit/controllers/dashboard/shopify.controller.test.ts` y
  `tests/unit/mcp-customer/shopify.tools.test.ts`.
- **Verificar en GitHub:** sube TU commit a una rama `ci/<tema>` (carril del workspace); los deploys sólo corren en `main`. 🔴 NUNCA
  `gh workflow run` sobre esta rama: `workflow_dispatch` con `environment=production` es el botón de publicar. Desde el 14-oct sólo
  despliega si corre en `main` (antes publicaba main desde CUALQUIER rama); en otra rama gasta una corrida completa y no verifica nada que
  el carril no verifique.
