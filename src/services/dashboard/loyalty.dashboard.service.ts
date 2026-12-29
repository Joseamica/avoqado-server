/**
 * Loyalty Program Service (HTTP-Agnostic Business Logic)
 *
 * WHY: Reward customers with points for purchases, increase retention, drive repeat business.
 *
 * DESIGN DECISION: Points-based loyalty system with configurable earn/redeem rates per venue.
 * - Customers earn points on every purchase (e.g., 1 point per $1 spent)
 * - Points can be redeemed for discounts (e.g., 100 points = $1 discount)
 * - Points expire after N days WITHOUT ACTIVITY when the venue turns expiration on (D27: `src/services/loyalty/vencimientoDePuntos.ts`)
 * - Staff can manually adjust points (corrections, bonuses, penalties)
 *
 * PATTERN: Thin Controller + Fat Service Architecture
 * - This service contains ALL business logic
 * - Controllers only orchestrate HTTP (extract params, call service, return response)
 * - Services know NOTHING about Express (req, res, next)
 *
 * CRITICAL: All loyalty operations are scoped to venueId for multi-tenant isolation.
 */

import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { candadoDeFichaEnTx, TEXTO_FICHA_JUNTADA } from '@/services/customer/fichaVigente'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { StampRewardType, LoyaltyTransactionType, Prisma, StampEventType } from '@prisma/client'
import logger from '@/config/logger'
import { logAction } from './activity-log.service'
import { grantStamp, type GrantStampResult } from '../wallet/stampLedger.service'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { leerSiEsCuentaDeTarjetas } from '../giftCards/giftCardMarks'
import { ventaTieneReembolso } from '../shared/ligaDeClienteEnVenta'
import { decidirPromoDeLaVentaEnTx, registrarUsoEnTx } from '../loyalty/promotions/promoDeLaVenta'
import { puntosConPromo } from '../loyalty/promotions/evaluarPromo'
import { vencerPuntosDelNegocio } from '../loyalty/vencimientoDePuntos'
import { delNegocio, productosDeCategorias } from '../loyalty/promotions/loyaltyPromotion.service'
import {
  COMBO_MIN_APP_VERSION,
  cajasQueNoAplicanElCombo,
  cajasQueNoAplicanLaTarjeta,
  type CajaQueNoAplica,
} from '../loyalty/cajasDeLaTarjetaDeSellos'
import { leerPartesDeConfig, MAX_PARTES_DEL_PREMIO, type ParteDeConfig } from '../wallet/partesDelPremio'

/**
 * Get or create loyalty configuration for a venue
 * Creates default config if none exists
 */
export async function getOrCreateLoyaltyConfig(venueId: string, db: Pick<Prisma.TransactionClient, 'loyaltyConfig'> = prisma) {
  let config = await db.loyaltyConfig.findUnique({
    where: { venueId },
  })

  // Create default config if none exists
  if (!config) {
    config = await db.loyaltyConfig.create({
      data: {
        venueId,
        pointsPerDollar: 1, // 1 point per $1 spent
        pointsPerVisit: 0, // No bonus per visit
        redemptionRate: 0.01, // 100 points = $1 discount (1 point = $0.01)
        minPointsRedeem: 100, // Minimum 100 points to redeem
        // D27: la expiración nace APAGADA (como Square): los puntos sí vencen, así que prenderla es decisión del dueño, nunca un default.
        pointsExpireDays: null,
        // Tier and activation are separate decisions. Creating/opening the
        // settings page must never silently turn on a money-valued reward.
        active: false,
      },
    })
  }

  return {
    ...config,
    pointsPerDollar: config.pointsPerDollar.toNumber(),
    redemptionRate: config.redemptionRate.toNumber(),
  }
}

/**
 * Get loyalty configuration for a venue
 */
export async function getLoyaltyConfig(venueId: string) {
  const config = await getOrCreateLoyaltyConfig(venueId)
  // H11 (Codex código r1): los nombres de lo elegido en la MISMA respuesta (campos nuevos y opcionales). Antes la pantalla pedía
  // `GET /products/:id` uno por uno, hasta 201 al abrir. Un id que ya no existe no se pierde de la lista: sale «Ya no existe».
  const earnProductIds = config.stampEarnProductIds ?? []
  const earnCategoryIds = config.stampEarnCategoryIds ?? []
  // Fase 2 (hz:ca384958:D3): las partes del combo, con su ficha (nombre y si está archivado) en la misma lectura por lote.
  const comboGuardado = leerPartesDeConfig(config.stampRewardParts)
  const [{ productos, categorias }, stampRulesOutdatedDevices, paqueteActivo] = await Promise.all([
    nombresDelPrograma(
      venueId,
      [
        ...earnProductIds,
        ...(config.stampRewardProductId ? [config.stampRewardProductId] : []),
        ...(comboGuardado ?? []).flatMap(p => (p.tipo === 'PRODUCTO' ? [p.productId] : [])),
      ],
      [
        ...earnCategoryIds,
        ...(config.stampRewardCategoryId ? [config.stampRewardCategoryId] : []),
        ...(comboGuardado ?? []).flatMap(p => (p.tipo === 'CATEGORIA' ? [p.categoryId] : [])),
      ],
    ),
    cajasViejasOSinSaber(venueId),
    // Fase 3 (hz:ca384958:D4): el panel dice bajo «¿Qué da sello?» que las clases con paquete suman al llegar, si vende paquetes.
    prisma.creditPack.findFirst({ where: { venueId, active: true }, select: { id: true } }),
  ])
  const ficha = (nombres: Map<string, NombreDelPrograma>, id: string) => ({
    id,
    ...(nombres.get(id) ?? { name: 'Ya no existe', archived: true }),
  })
  return {
    ...config,
    stampEarnProducts: earnProductIds.map(id => ficha(productos, id)),
    stampEarnCategories: earnCategoryIds.map(id => ficha(categorias, id)),
    stampRewardProduct: config.stampRewardProductId ? ficha(productos, config.stampRewardProductId) : null,
    stampRewardCategory: config.stampRewardCategoryId ? ficha(categorias, config.stampRewardCategoryId) : null,
    // El combo con sus nombres (campos nuevos y opcionales dentro de cada parte); `null` = sin combo.
    stampRewardParts: comboGuardado
      ? comboGuardado.map(p =>
          p.tipo === 'PRODUCTO'
            ? { ...p, ...(productos.get(p.productId) ?? { name: 'Ya no existe', archived: true }) }
            : { ...p, ...(categorias.get(p.categoryId) ?? { name: 'Ya no existe', archived: true }) },
        )
      : null,
    // D1b (hz:ca384958:D2): las cajas que todavía regalan lo más caro; el DASHBOARD las lista junto al selector. null = no se supo.
    stampRulesOutdatedDevices,
    sellsCreditPacks: Boolean(paqueteActivo),
  }
}

/** La lista es un aviso: si su lectura falla, la configuración igual se abre y el panel dice el aviso general (sin lista). */
async function cajasViejasOSinSaber(venueId: string): Promise<CajaQueNoAplica[] | null> {
  try {
    return await cajasQueNoAplicanLaTarjeta(venueId)
  } catch (error) {
    logger.warn('[loyalty] no se pudo leer qué cajas aplican la tarjeta de sellos', { venueId, error })
    return null
  }
}

/** El nombre de un producto o una categoría del programa, y si está archivado (`deletedAt`, la misma marca que H1). */
export interface NombreDelPrograma {
  name: string
  archived: boolean
}

/**
 * Los nombres de unos productos y categorías DE ESTE NEGOCIO (un id de otro no se resuelve), en DOS lecturas por lote (una por tabla) con
 * tope igual al número de ids: nunca una por id. Sin ids, no consulta. La usan el GET de la configuración y el MCP (`loyalty_status`,
 * `configure_loyalty`). Un id que no está en el mapa ya no existe; cada quien lo dice a su manera.
 */
export async function nombresDelPrograma(
  venueId: string,
  productIds: string[],
  categoryIds: string[],
): Promise<{ productos: Map<string, NombreDelPrograma>; categorias: Map<string, NombreDelPrograma> }> {
  const idsDeProductos = [...new Set(productIds)]
  const idsDeCategorias = [...new Set(categoryIds)]
  const [productos, categorias] = await Promise.all([
    idsDeProductos.length
      ? prisma.product.findMany({
          where: { venueId, id: { in: idsDeProductos } },
          select: { id: true, name: true, deletedAt: true },
          take: idsDeProductos.length,
        })
      : [],
    idsDeCategorias.length
      ? prisma.menuCategory.findMany({
          where: { venueId, id: { in: idsDeCategorias } },
          select: { id: true, name: true, deletedAt: true },
          take: idsDeCategorias.length,
        })
      : [],
  ])
  const aMapa = (filas: Array<{ id: string; name: string; deletedAt: Date | null }>) =>
    new Map(filas.map(f => [f.id, { name: f.name, archived: f.deletedAt != null }]))
  return { productos: aMapa(productos), categorias: aMapa(categorias) }
}

