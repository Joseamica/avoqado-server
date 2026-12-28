/**
 * Gestión de canales de delivery (DeliveryChannelLink) — CRUD + pause/resume (Task 10).
 *
 * Reglas clave:
 * - `webhookSecret` se genera una sola vez en create (crypto.randomBytes(32).toString('hex'))
 *   y JAMÁS se devuelve al caller — todo read/return pasa por `SAFE_SELECT`, que lo excluye
 *   explícitamente. El adapter (`setChannelPaused`) sí necesita el registro completo
 *   (interfaz `DeliveryProviderAdapter` recibe el link entero), así que `pauseChannelLink`
 *   lee una vez sin `select` para ese uso interno y solo strippea el secret al devolver.
 * - update/pause SIEMPRE filtran por `where: { id, venueId }` en la mutación misma
 *   (vía `updateMany` + chequeo de `count`) — tenant isolation a nivel de query, no solo
 *   de una lectura previa. Un link de otro venue → NotFoundError, nunca se toca.
 * - pause llama al adapter del proveedor (`getAdapter`, registry de `statusDispatcher.service`)
 *   best-effort: un fallo de red/proveedor NUNCA debe tumbar la mutación de status interna
 *   (mismo patrón que `dispatchOrderStatus`) — se loguea y se traga.
 * - Cada mutación escribe ActivityLog vía `logAction` (fire-and-forget, `void`, fuera de
 *   cualquier transacción) — auditoría de conexión/edición/pausa de canales.
 */
import crypto from 'crypto'
import { DeliveryChannelLink, DeliveryChannelStatus, DeliveryProvider, OrderAcceptanceMode, Prisma } from '@prisma/client'
import prisma from '../../../utils/prismaClient'
import logger from '../../../config/logger'
import { ConflictError, NotFoundError, ValidationError } from '../../../errors/AppError'
import { huellaDeSeleccion, validarProductosDelCanal } from './productosDelCanal'
import { normalizarSeleccion, sumarRevisados } from './seleccionDelCanal.service'
import { leerImpresion, validarEstacionesDeImpresion, validarFormaImpresion } from './impresionDelCanal'
import { logAction } from '../../dashboard/activity-log.service'
import { adapterFor, hasAdapter } from './adapterRegistry'
import { esHorarioValido } from './deliveryHours.service'
import { calcularTasaInyeccion } from './injectionRate.service'
import { cerradaEnElProveedor, configComoObjeto, escribirLlavesDelSistema, LLAVES_DEL_SISTEMA } from './llavesDelSistema'
import { menuSyncStatusOf, revisionDeMenuOf } from './menuSync.service'
import { getAdapter } from './statusDispatcher.service'

