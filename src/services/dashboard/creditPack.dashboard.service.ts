/**
 * Credit Pack Dashboard Service
 *
 * Handles admin operations for credit packs:
 * - CRUD for credit packs
 * - Customer purchase and balance management
 * - Manual redemption and adjustments
 * - Transaction history
 */

import Stripe from 'stripe'
import { Prisma, CreditPurchaseStatus, CreditTransactionType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { BadRequestError, NotFoundError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import { errorDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { devueltoPorRenglon } from '@/services/creditPacks/paqueteEnElFolio'
import { SEARCH_PREFILTER_CAP, condicionSqlDeBusqueda, interpretarBusquedaDeClientes } from '@/services/shared/customerSearch'
import type { DecisionDelPaquete } from '@/services/creditPacks/puertaDelPaquete'
import { esImportada, NO_IMPORTADA } from '@/services/customers/importar/marcaDeImportada'
import { omitirPorDemo } from '@/services/demo/candadoDemo'
import { bloquearSaldosYComprasPorId } from '@/services/reservation/creditRedemption.service'
import { productIdsDeLaReserva } from '@/services/reservation/loYaPagadoDeLaReserva'
import { preguntarSiEsOtro, unaSolaVez } from '@/services/credits/llaveDelMovimiento'
import { recalcularVigencia } from '@/services/credits/vigenciaDesdePrimeraClase'
import { UNLIMITED_LATE_CANCEL_MARK, UNLIMITED_QUANTITY, errorIlimitado, marcaDelRenglon } from '@/services/credits/ilimitado'
import {
  OTRAS_CLASES,
  OTRAS_IDS,
  OTRAS_NOMBRES,
  TOPE_CLASES_COMPARTIDAS,
  clasesCompradas,
  conNombreJunto,
  conTodasSusClases,
  listaDeNombres,
  nombresQueCubre,
  otrasClases,
} from '@/services/credits/coberturaDelSaldo'
import { aceptaPaquetes } from '@/services/credits/paqueteVendible'

/**
 * Lo que pide el panel por renglón (D679): un Ilimitado no trae cantidad; el editor viejo no trae `unlimited` ni `alsoProductIds` (las demás
 * clases del mismo total, hz:cf6cbc51:D5).
 */
type RenglonPedido = { productId: string; quantity?: number; unlimited?: boolean; alsoProductIds?: string[] }

/** Cantidad y marca que se guardan (Inventario 2). Un Ilimitado guarda 99,999 aunque llegue otro número. */
function renglonResuelto(pedido: RenglonPedido, actual: { unlimited: boolean } | null): { quantity: number; unlimited: boolean } {
  const unlimited = marcaDelRenglon(pedido, actual)
  if (unlimited) return { quantity: UNLIMITED_QUANTITY, unlimited }
  if (!pedido.quantity || pedido.quantity < 1) throw new BadRequestError('La cantidad debe ser mayor a 0')
  return { quantity: pedido.quantity, unlimited }
}

const clasesPedidas = (r: RenglonPedido) => [r.productId, ...(r.alsoProductIds ?? [])]
const mismaLista = (a: string[], b: string[]) => [...a].sort().join() === [...b].sort().join()

/** Al crear y al editar: cada clase una sola vez, dentro del tope, de esta sucursal y activa. */
async function revisarClases(db: Pick<Prisma.TransactionClient, 'product'>, venueId: string, renglones: RenglonPedido[]): Promise<void> {
  const ids = renglones.flatMap(clasesPedidas)
  if (new Set(ids).size !== ids.length) {
    throw new BadRequestError('No se puede incluir el mismo producto más de una vez en un paquete')
  }
  const compartido = renglones.some(r => r.alsoProductIds?.length)
  if (compartido && ids.length > TOPE_CLASES_COMPARTIDAS) {
    throw new BadRequestError(`Un paquete para varias clases o citas puede incluir hasta ${TOPE_CLASES_COMPARTIDAS} en total.`)
  }
  const clases = await db.product.findMany({
    where: { id: { in: ids }, venueId },
    select: { id: true, name: true, active: true },
    take: ids.length,
  })
  const inactivas = clases.filter(c => c.active === false)
  if (clases.length !== ids.length || (inactivas.length > 0 && !compartido)) {
    throw new BadRequestError('Uno o más productos no existen o no están activos en esta sucursal')
  }
  if (inactivas.length > 0) {
    const cuales = listaDeNombres(inactivas.map(c => `“${c.name}”`))
    const fin = inactivas.length > 1 ? 'están disponibles' : 'está disponible'
    throw new BadRequestError(`Para guardar, quita ${cuales} del paquete: ya no ${fin}.`)
  }
}

/**
 * hz:cf6cbc51:D5: un editor viejo no sabe que un renglón guardado sirve para varias clases, y al guardar cualquier cosa lo dejaría con una.
 * Si manda los renglones tal como están, no se tocan (`undefined`) y se guarda lo demás; si cambia alguno, se rechaza.
 */
function renglonesPorGuardar(
  pedidos: RenglonPedido[] | undefined,
  actuales: { productId: string; quantity: number; unlimited: boolean; alsoCovers: { productId: string }[] }[],
): RenglonPedido[] | undefined {
  const viejo = pedidos?.some(p => !p.alsoProductIds) && actuales.some(a => otrasClases(a).length > 0)
  if (!pedidos || !viejo) return pedidos
  const tieneSuIgual = (actual: (typeof actuales)[number]) => {
    const pedido = pedidos.find(p => p.productId === actual.productId)
    if (!pedido) return false
    const { quantity, unlimited } = renglonResuelto(pedido, actual)
    if (quantity !== actual.quantity || unlimited !== actual.unlimited) return false
    return !pedido.alsoProductIds || mismaLista(pedido.alsoProductIds, otrasClases(actual))
  }
  if (pedidos.length === actuales.length && actuales.every(tieneSuIgual)) return undefined
  throw new BadRequestError(
    'Este paquete sirve para varias clases o citas: cámbialo en el panel actualizado.',
    'CREDIT_SHARED_EDIT_IN_PANEL',
  )
}

/** Un renglón nuevo. El de una sola clase se escribe con lo de siempre. */
const renglonNuevo = (r: { productId: string; otras: string[]; quantity: number; unlimited: boolean }) => ({
  productId: r.productId,
  quantity: r.quantity,
  ...(r.unlimited ? { unlimited: true } : {}),
  ...(r.otras.length ? { alsoCovers: { create: r.otras.map(productId => ({ productId })) } } : {}),
})

/**
 * Lazy Stripe singleton. We used to do `new Stripe(process.env.STRIPE_SECRET_KEY || '')`
 * at module top level, but the Stripe SDK 18+ rejects empty strings
 * synchronously in the constructor — that broke every test suite that
 * transitively imports this file (chatbot tools, text-to-sql, etc.) because
 * resolving the module threw before any test could start.
 *
 * Defer instantiation until first call so module-import never crashes. We
 * fall back to a harmless placeholder when the env var is missing/empty so
 * tests (which mock the SDK) succeed and real callers fail at API-call time
 * with Stripe's own 401 instead of a synchronous constructor throw.
 */
let stripeInstance: Stripe | null = null

/**
 * hz:nube0000:na8d234c: el producto y el precio de Stripe del paquete son de adorno (nadie los lee para cobrar) y el
 * paquete se guarda igual sin ellos. Sin tope, un Stripe lento hacía esperar al guardado hasta 80 s por intento: el POS
 * cortaba a los 30 s con «No se pudo guardar», el paquete sí quedaba y el reintento lo duplicaba. Con 5 s y sin
 * reintentos, crear o editar espera a lo más ~10 s.
 */
export const STRIPE_DEL_PAQUETE: Stripe.RequestOptions = { timeout: 5_000, maxNetworkRetries: 0 }
function getStripe(): Stripe {
  if (stripeInstance) return stripeInstance
  const key = process.env.STRIPE_SECRET_KEY || 'sk_test_placeholder'
  stripeInstance = new Stripe(key)
  return stripeInstance
}

// ==========================================
// CREDIT PACK CRUD
// ==========================================

export async function getCreditPacks(venueId: string) {
  // D679 (Codex código r2 #3): paquete y renglones en UNA foto de la base. El POS de ANDROID firma con esta lista la foto con la que
  // vende sin red; una lectura partida contra una edición daría un Ilimitado con la vigencia vieja (esa foto ya no se firma).
  const packs = await prisma.$transaction(
    tx =>
      tx.creditPack.findMany({
        where: { venueId },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  type: true,
                  price: true,
                  imageUrl: true,
                  allowCreditRedemption: true,
                  active: true,
                  deletedAt: true,
                },
              },
              ...OTRAS_CLASES,
            },
          },
          _count: { select: { purchases: { where: NO_IMPORTADA } } },
        },
        orderBy: { displayOrder: 'asc' },
      }),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
  // El nombre, sólo con las que aceptan paquetes: es lo que la CAJERA lee en la tablet antes de cobrar (hz:cf6cbc51:D5).
  return packs.map(pack => ({ ...pack, items: pack.items.map(item => conTodasSusClases(item, aceptaPaquetes)) }))
}