/** Lo que se puede cambiar de la configuración de lealtad. Todo es opcional: sólo se guarda lo que llega. */
export interface LoyaltyConfigUpdate {
  pointsPerDollar?: number
  pointsPerVisit?: number
  redemptionRate?: number
  minPointsRedeem?: number
  pointsExpireDays?: number | null
  active?: boolean
  // --- Programa de sellos (la tarjeta de la cartera) ---
  stampsEnabled?: boolean
  /** Sin el plan, ya no se aceptan los premios ganados (`loGanado.service.ts`). No llega por la configuración del programa. */
  earnedRewardsOff?: boolean
  stampsRequired?: number
  maxStampsPerDay?: number
  stampRewardType?: StampRewardType
  stampRewardValue?: number | null
  stampRewardProductId?: string | null
  /** Fase 1: el premio puede ser UNA categoría (se regala una pieza de ella) en vez de un producto; nunca los dos. */
  stampRewardCategoryId?: string | null
  /**
   * Fase 2 (hz:ca384958:D3): el premio combo, de 2 a 5 partes (`null` = quitarlo). Excluyente con producto y categoría. Una edición que
   * pone un producto o una categoría de premio (o cambia el tipo a monto o porcentaje) sin mandar esto QUITA el combo.
   */
  stampRewardParts?: ParteDeConfig[] | null
  stampRewardLabel?: string
  /** Fase 1: qué da sello. Las dos listas vacías = toda venta con cliente suma, como siempre. */
  stampEarnProductIds?: string[]
  stampEarnCategoryIds?: string[]
}

/** Lo que de la configuración de HOY hace falta para juzgar cómo queda el programa de sellos. */
export interface ConfigDeSellosActual {
  stampsEnabled: boolean
  stampRewardType: StampRewardType
  stampRewardValue: Prisma.Decimal | number | null
  stampRewardProductId: string | null
  stampRewardCategoryId: string | null
  /** El combo guardado (JSON); ausente = sin combo. */
  stampRewardParts?: unknown
  /** Lo que HOY da sello: sólo lo agregado respecto a esto se valida (R1). Sin ellas, todo lo que llega cuenta como agregado. */
  stampEarnProductIds?: string[] | null
  stampEarnCategoryIds?: string[] | null
}

/** Tarjeta de sellos, fase 1: cuántos productos y cuántas categorías puede nombrar «qué da sello» (la foto de categorías tiene su tope aparte). */
export const MAX_IDS_QUE_DAN_SELLO = 200

/**
 * Las reglas del programa de sellos, en un solo lugar: por aquí entran el panel (`updateLoyaltyConfig`) y la vista previa del MCP, y
 * deben contestar igual. Sólo valida (lee, nunca escribe). `leerConfigActual` se llama DESPUÉS de las revisiones que no la necesitan:
 * así un valor imposible no deja crear una configuración por defecto, y la vista previa del MCP pasa su lectura sin crear nada.
 * Devuelve la configuración leída y las listas sin repetidos (`delNegocio` compara la cuenta de ids contra la de filas).
 * `db`: el guardado pasa su transacción y lee la configuración BAJO el candado (R2), así que lo que valida es lo que va a escribir.
 */