/** Select explícito — NUNCA incluye `webhookSecret`. Usado por list/create/update. */
export const SAFE_SELECT = {
  id: true,
  venueId: true,
  provider: true,
  externalLocationId: true,
  externalAccountId: true,
  orderAcceptanceMode: true,
  status: true,
  autoSyncMenu: true,
  lastMenuSyncAt: true,
  lastMenuHash: true,
  config: true,
  // 🔴 Sin esta línea el campo EXISTE en la base pero muere en el camino: el tipo Safe lo
  // promete y el select lo omitía, así que el POS recibía siempre null — y una pausa CON
  // reloj se pintaba como pausa del administrador, sin cuenta regresiva y sin botón de
  // reanudar. No es secreto; se expone.
  snoozedUntil: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.DeliveryChannelLinkSelect

export type DeliveryChannelLinkSafe = Omit<DeliveryChannelLink, 'webhookSecret'>

/** GET /venues/:venueId/channels — lista los canales del venue. NUNCA expone webhookSecret. */
export async function listChannelLinks(venueId: string): Promise<DeliveryChannelLinkSafe[]> {
  const links = (await prisma.deliveryChannelLink.findMany({
    where: { venueId },
    select: SAFE_SELECT,
    orderBy: { createdAt: 'desc' },
  })) as unknown as Array<DeliveryChannelLinkSafe & { autoSyncMenu: boolean; lastMenuHash: string | null; provider: DeliveryProvider }>

  // 🔴 Tres cosas que el dueño necesita VER y que hasta hoy sólo existían en el log o en la
  // base:
  //   · `menuSyncStatus` — un menú que nunca se logró publicar deja al proveedor vendiendo
  //     otra carta, o ninguna, y nadie se entera hasta que un cliente se queja.
  //   · `menuRevision` — si el menú está en revisión del proveedor, desde cuándo, si ya pasó el
  //     plazo sin veredicto, cuándo lo rechazó y por qué. Antes sólo se leía en el log.
  //   · `injectionRate` — es el número con el que el proveedor decide REVOCAR el acceso
  //     (Uber: exige 99.9%, revoca bajo 99%). Era invisible: se podía estar cayendo semanas.
  //
  // Se calculan aquí, en el listado que la pantalla ya pide, en vez de en un endpoint aparte:
  // un dato que exige una segunda llamada es un dato que la UI acaba no mostrando.
  //
  // La tasa es del PROVEEDOR en el venue, no del vínculo: una vez por proveedor (antes, una por vínculo).
  const porProveedor = new Map<DeliveryProvider, typeof links>()
  for (const l of links) porProveedor.set(l.provider, [...(porProveedor.get(l.provider) ?? []), l])
  const proveedores = [...porProveedor.keys()]
  const tasas = new Map(
    await Promise.all(proveedores.map(async p => [p, await calcularTasaInyeccion({ venueId, provider: p }).catch(() => null)] as const)),
  )
  // Lo que cada proveedor quiera agregar a sus vínculos (Rappi fase 3: pedidos en curso y la conexión que ve el dueño), una
  // llamada por proveedor con todos sus vínculos. Si falla, esos campos no salen: el servidor sigue validando al actuar.
  const extras = new Map<string, Record<string, unknown>>()
  await Promise.all(
    proveedores.map(async p => {
      const adaptador = hasAdapter(p) ? adapterFor(p) : null
      if (!adaptador?.datosDelListado) return
      try {
        for (const [id, campos] of await adaptador.datosDelListado(porProveedor.get(p) ?? [])) extras.set(id, campos)
      } catch (e) {
        logger.warn('🛵 [delivery] el proveedor no pudo completar el listado de canales', {
          venueId,
          provider: p,
          error: (e as Error).message,
        })
      }
    }),
  )
  return links.map(l => {
    const { lastMenuHash: _oculto, ...resto } = l
    return {
      ...(extras.get(l.id) ?? {}),
      ...resto,
      menuSyncStatus: menuSyncStatusOf(l),
      // La revisión del menú (pendiente, último rechazo, problemas), sacada de `config`, que este mismo select ya trae: ni una
      // consulta más por canal. Aditivo: el `config` crudo sigue saliendo como siempre, y esto sin huellas.
      menuRevision: revisionDeMenuOf(l.config),
      // La huella misma no se expone: fuera del sincronizador no le sirve a nadie y sólo
      // invita a que alguien la use como si significara algo.
      injectionRate: tasas.get(l.provider) ?? null,
      // D1: la huella de lo que el dueño eligió; la pantalla la regresa en `seleccionEsperada` para el compara-y-cambia.
      seleccionHuella: huellaDeSeleccion(l.config),
    }
  }) as unknown as DeliveryChannelLinkSafe[]
}

/**
 * 🔴 Un proveedor que declara `soloAceptacionAutomatica` en su adaptador NO admite el modo manual: un
 * `ValidationError` con la RAZÓN que el propio adaptador trae. El núcleo no sabe qué proveedor es ni por
 * qué: lee la propiedad del contrato (nunca compara contra un nombre; lo vigila el guardrail de
 * `adapterRegistry.test.ts`). Sin modo pedido, o en AUTO, no hay nada que rechazar.
 */
function exigirAceptacionPermitida(provider: DeliveryProvider, modo: OrderAcceptanceMode | undefined): void {
  if (modo === undefined || modo === OrderAcceptanceMode.AUTO) return
  if (!hasAdapter(provider)) return
  const razon = adapterFor(provider).soloAceptacionAutomatica
  if (razon) throw new ValidationError(razon)
}

export interface CreateChannelLinkInput {
  provider: DeliveryProvider
  externalLocationId: string
  externalAccountId?: string | null
  orderAcceptanceMode?: OrderAcceptanceMode
  autoSyncMenu?: boolean
  config?: Prisma.InputJsonValue | null
}

/**
 * POST /venues/:venueId/channels — vincula un nuevo canal. Genera webhookSecret aleatorio
 * (verificado por el proveedor al firmar webhooks entrantes) y arranca en PENDING — el link
 * pasa a ACTIVE solo cuando el proveedor confirma la conexión (fuera de este service).
 */
export async function createChannelLink(
  venueId: string,
  data: CreateChannelLinkInput,
  performedBy?: string,
): Promise<DeliveryChannelLinkSafe> {
  exigirAceptacionPermitida(data.provider, data.orderAcceptanceMode)
  // Codex r1 #4: crear valida `config` igual que editar (horario, precios, lista de productos).
  // Mismo filtro que el PATCH: las llaves del sistema no se siembran desde fuera (ver `mezclarConfig`), y la lista y los precios
  // se guardan por producto (D1).
  let config: Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined
  if (data.config != null) {
    validarConfig(data.config as Prisma.InputJsonValue)
    await validarEstacionesDelCanal(venueId, data.config)
    config = mezclarConfig({}, data.config)
    if (typeof data.config === 'object' && !Array.isArray(data.config)) {
      config = (await normalizarSeleccion(
        prisma,
        venueId,
        config as Record<string, unknown>,
        data.config as Record<string, unknown>,
        null, // canal nuevo: no hay nada guardado
      )) as Prisma.InputJsonValue
    }
  }

  const webhookSecret = crypto.randomBytes(32).toString('hex')

  let link: DeliveryChannelLinkSafe
  try {
    link = (await prisma.deliveryChannelLink.create({
      data: {
        venueId,
        provider: data.provider,
        externalLocationId: data.externalLocationId,
        externalAccountId: data.externalAccountId ?? null,
        webhookSecret,
        orderAcceptanceMode: data.orderAcceptanceMode ?? OrderAcceptanceMode.AUTO,
        status: DeliveryChannelStatus.PENDING,
        autoSyncMenu: data.autoSyncMenu ?? true,
        config,
      },
      select: SAFE_SELECT,
    })) as unknown as DeliveryChannelLinkSafe
  } catch (error: any) {
    // Fix 3 (audit, API-CONTRACT): @@unique([provider, externalLocationId]) → P2002 on a
    // duplicate link. Canonical repo pattern: productWizard.service.ts (catch P2002 →
    // ConflictError 409) — this same domain's deliveryWebhookEvent.service.ts already
    // catches P2002 for its own unique index.
    if (error?.code === 'P2002') {
      throw new ConflictError(
        `Ya existe un canal de delivery para el proveedor ${data.provider} con externalLocationId "${data.externalLocationId}"`,
      )
    }
    throw error
  }

  void logAction({
    staffId: performedBy,
    venueId,
    action: 'DELIVERY_CHANNEL_CONNECTED',
    entity: 'DeliveryChannelLink',
    entityId: link.id,
    data: { provider: data.provider, externalLocationId: data.externalLocationId },
  })

  return link
}

export interface UpdateChannelLinkInput {
  externalLocationId?: string
  externalAccountId?: string | null
  orderAcceptanceMode?: OrderAcceptanceMode
  autoSyncMenu?: boolean
  config?: Prisma.InputJsonValue | null
  /** D1: `seleccionHuella` del listado al abrir la pantalla. Si alguien cambió la selección desde entonces → 409. */
  seleccionEsperada?: string
  /** D1: ids de productos que la persona vio y dejó fuera; se suman a `productosRevisados`. */
  marcarRevisados?: string[]
}

/** El 409 del compara-y-cambia de la pantalla del canal (D1). */
const CANAL_CAMBIADO = 'Alguien cambió este canal mientras lo editabas. Recarga y vuelve a guardar.'

/**
 * Los canales tal como los necesita el POS: id, proveedor, estado y hasta cuándo dura la
 * pausa. NADA más.
 *
 * Existe aparte de `listChannelLinks` a propósito: aquélla calcula la tasa de inyección y
 * el estado del menú —agregaciones sobre eventos— para el dashboard, que se abre unas veces
 * al día. Esto lo consulta la pantalla de cocina cada 10 segundos desde CADA aparato:
 * pagar esas agregaciones por cada latido convertiría un semáforo en carga de base.
 */
export async function listChannelsResumen(venueId: string) {
  return prisma.deliveryChannelLink.findMany({
    where: { venueId },
    select: { id: true, provider: true, status: true, snoozedUntil: true },
    orderBy: { createdAt: 'asc' },
  })
}

/**
 * PATCH /venues/:venueId/channels/:linkId — edita un canal existente.
 * Tenant isolation: la mutación misma filtra por `{ id: linkId, venueId }` — un link
 * de otro venue no matchea ninguna fila (`count === 0`) → NotFoundError, nada se toca.
 */
/**
 * Tope del markup de delivery, en por ciento.
 *
 * Uber se queda ~30%, así que el markup razonable vive alrededor de ahí. 200% es holgado a
 * propósito —no somos quién para decidir el precio de nadie— pero corta el dedazo: un `3000`
 * en vez de `30` publicaría a Uber un producto de $50 en $1,550. El comercio no se enteraría
 * hasta que dejaran de llegarle pedidos.
 */
const MARKUP_MAX = 200

/**
 * ¿Los precios de canal que nos mandan tienen sentido, o van a costar dinero?
 *
 * Un markup NEGATIVO publicaría por DEBAJO del precio de mostrador y, encima de la comisión
 * de Uber, cada pedido sería pérdida. Un override negativo regalaría el producto. Ninguno de
 * los dos falla en ningún lado: se publican y se cobran.
 */
function validarPrecios(v: unknown): void {
  if (v === undefined || v === null) return
  if (typeof v !== 'object' || Array.isArray(v)) throw new ValidationError('`precios` debe ser un objeto')
  const p = v as { markupPercent?: unknown; overrides?: unknown }

  if (p.markupPercent !== undefined) {
    const m = p.markupPercent
    if (typeof m !== 'number' || !Number.isFinite(m) || m < 0 || m > MARKUP_MAX) {
      throw new ValidationError(`El markup debe ser un número entre 0 y ${MARKUP_MAX} por ciento`)
    }
  }

  if (p.overrides !== undefined) {
    if (typeof p.overrides !== 'object' || p.overrides === null || Array.isArray(p.overrides)) {
      throw new ValidationError('`precios.overrides` debe ser un objeto { sku: precio }')
    }
    for (const [sku, precio] of Object.entries(p.overrides as Record<string, unknown>)) {
      if (typeof precio !== 'number' || !Number.isFinite(precio) || precio < 0) {
        throw new ValidationError(`El precio fijo de "${sku}" debe ser un número mayor o igual a 0`)
      }
    }
  }
}

/**
 * `config` es UNA columna con VARIAS cosas adentro — se MEZCLA, no se reemplaza.
 *
 * 🔴 POR QUÉ (bug hallado el 2026-08-21, antes de que existiera la pantalla): el horario de
 * delivery (`deliveryHours`) y el markup de precios (`precios`) viven los dos aquí. Escribir
 * la columna entera significa que guardar el horario BORRA el markup — y el markup es lo
 * único que evita perder dinero en cada pedido, porque Uber se queda ~30%. No falla, no
 * avisa: simplemente el comercio deja de cobrar de más y no entiende por qué.
 *
 * Es un merge SUPERFICIAL a propósito: mandar `precios` reemplaza el bloque `precios`, salvo `precios.overrides`, que
 * se conserva si no viene (Codex r1 #3; quitar uno es mandar `overrides` sin él). Nunca toca `deliveryHours`.
 * Un merge profundo haría imposible borrar una llave.
 *
 * `config: null` sigue limpiando todo — es la forma explícita de borrar, y se distingue de
 * `undefined` (no lo tocaste).
 *
 * 🔴 Salvo las LLAVES DEL SISTEMA (`llavesDelSistema.ts`): la reclamación del aprovisionamiento de la
 * tienda, el menú en revisión, el rechazado, sus problemas y el horario publicado. Las escriben SÓLO
 * el sistema (el aprovisionamiento, el sincronizador, los avisos del proveedor). Desde aquí nunca se
 * tocan — ni con `config: null` — y lo que llegue con esos nombres se ignora: editable, la reclamación
 * se apuntaba a la intención de otro negocio; borrado, el menú en revisión se republicaba encima de la
 * revisión (o el rechazado, cada 5 minutos); sembrado, bloqueaba la publicación del menú para siempre.
 */
function mezclarConfig(actual: unknown, entrante: Prisma.InputJsonValue | null): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  const base = configComoObjeto(actual)
  const reservadas = Object.fromEntries(
    LLAVES_DEL_SISTEMA.filter(llave => base[llave] !== undefined).map(llave => [llave, base[llave]]),
  ) as Prisma.InputJsonObject
  const hayReservadas = Object.keys(reservadas).length > 0
  if (typeof entrante !== 'object' || entrante === null || Array.isArray(entrante)) {
    return hayReservadas ? reservadas : (entrante ?? Prisma.JsonNull)
  }
  const pedido = Object.fromEntries(
    Object.entries(entrante as Record<string, unknown>).filter(([llave]) => !(LLAVES_DEL_SISTEMA as readonly string[]).includes(llave)),
  )
  // 🔴 Codex r1 #3: el DASHBOARD guarda el margen como `precios: {}` o `{ markupPercent }` y no conoce los precios por SKU.
  // Un `precios` SIN la llave `overrides` conserva los que había; quitarlos es mandar `overrides` explícito (`{}` = ninguno).
  // D1: igual `porProducto` y `porExtra` (los precios por id de producto y de extra). Un `overrides` enviado sin ninguno de los
  // dos los reemplaza en `normalizarSeleccion`.
  const preciosBase = base.precios as { overrides?: unknown; porProducto?: unknown; porExtra?: unknown } | undefined
  const preciosPedido = pedido.precios
  if (preciosPedido && typeof preciosPedido === 'object' && !Array.isArray(preciosPedido)) {
    const conservados = (['overrides', 'porProducto', 'porExtra'] as const).filter(
      l => !(l in preciosPedido) && preciosBase?.[l] !== undefined,
    )
    if (conservados.length) pedido.precios = { ...preciosPedido, ...Object.fromEntries(conservados.map(l => [l, preciosBase![l]])) }
  }
  return { ...base, ...pedido, ...reservadas } as Prisma.InputJsonValue
}