export async function getCreditPackById(venueId: string, id: string) {
  // En UNA foto de la base, como la lista: el renglón y sus otras clases salen de tablas distintas.
  const pack = await prisma.$transaction(
    tx =>
      tx.creditPack.findFirst({
        where: { id, venueId },
        include: {
          items: {
            include: {
              product: {
                select: { id: true, name: true, type: true, price: true, imageUrl: true },
              },
              ...OTRAS_CLASES,
            },
          },
          _count: { select: { purchases: { where: NO_IMPORTADA } } },
        },
      }),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )

  if (!pack) throw new NotFoundError('Paquete de créditos no encontrado')
  return { ...pack, items: pack.items.map(item => conTodasSusClases(item)) }
}

export async function createCreditPack(
  venueId: string,
  data: {
    name: string
    description?: string
    price: number
    currency?: string
    validityDays?: number
    validityStartsOnFirstClass?: boolean
    maxPerCustomer?: number
    displayOrder?: number
    active?: boolean
    badgeText?: string | null
    badgeIcon?: string | null
    items: RenglonPedido[]
  },
) {
  // D679 (W1): la marca sólo si la pide el renglón; con algún Ilimitado, la vigencia es obligatoria. Antes de Stripe.
  const renglones = data.items.map(item => ({
    productId: item.productId,
    otras: item.alsoProductIds ?? [],
    ...renglonResuelto(item, null),
  }))
  if (renglones.some(r => r.unlimited) && !data.validityDays) throw errorIlimitado('CREDIT_UNLIMITED_NEEDS_VALIDITY')
  await revisarClases(prisma, venueId, data.items)

  // Create Stripe product and price — salvo en un negocio demo: sería un producto real en el Stripe de Avoqado
  // (candado demo, capa 4). El paquete funciona igual sin Stripe, como cuando Stripe falla. `omitirPorDemo` y no
  // `esNegocioDemo`: un negocio que el reinicio acaba de borrar, o una base que no contesta, tampoco va a Stripe (Codex r8, 1).
  let stripeProductId: string | undefined
  let stripePriceId: string | undefined

  if (!(await omitirPorDemo('producto de Stripe del paquete', null, venueId)))
    try {
      const stripe = getStripe()
      const stripeProduct = await stripe.products.create(
        {
          name: data.name,
          metadata: { type: 'credit_pack', venueId },
        },
        STRIPE_DEL_PAQUETE,
      )

      const stripePrice = await stripe.prices.create(
        {
          product: stripeProduct.id,
          unit_amount: Math.round(data.price * 100),
          currency: (data.currency || 'MXN').toLowerCase(),
          metadata: { type: 'credit_pack', venueId },
        },
        STRIPE_DEL_PAQUETE,
      )

      stripeProductId = stripeProduct.id
      stripePriceId = stripePrice.id
    } catch (error) {
      logger.warn('⚠️ [CREDIT PACK] Failed to create Stripe product/price, continuing without', {
        error: error instanceof Error ? error.message : 'Unknown',
      })
    }

  const pack = await prisma.creditPack.create({
    data: {
      venueId,
      name: data.name,
      description: data.description,
      price: new Prisma.Decimal(data.price),
      currency: data.currency || 'MXN',
      validityDays: data.validityDays,
      // hz:79185340:D6: sin días no hay qué contar desde la primera clase; se guarda apagado, sin error.
      validityStartsOnFirstClass: data.validityStartsOnFirstClass === true && !!data.validityDays,
      maxPerCustomer: data.maxPerCustomer,
      displayOrder: data.displayOrder || 0,
      active: data.active, // sin él, el default de la base: a la venta
      badgeText: data.badgeText || null,
      // Un ícono sin etiqueta no se guarda.
      badgeIcon: data.badgeText ? (data.badgeIcon ?? null) : null,
      stripeProductId,
      stripePriceId,
      items: { create: renglones.map(renglonNuevo) },
    },
    include: {
      items: {
        include: {
          product: {
            select: { id: true, name: true, type: true, price: true, imageUrl: true },
          },
          ...OTRAS_CLASES,
        },
      },
    },
  })

  logger.info('✅ [CREDIT PACK] Created', { packId: pack.id, venueId, items: data.items.length })

  return { ...pack, items: pack.items.map(item => conTodasSusClases(item)) }
}