export async function validarProgramaDeSellos<C extends ConfigDeSellosActual>(
  venueId: string,
  data: LoyaltyConfigUpdate,
  leerConfigActual: () => Promise<C>,
  db: Prisma.TransactionClient = prisma,
): Promise<{
  configActual: C
  productosQueDanSello?: string[]
  categoriasQueDanSello?: string[]
  /** Lo que queda del combo si la edición lo toca: las partes, o `null` si lo quita. `undefined` = no se toca. */
  stampRewardParts?: ParteDeConfig[] | null
}> {
  // Estos campos deciden CUÁNTO SE REGALA, así que se validan aquí y no sólo en la
  // pantalla: el MCP y cualquier cliente futuro entran por este mismo camino.
  const MIN_SELLOS = 2
  const MAX_SELLOS = 50

  if (data.stampsRequired !== undefined) {
    if (!Number.isInteger(data.stampsRequired) || data.stampsRequired < MIN_SELLOS) {
      // Una cartilla de 1 sello regala en CADA compra; de 0 rompe el cálculo del avance.
      throw new BadRequestError(`La cartilla necesita al menos ${MIN_SELLOS} sellos`)
    }
    if (data.stampsRequired > MAX_SELLOS) {
      throw new BadRequestError(`La cartilla no puede pedir más de ${MAX_SELLOS} sellos`)
    }
  }
  if (data.maxStampsPerDay !== undefined && (!Number.isInteger(data.maxStampsPerDay) || data.maxStampsPerDay < 0)) {
    throw new BadRequestError('El tope de sellos por día no puede ser negativo (0 = sin límite)')
  }

  // Sin repetidos y con tope: el panel ya lo acota en su esquema, pero el MCP y los scripts no pasan por él.
  const productosQueDanSello = data.stampEarnProductIds !== undefined ? [...new Set(data.stampEarnProductIds)] : undefined
  const categoriasQueDanSello = data.stampEarnCategoryIds !== undefined ? [...new Set(data.stampEarnCategoryIds)] : undefined
  if (productosQueDanSello && productosQueDanSello.length > MAX_IDS_QUE_DAN_SELLO) {
    throw new BadRequestError(`Pueden dar sello hasta ${MAX_IDS_QUE_DAN_SELLO} productos`)
  }
  if (categoriasQueDanSello && categoriasQueDanSello.length > MAX_IDS_QUE_DAN_SELLO) {
    throw new BadRequestError(`Pueden dar sello hasta ${MAX_IDS_QUE_DAN_SELLO} categorías`)
  }

  // Fase 2 (hz:ca384958:D3): el combo que llega, de 2 a 5 partes bien formadas (todo o nada).
  const comboQueLlega =
    data.stampRewardParts === undefined || data.stampRewardParts === null ? null : leerPartesDeConfig(data.stampRewardParts)
  if (data.stampRewardParts && !comboQueLlega) {
    throw new BadRequestError(`Un combo lleva de 2 a ${MAX_PARTES_DEL_PREMIO} partes`)
  }
  if (comboQueLlega && (data.stampRewardProductId || data.stampRewardCategoryId)) {
    throw new BadRequestError('Elige un producto, una categoría o un combo, no varios')
  }

  // Ensure config exists
  const configActual = await leerConfigActual()

  // El premio sólo se exige completo cuando el programa QUEDA ENCENDIDO. Apagar nunca
  // se bloquea: si no, una configuración a medias dejaría al negocio atrapado sin poder
  // desactivar lo que ya está prendido.
  const quedaEncendido = data.stampsEnabled ?? configActual.stampsEnabled
  const tipoFinal = data.stampRewardType ?? configActual.stampRewardType
  if (quedaEncendido) {
    const crudo = data.stampRewardValue !== undefined ? data.stampRewardValue : configActual.stampRewardValue
    const valor = crudo === null || crudo === undefined ? null : Number(crudo)

    if (tipoFinal === StampRewardType.PERCENTAGE) {
      if (valor === null || !(valor > 0)) {
        throw new BadRequestError('Un premio de porcentaje necesita un porcentaje mayor a 0')
      }
      if (valor > 100) {
        throw new BadRequestError('El porcentaje del premio no puede pasar de 100')
      }
    }
    if (tipoFinal === StampRewardType.FIXED_AMOUNT && (valor === null || !(valor > 0))) {
      throw new BadRequestError('Un premio de monto fijo necesita un monto mayor a 0')
    }
  }

  // Reemplazar el premio quita el combo (r11 #6): pasa también por la vista previa del MCP, que no conoce el combo («cambia el premio a un
  // café gratis» sigue funcionando). Una edición que no toca el premio lo conserva.
  const reemplazaElPremio =
    !!data.stampRewardProductId ||
    !!data.stampRewardCategoryId ||
    (data.stampRewardType !== undefined && data.stampRewardType !== StampRewardType.FREE_PRODUCT)
  if (comboQueLlega && tipoFinal !== StampRewardType.FREE_PRODUCT) {
    throw new BadRequestError('Un combo sólo va con «Un producto gratis»')
  }
  const comboGuardado = leerPartesDeConfig(configActual.stampRewardParts)
  const stampRewardParts: ParteDeConfig[] | null | undefined = comboQueLlega
    ? comboQueLlega
    : data.stampRewardParts === null
      ? null
      : reemplazaElPremio && comboGuardado
        ? null
        : undefined

  // Ronda 2 de Codex r1: las guardas del premio (de este negocio, archivado, por peso, categoría borrada) son para lo que se ELIGE ahora.
  // El panel reenvía el id guardado en cada guardado: si se archivó después, reenviarlo SIN CAMBIOS no puede impedir guardar ni apagar
  // (lo ya guardado lo congela el premio al nacer). Elegir uno distinto sí pasa por todas.
  const productoDelPremioNuevo =
    data.stampRewardProductId && data.stampRewardProductId !== configActual.stampRewardProductId ? data.stampRewardProductId : null
  const categoriaDelPremioNueva =
    data.stampRewardCategoryId && data.stampRewardCategoryId !== configActual.stampRewardCategoryId ? data.stampRewardCategoryId : null

  // Aislamiento: el producto del premio tiene que ser de ESTE negocio. Sin esto, un id
  // de otro venue se guardaría sin ruido y el premio apuntaría fuera del catálogo.
  if (productoDelPremioNuevo) {
    const producto = await db.product.findFirst({
      where: { id: productoDelPremioNuevo, venueId },
      select: { id: true, active: true, deletedAt: true, soldByWeight: true },
    })
    if (!producto) {
      throw new BadRequestError('El producto del premio no pertenece a este negocio')
    }
    // Ronda 3 · R4: pausado (`active=false`) tampoco sale en el catálogo de la caja. Sólo al elegirlo NUEVO, como lo archivado.
    if (producto.active === false) throw new BadRequestError('Ese producto ya no se vende: elige otro')
    // Codex código r1 · H1: lo que nunca podría ser la pieza del canje no se acepta como premio (archivado = `deletedAt`; por peso,
    // el canje no regala líneas por peso). Sólo lo que se elige ahora: lo ya guardado lo congela el premio al nacer, aunque se archive.
    if (producto.deletedAt) throw new BadRequestError('Ese producto ya no se vende: elige otro')
    if (producto.soldByWeight) throw new BadRequestError('Ese producto se vende por peso y no se puede regalar: elige otro')
  }

  // ── Qué da sello y qué se regala (tarjeta de sellos, fase 1) ──────────────
  // El premio de «Un producto gratis» es UN producto o UNA categoría. Se mira cómo QUEDA el premio, no sólo lo que llega: si el negocio
  // ya tenía producto y ahora sólo se manda la categoría, también serían los dos (que lo limpie quien lo cambia, no el servidor a ciegas).
  const productoFinal = data.stampRewardProductId !== undefined ? data.stampRewardProductId : configActual.stampRewardProductId
  const categoriaFinal = data.stampRewardCategoryId !== undefined ? data.stampRewardCategoryId : configActual.stampRewardCategoryId
  if ((data.stampRewardProductId !== undefined || data.stampRewardCategoryId !== undefined) && productoFinal && categoriaFinal) {
    throw new BadRequestError('Elige un producto o una categoría, no los dos: cámbialo en Clientes › Tarjeta digital')
  }
  // «Un producto gratis» con los sellos prendidos exige elegir qué se regala, pero SÓLO cuando quien guarda conoce el premio nuevo: es decir,
  // cuando el cuerpo trae la llave del producto o la de la categoría (con cualquier valor, null incluido). El panel y el MCP de antes no
  // conocen ninguna de las dos: mandan `stampsEnabled` + `stampRewardType: FREE_PRODUCT` + etiqueta, y exigirles lo nuevo les quitaría la
  // única forma de guardar el programa. Sin ninguna de las dos llaves todo sigue como siempre («lo más caro»).
  const mandaElPremioNuevo = data.stampRewardProductId !== undefined || data.stampRewardCategoryId !== undefined
  const comboFinal = stampRewardParts !== undefined ? stampRewardParts : comboGuardado
  if (
    quedaEncendido &&
    mandaElPremioNuevo &&
    tipoFinal === StampRewardType.FREE_PRODUCT &&
    !productoFinal &&
    !categoriaFinal &&
    !comboFinal
  ) {
    throw new BadRequestError('Elige qué se regala', 'STAMP_REWARD_CHOICE_REQUIRED')
  }

  // Aislamiento: cada id debe ser de ESTE negocio y ninguna categoría puede estar borrada. Sin repetidos, porque `delNegocio` compara
  // la cuenta de ids contra la de filas y un id repetido lo haría fallar sin razón.
  // Ronda 3 · R1 (Codex código r2): sólo lo AGREGADO respecto a lo guardado. El panel reenvía las listas en cada guardado: una categoría
  // borrada (o un producto sin fila) DESPUÉS de guardarla no puede impedir guardar ni apagar. Agregar una borrada nueva sigue en 400.
  const productosGuardados = new Set(configActual.stampEarnProductIds ?? [])
  const categoriasGuardadas = new Set(configActual.stampEarnCategoryIds ?? [])
  const productosAgregados = (productosQueDanSello ?? []).filter(id => !productosGuardados.has(id))
  const categoriasAComprobar = [
    ...new Set([
      ...(categoriasQueDanSello ?? []).filter(id => !categoriasGuardadas.has(id)),
      ...(categoriaDelPremioNueva ? [categoriaDelPremioNueva] : []),
    ]),
  ]
  if (productosAgregados.length || categoriasAComprobar.length) {
    await delNegocio(db, venueId, productosAgregados, categoriasAComprobar)
    if (
      categoriaDelPremioNueva &&
      (await db.menuCategory.count({ where: { venueId, id: categoriaDelPremioNueva, deletedAt: { not: null } } })) > 0
    ) {
      throw new BadRequestError('Esa categoría ya no existe: elige otra')
    }
    if (
      categoriasAComprobar.length &&
      (await db.menuCategory.count({ where: { venueId, id: { in: categoriasAComprobar }, deletedAt: { not: null } } })) > 0
    ) {
      throw new BadRequestError('Una de las categorías elegidas ya fue borrada')
    }
  }

  // Las partes del combo pasan por las mismas guardas, sólo las NUEVAS respecto a lo guardado: reenviar un combo con un producto
  // archivado después no impide guardar ni apagar (lo ya guardado lo congela el premio al nacer).
  if (comboQueLlega) {
    // Codex r3 #2: se cuenta como multiconjunto: una parte está «ya guardada» sólo hasta las veces que estaba; cada repetición de más es
    // NUEVA y pasa por las guardas (categoría pausada, producto archivado).
    const clave = (p: ParteDeConfig) => (p.tipo === 'PRODUCTO' ? `P:${p.productId}` : `C:${p.categoryId}`)
    const quedan = new Map<string, number>()
    for (const p of comboGuardado ?? []) quedan.set(clave(p), (quedan.get(clave(p)) ?? 0) + 1)
    const nuevas = comboQueLlega.filter(p => {
      const n = quedan.get(clave(p)) ?? 0
      if (n > 0) quedan.set(clave(p), n - 1)
      return n === 0
    })
    const productosNuevos = [...new Set(nuevas.flatMap(p => (p.tipo === 'PRODUCTO' ? [p.productId] : [])))]
    const categoriasNuevas = [...new Set(nuevas.flatMap(p => (p.tipo === 'CATEGORIA' ? [p.categoryId] : [])))]
    if (productosNuevos.length) {
      const filas = await db.product.findMany({
        where: { venueId, id: { in: productosNuevos } },
        select: { id: true, active: true, deletedAt: true, soldByWeight: true },
        take: productosNuevos.length,
      })
      if (filas.length !== productosNuevos.length) throw new BadRequestError('El producto del premio no pertenece a este negocio')
      for (const producto of filas) {
        if (producto.active === false || producto.deletedAt) throw new BadRequestError('Ese producto ya no se vende: elige otro')
        if (producto.soldByWeight) throw new BadRequestError('Ese producto se vende por peso y no se puede regalar: elige otro')
      }
    }
    if (categoriasNuevas.length) {
      await delNegocio(db, venueId, [], categoriasNuevas)
      if ((await db.menuCategory.count({ where: { venueId, id: { in: categoriasNuevas }, deletedAt: { not: null } } })) > 0) {
        throw new BadRequestError('Esa categoría ya no existe: elige otra')
      }
      // Codex r2 #2 (S1): una categoría pausada tampoco entra como parte NUEVA; las ya guardadas no se vuelven a juzgar.
      if ((await db.menuCategory.count({ where: { venueId, id: { in: categoriasNuevas }, active: false } })) > 0) {
        throw new BadRequestError('Esa categoría está pausada: elige otra')
      }
    }
  }

  return { configActual, productosQueDanSello, categoriasQueDanSello, stampRewardParts }
}

type FilaBloqueada = ConfigDeSellosActual & { active: boolean; pointsExpireDays: number | null }

/**
 * Ronda 3 · R2: la configuración bajo el candado. La crea si falta (con la transacción, después de las revisiones que no la necesitan) y
 * la vuelve a leer con `FOR UPDATE`: es lo que el guardado valida y sobre lo que escribe.
 */
async function leerConfigBloqueada(tx: Prisma.TransactionClient, venueId: string): Promise<FilaBloqueada> {
  const creada = await getOrCreateLoyaltyConfig(venueId, tx)
  const filas = await tx.$queryRaw<FilaBloqueada[]>`
    SELECT active, "pointsExpireDays", "stampsEnabled", "stampRewardType", "stampRewardValue", "stampRewardProductId",
      "stampRewardCategoryId", "stampRewardParts", "stampEarnProductIds", "stampEarnCategoryIds"
    FROM "LoyaltyConfig" WHERE "venueId" = ${venueId} FOR UPDATE`
  return filas?.[0] ?? creada
}

/**
 * Fase 2 (hz:ca384958:D3), candado de encendido. Con alguna mínima de ANDROID o WINDOWS todavía en `null` (hasta que se publique la
 * versión con el combo) el combo no existe, haya o no cajas. Después, si alguna caja activa del negocio no lo aplica (también una iOS,
 * que no tiene mínima), se rechaza con la lista de cajas y la versión que necesitan.
 */