/**
 * Lo que llega a `config` se valida ANTES de escribirlo.
 *
 * 🔴 `esHorarioValido` ya rechaza la basura al PUBLICAR el menú, pero ahí cae al horario
 * estimado y sigue como si nada. El comercio ve su horario guardado en la pantalla y Uber
 * recibe otro — el peor de los dos mundos, porque nadie revisa lo que parece correcto. El
 * error tiene que salir donde el humano todavía puede corregirlo: al guardar.
 */
function validarConfig(entrante: Prisma.InputJsonValue): void {
  if (typeof entrante !== 'object' || entrante === null || Array.isArray(entrante)) return
  const c = entrante as Record<string, unknown>

  if (c.deliveryHours !== undefined && c.deliveryHours !== null && !esHorarioValido(c.deliveryHours)) {
    throw new ValidationError(
      'El horario de delivery no es válido: cada día necesita `enabled` y `ranges`, y cada rango horas "HH:MM" reales con cierre después de la apertura.',
    )
  }

  validarPrecios(c.precios)
  validarProductosDelCanal(c.productos)
  if (c.agotarPorInventario !== undefined && c.agotarPorInventario !== null && typeof c.agotarPorInventario !== 'boolean') {
    throw new ValidationError('`agotarPorInventario` debe ser sí o no (true/false)')
  }
  if (c.impresion !== undefined && c.impresion !== null) validarFormaImpresion(c.impresion)
}

