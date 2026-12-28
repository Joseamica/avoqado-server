/**
 * La regla `.claude/rules/shopify-conector.md` es lo que lee la siguiente sesión antes de tocar stock. Si se desalinea de lo
 * ENTREGADO (índice v2 §9-§12 y el código real), alguien «arregla» un estado correcto —una venta con su delta en DEAD_LETTER,
 * un envío en camino— o reintroduce un orden de candados que se traba, y pierde ventas.
 *
 * Esta prueba fija dos cosas: (1) el TEXTO de la regla, literal, en lo que no puede faltar ni quedar con la versión vieja del
 * plan; (2) el CÓDIGO que respalda las afirmaciones clave de comportamiento, para que un cambio en el código sin cambiar la
 * regla también falle aquí. Y que cada función que la regla nombra con paréntesis exista exportada.
 *
 * Prettier re-envuelve la prosa a 140 columnas (`proseWrap: always`): el texto se compara con los espacios colapsados.
 */
import fs from 'fs'
import path from 'path'

const RAIZ = path.join(__dirname, '../../..')
const leer = (rel: string) => fs.readFileSync(path.join(RAIZ, rel), 'utf8')
const regla = leer('.claude/rules/shopify-conector.md').replace(/\s+/g, ' ')
const SHOPIFY = 'src/services/commerce-channels/shopify'
const archivosShopify = fs
  .readdirSync(path.join(RAIZ, SHOPIFY))
  .filter(f => f.endsWith('.ts'))
  .map(f => `${SHOPIFY}/${f}`)
// Los archivos compartidos cuyas funciones nombra la regla (B7, la guarda de «no se vende suelta» y la lectura del conteo, L5)
// también cuentan.
const codigo = [
  ...archivosShopify,
  'src/services/mobile/inventory.mobile.service.ts',
  'src/services/dashboard/productWizard.service.ts',
  'src/services/dashboard/productInventoryIntegration.service.ts',
  'src/services/dashboard/product.dashboard.service.ts',
  'src/services/dashboard/venueFeature.dashboard.service.ts',
  'src/services/stripe.service.ts',
]
  .map(leer)
  .join('\n')
const contieneTodas = (frases: string[]) => frases.forEach(f => expect(regla).toContain(f))

/** Desde la declaración hasta la siguiente de primer nivel: el cuerpo de UNA función. */
function cuerpo(src: string, decl: string): string {
  const i = src.indexOf(decl)
  expect(i).toBeGreaterThanOrEqual(0)
  const resto = src.slice(i + decl.length)
  const fin = resto.search(/\n(export |const |async function |function |type )/)
  return fin === -1 ? resto : resto.slice(0, fin)
}
/** Cada texto aparece en el orden dado (y todos aparecen); si no, el mensaje dice cuál y dónde. */
function enOrden(src: string, textos: string[]) {
  const posiciones = textos.map(t => src.indexOf(t))
  expect(textos.filter((_t, i) => posiciones[i] < 0)).toEqual([]) // los que faltan
  const esperado = [...posiciones].sort((a, b) => a - b)
  expect(textos.map((t, i) => `${posiciones[i]} ${t}`)).toEqual(textos.map(t => `${esperado[textos.indexOf(t)]} ${t}`))
}

/**
 * Glob mínimo (`**`, `*`) a RegExp. Se escribe aquí porque package.json no declara ninguna librería de globs (fast-glob, glob y
 * minimatch sólo están como dependencias de otras) y Node 20, el del CI, no trae `fs.globSync`.
 * `a/**` casa lo que hay DENTRO de `a/`; `a/**\/b` casa `a/b` y `a/x/y/b`; `*` no cruza `/`.
 */