export async function updateCreditPack(
  venueId: string,
  id: string,
  data: {
    name?: string
    description?: string | null
    price?: number
    currency?: string
    validityDays?: number | null
    validityStartsOnFirstClass?: boolean
    maxPerCustomer?: number | null
    displayOrder?: number
    active?: boolean
    badgeText?: string | null
    badgeIcon?: string | null
    items?: RenglonPedido[]
  },
) {
  const existing = await prisma.creditPack.findFirst({
    where: { id, venueId },
    select: { id: true, stripeProductId: true, stripePriceId: true, price: true },
  })

  if (!existing) throw new NotFoundError('Paquete de créditos no encontrado')

  // If price changed, create new Stripe price
  let stripePriceId = existing.stripePriceId
  if (data.price !== undefined && Number(existing.price) !== data.price && existing.stripeProductId) {
    try {
      const stripe = getStripe()
      const newPrice = await stripe.prices.create(
        {
          product: existing.stripeProductId,
          unit_amount: Math.round(data.price * 100),
          currency: (data.currency || 'MXN').toLowerCase(),
          metadata: { type: 'credit_pack', venueId },
        },
        STRIPE_DEL_PAQUETE,
      )
      stripePriceId = newPrice.id

      // Archive old price
      if (existing.stripePriceId) {
        await stripe.prices.update(existing.stripePriceId, { active: false }, STRIPE_DEL_PAQUETE)
      }
    } catch (error) {
      logger.warn('⚠️ [CREDIT PACK] Failed to update Stripe price', {
        error: error instanceof Error ? error.message : 'Unknown',
      })
    }
  }

  return prisma.$transaction(async tx => {
    // D679 (W5): el paquete bajo candado ANTES de leer su vigencia y sus renglones. Dos ediciones a la vez (una lo vuelve
    // Ilimitado, otra le quita la vigencia) se forman: la segunda ve lo que dejó la primera.
    await tx.$queryRaw`SELECT id FROM "CreditPack" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`
    const vigente = await tx.creditPack.findUnique({
      where: { id },
      select: {
        validityDays: true,
        validityStartsOnFirstClass: true,
        items: { select: { id: true, productId: true, quantity: true, unlimited: true, ...OTRAS_IDS } },
      },
    })
    const actuales = vigente?.items ?? []
    const items = renglonesPorGuardar(data.items, actuales)
    const vigencia = data.validityDays !== undefined ? data.validityDays : vigente?.validityDays
    // hz:79185340:D6: el interruptor sólo vale con días. Sin el campo se conserva; un POS viejo que manda `validityDays: null` lo
    // apaga sin error. Lo ya vendido no se toca: cada compra guardó sus días al venderse.
    const desdeLaPrimera = !!vigencia && (data.validityStartsOnFirstClass ?? vigente?.validityStartsOnFirstClass ?? false)
    const tocaElInterruptor = data.validityStartsOnFirstClass !== undefined || data.validityDays !== undefined
    let quedaIlimitado = actuales.some(item => item.unlimited)

    // Update items if provided
    if (items) {
      await revisarClases(tx, venueId, items)

      // D679 (W4): un editor viejo (ninguna llave `unlimited`) no puede cambiar los productos de un paquete con un Ilimitado:
      // sin la llave, el renglón que entra sería normal y la marca se perdería en silencio.
      const pedidos = new Set(items.map(i => i.productId))
      const mismosProductos = pedidos.size === actuales.length && actuales.every(item => pedidos.has(item.productId))
      if (!items.some(item => item.unlimited !== undefined) && quedaIlimitado && !mismosProductos) {
        throw errorIlimitado('CREDIT_UNLIMITED_EDIT_IN_PANEL')
      }

      // Los renglones se concilian en su lugar, nunca se borran y recrean: el saldo de quien ya compró apunta a su renglón
      // (CreditItemBalance.creditPackItemId, ON DELETE RESTRICT) y borrarlo tumbaba con 500 cualquier edición de un paquete
      // vendido (22-nov-2026). Editar cambia lo que se vende de aquí en adelante; lo vendido conserva sus créditos.
      const porProducto = new Map(actuales.map(item => [item.productId, item]))
      const resueltos = items.map(item => {
        // hz:cf6cbc51:D5: lo pedido se queda con el renglón guardado cuya primera clase venga antes en su lista, y ésa sigue de primera.
        const clases = clasesPedidas(item)
        const productId = clases.find(clase => porProducto.has(clase)) ?? item.productId
        const previo = porProducto.get(productId) ?? null
        return { productId, previo, otras: clases.filter(clase => clase !== productId), ...renglonResuelto(item, previo) }
      })
      quedaIlimitado = resueltos.some(r => r.unlimited)
      if (quedaIlimitado && !vigencia) throw errorIlimitado('CREDIT_UNLIMITED_NEEDS_VALIDITY')

      const sobran = actuales.filter(item => !resueltos.some(r => r.previo === item)).map(item => item.id)
      if (sobran.length > 0) {
        // Un producto que sale del paquete: los saldos ya vendidos de ese renglón sólo pierden el enlace (como la entrega
        // por foto del paquete); su producto y sus créditos quedan intactos.
        // Antes, por id: así los toma también el canje de quien tiene varios.
        await tx.$queryRaw`SELECT id FROM "CreditItemBalance" WHERE "creditPackItemId" IN (${Prisma.join(sobran)}) ORDER BY id FOR UPDATE`
        await tx.creditItemBalance.updateMany({ where: { creditPackItemId: { in: sobran } }, data: { creditPackItemId: null } })
        await tx.creditPackItem.deleteMany({ where: { id: { in: sobran } } })
      }
      for (const r of resueltos) {
        const { previo, otras } = r
        if (!previo) {
          await tx.creditPackItem.create({ data: { creditPackId: id, ...renglonNuevo(r) } })
          continue
        }
        const cambiaLaMarca = Boolean(previo.unlimited) !== r.unlimited
        if (previo.quantity !== r.quantity || cambiaLaMarca) {
          await tx.creditPackItem.update({
            where: { id: previo.id },
            data: { quantity: r.quantity, ...(cambiaLaMarca ? { unlimited: r.unlimited } : {}) },
          })
        }
        if (!mismaLista(otras, otrasClases(previo))) {
          await tx.creditPackItemProduct.deleteMany({ where: { creditPackItemId: previo.id } })
          await tx.creditPackItemProduct.createMany({ data: otras.map(productId => ({ creditPackItemId: previo.id, productId })) })
        }
      }
    } else if (quedaIlimitado && !vigencia) {
      throw errorIlimitado('CREDIT_UNLIMITED_NEEDS_VALIDITY')
    }

    const pack = await tx.creditPack.update({
      where: { id },
      data: {
        ...(data.name !== undefined && { name: data.name }),
        ...(data.description !== undefined && { description: data.description }),
        ...(data.price !== undefined && { price: new Prisma.Decimal(data.price) }),
        ...(data.currency !== undefined && { currency: data.currency }),
        ...(data.validityDays !== undefined && { validityDays: data.validityDays }),
        ...(tocaElInterruptor && { validityStartsOnFirstClass: desdeLaPrimera }),
        ...(data.maxPerCustomer !== undefined && { maxPerCustomer: data.maxPerCustomer }),
        ...(data.displayOrder !== undefined && { displayOrder: data.displayOrder }),
        ...(data.active !== undefined && { active: data.active }),
        // Destacado: sin las llaves no se toca (no pisa lo que otra persona editó); sin texto, tampoco queda el ícono.
        ...(data.badgeText !== undefined && { badgeText: data.badgeText || null }),
        ...((data.badgeIcon !== undefined || (data.badgeText !== undefined && !data.badgeText)) && {
          badgeIcon: data.badgeText !== undefined && !data.badgeText ? null : data.badgeIcon,
        }),
        ...(stripePriceId && { stripePriceId }),
      },
      include: {
        items: {
          include: {
            product: {
              select: { id: true, name: true, type: true, price: true, imageUrl: true },
            },
            ...OTRAS_CLASES,
          },
        },
      },
    })
    return { ...pack, items: pack.items.map(item => conTodasSusClases(item)) }
  })
}