/** Las estaciones de `impresion` deben ser de ESTE negocio, estar activas y llevar comanda (antes de abrir la transacción). */
async function validarEstacionesDelCanal(venueId: string, config: unknown): Promise<void> {
  const c = config as Record<string, unknown> | null
  if (c && typeof c === 'object' && c.impresion !== undefined && c.impresion !== null) {
    await validarEstacionesDeImpresion(prisma, venueId, leerImpresion({ impresion: c.impresion }))
  }
}

export async function updateChannelLink(
  venueId: string,
  linkId: string,
  data: UpdateChannelLinkInput,
  performedBy?: string,
): Promise<DeliveryChannelLinkSafe> {
  if (data.config !== undefined && data.config !== null) {
    validarConfig(data.config)
    await validarEstacionesDelCanal(venueId, data.config)
  }

  // Leer-mezclar-escribir con la fila BLOQUEADA: una transacción sola no basta (en READ COMMITTED las
  // dos lecturas ven lo mismo y gana el último con datos viejos). Sin el `FOR UPDATE`, dos admins
  // guardando horario y precios a la vez se pisaban, y un PATCH leído antes de que el job de
  // disponibilidad guardara sus agotados los borraba al escribir: el producto se quedaba agotado en Uber.
  // Lo mismo con Rappi: un PATCH leído antes de que guardara su lote lo borraba al escribir.
  const link = await prisma.$transaction(async tx => {
    // 🔴 El proveedor se lee de la FILA, en la misma transacción que el update (el cliente nunca lo manda en un
    // PATCH): un modo manual sobre un canal cuyo proveedor sólo admite el automático se rechaza ANTES de escribir.
    // Con el modo ausente o en AUTO no se lee nada. Un canal de otro negocio no da fila: no se rechaza aquí y el
    // `updateMany` de abajo lo resuelve como 404, sin revelar qué proveedor es.
    if (data.orderAcceptanceMode !== undefined && data.orderAcceptanceMode !== OrderAcceptanceMode.AUTO) {
      const fila = await tx.deliveryChannelLink.findFirst({ where: { id: linkId, venueId }, select: { provider: true } })
      if (fila) exigirAceptacionPermitida(fila.provider, data.orderAcceptanceMode)
    }

    let config: Prisma.InputJsonValue | typeof Prisma.JsonNull | undefined
    if (data.config !== undefined || data.seleccionEsperada !== undefined || data.marcarRevisados !== undefined) {
      // Tenant-scoped igual que la mutación: un link de otro venue no da fila → NotFoundError, sin filtrar nada.
      const [actual] = await tx.$queryRaw<Array<{ config: Prisma.JsonValue }>>`
        SELECT "config" FROM "DeliveryChannelLink" WHERE "id" = ${linkId} AND "venueId" = ${venueId} FOR UPDATE`
      if (!actual) throw new NotFoundError('Canal de delivery no encontrado')
      let nuevo: Prisma.InputJsonValue | typeof Prisma.JsonNull =
        data.config !== undefined ? mezclarConfig(actual.config, data.config) : (actual.config as Prisma.InputJsonValue)
      // D1: la lista y los precios se guardan por producto (id), sobre lo ya mezclado y con la fila bloqueada.
      if (typeof data.config === 'object' && data.config !== null && !Array.isArray(data.config)) {
        nuevo = (await normalizarSeleccion(
          tx,
          venueId,
          nuevo as Record<string, unknown>,
          data.config as Record<string, unknown>,
          actual.config, // la fila bloqueada, antes de mezclar (Codex impl r3 #3)
        )) as Prisma.InputJsonValue
      }
      // 🔴 D1, compara-y-cambia: si alguien cambió la selección desde que la pantalla la leyó, 409. Salvo que lo pedido YA sea lo
      // que hay: es el mismo guardado reenviado (respuesta perdida), no un choque. La huella es canónica: el orden de llaves no cuenta.
      if (data.seleccionEsperada !== undefined) {
        const enLaBase = huellaDeSeleccion(actual.config)
        if (data.seleccionEsperada !== enLaBase && huellaDeSeleccion(nuevo) !== enLaBase) {
          throw new ConflictError(CANAL_CAMBIADO, 'CHANNEL_CHANGED')
        }
      }
      if (data.marcarRevisados !== undefined) {
        // Sólo productos de ESTE negocio (archivados incluidos); lo demás se descarta sin error. UNA consulta, por id y con tope.
        const pedidos = [...new Set(data.marcarRevisados)]
        const delNegocio = new Set(
          pedidos.length === 0
            ? []
            : (await tx.product.findMany({ where: { venueId, id: { in: pedidos } }, select: { id: true }, take: pedidos.length })).map(
                p => p.id,
              ),
        )
        const revisados = data.marcarRevisados.filter(id => delNegocio.has(id))
        const c = nuevo === Prisma.JsonNull ? {} : configComoObjeto(nuevo)
        const lista = Array.isArray(c.productoIds) ? (c.productoIds as string[]) : null
        nuevo = { ...c, productosRevisados: sumarRevisados(c.productosRevisados, revisados, lista) } as Prisma.InputJsonValue
      }
      if (data.config !== undefined || data.marcarRevisados !== undefined) config = nuevo
    }

    // 🔴 Con consentimiento del dueño, la identidad de la tienda NO se cambia a mano (spec §4.2):
    // el consentimiento es de ESA tienda. Condición en el mismo UPDATE (sin ventana): sólo pasa si
    // no hay consentimiento o si los valores pedidos son los que ya tiene.
    const identidad = {
      ...(data.externalLocationId !== undefined && { externalLocationId: data.externalLocationId }),
      ...(data.externalAccountId !== undefined && { externalAccountId: data.externalAccountId }),
    }
    const tocaIdentidad = Object.keys(identidad).length > 0
    const result = await tx.deliveryChannelLink.updateMany({
      where: { id: linkId, venueId, ...(tocaIdentidad && { OR: [{ ownerAuthorizedAt: null }, identidad] }) },
      data: {
        ...(data.externalLocationId !== undefined && { externalLocationId: data.externalLocationId }),
        ...(data.externalAccountId !== undefined && { externalAccountId: data.externalAccountId }),
        ...(data.orderAcceptanceMode !== undefined && { orderAcceptanceMode: data.orderAcceptanceMode }),
        ...(data.autoSyncMenu !== undefined && { autoSyncMenu: data.autoSyncMenu }),
        ...(config !== undefined && { config }),
      },
    })

    if (result.count === 0) {
      if (tocaIdentidad && (await tx.deliveryChannelLink.count({ where: { id: linkId, venueId } }))) {
        throw new ConflictError(
          'Esta tienda la autorizó su dueño desde Uber: no se puede cambiar su identificador. Para conectar otra tienda, usa «Conectar Uber Eats».',
          'IDENTITY_LOCKED',
        )
      }
      throw new NotFoundError('Canal de delivery no encontrado')
    }

    return tx.deliveryChannelLink.findUnique({ where: { id: linkId }, select: SAFE_SELECT })
  })

  void logAction({
    staffId: performedBy,
    venueId,
    action: 'DELIVERY_CHANNEL_UPDATED',
    entity: 'DeliveryChannelLink',
    entityId: linkId,
    // `marcarRevisados` puede traer hasta 10,000 ids: en la bitácora sólo cuántos.
    data: (data.marcarRevisados !== undefined ? { ...data, marcarRevisados: data.marcarRevisados.length } : data) as Prisma.InputJsonValue,
  })

  return link as unknown as DeliveryChannelLinkSafe
}