async function exigirCajasAlDiaParaElCombo(venueId: string, db: Prisma.TransactionClient = prisma): Promise<void> {
  if (COMBO_MIN_APP_VERSION.POS_ANDROID === null || COMBO_MIN_APP_VERSION.POS_DESKTOP === null) {
    throw new BadRequestError('Los combos todavía no están disponibles', 'STAMP_COMBO_NOT_AVAILABLE')
  }
  const { cajas, total } = await cajasQueNoAplicanElCombo(venueId, new Date(), db)
  if (total === 0) return
  const nombres = cajas.map(c => c.name).join(', ')
  const faltan = total > cajas.length ? ` y ${total - cajas.length} más` : ''
  throw new BadRequestError(`Actualiza estas cajas antes de guardar un combo: ${nombres}${faltan}`, 'STAMP_COMBO_OUTDATED_TERMINALS', {
    cajas,
    minVersion: { ...COMBO_MIN_APP_VERSION },
    total,
  })
}

/** Los números de la configuración, para guardarla y para la vista previa del asistente. El tope es lo que cabe en la columna (`Decimal(5, 2)`). */
export function exigirNumerosDelPrograma(data: LoyaltyConfigUpdate): void {
  if (data.pointsPerDollar !== undefined && data.pointsPerDollar < 0) {
    throw new BadRequestError('Los puntos por peso no pueden ser negativos')
  }
  if (data.pointsPerDollar !== undefined && data.pointsPerDollar >= 1000) {
    throw new BadRequestError('Los puntos por peso no pueden pasar de 999.99')
  }
  if (data.pointsPerVisit !== undefined && data.pointsPerVisit < 0) {
    throw new BadRequestError('Los puntos por visita no pueden ser negativos')
  }
  if (data.redemptionRate !== undefined && data.redemptionRate < 0) {
    throw new BadRequestError('El valor de canje no puede ser negativo')
  }
  if (data.minPointsRedeem !== undefined && data.minPointsRedeem < 0) {
    throw new BadRequestError('El mínimo de puntos para canjear no puede ser negativo')
  }
  if (data.pointsExpireDays !== undefined && data.pointsExpireDays !== null && data.pointsExpireDays < 0) {
    throw new BadRequestError('Los días para que venzan los puntos no pueden ser negativos')
  }
}

/**
 * Update loyalty configuration for a venue
 */
export async function updateLoyaltyConfig(
  venueId: string,
  datos: LoyaltyConfigUpdate,
  /** Quién guarda: va al registro de actividad. Opcional porque los scripts todavía no lo pasan. */
  staffId?: string,
) {
  // «» no es un id: sin producto o sin categoría se guarda `null`, nunca una llave vacía que ningún producto tiene.
  const data: LoyaltyConfigUpdate = {
    ...datos,
    ...(datos.stampRewardProductId === '' ? { stampRewardProductId: null } : {}),
    ...(datos.stampRewardCategoryId === '' ? { stampRewardCategoryId: null } : {}),
  }

  exigirNumerosDelPrograma(data)

  // ── Programa de sellos ───────────────────────────────────────────────────
  // Ronda 3 · R2 (Codex código r2): TODO se valida con la fila leída BAJO el candado (`FOR UPDATE`) y con el mismo validador que la vista
  // previa del MCP: «¿cambió el id?», la exclusión, el premio completo y los ids nuevos. Validado con la fila de antes del candado, un
  // guardado que reenviaba el premio viejo archivado lo restauraba sobre el que otro acababa de poner, o prendía los sellos sin pieza.
  // D27: el reloj del vencimiento (`pointsExpireSince`) arranca HOY cuando el vencimiento queda prendido y antes no lo estaba (prender la
  // expiración o reactivar el programa) o cuando se acortan los días: nadie pierde puntos de golpe por un cambio de configuración. Se decide
  // con la fila tomada (Codex r1 #3): dos guardados cruzados no se saltan el arranque leyendo un estado viejo.
  const {
    guardada: config,
    partesAntes,
    partesDespues,
  } = await withDeadlockRetry(
    async tx => {
      const {
        configActual: antes,
        productosQueDanSello,
        categoriasQueDanSello,
        stampRewardParts,
      } = await validarProgramaDeSellos(venueId, data, () => leerConfigBloqueada(tx, venueId), tx)

      // Fase 2 · candado de encendido: un combo nuevo, cambiado o que vuelve a quedar encendido sólo se guarda cuando TODAS las cajas
      // activas lo aplican (antes del encendido, ninguna: todo combo se rechaza). Se juzga el estado FINAL, bajo el candado de la fila.
      const partesAntes = leerPartesDeConfig(antes.stampRewardParts)
      const partesFinal = stampRewardParts === undefined ? partesAntes : stampRewardParts
      if (partesFinal) {
        const cambian = JSON.stringify(partesFinal) !== JSON.stringify(partesAntes)
        const seEnciende = !antes.stampsEnabled && (data.stampsEnabled ?? antes.stampsEnabled)
        if (cambian || seEnciende) await exigirCajasAlDiaParaElCombo(venueId, tx)
      }

      // La foto de los productos que HOY están en esas categorías: una venta sin red de un producto que cambió de categoría antes de
      // sincronizar sigue calificando (la misma idea y el mismo tope de 5,000 que las promociones de lealtad).
      const fotoDeCategorias =
        categoriasQueDanSello !== undefined ? await productosDeCategorias(tx, venueId, categoriasQueDanSello) : undefined
      // El combo se escribe aparte (JSON): `null` en el cuerpo es «quitarlo» y se guarda como NULL de SQL (`DbNull`, la única forma de «sin combo»).
      const { stampRewardParts: _comboDelCuerpo, ...datosSinCombo } = data
      const aGuardar = {
        ...datosSinCombo,
        ...(stampRewardParts !== undefined ? { stampRewardParts: stampRewardParts ?? Prisma.DbNull } : {}),
        // Excluyente: un combo nuevo limpia el producto o la categoría sueltos que hubiera guardados.
        ...(stampRewardParts && antes.stampRewardProductId && data.stampRewardProductId === undefined
          ? { stampRewardProductId: null }
          : {}),
        ...(stampRewardParts && antes.stampRewardCategoryId && data.stampRewardCategoryId === undefined
          ? { stampRewardCategoryId: null }
          : {}),
        ...(productosQueDanSello !== undefined ? { stampEarnProductIds: productosQueDanSello } : {}),
        ...(categoriasQueDanSello !== undefined
          ? { stampEarnCategoryIds: categoriasQueDanSello, stampEarnCategoryProductIds: fotoDeCategorias ?? [] }
          : {}),
      }

      const venciaAntes = antes.active && (antes.pointsExpireDays ?? 0) > 0
      const dias = data.pointsExpireDays !== undefined ? data.pointsExpireDays : antes.pointsExpireDays
      const venceDespues = (data.active ?? antes.active) && (dias ?? 0) > 0
      const arrancaElReloj = venceDespues && (!venciaAntes || (dias ?? 0) < (antes.pointsExpireDays ?? 0))
      const guardada = await tx.loyaltyConfig.update({
        where: { venueId },
        data: arrancaElReloj ? { ...aGuardar, pointsExpireSince: new Date() } : aGuardar,
      })
      return { guardada, partesAntes, partesDespues: partesFinal }
    },
    { etiqueta: 'updateLoyaltyConfig', timeout: 15_000, maxWait: 5_000 },
  )

  logAction({
    venueId,
    action: 'LOYALTY_CONFIG_UPDATED',
    entity: 'LoyaltyConfig',
    entityId: venueId,
    staffId,
    data: {
      active: config.active,
      // Prender los sellos o cambiar el premio es lo que un dueño audita después
      // ("¿quién puso 3 sellos en vez de 10?"), así que va al registro.
      ...(data.stampsEnabled !== undefined ? { stampsEnabled: config.stampsEnabled } : {}),
      ...(data.earnedRewardsOff !== undefined ? { earnedRewardsOff: config.earnedRewardsOff } : {}),
      ...(data.stampsRequired !== undefined ? { stampsRequired: config.stampsRequired } : {}),
      ...(data.stampRewardType !== undefined ? { stampRewardType: config.stampRewardType } : {}),
      ...(data.stampRewardValue !== undefined ? { stampRewardValue: Number(config.stampRewardValue ?? 0) } : {}),
      ...(data.stampRewardLabel !== undefined ? { stampRewardLabel: config.stampRewardLabel } : {}),
      ...(data.maxStampsPerDay !== undefined ? { maxStampsPerDay: config.maxStampsPerDay } : {}),
      // Qué da sello y qué se regala (fase 1): lo que un dueño audita después («¿quién quitó el pan de los sellos?»).
      ...(data.stampRewardProductId !== undefined ? { stampRewardProductId: config.stampRewardProductId } : {}),
      ...(data.stampRewardCategoryId !== undefined ? { stampRewardCategoryId: config.stampRewardCategoryId } : {}),
      // Fase 2: el combo antes y después (también cuando otra edición lo quitó sin nombrarlo).
      ...(JSON.stringify(partesAntes) !== JSON.stringify(partesDespues) || data.stampRewardParts !== undefined
        ? { stampRewardParts: { antes: partesAntes, despues: partesDespues } }
        : {}),
      ...(data.stampEarnProductIds !== undefined ? { stampEarnProductIds: config.stampEarnProductIds } : {}),
      ...(data.stampEarnCategoryIds !== undefined ? { stampEarnCategoryIds: config.stampEarnCategoryIds } : {}),
      ...(data.pointsExpireDays !== undefined ? { pointsExpireDays: config.pointsExpireDays } : {}),
      ...(config.pointsExpireSince ? { pointsExpireSince: config.pointsExpireSince.toISOString() } : {}),
    },
  })

  return {
    ...config,
    pointsPerDollar: config.pointsPerDollar.toNumber(),
    redemptionRate: config.redemptionRate.toNumber(),
  }
}