export async function deactivateCreditPack(venueId: string, id: string) {
  const pack = await prisma.creditPack.findFirst({
    where: { id, venueId },
  })

  if (!pack) throw new NotFoundError('Paquete de créditos no encontrado')

  return prisma.creditPack.update({
    where: { id },
    data: { active: false },
  })
}

// ==========================================
// PURCHASE & BALANCE MANAGEMENT
// ==========================================

/**
 * hz:c222f6db:D4: una compra vencida se queda ACTIVE en la base (nadie escribe EXPIRED: así, cambiarle el vencimiento la revive), así que
 * «Activo» y «Expirado» se deciden con su fecha. `displayStatus` es lo que se enseña, con el MISMO instante del filtro: el panel y el MCP no
 * lo vuelven a calcular con su reloj. `status` no cambia: de él dependen los botones y las versiones viejas.
 */
const estadoVisible = (p: { status: CreditPurchaseStatus; expiresAt: Date | null }, ahora: Date): CreditPurchaseStatus =>
  p.status === CreditPurchaseStatus.ACTIVE && p.expiresAt && p.expiresAt <= ahora ? CreditPurchaseStatus.EXPIRED : p.status

function dondeElEstado(status: CreditPurchaseStatus, ahora: Date): Prisma.CreditPackPurchaseWhereInput {
  if (status === CreditPurchaseStatus.ACTIVE) return { status, OR: [{ expiresAt: null }, { expiresAt: { gt: ahora } }] }
  if (status === CreditPurchaseStatus.EXPIRED)
    return { OR: [{ status }, { status: CreditPurchaseStatus.ACTIVE, expiresAt: { lte: ahora } }] }
  return { status }
}