/**
 * POST /venues/:venueId/channels/:linkId/pause — pausa o reactiva un canal.
 * Tenant isolation igual que update. Tras confirmar la mutación, notifica al proveedor
 * (`getAdapter(provider).setChannelPaused`) best-effort — un fallo de red/proveedor
 * NUNCA revierte ni bloquea el cambio de status interno, solo se loguea.
 *
 * Fix B4 (audit §10.2): un-pausar (paused:false → ACTIVE) SOLO se permite desde un
 * link ya conectado-pero-pausado (PAUSED) — un link PENDING (nunca confirmado por el
 * proveedor) o DISABLED saltando directo a ACTIVE se brincaría el lifecycle de
 * confirmación del proveedor; este endpoint no es el paso de "confirmar conexión".
 * Pausar (→PAUSED) sólo desde ACTIVE o PAUSED (spec KDS Uber §4.2): un DISABLED pausado y
 * luego reanudado volvería a ACTIVE por encima de una revocación. El gate vive en el WHERE del updateMany (filtro atómico,
 * evita una carrera entre leer el status y mutar); si el count sale 0 por el gate (no
 * por tenant), un segundo lookup da el mensaje de validación correcto en vez de un
 * 404 genérico.
 */
export async function pauseChannelLink(
  venueId: string,
  linkId: string,
  paused: boolean,
  performedBy?: string,
  /**
   * Reanudar SÓLO una pausa con reloj (el POS o el job), leído en el mismo estado previo que usa el
   * CAS: si entre la revisión del llamador y esta lectura el dueño la volvió indefinida, no se reabre.
   * `VENCIDO` exige además que el reloj ya haya pasado (un re-snooze a futuro tampoco se reabre).
   */
  soloSnooze?: 'CUALQUIERA' | 'VENCIDO',
  /** «Me saturé»: cuándo se reabre. Se guarda JUNTO con la pausa, nunca después: si fallaba el segundo paso quedaba sin fecha. */
  hasta: Date | null = null,
): Promise<DeliveryChannelLinkSafe> {
  return deUnaEnUna(linkId, () => pausarOReanudar(venueId, linkId, paused, performedBy, soloSnooze, hasta))
}

const pausasEnFila = new Map<string, Promise<unknown>>()

/**
 * 🔴 UNA orden a la vez por canal: pausar, reanudar y renovar esperan a que el proveedor conteste la anterior. Encimadas, una leía como
 * cierto lo que la otra todavía no confirmaba, y la petición vieja podía llegar al final: tienda cerrada con el panel en activo (Codex r3).
 * Nadie espera de más: cada llamada al proveedor trae su tiempo límite.
 * ponytail: fila en memoria, basta con una sola instancia del servidor; con varias, candado por canal en la base.
 */
async function deUnaEnUna<T>(linkId: string, orden: () => Promise<T>): Promise<T> {
  const mia = (pausasEnFila.get(linkId) ?? Promise.resolve()).then(orden)
  const cola = mia.catch(() => undefined)
  pausasEnFila.set(linkId, cola)
  try {
    return await mia
  } finally {
    if (pausasEnFila.get(linkId) === cola) pausasEnFila.delete(linkId)
  }
}