/**
 * Lo que da una venta de `amount` pesos: el gasto (`amount * pointsPerDollar`) y el bono por visita, una vez por venta. Una venta en
 * $0 no da bono. Es también la vista previa del panel: lo que promete y lo que se acredita salen de aquí. La promo de lealtad va
 * encima, al acreditar (depende de la decisión bajo el candado de la clienta); la vista previa no la incluye.
 */
async function calcularPuntosDeLaVenta(venueId: string, amount: number): Promise<{ total: number; bono: number; pointsPerDollar: number }> {
  const config = await getOrCreateLoyaltyConfig(venueId)
  if (!config.active || amount <= 0) return { total: 0, bono: 0, pointsPerDollar: config.pointsPerDollar }
  const bono = Number(config.pointsPerVisit) || 0
  // En Decimal y el floor al final, como el bono de la promo (`puntosConPromo`): en número, 0.29 × 100 = 28.999… → 28.
  const porGasto = new Prisma.Decimal(amount).times(config.pointsPerDollar).floor().toNumber()
  return { total: porGasto + bono, bono, pointsPerDollar: config.pointsPerDollar }
}

/**
 * Calculate how many points a customer earns for a purchase amount
 */
export async function calculatePointsForAmount(venueId: string, amount: number): Promise<number> {
  return (await calcularPuntosDeLaVenta(venueId, amount)).total
}

/**
 * Calculate discount value from points
 */
export async function calculateDiscountFromPoints(venueId: string, points: number, orderTotal: number): Promise<number> {
  const config = await getOrCreateLoyaltyConfig(venueId)

  if (!config.active || points < config.minPointsRedeem) {
    return 0
  }

  // Calculate discount: points * redemptionRate
  const discount = points * config.redemptionRate

  // Cap discount at order total (can't be more than the order)
  const finalDiscount = Math.min(discount, orderTotal)

  // Round to 2 decimals
  return Math.round(finalDiscount * 100) / 100
}

/**
 * Get customer's current loyalty points balance
 */
export async function getCustomerPointsBalance(venueId: string, customerId: string): Promise<number> {
  const customer = await prisma.customer.findFirst({
    where: {
      id: customerId,
      venueId,
    },
    select: {
      loyaltyPoints: true,
    },
  })

  if (!customer) {
    throw new NotFoundError('Cliente no encontrado')
  }

  return customer.loyaltyPoints
}

/**
 * Check if customer can redeem points
 */
export async function canRedeemPoints(venueId: string, customerId: string, points: number): Promise<boolean> {
  const config = await getOrCreateLoyaltyConfig(venueId)
  const currentBalance = await getCustomerPointsBalance(venueId, customerId)

  return config.active && points >= config.minPointsRedeem && currentBalance >= points
}

/**
 * 🔴 Cuarta ola (recheck 3 de Codex + re-revisión, 15-oct-2026): presupuesto EXPLÍCITO de la transacción de los puntos.
 *
 * Antes la escritura era un `$transaction([...])` por lotes: sin tope propio, sólo esperaba una conexión del pool
 * (`pool_timeout`, 10 s por defecto; ver `utils/prismaClient.ts`). Al volverse interactiva (H4, tercera ola: el candado de la
 * venta) heredaba los tiempos por defecto de Prisma —2 s para conseguir conexión, 5 s para TODO, esperas de candado
 * incluidas—, y un vencimiento (P2028) revertía el EARN y el saldo. Con un solo cliente basta una fila de saldo bloqueada por
 * otra operación. Por eso:
 *   · `maxWait` 10 s: lo mismo que el lote esperaba por una conexión (`pool_timeout`).
 *   · `timeout` 15 s: el mismo presupuesto que el repo da a las transacciones que esperan un candado
 *     (`ORDER_LOCK_WAIT_BUDGET.timeout`, `paymentShiftClaim.ts`). El trabajo de adentro son cuatro lecturas por índice y dos
 *     escrituras; lo que puede tardar es la espera del candado de la venta (otro intento de la MISMA venta) o de la fila del
 *     cliente (otro movimiento de su saldo), y ambas son cortas.
 * Lo usa también la transacción de `grantStamp`, que espera el mismo candado de la venta. Desde las promos de lealtad (Task 7) los
 * puntos esperan además el candado de la clienta, que retiene otra venta suya mientras sella o acredita: igual de corta.
 */
export const PRESUPUESTO_DE_LA_LEALTAD_DE_LA_VENTA = { maxWait: 10_000, timeout: 15_000 } as const

/** Reintentos EXTRA de la escritura de puntos, sólo si la transacción se venció (P2028). Idempotente: ver `earnPoints`. */
const REINTENTOS_POR_VENCIMIENTO = 2

const seVencioLaTransaccion = (error: unknown): boolean => error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2028'

/**
 * Award loyalty points to customer for a purchase
 * Called automatically when order payment is completed
 *
 * 🔒 IDEMPOTENCY: If points were already awarded for this order+customer,
 * returns the existing values without creating duplicates.
 * This prevents double-earning on payment retries.
 *
 * `options.skipStamp`: sólo los puntos, sin pedir sello ni aplicar promo de lealtad. Lo pasa la lealtad de la venta nueva de un
 * cambio de producto (spec 2026-10-20 §7.7: no es una visita nueva). Sin la opción, todo como siempre.
 */
export async function earnPoints(
  venueId: string,
  customerId: string,
  amount: number,
  orderId: string,
  staffId?: string,
  options?: { skipStamp?: boolean },
): Promise<ResultadoDeEarnPoints> {
  // Paid entitlement and venue activation are BOTH required. Automatic award
  // paths must not create an active config merely because a payment happened.
  if (!(await venueHasFeatureAccess(venueId, 'LOYALTY_PROGRAM'))) {
    return { pointsEarned: 0, newBalance: 0 }
  }

  const storedConfig = await prisma.loyaltyConfig.findUnique({ where: { venueId } })
  if (!storedConfig) {
    return { pointsEarned: 0, newBalance: 0 }
  }
  const config = {
    ...storedConfig,
    pointsPerDollar: storedConfig.pointsPerDollar.toNumber(),
    redemptionRate: storedConfig.redemptionRate.toNumber(),
  }

  // hz:be99f328:D42 (founder, «A», 25-nov): `active` es el interruptor de los PUNTOS; la tarjeta de sellos tiene el suyo
  // (`stampsEnabled`). Sólo se sale aquí si los dos están apagados. Con los puntos apagados y los sellos prendidos se sigue para
  // sellar, y los puntos dan 0 más abajo (`calcularPuntosDeLaVenta` mira `active`), sin escribir nada.
  if (!config.active && !config.stampsEnabled) {
    return { pointsEarned: 0, newBalance: 0 }
  }

  // R1 (tarjetas de regalo): comprar una tarjeta no da puntos ni sello. Cubre a quien llama directo (pago manual, ligas). Va después de
  // las salidas baratas: sólo los negocios con lealtad prendida (puntos o sellos) pagan esta lectura.
  if (await leerSiEsCuentaDeTarjetas(prisma, orderId)) return { pointsEarned: 0, newBalance: 0 }

  // ── SELLOS (Plan B) ────────────────────────────────────────────────────────
  //
  // 🔴 Va AQUÍ, antes del chequeo de idempotencia de puntos y del `return` de
  // `pointsEarned === 0` que está más abajo.
  //
  // Un negocio que usa SELLOS y no puntos tiene `pointsPerDollar` en 0, así que
  // ese return lo sacaría de la función antes de sellar nada — y el defecto sería
  // INVISIBLE: los puntos seguirían "funcionando" (dando cero) mientras su
  // programa de sellos no arranca jamás.
  //
  // Aislado en su propio try/catch a propósito: un fallo al sellar NO puede
  // impedir que se acumulen los puntos, igual que un fallo de lealtad no impide
  // un cobro. Y `grantStamp` es no-op cuando el venue no tiene sellos habilitados
  // (nacen en `false`), así que para los venues de hoy esto no cambia nada.
  //
  // Se le pasa la config que ya tenemos: esta función corre en CADA cobro de CADA
  // negocio, y releerla serían miles de consultas diarias que no aportan nada.
  let deferredStampError: unknown
  let sello: GrantStampResult | undefined
  if (options?.skipStamp) {
    // La venta nueva de un cambio no es una visita nueva: no se pide sello y los puntos siguen su curso.
    logger.info('⏭️ Sello omitido: la venta nueva de un cambio no es una visita nueva', { venueId, customerId, orderId })
  } else {
    try {
      // `amount` (sin propina) es la base de la promo de la venta: la misma que la de los puntos (spec §4.3 regla 5).
      sello = await grantStamp(venueId, customerId, orderId, { staffVenueId: staffId, config, amount })
    } catch (stampError: any) {
      deferredStampError = stampError
      logger.error('⚠️ Falló el sellado — los puntos siguen su curso', {
        venueId,
        customerId,
        orderId,
        error: stampError?.message,
      })
    }
  }

  // 🔴 R4-1 (ronda 4 post-QA de sellos tardíos; Codex recheck-8, P2): lo que ESTA llamada ya otorgó se conserva durante TODA
  // la ejecución y viaja colgado de CUALQUIER error posterior (`otorgadoAntesDelFallo`): las lecturas que siguen al sello (el
  // movimiento de puntos, el saldo, el cálculo que relee la config), la escritura de los puntos y la recuperación de un P2002.
  // Antes sólo dos caminos lo colgaban; si tronaba otra lectura después de sellar, el sello quedaba dado y la auditoría de la
  // liga tardía no se enteraba (cero filas en una re-liga; `otorgo: false` en una liga nueva).
  const otorgadoHastaAhora = { sello: sello?.granted === true, puntos: false }
  try {
    return await acreditarPuntosTrasElSello({
      venueId,
      customerId,
      amount,
      orderId,
      staffId,
      sello,
      deferredStampError,
      otorgadoHastaAhora,
      sinPromo: options?.skipStamp === true,
      puntosPrendidos: config.active,
    })
  } catch (error) {
    throw conLoOtorgado(error, otorgadoHastaAhora)
  }
}