/** Las clientas con compras que cumplen la búsqueda, con la regla de la lista de Clientes. Aquí también cuentan las fichas dadas de baja. */
async function clientasConCompras(venueId: string, texto: string | undefined, sinContacto?: boolean): Promise<string[] | null> {
  const busqueda = interpretarBusquedaDeClientes(texto, { sinContacto })
  if (!busqueda) return null
  const filas = await prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Customer"
    WHERE "venueId" = ${venueId} AND ${condicionSqlDeBusqueda(busqueda)}
      AND EXISTS (SELECT 1 FROM "CreditPackPurchase" p WHERE p."customerId" = "Customer"."id" AND p."venueId" = ${venueId})
    ORDER BY "createdAt" DESC, "id" DESC LIMIT ${SEARCH_PREFILTER_CAP + 1}`
  return filas.map(f => f.id)
}

export async function getCustomerPurchases(
  venueId: string,
  filters: {
    customerId?: string
    status?: CreditPurchaseStatus | CreditPurchaseStatus[]
    search?: string
    page?: number
    limit?: number
  },
  /**
   * hz:433063d4:D18: cuánto se devolvió, sólo si quien pregunta puede ver los pagos (`payments:read`). Sin decirlo, no.
   * `sinContacto` (hz:e255fb63:D1): no ve teléfonos ni correos, y su búsqueda es exacta.
   */
  opciones: { conImportes?: boolean; sinContacto?: boolean } = {},
) {
  const conImportes = opciones.conImportes === true
  const page = filters.page || 1
  const limit = filters.limit || 20
  const skip = (page - 1) * limit
  const clientas = await clientasConCompras(venueId, filters.search, opciones.sinContacto)
  // Más clientas que el tope: se buscan las más nuevas y se dice, no se recorta callado.
  const tope = clientas && clientas.length > SEARCH_PREFILTER_CAP ? { searchCapped: true } : {}
  const ahora = new Date()

  const where: Prisma.CreditPackPurchaseWhereInput = {
    venueId,
    ...(filters.customerId && { customerId: filters.customerId }),
    ...(filters.status && { OR: [filters.status].flat().map(s => dondeElEstado(s, ahora)) }),
    ...(clientas && { AND: { customerId: { in: clientas.slice(0, SEARCH_PREFILTER_CAP) } } }),
  }

  const [filas, total] = await Promise.all([
    prisma.creditPackPurchase.findMany({
      where,
      include: {
        customer: {
          select: { id: true, firstName: true, lastName: true, email: true, phone: true },
        },
        creditPack: { select: { name: true } },
        itemBalances: {
          // hz:3a184f5b:D6: sin orden, Postgres regresa al final la fila recién redimida y el segundo «Redimir» caía en otra clase.
          orderBy: { id: 'asc' },
          include: {
            product: {
              select: { id: true, name: true, type: true },
            },
            ...OTRAS_NOMBRES,
          },
        },
        orderItem: { select: { id: true, order: { select: { id: true, orderNumber: true, onlineOrder: { select: { id: true } } } } } },
      },
      orderBy: [{ purchasedAt: 'desc' }, { id: 'desc' }],
      skip,
      take: limit,
    }),
    prisma.creditPackPurchase.count({ where }),
  ])
  const purchases = filas.map(p => ({
    ...p,
    // `covers` sólo en el que sirve para varias: el asistente dice cuáles (hz:cf6cbc51:D5).
    itemBalances: p.itemBalances.map(b => ({ ...conNombreJunto(b), ...(b.alsoCovers?.length ? { covers: clasesCompradas(b) } : {}) })),
    displayStatus: estadoVisible(p, ahora),
  }))

  // D679 (regla 8): las compras con un Ilimitado traen sus faltas, contadas por RESERVA (una cita de dos servicios es una falta).
  // Sólo se cuentan: no castigan. Dos agregados sobre las compras de ESTA página.
  const conIlimitado = purchases.filter(p => p.itemBalances.some(b => b.unlimited)).map(p => p.id)
  if (conIlimitado.length === 0)
    return {
      purchases: await conOrigenYDevolucion(venueId, purchases, conImportes),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      ...tope,
    }
  const [noLlego, cancelTarde] = await Promise.all([
    prisma.creditTransaction.groupBy({
      by: ['creditPackPurchaseId', 'reservationId'],
      where: {
        venueId,
        creditPackPurchaseId: { in: conIlimitado },
        type: 'REDEEM',
        creditItemBalance: { unlimited: true },
        reservation: { status: 'NO_SHOW' },
      },
    }),
    prisma.creditTransaction.groupBy({
      by: ['creditPackPurchaseId', 'reservationId'],
      where: {
        venueId,
        creditPackPurchaseId: { in: conIlimitado },
        type: 'REFUND',
        reservationId: { not: null },
        reason: { endsWith: UNLIMITED_LATE_CANCEL_MARK },
      },
    }),
  ])
  const contar = (filas: { creditPackPurchaseId: string }[], id: string) => filas.filter(f => f.creditPackPurchaseId === id).length
  const conFaltas = purchases.map(p =>
    conIlimitado.includes(p.id) ? { ...p, faltas: { noLlego: contar(noLlego, p.id), cancelTarde: contar(cancelTarde, p.id) } } : p,
  )

  return {
    purchases: await conOrigenYDevolucion(venueId, conFaltas, conImportes),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    ...tope,
  }
}

/**
 * hz:433063d4:D18: de dónde vino cada compra y, si se devolvió desde el folio, qué se devolvió DE VERDAD. Campos nuevos y opcionales:
 * `origen` (la compra se pagó en el folio de la tienda: su cuenta es un pedido en línea) y `devolucion` (la compra quedó REFUNDED con la
 * decisión de la puerta; su `origen` dice con qué botón). Sólo trae renglón la compra que nació de uno de paquete: su entrega
 * (`fulfillCreditPacksForOrder`) o el retiro de uno retenido (`retirarPaqueteEnTx`); la venta en el mostrador (`sellPackInPerson`) no. El
 * `refundDecision` guarda datos internos (faltante visto, devoluciones al retirar…) y NUNCA sale crudo: aquí se quita de cada compra. Lo
 * devuelto es la suma de las devoluciones COMPLETED que nombran el renglón (`devueltoPorRenglon`, la misma del estado de la puerta), así
 * que cuenta también lo que se devolvió después con «Devolver más». Una consulta por página, nunca una por compra. Sin `conImportes`,
 * `devueltoCents` no va y no se consulta.
 */
type OrigenDeLaCompra = { id: string; order: { id: string; orderNumber: string; onlineOrder: { id: string } | null } } | null

async function conOrigenYDevolucion<
  P extends { status: CreditPurchaseStatus; deliveryKey: string | null; refundDecision: Prisma.JsonValue; orderItem: OrigenDeLaCompra },
>(venueId: string, purchases: P[], conImportes: boolean) {
  const decisiones = new Map<string, DecisionDelPaquete>()
  for (const p of purchases)
    if (p.status === CreditPurchaseStatus.REFUNDED && p.orderItem && p.refundDecision && typeof p.refundDecision === 'object')
      decisiones.set(p.orderItem.id, p.refundDecision as unknown as DecisionDelPaquete)

  const devuelto = conImportes
    ? await devueltoPorRenglon(prisma, {
        venueId,
        orderIds: [...new Set(purchases.flatMap(p => (p.orderItem && decisiones.has(p.orderItem.id) ? [p.orderItem.order.id] : [])))],
        lineIds: [...decisiones.keys()],
      })
    : null
  const staffIds = [...new Set([...decisiones.values()].map(d => d.staffId).filter(Boolean))]
  const personal = staffIds.length
    ? await prisma.staff.findMany({
        where: { id: { in: staffIds } },
        select: { id: true, firstName: true, lastName: true },
        take: staffIds.length,
      })
    : []
  const nombre = new Map(personal.map(s => [s.id, [s.firstName, s.lastName].filter(Boolean).join(' ')]))

  return purchases.map(p => {
    const { refundDecision: _decision, orderItem, ...resto } = p
    const decision = orderItem ? decisiones.get(orderItem.id) : undefined
    return {
      ...resto,
      // hz:c222f6db:D1: la trajeron de otro sistema; aquí no se vendió.
      ...(esImportada(p) && { importada: true }),
      ...(orderItem?.order.onlineOrder && { origen: { folio: orderItem.order.orderNumber, orderId: orderItem.order.id } }),
      ...(orderItem &&
        decision && {
          devolucion: {
            estado: 'DEVUELTO' as const,
            ...(devuelto ? { devueltoCents: devuelto.get(orderItem.id) ?? 0 } : {}),
            quien: nombre.get(decision.staffId) ?? '',
            at: decision.at,
            // Un Ilimitado (cantidad nula) no suma clases.
            clasesRetiradas: (decision.clasesRetiradas ?? []).reduce((s, c) => s + (c.cantidad ?? 0), 0),
            // «Devolver paquete», «Retirar el paquete» o «Ya se devolvió por fuera».
            origen: decision.origen,
          },
        }),
    }
  })
}

/**
 * hz:cf6cbc51:D5: lo que se movió de un saldo para varias clases dice en `usedFor` cuál pagó y cuándo es. La hora es la de la clase: si el
 * estudio la mueve, una reserva cancelada conserva la de antes. Una cita, o una clase que ya no existe, sale con la hora de la reserva y, de
 * sus servicios, sólo los que ESE saldo cubre: los demás no los pagó él. Si no cubre ninguno (le cambiaron el servicio) o no hay reserva
 * (la compra, un canje a mano), queda el nombre junto del saldo; el de una sola clase sale como siempre.
 */
async function conLaClaseQuePago<
  M extends {
    reservationId: string | null
    creditItemBalance: { productId: string; product: { name: string }; alsoCovers: { productId: string; product: { name: string } }[] }
  },
>(venueId: string, movimientos: M[]) {
  const reservaQuePago = (m: M) => (otrasClases(m.creditItemBalance).length > 0 ? m.reservationId : null)
  const ids = [...new Set(movimientos.flatMap(m => reservaQuePago(m) ?? []))]
  const reservas = ids.length
    ? await prisma.reservation.findMany({
        where: { id: { in: ids }, venueId },
        select: {
          id: true,
          startsAt: true,
          productId: true,
          productIds: true,
          classSession: { select: { startsAt: true, product: { select: { name: true } } } },
        },
        take: ids.length,
      })
    : []
  const loQuePago = (m: M) => {
    const reserva = reservas.find(r => r.id === reservaQuePago(m))
    if (!reserva) return undefined
    const nombres = reserva.classSession
      ? [reserva.classSession.product.name]
      : nombresQueCubre(m.creditItemBalance, productIdsDeLaReserva(reserva))
    return { name: listaDeNombres(nombres), startsAt: (reserva.classSession ?? reserva).startsAt.toISOString() }
  }
  return movimientos.map(m => {
    const usedFor = loQuePago(m)
    return { ...m, creditItemBalance: conNombreJunto(m.creditItemBalance), ...(usedFor?.name && { usedFor }) }
  })
}

export async function getTransactionHistory(
  venueId: string,
  filters: {
    customerId?: string
    type?: CreditTransactionType[]
    search?: string
    page?: number
    limit?: number
  },
  opciones: { sinContacto?: boolean } = {},
) {
  const page = filters.page || 1
  const limit = filters.limit || 20
  const skip = (page - 1) * limit
  // Todo movimiento sale de una compra de la misma clienta: quien tiene movimientos está en `clientasConCompras`.
  const clientas = await clientasConCompras(venueId, filters.search, opciones.sinContacto)

  const where: Prisma.CreditTransactionWhereInput = {
    venueId,
    ...(filters.customerId && { customerId: filters.customerId }),
    ...(filters.type && { type: { in: filters.type } }),
    ...(clientas && { AND: { customerId: { in: clientas.slice(0, SEARCH_PREFILTER_CAP) } } }),
  }

  const [transactions, total] = await Promise.all([
    prisma.creditTransaction.findMany({
      where,
      include: {
        customer: {
          select: { id: true, firstName: true, lastName: true, email: true, phone: true },
        },
        creditItemBalance: {
          include: {
            product: { select: { id: true, name: true } },
            ...OTRAS_NOMBRES,
          },
        },
        creditPackPurchase: {
          select: { creditPack: { select: { name: true } } },
        },
        createdBy: {
          select: { staff: { select: { firstName: true, lastName: true } } },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: limit,
    }),
    prisma.creditTransaction.count({ where }),
  ])

  return {
    transactions: await conLaClaseQuePago(venueId, transactions),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
    ...(clientas && clientas.length > SEARCH_PREFILTER_CAP ? { searchCapped: true } : {}),
  }
}

// ==========================================
// MANUAL OPERATIONS
// ==========================================

/**
 * hz:433063d4:D18: el estado de la compra AHORA, bajo su candado y siempre después del de su saldo (el orden del canje). Lo leído afuera
 * pudo envejecer mientras se esperaba el saldo: alguien devolvió el paquete.
 */
async function estadoDeLaCompraEnTx(tx: Prisma.TransactionClient, purchaseId: string): Promise<CreditPurchaseStatus | undefined> {
  const [compra] = await tx.$queryRaw<{ status: CreditPurchaseStatus }[]>`
    SELECT status FROM "CreditPackPurchase" WHERE id = ${purchaseId} FOR UPDATE`
  return compra?.status
}

/** Sin ningún saldo, la compra ACTIVA pasa a EXHAUSTED: igual al canjear que al ajustar a la baja. Se llama ya con su candado. */
async function agotarSiQuedoEnCero(tx: Prisma.TransactionClient, purchaseId: string) {
  const remaining = await tx.creditItemBalance.findMany({
    where: { creditPackPurchaseId: purchaseId, remainingQuantity: { gt: 0 } },
  })
  if (remaining.length === 0) {
    await tx.creditPackPurchase.update({ where: { id: purchaseId }, data: { status: CreditPurchaseStatus.EXHAUSTED } })
  }
}

/** Por qué no se pudo canjear esa cantidad. Es un «no» seguro (400): no se movió nada. */
function errorNoAlcanza(quedan: number, cantidad: number) {
  if (quedan <= 0) return new BadRequestError('No hay créditos disponibles para canjear')
  return new BadRequestError(
    quedan === 1
      ? `Sólo queda 1 crédito: no alcanza para canjear ${cantidad}`
      : `Sólo quedan ${quedan} créditos: no alcanzan para canjear ${cantidad}`,
  )
}

/**
 * Staff manually redeems an item (for non-reservable products like drinks, shakes).
 * hz:b32ef103:D1: `cantidad` se descuenta completa y en UN movimiento, o nada. El POS no la manda: es 1.
 * hz:16b4e757:D3: `visto`, en `preguntarSiEsOtro`.
 */
export async function redeemItemManually(
  venueId: string,
  balanceId: string,
  staffId: string,
  reason?: string,
  llave?: string,
  cantidad = 1,
  visto?: string | null,
) {
  return unaSolaVez({ venueId, creditItemBalanceId: balanceId, type: 'REDEEM', quantity: -cantidad }, llave, () =>
    canjear(venueId, balanceId, staffId, cantidad, reason, llave, visto),
  )
}

async function canjear(
  venueId: string,
  balanceId: string,
  staffId: string,
  cantidad: number,
  reason?: string,
  llave?: string,
  visto?: string | null,
) {
  const balance = await prisma.creditItemBalance.findUnique({
    where: { id: balanceId },
    include: {
      product: { select: { name: true } },
      ...OTRAS_NOMBRES,
      creditPackPurchase: {
        select: { id: true, venueId: true, customerId: true, status: true, expiresAt: true },
      },
    },
  })

  if (!balance) throw new NotFoundError('Balance de crédito no encontrado')
  if (balance.creditPackPurchase.venueId !== venueId) throw new NotFoundError('Balance de crédito no encontrado')
  // El historial del panel pinta como «Ilimitado anulado» un movimiento de más de 1 en un Ilimitado.
  if (balance.unlimited && cantidad > 1) throw errorIlimitado('CREDIT_UNLIMITED_ONE_AT_A_TIME')

  return prisma.$transaction(async tx => {
    // Antes de los «no» que dependen del saldo: si ya se lo descontaron hace rato, «no hay créditos» no explica qué pasó.
    await preguntarSiEsOtro(tx, balance, -cantidad, visto)
    // Otra persona usó los últimos (la pantalla seguía enseñándolos): lo que falta son créditos, no una compra activa. Agotada es «no queda
    // nada» aunque el saldo de arriba diga otra cosa: los dos se leen en instantes distintos.
    if (balance.creditPackPurchase.status === CreditPurchaseStatus.EXHAUSTED) throw errorNoAlcanza(0, cantidad)
    if (balance.creditPackPurchase.status !== CreditPurchaseStatus.ACTIVE) {
      throw new BadRequestError('La compra de créditos ya no está activa')
    }
    if (balance.creditPackPurchase.expiresAt && balance.creditPackPurchase.expiresAt < new Date()) {
      throw new BadRequestError('Los créditos han expirado')
    }
    if (balance.remainingQuantity < cantidad) throw errorNoAlcanza(balance.remainingQuantity, cantidad)
    // The check above ran outside the transaction: decrement only if the row STILL has enough credits, so a
    // concurrent consumer can never drive the balance below 0.
    const { count } = await tx.creditItemBalance.updateMany({
      where: { id: balanceId, remainingQuantity: { gte: cantidad } },
      data: { remainingQuantity: { decrement: cantidad } },
    })
    if (count === 0) {
      const ahora = await tx.creditItemBalance.findUnique({ where: { id: balanceId }, select: { remainingQuantity: true } })
      const quedan = ahora?.remainingQuantity ?? 0
      // Entre un paso y otro alguien regresó créditos: no hay un «quedan N» que explique este no.
      if (quedan >= cantidad) throw new BadRequestError('Los créditos cambiaron justo ahora y no se descontó nada: vuelve a intentar')
      throw errorNoAlcanza(quedan, cantidad)
    }
    if ((await estadoDeLaCompraEnTx(tx, balance.creditPackPurchase.id)) !== CreditPurchaseStatus.ACTIVE) {
      throw new BadRequestError('La compra de créditos ya no está activa')
    }

    const transaction = await tx.creditTransaction.create({
      data: {
        venueId,
        customerId: balance.creditPackPurchase.customerId,
        creditPackPurchaseId: balance.creditPackPurchase.id,
        creditItemBalanceId: balanceId,
        type: 'REDEEM',
        quantity: -cantidad,
        reason,
        createdById: staffId,
        idempotencyKey: llave,
      },
    })
    // hz:79185340:D6: un canje a mano también estrena el paquete (cuenta desde ahora).
    await recalcularVigencia(tx, [balance.creditPackPurchase.id])

    await agotarSiQuedoEnCero(tx, balance.creditPackPurchase.id)

    return transaction
  })
}

/**
 * Adjust item balance (+ or -)
 */
export async function adjustItemBalance(
  venueId: string,
  balanceId: string,
  quantity: number,
  reason: string,
  staffId: string,
  llave?: string,
  visto?: string | null,
) {
  return unaSolaVez({ venueId, creditItemBalanceId: balanceId, type: 'ADJUST', quantity }, llave, () =>
    ajustarSaldo(venueId, balanceId, quantity, reason, staffId, llave, visto),
  )
}

async function ajustarSaldo(
  venueId: string,
  balanceId: string,
  quantity: number,
  reason: string,
  staffId: string,
  llave?: string,
  visto?: string | null,
) {
  const balance = await prisma.creditItemBalance.findUnique({
    where: { id: balanceId },
    include: {
      product: { select: { name: true } },
      ...OTRAS_NOMBRES,
      creditPackPurchase: {
        select: { id: true, venueId: true, customerId: true, status: true },
      },
    },
  })

  if (!balance) throw new NotFoundError('Balance de crédito no encontrado')
  if (balance.creditPackPurchase.venueId !== venueId) throw new NotFoundError('Balance de crédito no encontrado')
  // D679 (N4): un Ilimitado no tiene saldo que ajustar (y nunca se enseña su 99,999).
  if (balance.unlimited) throw errorIlimitado('CREDIT_UNLIMITED_NO_ADJUST')
  if (balance.creditPackPurchase.status === CreditPurchaseStatus.REFUNDED) throw errorDePaquete('PACK_ALREADY_REFUNDED')

  return prisma.$transaction(async tx => {
    await preguntarSiEsOtro(tx, balance, quantity, visto)
    // Don't allow negative remaining
    if (balance.remainingQuantity + quantity < 0) {
      throw new BadRequestError(`El ajuste dejaria el balance en ${balance.remainingQuantity + quantity}, no se permite balance negativo`)
    }
    if (quantity < 0) {
      // A negative adjustment is a decrement: conditional on the balance it needs, like every other consumer.
      const { count } = await tx.creditItemBalance.updateMany({
        where: { id: balanceId, remainingQuantity: { gte: -quantity } },
        data: { remainingQuantity: { increment: quantity } },
      })
      if (count === 0) {
        const now = await tx.creditItemBalance.findUnique({ where: { id: balanceId }, select: { remainingQuantity: true } })
        const resulting = (now?.remainingQuantity ?? 0) + quantity
        throw new BadRequestError(`El ajuste dejaria el balance en ${resulting}, no se permite balance negativo`)
      }
    } else {
      await tx.creditItemBalance.update({
        where: { id: balanceId },
        data: { remainingQuantity: { increment: quantity } },
      })
    }
    // Una compra devuelta nunca vuelve a tener clases, aunque se haya devuelto mientras este ajuste esperaba su saldo.
    const status = await estadoDeLaCompraEnTx(tx, balance.creditPackPurchase.id)
    if (status === CreditPurchaseStatus.REFUNDED) throw errorDePaquete('PACK_ALREADY_REFUNDED')

    const transaction = await tx.creditTransaction.create({
      data: {
        venueId,
        customerId: balance.creditPackPurchase.customerId,
        creditPackPurchaseId: balance.creditPackPurchase.id,
        creditItemBalanceId: balanceId,
        type: 'ADJUST',
        quantity,
        reason,
        createdById: staffId,
        idempotencyKey: llave,
      },
    })

    // Re-evaluate purchase status
    if (quantity > 0 && status === CreditPurchaseStatus.EXHAUSTED) {
      await tx.creditPackPurchase.update({
        where: { id: balance.creditPackPurchase.id },
        data: { status: CreditPurchaseStatus.ACTIVE },
      })
    }
    if (quantity < 0 && status === CreditPurchaseStatus.ACTIVE) await agotarSiQuedoEnCero(tx, balance.creditPackPurchase.id)

    return transaction
  })
}

/**
 * Refund a purchase (marks as REFUNDED, does not issue Stripe refund)
 */
export async function refundPurchase(venueId: string, purchaseId: string, staffId: string, reason: string) {
  const leerReembolsable = async (db: Prisma.TransactionClient) => {
    const purchase = await db.creditPackPurchase.findFirst({
      where: { id: purchaseId, venueId },
      include: { itemBalances: true, orderItem: { select: { order: { select: { orderNumber: true } } } } },
    })

    if (!purchase) throw new NotFoundError('Compra no encontrada')
    if (purchase.status === CreditPurchaseStatus.REFUNDED) {
      throw new BadRequestError('Esta compra ya fue reembolsada')
    }
    // hz:433063d4:D18: lo pagado en un folio se devuelve con su dinero, en el folio: aquí quedaría sin clases y con el dinero adentro.
    if (purchase.orderItem) throw errorDePaquete('PACK_PURCHASE_IN_FOLIO', { folio: purchase.orderItem.order.orderNumber })
    return purchase
  }
  const { itemBalances } = await leerReembolsable(prisma)

  const { result, purchase } = await prisma.$transaction(async tx => {
    await bloquearSaldosYComprasPorId(
      tx,
      itemBalances.map(b => b.id),
    )
    // hz:433063d4:D18: se relee ya con los candados: mientras los esperaba, otra persona pudo reembolsarla o una cancelación, regresarle una
    // clase. Con lo leído antes quedaban dos asientos, o una clase viva en una compra reembolsada.
    const purchase = await leerReembolsable(tx)
    // Zero out all balances
    for (const balance of purchase.itemBalances) {
      if (balance.remainingQuantity > 0) {
        await tx.creditItemBalance.update({
          where: { id: balance.id },
          data: { remainingQuantity: 0 },
        })

        await tx.creditTransaction.create({
          data: {
            venueId,
            customerId: purchase.customerId,
            creditPackPurchaseId: purchase.id,
            creditItemBalanceId: balance.id,
            type: 'REFUND',
            quantity: -balance.remainingQuantity,
            reason,
            createdById: staffId,
          },
        })
      }
    }

    // Mark purchase as refunded
    await tx.creditPackPurchase.update({
      where: { id: purchase.id },
      data: { status: CreditPurchaseStatus.REFUNDED },
    })

    return { result: { refunded: true, purchaseId }, purchase }
  })
  // D679 (N5): la bitácora suma sólo los saldos normales; un Ilimitado anulado se cuenta aparte, nunca como 99,999 créditos.
  const creditsVoided = purchase.itemBalances.filter(b => !b.unlimited).reduce((sum, b) => sum + Math.max(b.remainingQuantity, 0), 0)
  const ilimitadosAnulados = purchase.itemBalances.filter(b => b.unlimited && b.remainingQuantity > 0).length

  // Dual-write: CreditTransaction is a siloed table the owner audit screen can't
  // see — this voids the customer's remaining credits, so it must also land in
  // ActivityLog. Fire-and-forget, outside the transaction, so an audit failure
  // can never roll back the refund.
  void logAction({
    staffId,
    venueId,
    action: 'CREDIT_PACK_PURCHASE_REFUNDED',
    entity: 'CreditPackPurchase',
    entityId: purchaseId,
    data: { reason, customerId: purchase.customerId, creditsVoided, ilimitadosAnulados },
  })

  return result
}