async function pausarOReanudar(
  venueId: string,
  linkId: string,
  paused: boolean,
  performedBy: string | undefined,
  soloSnooze: 'CUALQUIERA' | 'VENCIDO' | undefined,
  hasta: Date | null,
): Promise<DeliveryChannelLinkSafe> {
  const newStatus = paused ? DeliveryChannelStatus.PAUSED : DeliveryChannelStatus.ACTIVE

  // El estado PREVIO COMPLETO (status + reloj) se lee ANTES de escribir (spec §4.2, H18): es a lo
  // que se revierte si el proveedor dice que no. Pausar sólo desde un canal vivo ([C-4]): pausar un
  // DISABLED —revocado por el proveedor— y luego reanudarlo lo resucitaría. PAUSED→PAUSED sí: es
  // cómo el dueño vuelve indefinida una pausa del POS.
  const previo = await prisma.deliveryChannelLink.findFirst({
    where: { id: linkId, venueId },
    select: { status: true, snoozedUntil: true, provider: true, config: true },
  })
  if (!previo) throw new NotFoundError('Canal de delivery no encontrado')
  const desde: DeliveryChannelStatus[] = paused
    ? [DeliveryChannelStatus.ACTIVE, DeliveryChannelStatus.PAUSED]
    : [DeliveryChannelStatus.PAUSED]
  if (!desde.includes(previo.status)) {
    if (!paused) {
      throw new ValidationError(
        `No se puede reactivar un canal en estado ${previo.status}. Solo un canal en estado PAUSED puede reactivarse.`,
      )
    }
    throw new ConflictError(`No se puede pausar un canal en estado ${previo.status}: sólo un canal activo se pausa.`)
  }
  if (!paused && soloSnooze) {
    const cerrada = cerradaEnElProveedor(previo.config)
    // D4: lo que se cerró desde el proveedor tampoco se reabre desde el POS (Codex r3 #5), con o sin reloj.
    if (cerrada && soloSnooze === 'CUALQUIERA') {
      throw new ValidationError(
        'Esta tienda se cerró desde el portal de la app de reparto. Para volver a recibir pedidos, reábrela desde el dashboard o pídeselo a quien administra el negocio.',
      )
    }
    if (previo.snoozedUntil === null) {
      throw new ValidationError(
        'Este canal lo pausaron desde el dashboard, sin fecha de reactivación. Para volver a recibir pedidos, pídeselo a quien administra el negocio.',
      )
    }
    if (soloSnooze === 'VENCIDO' && previo.snoozedUntil > new Date()) {
      throw new ConflictError('La pausa de este canal se extendió; se reanudará cuando venza.')
    }
    if (cerrada) return dejarCerrada(venueId, linkId, previo)
  }

  // Resolver capacidad ANTES del CAS: sin adaptador nunca se simula una pausa local.
  let canPause = false
  if (hasAdapter(previo.provider)) {
    canPause = typeof adapterFor(previo.provider).setStoreStatus === 'function'
  } else {
    try {
      canPause = typeof getAdapter(previo.provider).setChannelPaused === 'function'
    } catch {
      // Proveedor aún sin integrar: conservar status y reloj tal como estaban.
    }
  }
  if (!canPause) {
    throw new ConflictError(
      paused
        ? `Pausar ${previo.provider} desde Avoqado todavía no está disponible: páusalo en su portal; el canal sigue recibiendo pedidos.`
        : `Reanudar ${previo.provider} desde Avoqado todavía no está disponible: reactívalo en su portal; Avoqado no cambió el canal.`,
    )
  }

  // CAS sobre ese estado exacto. 🔴 Sin `hasta`, `snoozedUntil: null` SIEMPRE, en las dos direcciones. Ésa
  // es la pausa INDEFINIDA (la del dashboard): la decidió una persona a propósito y no se
  // reactiva sola. Si no se limpiara, un snooze del POS que quedó vivo reanudaría la tienda que
  // el dueño acaba de apagar — el peor error posible de esta feature.
  const result = await prisma.deliveryChannelLink.updateMany({
    where: { id: linkId, venueId, status: previo.status, snoozedUntil: previo.snoozedUntil },
    data: { status: newStatus, snoozedUntil: hasta },
  })
  if (result.count === 0) throw new ConflictError('El canal cambió mientras se procesaba la pausa. Recarga e inténtalo de nuevo.')

  // Registro completo (incluye webhookSecret) — lo necesita el adapter, pero NUNCA se
  // devuelve tal cual al caller (se strippea el secret antes de retornar, abajo).
  const fullLink = await prisma.deliveryChannelLink.findUnique({ where: { id: linkId } })

  if (!fullLink) {
    // Defensivo: updateMany confirmó count>=1 pero la fila desapareció antes del re-read
    // (borrado concurrente). No debería ocurrir en la práctica.
    throw new NotFoundError('Canal de delivery no encontrado')
  }

  // 🔴 PAUSAR TIENE QUE LLEGARLE AL PROVEEDOR. Antes esto resolvía el adaptador con el
  // registro VIEJO (`statusDispatcher`), que sólo conoce Deliverect: para Uber lanzaba, el
  // catch se lo tragaba, y el status local IGUAL pasaba a PAUSED.
  //
  // O sea que el dueño apretaba "Pausar" con la cocina ahogada, el dashboard le decía
  // PAUSADO, y Uber le seguía mandando pedidos. Un botón que miente es peor que uno que no
  // existe: con el que no existe, al menos busca otra salida.
  const motivo = paused ? 'Pausado desde el punto de venta' : undefined

  if (hasAdapter(fullLink.provider)) {
    // Proveedor DIRECTO (Uber hoy).
    const adapter = adapterFor(fullLink.provider)
    if (typeof adapter.setStoreStatus === 'function') {
      let r: { ok: boolean; status: number; raw: string }
      try {
        r = await adapter.setStoreStatus(paused, fullLink.externalLocationId, motivo)
      } catch (error) {
        r = { ok: false, status: 0, raw: error instanceof Error ? error.message : String(error) }
      }
      if (!r.ok) {
        // 🔴 Y ESTA es la otra mitad: avisarle a Uber no sirve de nada si igual pintamos
        // PAUSADO cuando él dijo que no. Se revierte el estado local y se lanza, para que el
        // dueño se entere y pueda hacer otra cosa —apagar el menú, hablar a soporte— en vez
        // de creerse protegido mientras le siguen entrando pedidos.
        // Reversión CONDICIONAL al estado del que se partió: sólo si nadie lo movió entretanto —
        // un DISABLED concurrente (revocación del proveedor) no se pisa.
        // Se restaura el estado COMPLETO: un reanudar rechazado conserva su reloj (el job lo
        // reintenta) y una pausa indefinida rechazada no le borra el reloj a la del POS.
        await prisma.deliveryChannelLink.updateMany({
          where: { id: linkId, venueId, status: newStatus, snoozedUntil: hasta },
          data: { status: previo.status, snoozedUntil: previo.snoozedUntil },
        })
        logger.error('🚨 [DeliveryChannel] el proveedor NO aceptó la pausa — estado local revertido', {
          linkId,
          venueId,
          provider: fullLink.provider,
          paused,
          status: r.status,
          cuerpo: r.raw.slice(0, 300),
        })
        throw new ConflictError(
          !paused
            ? // Donde la pausa se renueva (Uber), abrirla en su app no sirve: a los minutos se vuelve a cerrar.
              adapter.pausaConVencimiento
              ? 'No se pudo confirmar la reactivación: el canal sigue pausado. Vuelve a intentarlo.'
              : 'No se pudo reactivar el canal en el proveedor. Reintenta o reactívalo desde su portal.'
            : previo.status === DeliveryChannelStatus.PAUSED
              ? 'El proveedor no confirmó la pausa indefinida: el canal sigue pausado como estaba. Reintenta.'
              : 'No se pudo pausar el canal en el proveedor: sigue recibiendo pedidos. Reintenta o pausa desde su portal.',
        )
      }
    }
  } else {
    // Camino LEGADO (Deliverect): su adaptador tiene otra forma. Se queda best-effort porque
    // así estaba y no hay pedido real que lo ejercite hoy.
    try {
      const adapter = getAdapter(fullLink.provider)
      await adapter.setChannelPaused(fullLink, paused)
    } catch (error) {
      logger.error(`[🛵 DeliveryChannel] Fallo notificando pausa=${paused} al proveedor (link ${linkId}) — no se revierte el status`, {
        error: error instanceof Error ? error.message : 'Unknown error',
      })
    }
  }

  // D4: reabrir desde el panel lo decidió una persona; la nota de «cerrada en el proveedor» ya cumplió. Sólo después de que el
  // proveedor aceptó: si no, se lanzó arriba y la nota se queda.
  // Sólo la nota que había al empezar: un cierre NUEVO que llegó mientras se reabría se queda (Codex r2 de código).
  if (!paused && !soloSnooze && cerradaEnElProveedor(previo.config)) {
    const nota = JSON.stringify(configComoObjeto(previo.config).cerradaEnElProveedor)
    await escribirLlavesDelSistema(linkId, fila =>
      JSON.stringify(fila.config.cerradaEnElProveedor) === nota ? { cerradaEnElProveedor: null } : null,
    )
  }

  void logAction({
    staffId: performedBy,
    venueId,
    action: 'DELIVERY_CHANNEL_PAUSED',
    entity: 'DeliveryChannelLink',
    entityId: linkId,
    data: { paused },
  })

  const { webhookSecret: _webhookSecret, ...safeLink } = fullLink
  return safeLink
}