export interface ResultadoDeEarnPoints {
  pointsEarned: number
  newBalance: number
  /**
   * 🔴 H4, tercera ola: OTRO cliente ya recibió los puntos o el sello de esta venta (dos intentos validaron a clientes
   * distintos). No se acreditó nada a éste. Sólo aparece en ese caso; los cobros de siempre no lo ven nunca.
   */
  otroCliente?: true
  /**
   * F2 (ronda 1 post-QA de sellos tardíos, 15-oct-2026): lo que ESTA llamada creó — el sello (`grantStamp` lo otorgó) y/o el
   * EARN de puntos. Sólo aparece si creó algo; un reintento idempotente no lo trae. Lo lee la auditoría de una re-liga
   * (`awardLoyaltyForLateCustomer`): audita sólo la llamada que de verdad otorgó.
   */
  otorgado?: { sello: boolean; puntos: boolean }
}

/**
 * La segunda mitad de `earnPoints`: todo lo que va DESPUÉS del sello (los puntos). Vive aparte sólo para que `earnPoints` la
 * envuelva con lo otorgado (R4-1); no se llama desde ningún otro lado.
 */
async function acreditarPuntosTrasElSello(ctx: {
  venueId: string
  customerId: string
  amount: number
  orderId: string
  staffId?: string
  sello: GrantStampResult | undefined
  deferredStampError: unknown
  /** Se va llenando: el envoltorio de `earnPoints` lo cuelga de cualquier error que salga de aquí. */
  otorgadoHastaAhora: { sello: boolean; puntos: boolean }
  /** La venta nueva de un cambio (`skipStamp`): no es una visita nueva, así que tampoco gana promo. */
  sinPromo: boolean
  /**
   * hz:be99f328:D42 (Codex r1 #2): el interruptor de PUNTOS de la MISMA lectura con que se decidió llegar hasta aquí. Apagado ⇒ 0
   * puntos sin releer la config: si otro administrador los prendiera y apagara a media venta, esta venta no escribe un EARN.
   */
  puntosPrendidos: boolean
}): Promise<ResultadoDeEarnPoints> {
  const { venueId, customerId, amount, orderId, staffId, sello, deferredStampError, otorgadoHastaAhora, sinPromo, puntosPrendidos } = ctx

  // The payment callers already isolate loyalty failures from the approved
  // charge. We therefore persist points first, then surface a stamp failure so
  // the durable paid-order reconciler can retry the missing stamp. Swallowing it
  // here would mark the order processed forever with a visibly missing reward.
  const finish = <T extends object>(result: T, puntosCreados = false): T => {
    // R3-1 (ronda 3) / R4-1: si ESTA llamada sí escribió los puntos, el error del sello lo dice (lo cuelga el envoltorio de
    // `earnPoints` con `otorgadoHastaAhora`): es un hecho que la auditoría de una liga tardía necesita aunque termine en error.
    if (deferredStampError) throw deferredStampError
    const selloCreado = sello?.granted === true
    // F2: sólo cuando ESTA llamada creó algo; los resultados de siempre no cambian de forma.
    return selloCreado || puntosCreados ? { ...result, otorgado: { sello: selloCreado, puntos: puntosCreados } } : result
  }
  const saldoActual = async (): Promise<number> =>
    (await prisma.customer.findUnique({ where: { id: customerId }, select: { loyaltyPoints: true } }))?.loyaltyPoints ?? 0

  // 🔴 H4, tercera ola (recheck 2 de Codex, 15-oct-2026): el sellado ya vio, con el candado de la VENTA, que OTRO cliente
  // recibió los puntos de esta venta. A éste no se le da nada.
  if (sello?.reason === 'OTHER_CUSTOMER') {
    logger.warn('⚠️ [LOYALTY] Another customer already earned this order: no points', { venueId, orderId, customerId })
    return finish({ pointsEarned: 0, newBalance: await saldoActual(), otroCliente: true as const })
  }

  // 🔒 IDEMPOTENCY CHECK: Prevent double-earning on payment retries
  const existingEarnTransaction = await prisma.loyaltyTransaction.findFirst({
    where: {
      customerId,
      orderId,
      type: LoyaltyTransactionType.EARN,
    },
  })

  if (existingEarnTransaction) {
    // Points already awarded for this order - return existing values (idempotent)
    const customer = await prisma.customer.findUnique({
      where: { id: customerId },
      select: { loyaltyPoints: true },
    })
    logger.warn(`⚠️ [LOYALTY] Idempotency: Points already earned for order ${orderId}, customer ${customerId}`, {
      existingPoints: existingEarnTransaction.points,
      currentBalance: customer?.loyaltyPoints,
    })
    return finish({
      pointsEarned: existingEarnTransaction.points,
      newBalance: customer?.loyaltyPoints ?? 0,
    })
  }

  // Los puntos de la regla normal (regla 8: sin ellos, la promo tampoco da). La promo se suma dentro de la transacción.
  const base = puntosPrendidos ? await calcularPuntosDeLaVenta(venueId, amount) : { total: 0, bono: 0, pointsPerDollar: 0 }
  const { total: pointsEarned, bono, pointsPerDollar } = base

  if (pointsEarned === 0) {
    // H4, tercera ola: negocio de sólo sellos. «Ya sellada» con el sello de OTRO cliente quiere decir que la venta es de él:
    // quien llama no le cuenta la visita a éste. (Sólo se pregunta cuando el sellado dijo «ya sellada».)
    if (sello?.reason === 'ALREADY_STAMPED') {
      const selloDeLaVenta = await prisma.stampEvent.findFirst({
        where: { venueId, orderId, type: StampEventType.EARN },
        select: { stampCard: { select: { customerId: true } } },
      })
      if (selloDeLaVenta && selloDeLaVenta.stampCard.customerId !== customerId) {
        return finish({ pointsEarned: 0, newBalance: 0, otroCliente: true as const })
      }
    }
    return finish({ pointsEarned: 0, newBalance: 0 })
  }

  // 🔒 RACE CONDITION FIX: Database has partial unique index to prevent duplicates
  // If concurrent calls occur, the DB will reject duplicates with P2002
  try {
    // 🔴 H4, tercera ola (recheck 2 de Codex, 15-oct-2026): la escritura de los puntos y su comprobación van en UNA transacción
    // con el candado de la VENTA. Dos intentos que validaron a clientes distintos se forman aquí: el segundo ve los puntos o el
    // sello del primero y no acredita. La deduplicación de antes era por cliente + venta, así que no excluía a otro cliente.
    // 🔴 Promos de lealtad (spec §4.3 regla 14): ANTES, como primera sentencia, el candado de la CLIENTA, para contar su límite
    // («1 vez al día», «1 sola vez») sin que dos ventas a la vez se lo salten, también en negocios que sólo dan puntos. Mismo orden
    // global que `grantStamp`: candado de la clienta → candado de la venta; nadie toma el inverso (la reversa de sellos y la de
    // puntos toman el de la venta SOLO, en su propia transacción).
    const escribirPuntos = async (tx: TxConReintento) => {
      const { id: cliente } = await candadoDeFichaEnTx(tx, venueId, customerId)
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${orderId}))`
      const puntosDeOtro = await tx.loyaltyTransaction.findFirst({
        where: { orderId, type: LoyaltyTransactionType.EARN, customerId: { not: cliente }, customer: { venueId } },
        select: { customerId: true },
      })
      if (puntosDeOtro) return { tipo: 'OTRO_CLIENTE' as const }
      const selloDeOtro = await tx.stampEvent.findFirst({
        where: { venueId, orderId, type: StampEventType.EARN, stampCard: { customerId: { not: cliente } } },
        select: { id: true },
      })
      if (selloDeOtro) return { tipo: 'OTRO_CLIENTE' as const }
      // La otra llamada del MISMO cliente pudo escribir mientras ésta esperaba el candado: idempotente.
      const propio = await tx.loyaltyTransaction.findFirst({ where: { customerId: cliente, orderId, type: LoyaltyTransactionType.EARN } })
      if (propio) return { tipo: 'YA_ESTABA' as const, puntos: propio.points }
      // 🔴 D6 (5-nov): una venta ya devuelta no da puntos, la misma regla que el sello (`grantStamp`) y la lealtad tardía. Bajo este
      // candado, y la reversa de puntos (`puntosAlReembolsar`) toma el mismo: o esto ve el reembolso y no otorga, o la reversa ve estos
      // puntos y los quita. Sin él, una reversa que corrió antes de existir el EARN dejaba los puntos vivos.
      if (await ventaTieneReembolso(tx, { venueId, orderId })) return { tipo: 'VENTA_DEVUELTA' as const }

      // ── Promo de lealtad (spec §4.3): DESPUÉS de las reglas normales (regla 8) y bajo el candado de la clienta. La hora es la de la
      // venta (regla 3), la misma que usa el sello; el monto, el mismo sin propina (regla 5). Si la mitad de los sellos ya registró
      // el uso de esta venta, la decisión devuelve ESA promo (regla 14); si el tope del día bloqueó el sello, se decide aquí.
      const venta = await tx.order.findFirst({
        where: { id: orderId, venueId },
        select: { loyaltySaleAt: true, loyaltyEligibleAt: true },
      })
      const soldAt = venta?.loyaltySaleAt ?? venta?.loyaltyEligibleAt ?? new Date()
      const decision = sinPromo ? null : await decidirPromoDeLaVentaEnTx(tx, { venueId, customerId: cliente, orderId, soldAt, amount })
      const conPromo = puntosConPromo({ total: pointsEarned, bono, pointsPerDollar }, decision)
      // Sin bono no hay promo que anotar ni límite que gastar (r2 #3): los puntos de siempre.
      const promo = decision && conPromo.bonusPoints > 0 ? { decision, ...conPromo } : null
      const puntos = promo?.total ?? pointsEarned
      // Ruling 3: el bono por visita va YA con la promo, así la devolución parcial de D7 (`puntosAlReembolsar`) lo conserva.
      const bonoPorVisita = promo?.visitBonusPoints ?? bono
      const regla = (d: NonNullable<typeof decision>) => (d.kind === 'MULTIPLY' ? `×${d.multiplier}` : `+${d.extraPoints}`)

      await tx.loyaltyTransaction.create({
        data: {
          customerId: cliente,
          type: LoyaltyTransactionType.EARN,
          points: puntos,
          orderId,
          reason: promo
            ? `Ganó ${puntos} puntos por compra de $${amount.toFixed(2)}: ${pointsEarned} normales` +
              (bono > 0 ? ` (incluye ${bono} de bono por visita)` : '') +
              ` y ${promo.bonusPoints} de la promoción «${promo.decision.name}» (${regla(promo.decision)})`
            : bono > 0
              ? `Ganó ${pointsEarned} puntos por compra de $${amount.toFixed(2)} (incluye ${bono} de bono por visita)`
              : `Earned ${pointsEarned} points for purchase of $${amount.toFixed(2)}`,
          ...(bonoPorVisita > 0 ? { visitBonusPoints: bonoPorVisita } : {}),
          // Regla 12: qué promo dio el bono y cuánto; editar o terminar la promo después no toca esto.
          ...(promo ? { promotionId: promo.decision.promotionId, bonusPoints: promo.bonusPoints } : {}),
          // D6: la base de la proporción de un reembolso. Lo que dio puntos, no lo que dicen los cobros (un pago manual con descuento guarda
          // el importe antes del descuento).
          baseAmount: new Prisma.Decimal(amount.toFixed(2)),
          createdById: staffId,
        },
      })
      // Regla 14: el límite de la clienta se gasta si CUALQUIER mitad dio bono; se suma a la fila del sello si ya existe.
      if (promo) {
        await registrarUsoEnTx(tx, {
          venueId,
          customerId: cliente,
          orderId,
          soldAt,
          decision: promo.decision,
          pointsBonus: promo.bonusPoints,
        })
      }
      const customer = await tx.customer.update({
        where: { id: cliente },
        data: {
          loyaltyPoints: { increment: puntos },
        },
        select: {
          loyaltyPoints: true,
        },
      })
      // 🔴 D6: si la venta ya tuvo un cambio, lo que regresó de ella ya no da puntos, aunque su reversa haya corrido antes que este EARN.
      // Import dinámico: `puntosAlReembolsar` importa de este archivo. Sólo las ventas con cambio llegan a cargarlo.
      if (await tx.exchange.count({ where: { venueId, originalOrderId: orderId } })) {
        const { quitarDevolucionesDelCambioEnTx } = await import('../shared/puntosAlReembolsar')
        await quitarDevolucionesDelCambioEnTx(tx, venueId, orderId)
        const alCorriente = await tx.customer.findUniqueOrThrow({ where: { id: cliente }, select: { loyaltyPoints: true } })
        return { tipo: 'ACREDITADO' as const, saldo: alCorriente.loyaltyPoints, puntos }
      }
      return { tipo: 'ACREDITADO' as const, saldo: customer.loyaltyPoints, puntos }
    }

    // 🔴 Cuarta ola: presupuesto explícito y, si aun así la transacción se vence (P2028), un reintento ACOTADO. Es
    // idempotente: cada intento vuelve a tomar el candado de la venta y relee el EARN de este cliente antes de escribir (si
    // el intento vencido alcanzó a escribir, el siguiente lo encuentra), y el índice único (cliente, venta) respalda.
    const escribirConReintento = async () => {
      for (let intento = 0; ; intento++) {
        try {
          return await withDeadlockRetry(escribirPuntos, {
            etiqueta: 'acreditarPuntosTrasElSello',
            ...PRESUPUESTO_DE_LA_LEALTAD_DE_LA_VENTA,
          })
        } catch (error) {
          if (!seVencioLaTransaccion(error) || intento >= REINTENTOS_POR_VENCIMIENTO) throw error
          logger.warn('⚠️ [LOYALTY] Points transaction expired (P2028); retrying', { venueId, orderId, customerId, intento: intento + 1 })
          await new Promise(resolve => setTimeout(resolve, 100 * 3 ** intento)) // 100 ms, 300 ms
        }
      }
    }
    const escrito = await escribirConReintento()
    // R4-1: los puntos de ESTA llamada ya quedaron (commit hecho): es un hecho desde aquí, pase lo que pase después.
    if (escrito.tipo === 'ACREDITADO') otorgadoHastaAhora.puntos = true

    if (escrito.tipo === 'OTRO_CLIENTE') {
      logger.warn('⚠️ [LOYALTY] Another customer already earned this order: no points', { venueId, orderId, customerId })
      return finish({ pointsEarned: 0, newBalance: await saldoActual(), otroCliente: true as const })
    }
    if (escrito.tipo === 'YA_ESTABA') return finish({ pointsEarned: escrito.puntos, newBalance: await saldoActual() })
    if (escrito.tipo === 'VENTA_DEVUELTA') {
      logger.info('⏭️ [LOYALTY] Order already refunded: no points', { venueId, orderId, customerId })
      return finish({ pointsEarned: 0, newBalance: await saldoActual() })
    }
    return finish(
      {
        pointsEarned: escrito.puntos,
        newBalance: escrito.saldo,
      },
      true,
    )
  } catch (error: any) {
    // R4-1: el error DIFERIDO del sellado (lo relanza `finish` después de escribir los puntos) no es una carrera de los puntos,
    // aunque sea un P2002: sube tal cual, con lo otorgado colgado por el envoltorio. Antes entraba a la recuperación de abajo,
    // que releía para nada y, si esa relectura tronaba, perdía el hecho «otorgó puntos».
    if (deferredStampError !== undefined && error === deferredStampError) throw error
    // Handle unique constraint violation from partial unique index
    // This happens when concurrent calls race past the idempotency check
    if (error.code === 'P2002') {
      logger.warn(`⚠️ [LOYALTY] Race condition caught by DB constraint - returning existing values`, {
        customerId,
        orderId,
        attemptedPoints: pointsEarned,
      })
      // Fetch the existing transaction that won the race
      const existingTransaction = await prisma.loyaltyTransaction.findFirst({
        where: { customerId, orderId, type: LoyaltyTransactionType.EARN },
      })
      const customer = await prisma.customer.findUnique({
        where: { id: customerId },
        select: { loyaltyPoints: true },
      })
      return finish({
        pointsEarned: existingTransaction?.points ?? pointsEarned,
        newBalance: customer?.loyaltyPoints ?? 0,
      })
    }
    // R3-1 / R4-1: el sello de esta llamada ya quedó (va antes que los puntos) aunque los puntos fallen: el envoltorio de
    // `earnPoints` lo cuelga del error.
    throw error
  }
}

/**
 * R3-1 (ronda 3 post-QA de sellos tardíos, 15-oct-2026) + R4-1 (ronda 4): cuelga del error el hecho «esta llamada otorgó X
 * antes de fallar» (`otorgadoAntesDelFallo`), sin cambiar el error (mismo objeto, mismo mensaje). Si ya traía uno, los SUMA
 * (un hecho verdadero nunca se borra). Sin nada otorgado, no toca nada. Un error que no es objeto (un `throw 'texto'`) se
 * envuelve en un `Error` con su mismo texto para no perder el hecho.
 */
function conLoOtorgado(error: unknown, otorgado: { sello: boolean; puntos: boolean }): unknown {
  if (!otorgado.sello && !otorgado.puntos) return error
  if (!error || typeof error !== 'object') return Object.assign(new Error(String(error)), { otorgadoAntesDelFallo: { ...otorgado } })
  const previo = (error as { otorgadoAntesDelFallo?: { sello?: unknown; puntos?: unknown } }).otorgadoAntesDelFallo
  Object.assign(error, {
    otorgadoAntesDelFallo: {
      sello: otorgado.sello || previo?.sello === true,
      puntos: otorgado.puntos || previo?.puntos === true,
    },
  })
  return error
}

/**
 * Canjea puntos por un descuento en la cuenta.
 *
 * 🔴 DINERO. Esta función QUEMABA los puntos y sólo DEVOLVÍA el monto del
 * descuento: nadie creaba el OrderDiscount, así que el saldo del cliente
 * desaparecía y la cuenta no bajaba un peso. El endpoint que la expone
 * (`POST /api/v1/dashboard/venues/:venueId/customers/:customerId/loyalty/redeem`,
 * permiso `loyalty:redeem`) está vivo en producción; lo único que evitó el daño
 * es que ninguna pantalla lo llamaba todavía — el método ya existe esperando en
 * `avoqado-web-dashboard/src/services/loyalty.service.ts`.
 *
 * Ahora delega en el ÚNICO canje que mueve las dos cosas juntas.
 * `redeemPointsToOrder` hace, en UNA transacción: crea la LoyaltyTransaction
 * REDEEM, decrementa el saldo de forma CONDICIONAL (`updateMany` con
 * `loyaltyPoints: { gte }`, que es lo que impide que dos canjes concurrentes
 * quemen los mismos puntos) y crea el OrderDiscount ligado a esa transacción
 * — ese vínculo es lo que permite devolver los puntos si el descuento se quita.
 * Además topa el descuento contra la BASE (subtotal − descuentos) y no contra
 * el total, que incluye cargos por servicio que un descuento no compensa.
 *
 * No se duplican aquí las validaciones (programa activo, saldo, mínimo, orden
 * ya pagada): viven en el delegado. Un segundo juego de reglas es exactamente
 * cómo nacieron estos dos caminos divergentes.
 *
 * Import dinámico a propósito: `loyalty.mobile.service` importa
 * `getOrCreateLoyaltyConfig` de este archivo, así que un import estático cierra
 * un ciclo. Mismo patrón que ya usa `order.mobile.service`.
 *
 * 🔴 `staffId` tiene que ser un **Staff.id**, NO un StaffVenue.id: el delegado
 * resuelve la fila de StaffVenue por su cuenta. Pasarle un StaffVenue.id no
 * revienta — devuelve undefined y pierde la atribución en silencio.
 */
export async function redeemPoints(venueId: string, customerId: string, points: number, orderId: string, staffId?: string) {
  const { redeemPointsToOrder } = await import('../mobile/loyalty.mobile.service')
  return redeemPointsToOrder(venueId, orderId, customerId, points, staffId)
}

/**
 * Manual point adjustment by staff (corrections, bonuses, penalties)
 */
export async function adjustPoints(
  venueId: string,
  customerId: string,
  points: number,
  reason: string,
  /** StaffVenue.id (ficha); puede faltar: dueño de la organización sin ficha en esta sucursal (hz:0817eb11:D1). */
  staffId: string | undefined,
  /** Staff.id de quien ajusta: firma la bitácora (si falta, la ficha; Codex r2 #1). */
  actorStaffId?: string,
): Promise<{ newBalance: number }> {
  // Validate customer exists and belongs to venue
  const customer = await prisma.customer.findFirst({
    where: {
      id: customerId,
      venueId,
    },
  })

  if (!customer) {
    throw new NotFoundError('Cliente no encontrado')
  }

  // Check that adjustment won't result in negative balance
  const newBalance = customer.loyaltyPoints + points
  if (newBalance < 0) {
    throw new BadRequestError(`No se pueden ajustar los puntos: el saldo quedaría negativo (${newBalance})`)
  }

  // 🔴 D1 (24-oct): la lectura de arriba sólo da el mensaje. Lo que impide el saldo negativo es la resta CONDICIONAL: dos
  // gerentes que leyeron 10 y quitan 6 a la vez ya no dejan −2 (el segundo espera la fila, ve 4 y no mueve nada).
  // El tiempo es explícito (Codex r1): con los 5 s por defecto de Prisma, un ajuste que espera la fila tomada por otro vencía.
  const updatedCustomer = await withDeadlockRetry(
    async tx => {
      // hz:95925cb6:D13: el mismo candado que la venta y la devolución; un ajuste a una ficha que se juntó con otra no se aplica.
      if ((await candadoDeFichaEnTx(tx, venueId, customerId)).estado === 'JUNTADA')
        throw new ConflictError(TEXTO_FICHA_JUNTADA, 'CUSTOMER_MERGED')
      const moved = await tx.customer.updateMany({
        where: { id: customerId, venueId, loyaltyPoints: { gte: -points } },
        data: { loyaltyPoints: { increment: points } },
      })
      if (moved.count === 0) {
        throw new BadRequestError(
          'Cannot adjust points. Would result in negative balance (another adjustment was processed at the same time)',
        )
      }
      await tx.loyaltyTransaction.create({
        data: {
          customerId,
          type: LoyaltyTransactionType.ADJUST,
          points,
          reason,
          createdById: staffId,
        },
      })
      return tx.customer.findUniqueOrThrow({ where: { id: customerId }, select: { loyaltyPoints: true } })
    },
    { etiqueta: 'adjustPoints', timeout: 15_000, maxWait: 5_000 },
  )

  logAction({
    staffId: actorStaffId ?? staffId,
    venueId,
    action: 'LOYALTY_POINTS_ADJUSTED',
    entity: 'Customer',
    entityId: customerId,
    data: { points, newBalance: updatedCustomer.loyaltyPoints },
  })

  return {
    newBalance: updatedCustomer.loyaltyPoints,
  }
}

/**
 * Get loyalty transaction history for a customer
 */
export async function getLoyaltyTransactions(
  venueId: string,
  customerId: string,
  options: {
    page?: number
    pageSize?: number
    type?: LoyaltyTransactionType
  } = {},
) {
  // Validate customer belongs to venue
  const customer = await prisma.customer.findFirst({
    where: {
      id: customerId,
      venueId,
    },
  })

  if (!customer) {
    throw new NotFoundError('Cliente no encontrado')
  }

  const page = options.page || 1
  const pageSize = options.pageSize || 20
  const skip = (page - 1) * pageSize

  const whereCondition: any = {
    customerId,
  }

  if (options.type) {
    whereCondition.type = options.type
  }

  const [transactions, totalCount] = await prisma.$transaction([
    prisma.loyaltyTransaction.findMany({
      where: whereCondition,
      skip,
      take: pageSize,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: {
        order: {
          select: {
            id: true,
            orderNumber: true,
            total: true,
            createdAt: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            staff: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
              },
            },
          },
        },
      },
    }),
    prisma.loyaltyTransaction.count({ where: whereCondition }),
  ])

  const totalPages = Math.ceil(totalCount / pageSize)

  return {
    data: transactions.map((t: any) => ({
      id: t.id,
      customerId: t.customerId,
      type: t.type,
      points: t.points,
      reason: t.reason,
      orderId: t.orderId,
      refundPaymentId: t.refundPaymentId,
      createdById: t.createdById,
      createdAt: t.createdAt,
      order: t.order
        ? {
            id: t.order.id,
            orderNumber: t.order.orderNumber,
            total: t.order.total.toNumber(),
            createdAt: t.order.createdAt,
          }
        : null,
      createdBy: t.createdBy?.staff
        ? {
            id: t.createdBy.staff.id,
            name: `${t.createdBy.staff.firstName || ''} ${t.createdBy.staff.lastName || ''}`.trim(),
          }
        : null,
    })),
    meta: {
      totalCount,
      pageSize,
      currentPage: page,
      totalPages,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
    },
    currentBalance: customer.loyaltyPoints,
  }
}

/**
 * D27: vence a mano los puntos de un negocio (`POST /loyalty/expire-old-points`). Es lo mismo que hace el job cada día: por inactividad,
 * idempotente y con el reloj de `pointsExpireSince` (ver `src/services/loyalty/vencimientoDePuntos.ts`). La versión anterior vencía por
 * lote con un corte de N × 24 h y, si se corría dos veces, volvía a vencer lo ya vencido.
 */
export async function expireOldPoints(venueId: string): Promise<{ customersAffected: number; pointsExpired: number; fallidos: number }> {
  // `fallidos` es nuevo y opcional para quien lee: los clientes que tronaron no quedan escondidos tras un 200 (Codex r3 #8); el job los
  // vuelve a intentar cada hora.
  const { customersAffected, pointsExpired, fallidos } = await vencerPuntosDelNegocio(venueId)
  return { customersAffected, pointsExpired, fallidos }
}