function globARegExp(g: string): RegExp {
  let re = ''
  for (let i = 0; i < g.length; ) {
    if (g.startsWith('**/', i)) {
      re += '(?:.*/)?'
      i += 3
    } else if (g.startsWith('/**', i) && i + 3 === g.length) {
      re += '/.+'
      i += 3
    } else if (g.startsWith('**', i)) {
      re += '.*'
      i += 2
    } else if (g[i] === '*') {
      re += '[^/]*'
      i += 1
    } else {
      re += g[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&')
      i += 1
    }
  }
  return new RegExp(`^${re}$`)
}
/** Todos los archivos bajo esas carpetas, como rutas relativas a la raíz del repo con `/`. */
function archivosBajo(carpetas: string[]): string[] {
  const salida: string[] = []
  const recorre = (rel: string) => {
    for (const e of fs.readdirSync(path.join(RAIZ, rel), { withFileTypes: true })) {
      const hijo = `${rel}/${e.name}`
      if (e.isDirectory()) recorre(hijo)
      else salida.push(hijo)
    }
  }
  carpetas.forEach(recorre)
  return salida
}

describe('regla del conector Shopify (índice v2 §9-§12, lo entregado)', () => {
  it('🔴 trae el invariante operativo de §9.3, literal', () => {
    expect(regla).toContain('`Inventory = espejo + Σ vivas + Σ DEAD_LETTER sin resolver + offset de la revisión OPEN`')
  })

  it('🔴 trae el orden de candados de §10.3 (Product primero, el evento al final), literal y una sola vez', () => {
    expect(regla).toContain(
      'Product (si se toca) → sucursal (`FOR SHARE`) → tienda (`FOR SHARE`) → pareja (`FOR UPDATE`) → `Inventory` → buzón/revisión → evento (`FOR SHARE`, al final)',
    )
    expect(regla.match(/→ tienda \(`FOR SHARE`\) →/g)).toHaveLength(1)
    // El orden viejo (§9.11, sin Product) no puede quedar como otra regla en el mismo archivo.
    expect(regla).not.toMatch(/§9\.11/)
    contieneTodas([
      'Product se bloquea `FOR NO KEY UPDATE`',
      'sin frenar el `FOR KEY SHARE` de una venta que inserta un renglón con llave foránea al producto',
      'Catálogo y archivo lo piden explícito',
      '`switchInventoryMethod(…)` y `setProductInventoryMethod(…)` lo toman con el `product.update` que ya hacen',
    ])
  })

  it('🔴 el mensajero toma el orden general (con o sin cerco); la versión del plan («sólo pareja → buzón») ya no vale', () => {
    contieneTodas([
      ', con o sin cerco, toma el orden general sin Product: sucursal y tienda `FOR SHARE`, pareja `FOR UPDATE`, la fila del buzón `FOR UPDATE`',
      'Nunca la fila primero, ni con `SKIP LOCKED`',
      'se protegen con el `claimToken` de la fila',
      'Un 401 sólo revoca la tienda si el token sigue siendo el vigente',
    ])
    // M5 y M6: el 401 revoca por el mismo camino que todos; THROTTLED y un token ilegible no gastan intento.
    contieneTodas([
      'y lo hace por `revocarTiendaSiVigente(…)` como toda revocación (deja `SHOPIFY_STORE_REVOKED` en `ActivityLog` y avisa REVOCADA, M5)',
      '**Lo que no es un intento no gasta intento (M6):** `THROTTLED` (429, o THROTTLED en un 200) y un token que no se puede descifrar',
      'Una `SHOPIFY_TOKEN_KEY` mal puesta no manda el buzón a DEAD_LETTER',
    ])
    const mensajeroM = leer(`${SHOPIFY}/shopify.outbox.service.ts`)
    const enviar = cuerpo(mensajeroM, 'export async function runShopifyOutboxRow(')
    expect(enviar).toContain('await resolverRechazoDelComercio(store.id, tokenVersion, { vence })')
    expect(enviar).not.toContain("data: { status: 'REVOKED'")
    enOrden(enviar, ['const leido = leerToken(link!.store)', 'await cerrar(row, claimToken, devuelta(row, now))'])
    const trasLimite = enviar.slice(enviar.indexOf("if (r.code === 'THROTTLED')"))
    enOrden(trasLimite, ["if (r.code === 'THROTTLED')", 'await cerrar(row, claimToken, devuelta(row, now))', "return 'PAUSADO'"])
    expect(regla).not.toContain('El mensajero sólo toma')
    expect(regla).not.toContain('El mensajero sin cerco: pareja → buzón')
    expect(regla).not.toContain('Con cerco: sucursal → tienda → pareja → buzón → evento (al final)')
  })

  it('🔴 marcarFaltaPermiso: FOR NO KEY UPDATE y SÓLO la sucursal dada; desconectar bloquea las de la tienda por id antes que las parejas', () => {
    contieneTodas([
      'bloquea `FOR NO KEY UPDATE` SÓLO la sucursal que recibe (`locationLinkId`; sin ella, las de la tienda, por id) y después la tienda `FOR SHARE`',
      'bloquea primero TODAS las sucursales de la tienda por id (la propia `FOR UPDATE`, las hermanas `FOR NO KEY UPDATE`), después las parejas de ESA sucursal, ordenadas por id, y sólo entonces sube la generación',
      '`renovarCredencial` (reconectar o reautorizar) también bloquea todas las sucursales de la tienda por id ANTES de la tienda',
    ])
    expect(regla).not.toContain('las sucursales de la tienda `FOR UPDATE`, por id')
    expect(regla).not.toContain('Desconectar bloquea las parejas del enlace')

    // El código que lo respalda.
    const mirror = leer(`${SHOPIFY}/shopify.mirror.service.ts`)
    const falta = cuerpo(mirror, 'export async function marcarFaltaPermiso(')
    expect(falta).toContain('FOR NO KEY UPDATE')
    expect(falta).not.toMatch(/FOR UPDATE/)
    expect(falta).toContain('WHERE id = ${o.locationLinkId}')
    expect(falta).toContain('FOR SHARE')
    const conexion = leer(`${SHOPIFY}/shopify.connect.service.ts`)
    const desconectar = cuerpo(conexion, 'export async function disconnectShopify(')
    enOrden(desconectar, [
      'AND id < ${yo.id} ORDER BY id LIMIT 1000 FOR NO KEY UPDATE',
      'WHERE id = ${yo.id} FOR UPDATE',
      'AND id > ${yo.id} ORDER BY id LIMIT 1000 FOR NO KEY UPDATE',
      'FROM "ShopifyVariantLink" WHERE "locationLinkId" = ${l.id} ORDER BY id FOR UPDATE',
      'generation: { increment: 1 }',
    ])
    const renovar = cuerpo(conexion, 'async function renovarCredencial(')
    enOrden(renovar, ['ORDER BY id LIMIT 1000 FOR NO KEY UPDATE', 'tx.shopifyStore.update('])
  })

  it('🔴 Product se bloquea FOR NO KEY UPDATE antes de la sucursal (K11) y el mensajero respeta el orden general', () => {
    const catalogo = leer(`${SHOPIFY}/shopify.catalog.service.ts`)
    expect(cuerpo(catalogo, 'async function bloquearProductos(')).toContain('ORDER BY id FOR NO KEY UPDATE')
    const archivar = cuerpo(catalogo, 'export async function archivarPareja(')
    enOrden(archivar, [
      'FROM "Product" WHERE id = ${p.productId} FOR NO KEY UPDATE',
      'exigirCerco(tx',
      'bloquearPareja(tx',
      'verificarEvento(tx',
    ])

    const wizard = leer('src/services/dashboard/productWizard.service.ts')
    const cambio = cuerpo(wizard, 'export async function switchInventoryMethod(')
    enOrden(cambio, ['db.product.update(', 'suspenderParejaPorReceta(db'])
    // hz:7dc9092c:D13: pasar a receta conserva la fila (borrarla se llevaba el historial y el costo de ventas en cascada).
    expect(cambio).not.toMatch(/inventory\.(deleteMany|delete|update|updateMany)\(/)
    const integracion = leer('src/services/dashboard/productInventoryIntegration.service.ts')
    enOrden(cuerpo(integracion, 'export async function setProductInventoryMethod('), [
      'tx.product.update(',
      'suspenderParejaPorReceta(tx',
      'ensureQuantityInventoryRow(tx',
    ])

    const mensajero = leer(`${SHOPIFY}/shopify.outbox.service.ts`)
    enOrden(cuerpo(mensajero, 'async function conFilaPropia<T>('), [
      'cercoVigente(tx',
      'bloquearContexto(tx',
      'AND "claimToken" = ${claimToken} AND status = \'IN_PROGRESS\'',
      'FOR UPDATE',
      'eventoVigente(tx',
    ])
    enOrden(cuerpo(mensajero, 'async function bloquearContexto('), [
      'WHERE id = ${f.locationLinkId} FOR SHARE',
      'WHERE id = ${link.storeId} FOR SHARE',
      'FROM "ShopifyVariantLink" WHERE "productId" = ${f.productId}',
      'FOR UPDATE',
    ])
  })

  it('🔴 «usar Avoqado» pone el espejo en S en la MISMA tx y encola A − S; no se lo deja al mensajero', () => {
    contieneTodas(['en la misma tx pone el espejo en `S`', 'encola `A − S`', 'contesta 409 `SHOPIFY_CAMBIOS_EN_CAMINO`'])
    expect(regla).not.toContain('el espejo lo mueve el mensajero')
    const reconcile = leer(`${SHOPIFY}/shopify.reconcile.service.ts`)
    const resolver = cuerpo(reconcile, 'async function resolver(')
    enOrden(resolver, ['SHOPIFY_CAMBIOS_EN_CAMINO', 'tx.shopifyStockOutbox.create(', 'mirrorAvailable: S,'])
  })

  it('🔴 separa las dos barreras (iniciar/reactivar una pareja; conectar una generación) y dice qué pasa al religar y al desconectar', () => {
    contieneTodas([
      'Iniciar o reactivar una pareja (`initializePair(…)`, los dos modos) espera (`REINTENTAR`) mientras `productBlocked(…)` no sea `LIBRE`',
      'Conectar una generación nueva',
      'responde 409 `SHOPIFY_ENVIO_EN_CAMINO` mientras haya filas `IN_PROGRESS` o vivas ambiguas',
      'Una DEAD_LETTER ambigua no la frena',
      'Religar la sucursal a OTRA tienda no es un 409',
      '`lastError = RELIGADA_A_OTRA_TIENDA`',
      'Desconectar no espera',
    ])
    expect(regla).not.toContain('la reactivación y el cambio de generación')

    const conexion = leer(`${SHOPIFY}/shopify.connect.service.ts`)
    const confirmar = cuerpo(conexion, 'export async function confirmShopifyConnect(')
    expect(confirmar).toContain("'SHOPIFY_ENVIO_EN_CAMINO'")
    enOrden(confirmar, [
      'const mismaTienda = !!previo && previa?.id === previo.storeId',
      'envioEnCamino(tx',
      "'SHOPIFY_ENVIO_EN_CAMINO'",
      'previo && previo.storeId !== storeId ? await aCuarentenaPorReligar(tx, previo.id)',
    ])
    const religar = cuerpo(conexion, 'async function aCuarentenaPorReligar(')
    expect(religar).toContain("status = 'IN_PROGRESS' OR (status IN ('PENDING', 'FAILED') AND ambiguous)")
    expect(religar).toContain("SET status = 'DEAD_LETTER'")
    expect(conexion).toContain("export const RELIGADA_A_OTRA_TIENDA = 'RELIGADA_A_OTRA_TIENDA'")
    // «Una DEAD_LETTER ambigua no la frena»: la cuenta sólo mira IN_PROGRESS y PENDING/FAILED ambiguas.
    const en = cuerpo(leer(`${SHOPIFY}/shopify.store.service.ts`), 'export async function envioEnCamino(')
    expect(en).toContain("{ status: 'IN_PROGRESS' }, { status: { in: ['PENDING', 'FAILED'] }, ambiguous: true }")
    expect(en).not.toContain('DEAD_LETTER')
  })

  it('🔴 trae las tres excepciones de los userErrors y que cualquier otro no limpia la duda', () => {
    contieneTodas([
      '`IDEMPOTENCY_CONCURRENT_REQUEST`',
      '`SERVICE_UNAVAILABLE`',
      '`ADJUST_QUANTITIES_FAILED`',
      'quedan FAILED hasta agotar los intentos (`SHOPIFY_OUTBOX_MAX_ATTEMPTS`, 6; después DEAD_LETTER) y conservan la duda previa',
      'Cualquier otro `userError` en una fila ambigua',
      'Sólo el éxito validado la limpia',
    ])
    const mensajero = leer(`${SHOPIFY}/shopify.outbox.service.ts`)
    expect(mensajero).toContain("new Set(['SERVICE_UNAVAILABLE', 'ADJUST_QUANTITIES_FAILED'])")
    expect(mensajero).toContain("codigos.includes('IDEMPOTENCY_CONCURRENT_REQUEST')")
    expect(mensajero).toContain('export const SHOPIFY_OUTBOX_MAX_ATTEMPTS = 6')
    expect(cuerpo(mensajero, 'async function reintentar(')).toContain('if (attempts >= SHOPIFY_OUTBOX_MAX_ATTEMPTS) return muerta(')
  })

  it('dice qué se conserva y cómo cierran los envíos de una generación vieja (§9.1-§9.2)', () => {
    contieneTodas([
      'Las filas `IN_PROGRESS` y las ambiguas siguen vivas',
      'con sus parámetros congelados',
      'mueve el espejo sólo si la pareja existe y su generación coincide',
      'La ventana de 23 h sólo pone en cuarentena filas AMBIGUAS',
    ])
    const mensajero = leer(`${SHOPIFY}/shopify.outbox.service.ts`)
    expect(mensajero).toContain('const VENTANA_MS = 23 * 3600_000')
    expect(cuerpo(mensajero, 'async function confirmar(')).toContain('ctx.link?.generation !== row.generation')
  })

  it('🔴 trae el cuadre por versión, el cerco, el conteo con el committed del espejo y los dos motivos de una línea retenida (§12.1)', () => {
    contieneTodas([
      'una vuelta se cierra sólo con CAS sobre `reconcileVersion`',
      'esperar un envío en vuelo deja la tanda pendiente',
      'con una fila VIVA ambigua la vuelta no se da por buena',
      'una DEAD_LETTER no detiene la vuelta',
      '`CONTEXTO_CAMBIO`',
      '`objetivo = contado − pareja.mirrorCommitted`',
      'la línea NO se aplica',
      '`CONTEO_NO_APLICADO`',
      '`marcarFaltaPermiso(…)`',
      'Dos motivos (enmienda §12.1)',
      '`ENVIO_EN_CAMINO`',
      '`DUDA_POR_REVISAR`',
      '`DUDA_POR_REVISAR` (sólo entre los bloqueados: hay una DEAD_LETTER ambigua o una revisión OPEN;',
    ])
    expect(regla).not.toContain('Un resultado no concluyente')

    // El código: la vuelta, el conteo y el servicio compartido de conteos.
    const reconcile = leer(`${SHOPIFY}/shopify.reconcile.service.ts`)
    const cerrar = cuerpo(reconcile, 'async function cerrarVuelta(')
    expect(cerrar).toContain('reconcileVersion: l.reconcileVersion')
    expect(cerrar).toContain('reconcileDoneVersion: l.reconcileVersion')
    const conteo = leer(`${SHOPIFY}/shopify.count.service.ts`)
    expect(conteo).toContain("export const ENVIO_EN_CAMINO = 'ENVIO_EN_CAMINO' as const")
    expect(conteo).toContain("export const DUDA_POR_REVISAR = 'DUDA_POR_REVISAR' as const")
    const apartadas = cuerpo(conteo, 'export async function apartadasBajoCandado(')
    enOrden(apartadas, [
      'productBlocked(tx',
      "AND status = 'DEAD_LETTER' AND ambiguous",
      "status = 'OPEN'",
      'return d?.duda ? DUDA_POR_REVISAR : ENVIO_EN_CAMINO',
    ])
    expect(apartadas).toContain('mirrorCommitted')
    const movil = leer('src/services/mobile/inventory.mobile.service.ts')
    enOrden(movil, ['apartadasBajoCandado(tx', 'shopifyHeldAt: new Date(), shopifyHeldReason: ajuste', '.minus(ajuste?.apartadas ?? 0)'])
  })

  it('🔴 el piloto: lista de tiendas, función sin catálogo, nunca suelta y ningún texto que mande a comprar', () => {
    contieneTodas([
      '`SHOPIFY_PILOTO_SHOPS`',
      'otra tienda ⇒ 409 `SHOPIFY_SOLO_PILOTO`',
      '`PREMIUM_ONLY_SIN_CATALOGO`',
      '400 `FEATURE_NO_SE_VENDE_SUELTA`',
      'Ningún texto (página, avisos, MCP, la razón del movimiento de un conteo) manda a comprar ni a subir de plan para tener Shopify',
    ])
    expect(leer(`${SHOPIFY}/shopify.connect.service.ts`)).toContain("'SHOPIFY_SOLO_PILOTO'")
    // M2: el 403 SHOPIFY_SIN_PLAN del servidor ya no habla de «plan» ni manda a «activarlo».
    contieneTodas(['`SHOPIFY_SIN_PLAN` ya sale del servidor con texto de piloto (`TEXTO_SIN_ACCESO`', 'sin «plan» ni «actívalo», M2'])
    expect(regla).not.toContain('(el servidor dice «actívalo»)')
    expect(leer(`${SHOPIFY}/shopify.constants.ts`)).toContain(
      "export const TEXTO_SIN_ACCESO = 'El conector con Shopify no está activo en esta sucursal (piloto por invitación).'",
    )
    for (const f of ['shopify.connect.service.ts', 'shopify.reconcile.service.ts']) {
      const src = leer(`${SHOPIFY}/${f}`)
      expect(src).toContain("new ForbiddenError(TEXTO_SIN_ACCESO, 'SHOPIFY_SIN_PLAN')")
      expect(src).not.toMatch(/el plan de esta sucursal|actívalo y vuelve/)
    }
    // C12 (N2): la razón del movimiento del conteo la ve el cajero en el POS; sin acceso no culpa a «el plan».
    const conteo = leer(`${SHOPIFY}/shopify.count.service.ts`)
    expect(conteo).toContain("? 'el conector con Shopify no está activo en esta sucursal'")
    expect(conteo).not.toContain('por el plan')
    expect(leer('src/services/access/repartoDePlanes.ts')).toContain(
      "export const PREMIUM_ONLY_SIN_CATALOGO = ['SHOPIFY_INTEGRATION'] as const",
    )
    for (const f of ['src/services/dashboard/venueFeature.dashboard.service.ts', 'src/services/stripe.service.ts']) {
      expect(leer(f)).toContain('PREMIUM_ONLY_SIN_CATALOGO')
      expect(leer(f)).toContain("'FEATURE_NO_SE_VENDE_SUELTA'")
    }
    // W5: la primera vez que se liga no es «se volvió a emparejar»: mismo motivo, otra marca y otro texto.
    contieneTodas([
      'La revisión guarda `firstPairing` (W5): la pareja nunca se había iniciado y el producto NO lo creó el conector',
      '`primeraVez` en la lista, sólo en una `REACTIVADA`',
    ])
    expect(cuerpo(leer(`${SHOPIFY}/shopify.mirror.service.ts`), 'export async function initializePair(')).toContain(
      'firstPairing: !p.initializedAt && !p.createdProduct',
    )
    expect(leer(`${SHOPIFY}/shopify.overview.service.ts`)).toContain("primeraVez: f.reason === 'REACTIVADA' && f.firstPairing")
    // Ronda 2: el conteo retiene la línea de una pareja en retención (creada por el conector y sin iniciar).
    contieneTodas([
      'Pareja en retención (no suspendida y sin iniciar): la línea también se retiene con `ENVIO_EN_CAMINO` en dos casos',
      'Ronda 3: la fase efectiva (con `pausedFrom`, como el guardia) es CONNECTING o REVIEWING',
      '`ENVIO_EN_CAMINO` (el producto se estaba sincronizando: vuelve a contarlo cuando termine',
    ])
    const retencion = cuerpo(leer(`${SHOPIFY}/shopify.count.service.ts`), 'export async function apartadasBajoCandado(')
    expect(retencion).toContain(
      `CASE WHEN l.status = 'PAUSED' THEN COALESCE(l."pausedFrom"::text, 'ACTIVE') ELSE l.status::text END AS fase`,
    )
    expect(retencion).toContain("const conectando = l.fase === 'CONNECTING' || l.fase === 'REVIEWING'")
    expect(retencion).toContain(
      'if (p && !p.initializedAt && !p.suspendedReason && (p.createdProduct || conectando)) return ENVIO_EN_CAMINO',
    )
    // C4 (ronda de revisión): la huella de las confirmaciones por MCP cabe con nombres de ubicación largos.
    const mcp = leer('src/mcp/tools/shopify.ts')
    expect(mcp).toContain("z.string().max(1024).optional().describe('La llena la vista previa; no la cambies')")
    // P2-4: aplicar y desconectar atan la confirmación al enlace y a su GENERACIÓN, y el servicio los revalida al escribir.
    expect(mcp.match(/expectedSourceFingerprint: huellaField\(\)/g)).toHaveLength(2)
    expect(mcp).toContain('`${c.shopDomain}|${c.locationName}|${c.linkId}|${c.generation}|${c.tokenVersion}`')
    expect(mcp.match(/expected: \{ linkId: (connection|vista)\.linkId, generation: \1\.generation \}/g)).toHaveLength(2)
    contieneTodas([
      'atan su confirmación a la tienda, la ubicación, el enlace y la generación que se vieron',
      'contesta 409 `SHOPIFY_CONEXION_CAMBIO`',
      'D1: la huella también lleva la credencial (`tokenVersion`)',
    ])
    const conexion = leer(`${SHOPIFY}/shopify.connect.service.ts`)
    expect(cuerpo(conexion, 'export async function requestApplyShopifyConnect(')).toContain(
      '...(i.expected ? { id: i.expected.linkId, generation: i.expected.generation } : {})',
    )
    enOrden(cuerpo(conexion, 'export async function disconnectShopify('), [
      'WHERE id = ${yo.id} FOR UPDATE',
      'l.generation !== i.expected.generation)) throw conexionCambio()',
      'generation: { increment: 1 }',
    ])
  })

  it('🔴 las entradas HTTP: webhook crudo de 1 MB antes del genérico y callback con las dos formas de HMAC', () => {
    contieneTodas([
      '`express.raw` de 1 MB (`SHOPIFY_WEBHOOK_MAX_BYTES`) montado ANTES del router genérico',
      "El del router genérico usa `express.raw({ type: 'application/json' })`: el límite por omisión es de 100 KB",
      'su tipo NO es comodín (cualquier otro Content-Type deja `req.body = {}`)',
      '`handleShopifyCallback(…)` recibe `req.query` INTACTO',
      'se aceptan DOS formas de firma',
      'Un `host` terminado en `==` firmado como la biblioteca oficial sólo cuadra con la forma codificada; con una sola forma (la decodificada), el piloto daría `?error=FIRMA`',
    ])
    // M7: del aviso sólo se guarda lo que el procesador lee (sin datos del cliente).
    contieneTodas([
      'Guarda SÓLO lo que el procesador lee (`cargaMinima(…)`',
      'trae el nombre, el correo, el teléfono y las direcciones del cliente, y nada de eso se queda',
    ])
    const receptor = leer(`${SHOPIFY}/shopify.inbound.service.ts`)
    expect(cuerpo(receptor, 'export async function persistShopifyWebhook(')).toContain(
      'payload: cargaMinima(payload as Record<string, unknown>)',
    )
    expect(cuerpo(receptor, 'export async function persistShopifyWebhook(')).not.toContain('payload: payload as')
    // P2-3: pedidos y reembolsos por tandas de 50, con el avance anotado en el evento (como el sync del catálogo).
    contieneTodas([
      'el worker relee los niveles de las variantes de un pedido o reembolso de 50 en 50 (`TANDA_PEDIDO`',
      'anota en el evento lo que ya quedó (`_avoqadoAvance`',
    ])
    expect(receptor).toContain('const TANDA_PEDIDO = 50')
    enOrden(cuerpo(receptor, 'async function releerYAplicar('), [
      'for (let i = 0; i < pendientes.length; i += TANDA_PEDIDO)',
      'pendientes.slice(i, i + TANDA_PEDIDO)',
      'if (r === SIN_TIEMPO) return sinTiempo()',
      'if (restante(deps.vence) < MIN_ESCRITURA_MS) return sinTiempo()',
    ])
    expect(cuerpo(receptor, 'async function procesar(')).toContain(
      'guardar: avance => guardarAvanceEvento(ev.id, pasada.evento.claimToken, avance)',
    )
    const app = leer('src/app.ts')
    enOrden(app, [
      "app.post(SHOPIFY_WEBHOOK_ROUTE, express.raw({ type: '*/*', limit: SHOPIFY_WEBHOOK_MAX_BYTES }), handleShopifyWebhook)",
      "'/api/v1/webhooks',\n  express.raw({ type: 'application/json' })",
    ])
    expect(app).toContain('app.get(SHOPIFY_OAUTH_CALLBACK_PATH, requestLoggerMiddleware, shopifyOAuthCallback)')
    const firma = leer(`${SHOPIFY}/shopify.crypto.ts`)
    expect(firma).toContain("return 'codificada'")
    expect(firma).toContain("return 'decodificada'")
    expect(firma).toContain(".replace(/\\+/g, '%20')")
    // El anclaje de la regla: `formaDeFirmaOAuth` es lo que cuadra las dos formas; `verifyOAuthQueryHmac` sólo la llama.
    expect(firma).toContain('export function formaDeFirmaOAuth(')
    expect(cuerpo(firma, 'export function verifyOAuthQueryHmac(')).toContain('formaDeFirmaOAuth(query, secret)')
    // El montaje genérico no fija `limit` (100 KB por omisión) y su tipo es sólo application/json: por eso el de Shopify va aparte.
    // (Se mira ESE montaje: el de WhatsApp, que va antes con su propio tope, no es el genérico.)
    expect(app).toContain("'/api/v1/webhooks',\n  express.raw({ type: 'application/json' }),")
    // C10: la forma codificada quedó confirmada con callbacks reales; ya no es una tarea pendiente.
    contieneTodas(['CONFIRMADO en vivo (C10, 9-oct-2026): tres callbacks reales de la tienda de prueba, los tres en la forma codificada'])
    expect(regla).not.toContain('falta confirmarlo con un callback real')
  })

  it('🔴 C10: la búsqueda de Shopify va en minúsculas y con OR, desde UNA constante, y una importación vacía se dice', () => {
    contieneTodas([
      'los valores de `product_status:` van en minúsculas y se unen con OR, `(product_status:active OR product_status:draft)`',
      'En mayúsculas Shopify devuelve 0 variantes sin error',
      'https://community.shopify.dev/t/bug-report-graphql-api-productvariants-product-status-query-not-working/21623',
      'Ningún otro código escribe `product_status:` a mano',
      '`0 variantes activas o en borrador de N`',
    ])
    const catalogo = leer(`${SHOPIFY}/shopify.catalog.service.ts`)
    expect(catalogo).toContain("export const FILTRO_ESTADO = '(product_status:active OR product_status:draft)'")
    expect(cuerpo(catalogo, 'export async function importCatalogPage(')).toContain('0 variantes activas o en borrador de')
    expect(leer(`${SHOPIFY}/shopify.reconcile.service.ts`)).toContain('query: FILTRO_ESTADO')
  })

  it('🔴 FF-I2 y R-I2b: cada baja se confirma por id, la masiva se drena con tope por vuelta y restaurar no mira originSystem', () => {
    contieneTodas([
      'cada baja se confirma con una lectura directa por id (`confirmarBajas(…)`, la consulta `nodes` por ids, de 50 en 50 y dentro del vencimiento de la unidad, sin búsqueda)',
      'sólo se archiva lo que Shopify dice que ya no existe o cuyo producto está `ARCHIVED`',
      'Si la lectura falla, no se archiva nada',
      'Cuando la baja parece masiva (no se vio NINGUNA pareja, o más de 10 y más del 20 %), igual se confirma por id, pero la vuelta archiva a lo más `TOPE_BAJAS_CON_DUDA` (20)',
      'un catálogo de UN producto borrado también se archiva',
      'avisa `BARRIDO_OMITIDO` sólo si todo lo confirmado sigue en Shopify (la búsqueda parece rota) o si la lectura directa no se pudo hacer',
      'El sync de un producto (`syncShopifyProduct(…)`) confirma igual sus huérfanas',
      'Restaurar mira sólo `deletedBy = SHOPIFY_SYNC` (lo escribe sólo el conector), sin importar `originSystem`',
      'CONTEO_NO_APLICADO y BARRIDO_OMITIDO',
    ])
    // La regla vieja (saltar el barrido entero con la compuerta) no vuelve: se saltaba para siempre.
    expect(regla).not.toContain('el barrido no archiva nada: se salta (`BAJA_MASIVA`')
    // BARRIDO_OMITIDO ya tiene su explicación en la página y en la guía: la nota de pendiente no vuelve.
    expect(regla).not.toContain('PENDIENTE: `BARRIDO_OMITIDO`')
    const catalogo = leer(`${SHOPIFY}/shopify.catalog.service.ts`)
    expect(catalogo).toContain('nodes(ids: $ids) { ... on ProductVariant { id product { id status } } }')
    expect(cuerpo(catalogo, 'export async function confirmarBajas(')).toContain("n === null || n.product.status === 'ARCHIVED'")
    expect(catalogo).toContain(
      'const archivadoPorShopify = (p: Candidato): boolean => !!p.deletedAt && p.deletedBy === ARCHIVADO_POR_SHOPIFY',
    )
    // El sync confirma ANTES de archivar sus huérfanas.
    enOrden(cuerpo(catalogo, 'async function sincronizarEnSucursal('), ['confirmarBajas(', 'archivarPareja(p, cerco)'])
    const reconcile = leer(`${SHOPIFY}/shopify.reconcile.service.ts`)
    expect(reconcile).toContain('export const TOPE_BAJAS_CON_DUDA = 20')
    // La compuerta ya no salta el barrido: confirma por id, aparta lo que va a archivar (hasta el tope) y sólo entonces archiva.
    const bajas = cuerpo(reconcile, 'async function bajasDelBarrido(')
    expect(bajas).not.toContain('saltarBarrido(')
    enOrden(bajas, [
      'sinVer === total || (sinVer > BAJAS_MAXIMAS_SIN_DUDA && sinVer * 5 > total)',
      'confirmarBajas(',
      "avisarBarridoOmitido(l, sinVer, 'BUSQUEDA_ROTA', d.vence)",
      'porArchivar.slice(0, TOPE_BAJAS_CON_DUDA - apartadas)',
      'archivarPareja(p, cerco)',
    ])
    expect(cuerpo(reconcile, 'async function avisarBarridoOmitido(')).toContain('aLoMas(notifyShopify(')
    expect(cuerpo(reconcile, 'async function saltarBarrido(')).toContain('logger.error(')
  })

  it('🔴 la retención de 90 días, la prueba de volumen apagada por defecto y el carril ci/ sin workflow_dispatch', () => {
    contieneTodas([
      '`REVISIONES_RESUELTAS_DIAS`',
      'las revisiones RESUELTAS hace más de 90 días',
      'Nunca se purga una revisión OPEN, ni una resuelta cuyo envío siga PENDING, FAILED, IN_PROGRESS o DEAD_LETTER',
      '`SHOPIFY_VOLUMEN=1` la enciende',
      'catalogo-volumen.integration.test.ts',
      'sube TU commit a una rama `ci/<tema>`',
      'NUNCA `gh workflow run` sobre esta rama',
    ])
    const worker = leer(`${SHOPIFY}/shopify.worker.service.ts`)
    expect(worker).toContain('export const REVISIONES_RESUELTAS_DIAS = 90')
    const limpieza = cuerpo(worker, 'export async function limpiarShopify(')
    expect(limpieza).toContain('DELETE FROM "ShopifyReviewItem"')
    expect(limpieza).toContain('r.status = \'RESOLVED\' AND r."resolvedAt" <')
    expect(limpieza).toContain("o.status IN ('SENT', 'DISCARDED')")
    expect(limpieza).not.toContain("status = 'OPEN'")
    // M4: lo vivo de la generación vigente sin pareja viva (sólo de una sucursal ACTIVE, nunca lo ambiguo).
    contieneTodas([
      'lo vivo NO ambiguo de la generación vigente cuyo producto no tiene pareja viva con más de 15 min (`SIN_PAREJA_VIVA_MIN`, M4',
    ])
    expect(worker).toContain('export const SIN_PAREJA_VIVA_MIN = 15')
    expect(limpieza).toContain("l.status = 'ACTIVE' AND f.generation = l.generation")
    // P1-1: la pareja sin iniciar que creó el conector cuenta como viva (TOMAR suma lo que el guardia le retuvo).
    expect(limpieza).toContain(`AND v."suspendedReason" IS NULL AND (v."initializedAt" IS NOT NULL OR v."createdProduct"))`)
    contieneTodas(['la sin iniciar que creó el conector cuenta como viva, P1-1'])
    expect(limpieza).toContain('"lastError" = \'SIN_PAREJA_VIVA\'')
    // La prueba de volumen existe y sólo corre con la variable.
    expect(leer('tests/integration/shopify/catalogo-volumen.integration.test.ts')).toContain(
      "const describirSi = process.env.SHOPIFY_VOLUMEN === '1' ? describe : describe.skip",
    )
    // La de arranque del sandbox de la guía (C10, ruling S-ARR) también va apagada, y la regla dice cómo encenderla.
    contieneTodas(['`SHOPIFY_SANDBOX=1` la enciende', 'tests/unit/scripts/shopify-sandbox-arranque.test.ts'])
    expect(leer('tests/unit/scripts/shopify-sandbox-arranque.test.ts')).toContain(
      "const itSi = process.env.SHOPIFY_SANDBOX === '1' ? it : it.skip",
    )
    // workflow_dispatch con production es el botón de publicar (desde el 14-oct sólo en main): la regla no puede dejar de avisarlo.
    expect(leer('.github/workflows/ci-cd.yml')).toContain("github.event.inputs.environment == 'production'")
  })

  it('B7: pasar a receta suspende la pareja y volver a cantidad pide el cuadre, por TODOS los caminos', () => {
    contieneTodas([
      'Pasar un producto a RECETA, por CUALQUIER camino, llama a `suspenderParejaPorReceta(…)` DESPUÉS de escribir el `Product` y ANTES de tocar `Inventory`',
      '`pedirCuadreAlVolverACantidad(…)` pide el cuadre (`pedirCuadre(…)`) SÓLO si la pareja está suspendida por `SIN_INVENTARIO`',
      'un producto que el conector archivó con un envío en camino se queda en `NIVEL_INEXISTENTE`',
      'Pasar un producto a RECETA ya no borra su fila (hz:7dc9092c:D13): por CUALQUIER camino se conserva, sin tocar `currentStock`',
    ])
    expect(regla).not.toContain('Un `DELETE` de la fila (pasar el producto a receta')
    const store = leer(`${SHOPIFY}/shopify.store.service.ts`)
    expect(cuerpo(store, 'export async function pedirCuadreAlVolverACantidad(')).toContain("pareja?.suspendedReason === 'SIN_INVENTARIO'")
    expect(cuerpo(store, 'export async function suspenderParejaPorReceta(')).toContain("'NIVEL_INEXISTENTE'")
    // Los tres llamadores de los ayudantes: nadie más cambia el método sin pasar por ellos.
    expect(leer('src/services/dashboard/productWizard.service.ts')).toContain('pedirCuadreAlVolverACantidad(db, productId)')
    expect(leer('src/services/dashboard/productInventoryIntegration.service.ts')).toContain('pedirCuadreAlVolverACantidad(tx, productId)')
  })

  it('🔴 P1-2: los PATCH genéricos del producto (ficha y móvil) son el 3º y 4º camino: suspenden o piden el cuadre, entre el Product y el Inventory', () => {
    contieneTodas([
      'Los caminos de hoy son CUATRO.',
      'Esos dos llaman a `ajustarParejaAlProducto(…)` (P1-2) entre `product.update` y `ensureQuantityInventoryRow`',
      'cada kilo entero vendido le quitaba una PIEZA a Shopify (reproducido en vivo, 39 → 38)',
      'y el mensajero (P1-2): una fila NO ambigua de una pareja viva cuyo producto ya no se sincroniza no recibe un envío nuevo',
    ])
    expect(regla).not.toContain('Los caminos de hoy son dos')
    for (const archivo of ['src/services/dashboard/product.dashboard.service.ts', 'src/controllers/mobile/product.mobile.controller.ts']) {
      enOrden(cuerpo(leer(archivo), 'export async function updateProduct('), [
        'tx.product.update(',
        'await ajustarParejaAlProducto(tx, updated)',
        'await ensureQuantityInventoryRow(tx, updated)',
      ])
    }
    const store = leer(`${SHOPIFY}/shopify.store.service.ts`)
    enOrden(cuerpo(store, 'export async function ajustarParejaAlProducto('), [
      'motivoNoSincronizable(producto)',
      'suspenderParejaPorReceta(db, producto, motivo)',
      'pedirCuadreAlVolverACantidad(db, producto.id)',
    ])
    // «Se vende por peso» cuenta como otra unidad: la venta descuenta kilos aunque la unidad diga pieza.
    expect(cuerpo(leer(`${SHOPIFY}/shopify.mirror.service.ts`), 'export function motivoNoSincronizable(')).toContain(
      "if (p.soldByWeight || (p.unit && !UNIDADES_PIEZA.includes(p.unit))) return 'UNIDAD_NO_PIEZA'",
    )
    // El mensajero: lo inelegible de una pareja viva se suspende ANTES del delta no entero; la ambigua congelada va antes.
    enOrden(cuerpo(leer(`${SHOPIFY}/shopify.outbox.service.ts`), 'function decidir('), [
      'if (row.ambiguous && congelados)',
      "return { k: 'SUSPENDER', motivo: inelegible }",
      "return { k: 'MUERTA', motivo: 'DELTA_NO_ENTERO' }",
    ])
  })

  it('🔴 FF-I1: reactivar exige un producto elegible (no basta la fila de Inventory), con UNA regla compartida con el catálogo', () => {
    contieneTodas([
      'cuando el producto vuelve a ser elegible (`trackInventory` + `QUANTITY`, por pieza —ni otra unidad ni «se vende por peso»: la venta descuenta kilos aunque la unidad diga pieza— y de un tipo con existencias: `motivoNoSincronizable(…)`, la MISMA regla con que el catálogo liga) y hay `Inventory` y nivel en Shopify',
      'Una fila de `Inventory` sola NO basta para reactivar (FF-I1): `switchInventoryMethod(…)` y `setProductInventoryMethod(…)` la conservan al pasar a receta',
      'leen el producto bajo el candado de la pareja (`sincronizableBajoCandado(…)`) y, si ya no se sincroniza, suspenden con `SIN_INVENTARIO`',
    ])
    expect(regla).not.toContain('cuando vuelve a haber `Inventory` y nivel en Shopify')
    const mirror = leer(`${SHOPIFY}/shopify.mirror.service.ts`)
    // Las tres entradas lo revisan DESPUÉS del candado de la pareja; la de iniciar, antes de esperar envíos (no los espera).
    enOrden(cuerpo(mirror, 'export async function initializePair('), [
      'bloquearPareja(tx',
      'sincronizableBajoCandado(tx, p)',
      "suspendPair(tx, p.id, 'SIN_INVENTARIO', sincronizable.motivo)",
      'productBlocked(tx',
    ])
    enOrden(cuerpo(mirror, 'export async function applyShopifyLevel('), ['bloquearPareja(tx', 'sincronizableBajoCandado(tx, p)'])
    enOrden(cuerpo(leer(`${SHOPIFY}/shopify.reconcile.service.ts`), 'async function resolver('), [
      'FOR UPDATE',
      'sincronizableBajoCandado(tx,',
      "return { cambio: 'SIN_INVENTARIO', motivo: sincronizable.motivo }",
    ])
    // UNA regla: el catálogo no la copia.
    const catalogo = leer(`${SHOPIFY}/shopify.catalog.service.ts`)
    expect(catalogo).toContain('const inelegible = (p: Candidato): ShopifyIssueReason | null => motivoNoSincronizable(p)')
    expect(catalogo).not.toContain("return 'METODO_RECETA'")
  })

  it('🔴 R-M2: la pareja queda SIN_INVENTARIO pero la incidencia y el 409 dicen el motivo real, y la reactivación los limpia todos', () => {
    contieneTodas([
      'la incidencia de «Productos sin pareja» lleva el motivo REAL con su propio texto: `METODO_RECETA`, `UNIDAD_NO_PIEZA`, `TIPO_SIN_INVENTARIO` o `SIN_INVENTARIO_EN_AVOQADO`',
      'El 409 `SHOPIFY_SIN_INVENTARIO` de la resolución nombra ese mismo motivo',
      'al reactivarse se limpian todos (`MOTIVOS_DE_SUSPENSION`)',
    ])
    const mirror = leer(`${SHOPIFY}/shopify.mirror.service.ts`)
    expect(mirror).toMatch(/MOTIVOS_DE_SUSPENSION: ShopifyIssueReason\[\] = \[[^\]]*'NO_RASTREADO',\s*\.\.\.MOTIVOS_NO_SINCRONIZABLE/)
    expect(cuerpo(mirror, 'export async function suspendPair(')).toContain(
      "reason === 'SIN_INVENTARIO' && motivo ? motivo : ISSUE_DE[reason]",
    )
    expect(cuerpo(leer(`${SHOPIFY}/shopify.store.service.ts`), 'export async function suspenderParejaPorReceta(')).toContain(
      "motivo: MotivoNoSincronizable = 'METODO_RECETA'",
    )
    expect(cuerpo(leer(`${SHOPIFY}/shopify.store.service.ts`), 'export async function suspenderParejaPorReceta(')).toContain(
      "suspendPair(db, pareja.id, 'SIN_INVENTARIO', motivo)",
    )
    expect(cuerpo(leer(`${SHOPIFY}/shopify.reconcile.service.ts`), 'async function resolver(')).toContain('throw sinInventario(res.motivo)')
  })

  it('🔴 R-M3: una pareja viva que se vuelve inelegible sin B7 se suspende en el catálogo y en la tanda de stock, sin cambiar §10.3', () => {
    contieneTodas([
      'una pareja VIVA cuyo producto deja de ser elegible por un camino que no los llama (SQL a mano, un camino nuevo) también se suspende, por tres puertas',
      'la tanda de stock del cuadre, que la manda a `applyShopifyLevel(…)` aunque Shopify no haya cambiado, y el mensajero (P1-2)',
      'La ambigua con sus parámetros congelados se sigue resolviendo con su llave. El orden de candados (§10.3) no cambia',
    ])
    const catalogo = leer(`${SHOPIFY}/shopify.catalog.service.ts`)
    // Product → sucursal y tienda → pareja → Inventory → filas → evento, y la decisión con el Product ya bloqueado.
    enOrden(cuerpo(catalogo, 'export async function upsertShopifyVariant('), [
      'bloquearProductos(tx',
      'cercar(tx, ctx)',
      'bloquearPareja(tx, parejaVista.id)',
      'motivoNoSincronizable(producto)',
      'if (cambios.articulo || cambios.inelegible) {',
      'bloquearInventario(tx, pareja.productId)',
      'bloquearBuzon(tx,',
      'verificarReclamo(tx, ctx.reclamo)',
      'actualizarPareja(',
    ])
    expect(cuerpo(catalogo, 'async function actualizarPareja(')).toContain(
      "if (cambios.inelegible) await suspendPair(tx, pareja.id, 'SIN_INVENTARIO', cambios.inelegible)",
    )
    const reconcile = leer(`${SHOPIFY}/shopify.reconcile.service.ts`)
    expect(reconcile).toMatch(
      /product: \{\s*select: \{[^}]*type: true,\s*trackInventory: true,\s*inventoryMethod: true,\s*unit: true,\s*soldByWeight: true/,
    )
    expect(cuerpo(reconcile, 'async function tandaDeStock(')).toContain(
      'if (inelegible || nivel.available !== p.mirrorAvailable || nivel.committed !== p.mirrorCommitted)',
    )
  })

  it('L5: la línea retenida se lee en el detalle del conteo (móvil, dashboard y MCP) y la regla dice dónde', () => {
    // La viñeta «Pendiente (L5…)» se fue con C9b; si vuelve, o si alguien deja de exponer la retención, esto falla.
    expect(regla).not.toContain('todavía NO muestra `shopifyHeldAt`')
    contieneTodas([
      'la línea retenida se expone como `shopifyHeld` (`{ at, motivo }` o `null`) en `mapCountItem(…)` (GET móvil y detalle del dashboard, que suma `noAplicadas`) y en `stock_counts` del MCP',
      // C12: dónde lo enseña el POS, y por qué el GET manda sobre la respuesta del confirm.
      'En el POS (Android e iOS, C12) lo cuentan la tarjeta «N productos no se aplicaron» que queda arriba de la lista de conteos al confirmar, la insignia «No se aplicó» con su motivo en cada línea del detalle, la fila de la lista y el comprobante impreso',
      'la tarjeta nace de `noAplicados` y se completa releyendo el GET (`shopifyHeld`), porque el reintento `alreadyCompleted` no trae `noAplicados`',
      'el motivo se lee como texto y uno que la app no conoce cae en `DUDA_POR_REVISAR`',
      // Ronda 1 de C12: si la relectura falla, el POS lo dice en ámbar en vez de dar por aplicado todo.
      '«No se pudo comprobar si todo se aplicó; revisa este conteo en el historial cuando vuelva la red.»',
    ])
    expect(regla).not.toContain('las pantallas del POS (Android e iOS) son C12')
    expect(cuerpo(leer('src/services/mobile/inventory.mobile.service.ts'), 'export function mapCountItem(')).toContain(
      'shopifyHeld: retencionShopify(item)',
    )
    expect(leer('src/services/dashboard/stockCountAudit.service.ts')).toContain(
      'noAplicadas: count.items.filter(i => i.shopifyHeldAt).length',
    )
    const mcp = leer('src/mcp/tools/inventory.ts')
    const stockCounts = mcp.slice(mcp.indexOf("'stock_counts',"), mcp.indexOf("'cancel_stock_count',"))
    expect(stockCounts).toContain('shopifyHeld: retencionShopify(i)')
    expect(stockCounts).toContain('noAplicadas: c.items.filter(i => i.shopifyHeldAt).length')
  })

  it('🔴 el invariante: Σ vivas y Σ DEAD_LETTER son de la generación vigente (T3); lo de una generación vieja y las RELIGADA no entran', () => {
    contieneTodas([
      "`LIVE_OUTBOX_STATUSES = ['PENDING', 'IN_PROGRESS', 'FAILED']`",
      'El invariante vale para una pareja iniciada y no suspendida, y TODAS sus sumas son de la generación vigente de la sucursal (T3): Σ vivas y Σ DEAD_LETTER por igual',
      'Las filas de una generación vieja y las `RELIGADA_A_OTRA_TIENDA` (que quedan en la generación anterior) NO entran en la cuenta',
      'Una DEAD_LETTER (de la generación vigente) conserva su delta en la cuenta',
    ])
    expect(leer(`${SHOPIFY}/shopify.constants.ts`)).toContain(
      "export const LIVE_OUTBOX_STATUSES = ['PENDING', 'IN_PROGRESS', 'FAILED'] as const",
    )
    const mirror = leer(`${SHOPIFY}/shopify.mirror.service.ts`)
    expect(mirror).toContain('Invariante operativo (§9.3; pareja iniciada y no suspendida)')
    expect(mirror).toContain('del producto en la generación vigente.')
    // Cada lugar que suma o cuenta filas del buzón lo hace SOLO de la generación vigente.
    expect(cuerpo(mirror, 'export async function liveOutboxSum(')).toContain('generation, status: { in: [...LIVE_OUTBOX_STATUSES] }')
    expect(cuerpo(mirror, 'export async function productBlocked(')).toContain('AND generation = ${generation}')
    expect(cuerpo(mirror, 'async function bloquearFilasDelProducto(')).toContain('generation = ${p.generation}')
    const reconcile = leer(`${SHOPIFY}/shopify.reconcile.service.ts`)
    const revision = cuerpo(reconcile, 'async function abrirRevision(')
    expect(revision).toContain("generation: cerco.generation, status: 'DEAD_LETTER'")
    expect(revision).toContain('liveOutboxSum(tx, productId, link.id, cerco.generation)')
    expect(cuerpo(reconcile, 'export async function leerTandaCuadre(')).toContain(
      "locationLinkId, generation, status: { in: [...VIVAS, 'DEAD_LETTER'] }",
    )
    // Las RELIGADA quedan en la generación anterior: religar las manda a DEAD_LETTER y LUEGO sube la generación.
    const conexion = leer(`${SHOPIFY}/shopify.connect.service.ts`)
    enOrden(cuerpo(conexion, 'export async function confirmShopifyConnect('), [
      'aCuarentenaPorReligar(tx, previo.id)',
      'dejarConectando(tx, previo',
    ])
    expect(cuerpo(conexion, 'async function dejarConectando(')).toContain('generation: previo.generation + 1')
  })

  it('🔴 el cuadre decide en este orden: con DEAD_LETTER (aunque total = 0) ATORADO/INCIERTO y nunca cierra; sin ella, total = 0 cierra, total ≠ offset da DIFERENCIA', () => {
    contieneTodas([
      'con DEAD_LETTER (aunque `total = 0`, que es el caso normal de un ATORADO): abre o actualiza `ATORADO` (`INCIERTO` si alguna es ambigua) con `offset = total`; nunca cierra',
      'sin DEAD_LETTER y `total = 0`: cierra la revisión OPEN (offset 0) o no hace nada',
      'sin DEAD_LETTER y `total ≠ 0`: con un envío en camino sale `EN_CAMINO` sin escribir',
      'una OPEN que ya existía conserva su motivo (sólo ATORADO e INCIERTO se lo pisan)',
    ])
    const revision = cuerpo(leer(`${SHOPIFY}/shopify.reconcile.service.ts`), 'async function abrirRevision(')
    // `nAtoradas > 0` se pregunta ANTES que `total.isZero()`: con DEAD_LETTER y total 0 (el ATORADO normal) no se cierra nada.
    enOrden(revision, [
      'if (nAtoradas > 0)',
      "reason = ambiguas > 0 ? 'INCIERTO' : 'ATORADO'",
      'total.isZero()',
      'reason: abierta.reason, avoqado: A.toString(), shopify: S',
      'if (enCamino > 0) return',
      'total.minus(abierta.offset).isZero()',
      "reason = 'DIFERENCIA'",
    ])
    expect(revision).toContain("const motivo = reason === 'ATORADO' || reason === 'INCIERTO' ? reason : abierta.reason")
  })

  it('🔴 el guardia (trigger) y la marca de origen: lo que la regla dice de la migración y de set_config está en el SQL y en el código', () => {
    contieneTodas([
      'El trigger `"Inventory_guardia_shopify"` (`AFTER INSERT OR UPDATE OF "currentStock"`',
      'si está PAUSED, manda `pausedFrom`',
      'productos con pareja no suspendida: iniciada, o sin iniciar que el conector creó (`createdProduct`, P1-1)',
      'Ahora el guardia la encola y la fila se RETIENE: el reclamo exige pareja iniciada, así que no sale hasta que TOMAR inicia la pareja y la suma',
      "`SELECT set_config('avoqado.stock_origen', 'shopify', true)`",
    ])
    // Una sola migración del conector, con marca POSTERIOR a la última de develop al unirse (la del índice de la retención
    // se fundió aquí): ninguna otra carpeta `*shopify*`, para que el índice nunca se cree antes que su tabla.
    const migraciones = fs.readdirSync(path.join(RAIZ, 'prisma/migrations'))
    const carpetas = migraciones.filter(d => d.endsWith('_shopify_conector'))
    expect(carpetas).toEqual(['20261008230100_shopify_conector'])
    // D1 y 5a: las otras dos migraciones del conector sólo AGREGAN (columnas nulas y, la de 5a, el valor COMERCIO), en ese orden.
    const d1 = migraciones.filter(d => d.endsWith('_shopify_eleccion_conexion'))
    expect(d1).toHaveLength(1)
    expect(d1[0] > carpetas[0]).toBe(true)
    const sqlD1 = leer(`prisma/migrations/${d1[0]}/migration.sql`).replace(/--.*$/gm, '')
    expect(
      sqlD1
        .split(';')
        .map(s => s.trim())
        .filter(Boolean)[0],
    ).toBe("SET LOCAL lock_timeout = '5s'")
    expect(sqlD1).not.toMatch(/CREATE INDEX|DROP|UPDATE|DELETE|NOT NULL/i)
    const m5a = migraciones.filter(d => d.endsWith('_shopify_app_del_comercio'))
    expect(m5a).toHaveLength(1)
    expect(m5a[0] > d1[0]).toBe(true)
    expect(migraciones.filter(d => /shopify/i.test(d))).toEqual([...carpetas, ...d1, ...m5a])
    const sql5a = leer(`prisma/migrations/${m5a[0]}/migration.sql`).replace(/--.*$/gm, '')
    expect(
      sql5a
        .split(';')
        .map(s => s.trim())
        .filter(Boolean)[0],
    ).toBe("SET LOCAL lock_timeout = '5s'")
    expect(sql5a).toContain(`ALTER TYPE "ShopifyAppKey" ADD VALUE 'COMERCIO'`)
    expect(sql5a).not.toMatch(/CREATE INDEX|DROP|UPDATE|DELETE|NOT NULL/i)
    contieneTodas(['El índice `(status, resolvedAt)` va en la misma migración `shopify_conector`'])
    const sql = leer(`prisma/migrations/${carpetas[0]}/migration.sql`)
    expect(sql).toContain('CREATE INDEX "ShopifyReviewItem_status_resolvedAt_idx" ON "ShopifyReviewItem"("status", "resolvedAt");')
    // M3: el tope de espera de candados va ANTES de todo (también del ALTER TYPE, los ALTER TABLE y las llaves foráneas), una vez.
    const sentencias = sql
      .replace(/--.*$/gm, '')
      .split(';')
      .map(s => s.trim())
      .filter(Boolean)
    expect(sentencias[0]).toBe("SET LOCAL lock_timeout = '5s'")
    expect(sentencias.filter(s => s.includes('lock_timeout'))).toHaveLength(1)
    enOrden(sql, [
      "IF current_setting('avoqado.stock_origen', true) = 'shopify' THEN",
      'IF v_delta = 0 THEN',
      `WHEN l.status = 'PAUSED' THEN COALESCE(l."pausedFrom"::text, 'ACTIVE')`,
      `IF v_link IS NULL OR v_fase = 'DISCONNECTED' THEN`,
      `IF v_fase = 'ACTIVE' THEN`,
      // P1-1: en ACTIVE también la pareja SIN INICIAR que creó el conector (su venta se retiene y TOMAR la suma).
      'v."suspendedReason" IS NULL AND (v."initializedAt" IS NOT NULL OR v."createdProduct")',
      'INSERT INTO "ShopifyStockOutbox"',
      'AFTER INSERT OR UPDATE OF "currentStock" ON "Inventory"',
    ])
    const mirror = leer(`${SHOPIFY}/shopify.mirror.service.ts`)
    expect(cuerpo(mirror, 'export async function marcarOrigenShopify(')).toContain(
      "SELECT set_config('avoqado.stock_origen', 'shopify', true)",
    )
  })

  it('🔴 D1: la elección vive en la pareja con lo que se vio y con la conexión que se vio; «Aplicar» se niega mientras falte alguna', () => {
    contieneTodas([
      'pide que el dueño elija: «Usar el de Avoqado» o «Usar el de Shopify», sin preselección',
      'Vale sólo en la generación y con la credencial con que se eligió',
      'Guardar exige la conexión que se vio',
      'contesta 422 `SHOPIFY_FALTAN_DECISIONES` con cuántas faltan',
      // P2-a / P2-b (auditoría de Codex): un solo predicado de «Avoqado» y la vista previa del MCP que dice lo que de verdad pasa.
      '«Avoqado» exige Avoqado entero Y la diferencia entera',
      '`motivoAvoqadoNoSeManda(…)` (`shopify.constants.ts`) es el único predicado',
      'La diferencia sola no basta',
      'Enseña las que se aplican, también las que ya estaban elegidas (con «Avoqado» o con Shopify)',
    ])
    const conexion = leer(`${SHOPIFY}/shopify.connect.service.ts`)
    const piezas = cuerpo(conexion, 'function sqlDeVista(')
    expect(piezas).toContain('v."connectChoiceGeneration" = ${link.generation}')
    expect(piezas).toContain('v."connectChoiceTokenVersion" = ${link.tokenVersion}')
    expect(piezas).toContain('v."connectSeenAvoqadoQty" = inv."currentStock"')
    expect(cuerpo(conexion, 'export async function getConnectReview(')).toContain('tokenVersion: link.store.tokenVersion')
    enOrden(cuerpo(conexion, 'export async function requestApplyShopifyConnect('), [
      'contarPorDecidir(prisma',
      'throw faltanDecisiones(',
      'tx.shopifyLocationLink.updateMany(',
    ])
    // P2-a: Avoqado entero Y la diferencia entera, con el MISMO predicado, en las cuatro puertas (guardar, `todos` en SQL, aplicar y MCP).
    const constantes = leer(`${SHOPIFY}/shopify.constants.ts`)
    const predicado = cuerpo(constantes, 'export function motivoAvoqadoNoSeManda(')
    expect(predicado).toContain('!a.isInteger()')
    expect(predicado).toContain('a.minus(quedara).isInteger()')
    expect(cuerpo(conexion, 'export async function saveConnectChoices(')).toContain('motivoAvoqadoNoSeManda(visto, f.quedara)')
    expect(cuerpo(conexion, 'export async function saveConnectChoices(')).toContain('inv."currentStock" = trunc(inv."currentStock")')
    expect(cuerpo(leer(`${SHOPIFY}/shopify.mirror.service.ts`), 'async function decisionBajoCandado(')).toContain(
      "d.connectChoice === 'AVOQADO' && motivoAvoqadoNoSeManda(A, pendientes.plus(S)) !== null",
    )
    expect(leer('src/mcp/tools/shopify.ts')).toContain('motivoAvoqadoNoSeManda(f.avoqadoQty, f.quedara!) : null')
    // P2-b: la vista previa del MCP sin nada por elegir ya no afirma que cada producto tomará Shopify.
    expect(leer('src/mcp/tools/shopify.ts')).not.toContain('Cada producto emparejado tomará')
    // hz:39ee10e9:D9: lo que se enseña y lo que protege la huella salen de la misma lectura.
    expect(cuerpo(conexion, 'async function loElegido(')).toMatch(/AS huella,[\s\S]*AS filas/)
    // Guardar: sucursal y tienda FOR SHARE, la vista comparada YA con los candados, después las parejas por id (§10.3).
    enOrden(cuerpo(conexion, 'export async function saveConnectChoices('), [
      'FROM "ShopifyLocationLink" WHERE "venueId" = ${i.venueId} FOR SHARE',
      'FROM "ShopifyStore" WHERE id = ${l.storeId} FOR SHARE',
      'throw vistaVieja()',
      'ORDER BY id FOR UPDATE',
    ])
  })

  it('🔴 D1: al aplicar, Shopify fresca primero; la elección se revalida bajo candado; «Avoqado» encola A − S − Σ vivas en la MISMA tx', () => {
    contieneTodas([
      '«Avoqado» deja `Inventory` igual, pone el espejo en la lectura fresca y encola en la MISMA tx `A − S − Σ vivas`',
      'Restar las vivas es lo que evita descontar dos veces una venta hecha mientras se conectaba',
      'antes de cualquier salida automática',
      'la tanda termina y la conexión vuelve a «Así quedará tu stock»',
      'ACTIVE no espera a que los ajustes lleguen',
      'también cuando el catálogo no vio un nivel OK (`importedAvailable` nulo)',
      'si con el número nuevo ya no hay nada que decidir, sigue con TOMAR',
      'refresca `importedAvailable` de las DEMÁS filas de la tanda ya leída',
      'y «Usar el de Avoqado» al conectar (D1, `initializePair(…)`, §4 bis)',
    ])
    expect(regla).not.toContain('**Hueco conocido, aceptado para el piloto:**')
    const mirror = leer(`${SHOPIFY}/shopify.mirror.service.ts`)
    enOrden(cuerpo(mirror, 'export async function initializePair('), [
      'bloquearFilasDelProducto(tx, p',
      'decisionBajoCandado(tx, p, inv.currentStock, S)',
      "return { outcome: 'POR_DECIDIR' }",
      'mirrorAvailable: S,',
      'tx.shopifyStockOutbox.create(',
    ])
    // P1-1: la lectura fresca se compara ANTES de las dos salidas automáticas (sin decisión y «Shopify»).
    enOrden(cuerpo(mirror, 'async function decisionBajoCandado('), [
      'd.importedAvailable === null || S !== d.importedAvailable',
      'A.equals(pendientes.plus(S))',
      'A.equals(pendientes.plus(d.importedAvailable))',
      'A.minus(S).minus(pendientes)',
    ])
    // Refrescar lo importado al regresar: sólo la pareja (§10.3, sin Inventory) y con el cerco; nunca stock.
    const refresco = cuerpo(mirror, 'export async function refrescarLoImportado(')
    enOrden(refresco, ['bloquearPareja(tx', '!coincide(p, cerco)', "p.linkStatus !== 'REVIEWING'", 'importedAvailable: S'])
    expect(refresco).not.toMatch(/bloquearInventario|tx\.inventory\.|shopifyStockOutbox|mirrorAvailable/)
    const conexion = leer(`${SHOPIFY}/shopify.connect.service.ts`)
    // P1-3: al primer POR_DECIDIR, regresar y terminar la tanda.
    enOrden(cuerpo(conexion, 'export async function applyConnectPage('), [
      "if (o === 'POR_DECIDIR')",
      'devolverAVistaPrevia(link.id, cerco, p.id)',
      'refrescarLoImportado(',
      'devuelta: true',
    ])
    // P2-4: con la sucursal FOR UPDATE, la aplicación todavía pedida y el cerco completo.
    enOrden(cuerpo(conexion, 'export async function devolverAVistaPrevia('), [
      'FOR UPDATE OF l',
      '!l.applyRequestedAt',
      'cercoVigente(tx, linkId, cerco)',
      'applyRequestedAt: null',
    ])
  })

  it('🔴 5a · candado propio: concesión explícita y vigente, nunca una demo; el piloto contesta SHOPIFY_USA_APP_PROPIA', () => {
    contieneTodas([
      'sólo una concesión explícita y vigente de `SHOPIFY_INTEGRATION`',
      'nunca un negocio en `DEMO_VENUE_STATUSES`',
      'recibe 409 `SHOPIFY_USA_APP_PROPIA` en el piloto',
    ])
    const conexion = leer(`${SHOPIFY}/shopify.connect.service.ts`)
    const candado = cuerpo(conexion, 'export async function puedeConectarConAppPropia(')
    expect(candado).toContain('DEMO_VENUE_STATUSES')
    expect(candado).toContain('isActiveWindow(vf)')
    expect(candado).not.toMatch(/venueHasFeatureAccess|hasCapabilityGrant|capabilityGrant/)
    enOrden(cuerpo(conexion, 'export async function startShopifyConnect('), [
      'if (!tiendasPiloto().has(shop))',
      'await puedeConectarConAppPropia(i.venueId)',
      "'SHOPIFY_USA_APP_PROPIA'",
      "'SHOPIFY_SOLO_PILOTO'",
    ])
  })

  it('🔴 5a · conectar con las llaves: la llave y los permisos ANTES del intent; las llaves viajan del intent a la tienda; la limpieza borra el secret', () => {
    contieneTodas([
      'ANTES de crear nada pide la llave de 24 h',
      'al volver a `PILOTO` quedan en null',
      'El secret nunca sale en una respuesta, en `ActivityLog` ni en el log',
    ])
    const conexion = leer(`${SHOPIFY}/shopify.connect.service.ts`)
    const conectar = cuerpo(conexion, 'export async function conectarConAppDelComercio(')
    enOrden(conectar, [
      'await puedeConectarConAppPropia(i.venueId)',
      'await validarProposito(',
      'await pedirLlaveDelComercio(',
      'faltanPermisos(r.scope)',
      'prisma.shopifyConnectIntent.create(',
      "action: 'SHOPIFY_CONNECT_STARTED'",
    ])
    expect(conectar).toContain("data: { metodo: 'APP_DEL_COMERCIO', shopDomain: shop }")
    expect(cuerpo(conexion, 'async function renovarCredencial(')).toContain('clientSecretCiphertext: d.clientSecretCiphertext')
    expect(cuerpo(conexion, 'async function tiendaDe(')).toContain('...credencialesDe(intent)')
    expect(cuerpo(leer(`${SHOPIFY}/shopify.worker.service.ts`), 'export async function limpiarShopify(')).toContain(
      '"clientSecretCiphertext" = NULL',
    )
    // Ruling P2-4: el asistente no lee la llave del intent sin pasar por la renovación (y una sola repetición tras un 401).
    expect(cuerpo(conexion, 'export async function listIntentLocations(')).toContain('conTokenDelIntent(intent,')
    expect(cuerpo(conexion, 'export async function confirmShopifyConnect(')).toContain('conTokenDelIntent(intent,')
    contieneTodas(['ubicaciones y confirmar piden otra con las llaves del intent y repiten UNA vez'])
  })

  it('🔴 5a · la llave de 24 h: renovar no es una credencial nueva (CAS, sin tokenVersion ni webhooksAt) y un 401 de COMERCIO nunca revoca de golpe', () => {
    contieneTodas([
      'Renovar la llave de 24 h NO la sube ni toca `webhooksAt`',
      'Un 401 nunca revoca de golpe una tienda `COMERCIO`',
      'En `PILOTO` el 401 revoca como siempre',
      'En una tienda `COMERCIO` decide antes `resolverRechazoDelComercio(…)`',
    ])
    const tienda = leer(`${SHOPIFY}/shopify.store.service.ts`)
    const guardar = cuerpo(tienda, 'export async function guardarLlaveSiVigente(')
    expect(guardar).toContain('where: { id: s.id, tokenVersion: s.tokenVersion }')
    expect(guardar).not.toMatch(/increment|webhooksAt/)
    contieneTodas([
      'cada petición sale con lo menor entre 5 s y lo que queda y, sin margen, REINTENTAR sin preguntar',
      'el mensajero devuelve la fila con la espera de una pausa',
    ])
    expect(cuerpo(tienda, 'export async function atenderFalla(')).toContain(
      'await resolverRechazoDelComercio(store.id, store.tokenVersion, { evento, vence })',
    )
    const resolver = cuerpo(tienda, 'export async function resolverRechazoDelComercio(')
    expect(resolver).toContain('Math.min(PLAZO_LLAVE_MS, restante(o.vence))')
    enOrden(resolver, [
      "if (!s || s.status !== 'ACTIVE' || s.tokenVersion !== tokenVersion) return 'REINTENTAR'",
      "if (s.appKey !== 'COMERCIO') return revocar()",
      "if (plazo() < MIN_HTTP_MS) return 'REINTENTAR'",
      'await pedirLlaveDeTienda(s, plazo())',
      "return 'ESPERAR'",
      'await guardarLlaveSiVigente(s, r, true)',
      "'{ shop { id } }'",
      "revocar('ACCESO_RETIRADO')",
    ])
    expect(cuerpo(tienda, 'export async function renovarLlavesPorVencer(')).not.toContain('logAction')
    expect(cuerpo(leer(`${SHOPIFY}/shopify.inbound.service.ts`), 'async function desinstalada(')).toContain(
      'await resolverRechazoDelComercio(store.id, store.tokenVersion, { evento, vence: deps.vence })',
    )
    // Ruling P2-7: lo pasajero vuelve con la espera de una pausa, sin gastar intento.
    const enviar = cuerpo(leer(`${SHOPIFY}/shopify.outbox.service.ts`), 'export async function runShopifyOutboxRow(')
    const al401 = enviar.slice(enviar.indexOf("if (r.code === 'UNAUTHORIZED')"))
    enOrden(al401, [
      'await resolverRechazoDelComercio(store.id, tokenVersion, { vence })',
      "if (a === 'ESPERAR')",
      'await cerrar(row, claimToken, devuelta(row, now))',
      "return 'PAUSADO'",
    ])
  })

  it('🔴 5a · avisos: el secret de un aviso COMERCIO es el de SU tienda y la firma decide', () => {
    contieneTodas(['`:appKey` acepta `comercio`', 'sólo elige cuál se usa y la firma sigue decidiendo'])
    const receptor = leer(`${SHOPIFY}/shopify.inbound.service.ts`)
    enOrden(cuerpo(receptor, 'export async function persistShopifyWebhook('), [
      'await secretoDelAviso(input.appKey, shopDomain)',
      'verifyWebhookHmac(input.rawBody, input.hmac, secreto)',
      'payload: cargaMinima(',
    ])
    const secreto = cuerpo(receptor, 'async function secretoDelAviso(')
    expect(secreto).toContain("if (appKey !== 'COMERCIO') return appCredentials(appKey)?.clientSecret ?? null")
    expect(secreto).toContain('if (!isValidShopDomain(shopDomain)) return null')
    expect(cuerpo(receptor, 'export async function handleShopifyWebhook(')).toContain("req.params.appKey === 'comercio'")
  })

  it('5a · avisos de pedidos opcionales: un tema de pedidos negado por datos protegidos se salta y la conexión sigue', () => {
    contieneTodas([
      'Por eso son opcionales (`SHOPIFY_WEBHOOK_TOPICS_OPCIONALES`)',
      'intenta UNA vez cada tema de pedidos en la misma unidad',
      '`SHOPIFY_AVISOS_DE_PEDIDOS_NO_DISPONIBLES` en `ActivityLog`',
      'Un obligatorio negado, u otro rechazo, sigue en FALTA_PERMISO',
    ])
    expect(leer(`${SHOPIFY}/shopify.constants.ts`)).toMatch(
      /SHOPIFY_WEBHOOK_TOPICS_OPCIONALES[^=]*= new Set\(\[\s*'ORDERS_CREATE',\s*'ORDERS_CANCELLED',\s*'FULFILLMENTS_CREATE',\s*'REFUNDS_CREATE',\s*\]/,
    )
    const registrar = cuerpo(leer(`${SHOPIFY}/shopify.connect.service.ts`), 'export async function registerShopifyWebhooks(')
    enOrden(registrar, [
      'const obligatorio = faltan.find(t => !SHOPIFY_WEBHOOK_TOPICS_OPCIONALES.has(t))',
      'if (!r.every(m => DATOS_PROTEGIDOS.test(m))) return rechazado(topic, r)',
      'if (!(await marcar()))',
      "action: 'SHOPIFY_AVISOS_DE_PEDIDOS_NO_DISPONIBLES'",
    ])
  })

  it('5a · lo que se ve: el método en el resumen y en el MCP; nada de las llaves pasa por la IA', () => {
    contieneTodas(['`shopify_status` del MCP lleva `metodo` y nada de las llaves (ni la terminación)'])
    expect(leer('src/mcp/tools/shopify.ts')).toContain('connection: connection && { ...connection, clientIdTerminacion: undefined }')
    expect(leer(`${SHOPIFY}/shopify.overview.service.ts`)).toContain(
      "metodo: link.store.appKey === 'COMERCIO' ? 'APP_DEL_COMERCIO' : 'PILOTO'",
    )
  })

  it('los globs de `paths:` de la regla apuntan a algo que existe, incluidos los demás escritores de stock', () => {
    const cabecera = leer('.claude/rules/shopify-conector.md').split('---')[1]
    // Sin el `**/` del inicio, que sólo hace que la regla también se active en los worktrees (reglasPorRuta.test.ts).
    const globs = [...cabecera.matchAll(/- '([^']+)'/g)].map(m => m[1].replace(/^\*\*\//, ''))
    for (const escritor of [
      'src/services/inventory/**',
      'src/services/dashboard/purchaseOrder*',
      'src/services/dashboard/menu.dashboard.service.ts',
      'src/services/mobile/areaTicketV7.mobile.service.ts',
      'src/services/dashboard/chatbot-actions/definitions/product-stock.actions.ts',
    ]) {
      expect(globs).toContain(escritor)
    }
    // Cada glob se EXPANDE y debe casar con al menos un archivo (un `src/services/**/inexistente*.ts` no pasa).
    const archivos = archivosBajo(['src', 'prisma/migrations', 'tests/integration'])
    const huecos = globs.filter(g => {
      const re = globARegExp(g)
      return !archivos.some(f => re.test(f))
    })
    expect(huecos).toEqual([])
  })

  it('🔴 bloque 5: una talla agrupada se liga; el conector sólo le escribe SKU, código y shopifyCatalog; la familia va antes del producto al archivar y al restaurar', () => {
    contieneTodas([
      'una talla agrupada se liga como cualquier producto; `motivoParaNoLigar` ya no da `PRODUCTO_CON_VARIANTES`',
      'El conector nunca crea ni cambia una familia solo, salvo revivirla (V7, abajo).',
      'Si después la familia sí la recibe (se liberó lugar o la llave), la talla vuelve por cualquiera de las dos ramas y ese aviso se borra.',
      '`actualizarPareja` sólo le escribe `sku` y `gtin` (con sus avisos `SKU_CHOCA` y `CODIGO_REPETIDO` de siempre) y la pareja; nunca el nombre ni la foto',
      'agrupar nunca mueve `Inventory`, movimientos, buzón ni la pareja',
      'cada pareja guarda lo que Shopify dice de su variante (`catalogoDe`: `title`, `options` sin «Default Title» —`opcionesReales`—, `productImage` y `variantImage`) al ligar y en cada actualización',
      '`archivarPareja` de una talla agrupada toma el negocio (`Venue FOR SHARE`) y la familia `FOR UPDATE` con `lockGroupForCleanup` (también si ya está archivada: la segunda baja) ANTES del producto',
      'La familia se lee sin candado y se re-verifica con el producto bloqueado; si cambió, error «… se reintenta».',
      'la familia de una talla que archivó el conector se toma después del cerco de gobierno y antes de `bloquearProductos`',
      'viva y con menos de 250 tallas vivas ⇒ vuelve; archivada por el conector (`deletedBy = SHOPIFY_SYNC`) y sin otra familia viva con su llave `(venueId, source, externalId)` ⇒ la familia revive con ella',
      '«Su familia está archivada o llena: restáurala en Avoqado.»',
      'ni la rama sin pareja ni `actualizarPareja` siguen: no ligan, no borran el aviso, devuelven `PROBLEMA` y nadie inicia la pareja',
      'Con una talla agrupada que se archiva o se restaura, el negocio y su familia van ANTES del Product (§4 quater).',
      'Ese aviso sobrevive a la limpieza de `archivarPareja`: cuando termina el envío de una pareja retenida y la segunda baja la borra, se borran sus demás avisos pero no el `PRODUCTO_ARCHIVADO` del rechazo de la familia',
      '«llave libre» la decide `familyIdentityConflict` de `groupWriterTx.ts`, la misma política con la que se crea y se renombra una familia',
      'una MANUAL archivada por el conector no revive si otra MANUAL viva ya tiene su nombre',
      // Ronda final: V3, V4, V6 y el conector que no reescribe lo mismo (D).
      '`actualizarPareja` escribe el `Product` sólo si cambia su `sku`, su `gtin` o (en una suelta) su nombre o su foto',
      'las dos llevan vista previa y huella, y con los productos bloqueados vuelven a armar la propuesta y comparan la huella',
      'El destino de «Agregar a X» es la familia SHOPIFY viva con su llave o, si no hay, la ÚNICA familia viva (de cualquier origen',
      '«Las tallas de este producto están en varias familias: agrúpalas a mano.»',
      'no le dan a Shopify ningún mando sobre ella ni apartan el nombre',
      'una pareja sin `shopifyCatalog`, o con uno mal formado, deja la propuesta «Este producto se completa en la próxima sincronización con Shopify.»',
      'una combinación que ya existe en la familia (viva o archivada) ⇒ esa talla se salta con su motivo',
    ])
    // A (caso IQ): el destino de «Agregar» y el texto de «varias familias» salen del servicio que la regla nombra.
    const familias = leer('src/services/product-variants/shopifyFamilies.service.ts')
    expect(familias).toContain(
      "export const SHOPIFY_VARIAS_FAMILIAS_TEXT = 'Las tallas de este producto están en varias familias: agrúpalas a mano.'",
    )
    expect(cuerpo(familias, 'async function destinosDe(')).toContain('source: ProductGroupSource.SHOPIFY')
    const catalogo = leer(`${SHOPIFY}/shopify.catalog.service.ts`)
    expect(cuerpo(catalogo, 'function motivoParaNoLigar(')).not.toContain('PRODUCTO_CON_VARIANTES')
    const actualizar = cuerpo(catalogo, 'async function actualizarPareja(')
    expect(actualizar).toContain('const agrupada = producto.productGroupId !== null')
    expect(actualizar).toContain('const name = agrupada ? undefined : nombreDe(v)')
    expect(actualizar).toContain('const imageUrl = agrupada ? undefined : imagenDe(v)')
    // Ronda final (D): sin cambios no se reescribe el Product (la huella de «Desde Shopify» no se vuelve vieja con cada aviso).
    expect(actualizar).toContain('if (cambia) await tx.product.update({ where: { id: actual.id }, data: { name, imageUrl, sku, gtin } })')
    expect(actualizar).toContain('shopifyCatalog: catalogoDe(v)')
    expect(actualizar).toContain("=== 'RECHAZADA')\n    return { kind: 'PROBLEMA', reason: 'PRODUCTO_ARCHIVADO' }")
    expect(cuerpo(catalogo, 'async function ligar(')).toContain('shopifyCatalog: catalogoDe(v)')
    expect(catalogo).toContain("export const FAMILIA_NO_RECIBE = 'Su familia está archivada o llena: restáurala en Avoqado.'")
    const upsert = cuerpo(catalogo, 'export async function upsertShopifyVariant(')
    enOrden(upsert, ['assertLegacyCatalogGovernanceForVenue(', 'bloquearFamiliasPorRestaurar(', 'bloquearProductos(', 'cercar('])
    expect(upsert).toContain("=== 'RECHAZADA')\n        return { kind: 'PROBLEMA', reason: 'PRODUCTO_ARCHIVADO' }\n      return ligar(")
    enOrden(cuerpo(catalogo, 'async function restaurar('), [
      "throw new Error('la talla cambió de familia mientras se leía; se reintenta')",
      'familiaRecibe(',
      "return 'RECHAZADA'",
      'reviveGroupTx(',
      'tx.product.update(',
    ])
    const recibe = cuerpo(catalogo, 'async function familiaRecibe(')
    expect(recibe).toContain('< MAX_VARIANTS_PER_GROUP')
    expect(recibe).toContain('f.deletedBy !== ARCHIVADO_POR_SHOPIFY')
    // Tarea 4: la política única de identidad (la de crear y renombrar), no una consulta propia.
    expect(recibe).toContain('familyIdentityConflict(tx, venueId, { source: f.source, name: f.name, externalId: f.externalId }, groupId)')
    // Ronda 2: el aviso de V7 se borra al restaurar; una familia que desaparece entre la lectura y el candado se reintenta.
    enOrden(cuerpo(catalogo, 'async function restaurar('), [
      'efectos.restaurado = producto.id',
      "reason: 'PRODUCTO_ARCHIVADO', detail: FAMILIA_NO_RECIBE",
    ])
    const bloquearFamilia = cuerpo(catalogo, 'async function bloquearFamilia(')
    expect(bloquearFamilia).toContain('return await lockGroupForCleanup(tx, venueId, groupId)')
    expect(bloquearFamilia).toContain(
      "if (e instanceof NotFoundError) throw new Error('la familia de la talla cambió mientras se leía; se reintenta')",
    )
    expect(cuerpo(catalogo, 'async function bloquearFamiliasPorRestaurar(')).toContain('bloquearFamilia(tx, venueId, g)')
    enOrden(cuerpo(catalogo, 'export async function archivarPareja('), [
      'bloquearFamilia(tx, p.venueId, vista.productGroupId)',
      'FOR NO KEY UPDATE',
      "throw new Error('la talla cambió de familia mientras se archivaba; se reintenta')",
      'exigirCerco(',
      'archivarProductos(',
    ])
    // Terminar un envío no resuelve un rechazo de la familia (fix r1): la limpieza de la baja respeta ese aviso, con `detail` nulo.
    expect(cuerpo(catalogo, 'export async function archivarPareja(')).toContain(
      "OR: [{ reason: { not: 'PRODUCTO_ARCHIVADO' } }, { detail: null }, { detail: { not: FAMILIA_NO_RECIBE } }]",
    )
  })

  it('no conserva versiones anteriores', () => {
    expect(regla).not.toMatch(/descarta lo viejo/)
    expect(regla).not.toMatch(/mirrorAvailable \+ Σ delta` de las filas vivas/)
    expect(regla).not.toMatch(/la baja al cerrar/)
  })

  it('M9: cada ancla `archivo:línea` de un archivo del conector apunta a lo que nombra (una ancla corrida manda a leer otra cosa)', () => {
    // Sólo los archivos del conector: los compartidos (app.ts, stripe, el asistente…) los editan otras sesiones a diario y una
    // ancla de línea ahí no se puede sostener sin romper esta prueba por un cambio ajeno.
    const de = (f: string) => `${SHOPIFY}/shopify.${f}.ts`
    const anclas: Record<string, [string, string]> = {
      'shopify.connect.service.ts:118': [de('connect.service'), 'export async function startShopifyConnect('],
      'connect.service.ts:1807': [de('connect.service'), 'export async function disconnectShopify('],
      'connect.service.ts:862': [de('connect.service'), 'async function aCuarentenaPorReligar('],
      'shopify.crypto.ts:34': [de('crypto'), 'export function formaDeFirmaOAuth('],
      'catalog.service.ts:71': [de('catalog.service'), 'export const FILTRO_ESTADO'],
      'catalog.service.ts:434': [de('catalog.service'), 'async function bloquearProductos('],
      'reconcile.service.ts:1295': [de('reconcile.service'), 'tx.shopifyStockOutbox.create('],
      'reconcile.service.ts:736': [de('reconcile.service'), 'async function abrirRevision('],
      'mirror.service.ts:5': [de('mirror.service'), 'Invariante operativo'],
      'mirror.service.ts:372': [de('mirror.service'), 'export async function marcarFaltaPermiso('],
      'outbox.service.ts:169': [de('outbox.service'), 'async function conFilaPropia'],
      'shopify.store.service.ts:314': [de('store.service'), 'export async function suspenderParejaPorReceta('],
      'store.service.ts:279': [de('store.service'), 'export async function envioEnCamino('],
      'worker.service.ts:362': [de('worker.service'), 'export async function limpiarShopify('],
    }
    // Las cortas (`:N`) son del archivo que la regla acaba de nombrar.
    const cortas: Record<string, [string, string]> = {
      '`:73`': [de('connect.service'), 'const tiendasPiloto'],
      '`:49`': [de('crypto'), 'export function verifyOAuthQueryHmac('],
      '`:1330`': [de('catalog.service'), 'export async function archivarPareja('],
    }
    const enLaRegla = [
      ...regla.matchAll(/`((?:shopify\.)?(?:connect|catalog|reconcile|mirror|outbox|store|worker)\.service\.ts|shopify\.crypto\.ts):\d+`/g),
    ].map(m => m[0].slice(1, -1))
    expect(enLaRegla.filter(a => !(a in anclas))).toEqual([]) // una ancla nueva entra a la tabla
    const corridas: string[] = []
    for (const [ancla, [archivo, texto]] of [...Object.entries(anclas), ...Object.entries(cortas)]) {
      expect(regla).toContain(ancla)
      const lineas = leer(archivo).split('\n')
      const n = Number(ancla.replace(/`/g, '').split(':').pop())
      if (!lineas[n - 1]?.includes(texto)) {
        corridas.push(`${ancla} ⇒ «${texto}» está en la línea ${lineas.findIndex(l => l.includes(texto)) + 1}`)
      }
    }
    expect(corridas).toEqual([])
  })

  it('cada función que la regla nombra existe exportada en el código', () => {
    const nombres = [...new Set([...regla.matchAll(/`([a-zA-Z]+)\(/g)].map(m => m[1]))]
    expect(nombres.length).toBeGreaterThan(20)
    expect(nombres.filter(n => !new RegExp(`export (async )?function ${n}\\b`).test(codigo))).toEqual([])
  })
})