/**
 * D4: la pausa del POS venció, pero el proveedor avisó que la tienda se cerró de su lado: NO se reabre. Se le quita el reloj con
 * el mismo CAS (queda pausada sin fecha, como la del dashboard) y la bitácora dice por qué. Sin llamarle al proveedor.
 */
async function dejarCerrada(
  venueId: string,
  linkId: string,
  previo: { status: DeliveryChannelStatus; snoozedUntil: Date | null; provider: DeliveryProvider },
): Promise<DeliveryChannelLinkSafe> {
  const { count } = await prisma.deliveryChannelLink.updateMany({
    where: { id: linkId, venueId, status: previo.status, snoozedUntil: previo.snoozedUntil },
    data: { snoozedUntil: null },
  })
  if (count === 0) throw new ConflictError('El canal cambió mientras se procesaba la pausa. Recarga e inténtalo de nuevo.')
  logger.error('🚨 [DeliveryChannel] venció la pausa del POS, pero la tienda se cerró desde el proveedor: queda pausada sin fecha', {
    linkId,
    venueId,
    provider: previo.provider,
  })
  void logAction({
    staffId: null, // nadie la reabrió: lo decidió el sistema por el aviso del proveedor
    venueId,
    action: 'DELIVERY_CHANNEL_SNOOZE_NO_REABIERTO',
    entity: 'DeliveryChannelLink',
    entityId: linkId,
    data: { provider: previo.provider, snoozedUntil: previo.snoozedUntil?.toISOString() ?? null },
  })
  const link = await prisma.deliveryChannelLink.findUnique({ where: { id: linkId } })
  if (!link) throw new NotFoundError('Canal de delivery no encontrado')
  const { webhookSecret: _webhookSecret, ...safeLink } = link
  return safeLink
}

// ════════════════════════════════════════════════════════════════════════════════════
//  "Me saturé" — el freno temporal, desde el POS
// ════════════════════════════════════════════════════════════════════════════════════

/**
 * Cuánto puede frenar el reparto quien está en el piso, en minutos.
 *
 * 🔴 Es un catálogo CERRADO y con tope a propósito. El referente: Toast pone este mismo
 * botón en el POS con duraciones fijas (20 min, 40 min, hasta el día siguiente) en vez de
 * un apagador libre, y lo protege con un permiso aparte —"Throttle Online Orders"— que sí
 * se le puede dar al puesto de cocina sin darle la configuración entera.
 *
 * Dónde divergimos a propósito: Toast incluye "hasta mañana" e "indefinido" desde el POS.
 * Aquí el tope son 2 horas, y **apagar la tienda por el resto del día sigue siendo del
 * dueño, desde el dashboard**. La razón es la falla documentada del patrón: en la
 * comunidad de Square el reclamo recurrente es "pause stuck" — alguien pausa, se le
 * olvida, y el negocio amanece apagado. Quien cocina necesita respirar veinte minutos;
 * cerrar el canal es una decisión de negocio, y esa se toma con la cabeza fría.
 */
export const SNOOZE_MINUTOS_VALIDOS = [20, 40, 60, 120] as const

/**
 * Frena los pedidos de reparto un rato y deja puesto el reloj que los va a reanudar.
 *
 * Reutiliza `pauseChannelLink` a propósito en vez de escribir el status a mano: ahí vive
 * TODO lo que hace que una pausa sea real —avisarle al proveedor, revertir el estado local
 * si el proveedor la rechaza, y lanzar para que el humano se entere—. Una segunda
 * implementación acabaría pausando sólo en nuestra base mientras Uber sigue mandando
 * pedidos, que es exactamente el bug que esa función ya había arreglado una vez.
 */
export async function snoozeChannelLink(
  venueId: string,
  linkId: string,
  minutos: number,
  performedBy?: string,
): Promise<DeliveryChannelLinkSafe> {
  if (!(SNOOZE_MINUTOS_VALIDOS as readonly number[]).includes(minutos)) {
    throw new ValidationError(
      `La pausa desde el punto de venta sólo puede durar ${SNOOZE_MINUTOS_VALIDOS.join(', ')} minutos. ` +
        'Para cerrar el canal por más tiempo, hazlo desde el dashboard.',
    )
  }

  // Si el proveedor rechaza la pausa, esto LANZA y el estado anterior se restaura completo: no
  // queda un canal "con snooze" que en realidad sigue recibiendo pedidos.
  const snoozedUntil = new Date(Date.now() + minutos * 60_000)
  const link = await pauseChannelLink(venueId, linkId, true, performedBy, undefined, snoozedUntil)

  void logAction({
    staffId: performedBy,
    venueId,
    action: 'DELIVERY_CHANNEL_SNOOZED',
    entity: 'DeliveryChannelLink',
    entityId: linkId,
    data: { minutos, snoozedUntil: snoozedUntil.toISOString() },
  })

  return { ...link, snoozedUntil } as DeliveryChannelLinkSafe
}

/**
 * Reanuda ANTES de que venza el reloj, cuando la cocina se puso al día.
 *
 * 🔴 LA ASIMETRÍA ES EL PUNTO: sólo cancela una pausa que TIENE reloj, o sea una que se
 * pidió desde el POS. La pausa indefinida —la del dashboard, `snoozedUntil: null`— no se
 * puede deshacer desde aquí. El permiso del punto de venta es angosto a propósito: poder
 * frenar los pedidos no puede implicar poder reabrir la tienda que el dueño cerró por una
 * avería, por falta de personal, o por lo que sea. Reabrir sigue siendo suyo.
 */
export async function cancelarSnooze(venueId: string, linkId: string, performedBy?: string): Promise<DeliveryChannelLinkSafe> {
  return pauseChannelLink(venueId, linkId, false, performedBy, 'CUALQUIERA')
}

/** Cuántos canales lee cada página del barrido de pausas vencidas. */
const PAGINA_DE_PAUSAS = 100

/**
 * Reactiva los canales cuyo reloj ya venció. Lo llama un job cada minuto.
 *
 * 🔴 Cada canal va AISLADO. Sin eso, un solo venue con el proveedor caído dejaría a todos
 * los demás negocios apagados en su marketplace — un lote que se rinde en el primer error
 * convierte una falla de uno en una falla de todos, y nadie se entera porque desde afuera
 * "la tienda está pausada" se ve igual que "la tienda no reanudó".
 */
export async function reanudarSnoozesVencidos(): Promise<{ reanudados: number; fallidos: number; noReabiertos: number }> {
  const ahora = new Date()
  let reanudados = 0
  let fallidos = 0
  let noReabiertos = 0

  // Por páginas (regla de capacidad): nunca se carga la lista entera, y una página llena de canales que fallan no le quita el
  // turno a los siguientes (Codex r2 de código: con un tope fijo, el 101 no se intentaba nunca).
  for (let despuesDe: string | undefined; ; ) {
    const vencidos = await prisma.deliveryChannelLink.findMany({
      where: {
        status: DeliveryChannelStatus.PAUSED,
        snoozedUntil: { lte: ahora },
        ...(despuesDe ? { id: { gt: despuesDe } } : {}),
      },
      select: { id: true, venueId: true, provider: true },
      orderBy: { id: 'asc' },
      take: PAGINA_DE_PAUSAS,
    })

    for (const canal of vencidos) {
      try {
        const link = await pauseChannelLink(canal.venueId, canal.id, false, undefined, 'VENCIDO')
        if (link.status === DeliveryChannelStatus.PAUSED) {
          noReabiertos++ // D4: se cerró desde el proveedor (ya quedó en el log y en la bitácora)
          continue
        }
        reanudados++
        logger.info('⏰ [DeliveryChannel] se acabó la pausa: canal reactivado', {
          linkId: canal.id,
          venueId: canal.venueId,
          provider: canal.provider,
        })
      } catch (error) {
        fallidos++
        // Se deja el reloj puesto para reintentar en el siguiente tick: borrarlo aquí
        // dejaría el canal pausado PARA SIEMPRE, que es justo lo que esto evita.
        logger.error('🚨 [DeliveryChannel] no se pudo reactivar un canal cuya pausa venció', {
          linkId: canal.id,
          venueId: canal.venueId,
          provider: canal.provider,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (vencidos.length < PAGINA_DE_PAUSAS) break
    despuesDe = vencidos[vencidos.length - 1].id
  }

  return { reanudados, fallidos, noReabiertos }
}

/**
 * Repite la pausa en los proveedores donde se acaba sola (Uber: una hora), mientras aquí siga en pausa. Sin esto, un cierre por
 * festivo volvía a recibir pedidos a la hora con el panel diciendo «Pausado» (hz:8e9e1f77:D2). La llama el job de las pausas.
 *
 * Las pausas del POS ya vencidas no se repiten: ésas las reabre `reanudarSnoozesVencidos`. Si una falla, la siguiente vuelta la
 * repite antes de que se acabe la anterior.
 */
export async function renovarPausas(): Promise<{ renovadas: number; fallidas: number }> {
  const porRenovar = () => ({
    status: DeliveryChannelStatus.PAUSED,
    OR: [{ snoozedUntil: null }, { snoozedUntil: { gt: new Date() } }],
  })
  let renovadas = 0
  let fallidas = 0
  for (let despuesDe: string | undefined; ; ) {
    const pausados = await prisma.deliveryChannelLink.findMany({
      where: { ...porRenovar(), ...(despuesDe ? { id: { gt: despuesDe } } : {}) },
      select: { id: true, provider: true },
      orderBy: { id: 'asc' },
      take: PAGINA_DE_PAUSAS,
    })

    for (const canal of pausados) {
      if (!hasAdapter(canal.provider)) continue
      const adapter = adapterFor(canal.provider)
      if (!adapter.pausaConVencimiento || !adapter.setStoreStatus) continue
      try {
        await deUnaEnUna(canal.id, async () => {
          // Se relee al tocarle su turno: mientras esperaba lo pudieron reanudar, y renovarla volvería a cerrar la tienda.
          const ahora = await prisma.deliveryChannelLink.findFirst({
            where: { id: canal.id, ...porRenovar() },
            select: { externalLocationId: true },
          })
          if (!ahora) return
          const r = await adapter.setStoreStatus!(true, ahora.externalLocationId, 'Pausado desde el punto de venta')
          if (!r.ok) throw new Error(`HTTP ${r.status}`)
          renovadas++
        })
      } catch (error) {
        fallidas++
        logger.error('🚨 [DeliveryChannel] no se pudo renovar la pausa: si sigue fallando, el proveedor abrirá la tienda solo', {
          linkId: canal.id,
          provider: canal.provider,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (pausados.length < PAGINA_DE_PAUSAS) return { renovadas, fallidas }
    despuesDe = pausados[pausados.length - 1].id
  }
}
