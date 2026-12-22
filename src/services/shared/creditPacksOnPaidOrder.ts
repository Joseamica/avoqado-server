import crypto from 'crypto'
import { IvaTratamiento, Prisma } from '@prisma/client'
import { z } from 'zod'
import { ACCESS_TOKEN_SECRET } from '@/config/env'
import logger from '@/config/logger'
import { BadRequestError, NotFoundError } from '@/errors/AppError'
import { clasesAEntregar, type RenglonVendido } from '@/services/credits/saldosDeLaCompra'
import { grantPackInTx } from '@/services/mobile/creditPack.mobile.service'
import type { TxConReintento } from '@/utils/serializableRetry'

/**
 * Paquetes de créditos vendidos en un RENGLÓN de orden (Modo Autoservicio, Fase 0 · 0.d).
 *
 * El renglón guarda la FOTO de lo vendido (`OrderItem.creditPackSnapshot`) y se entrega desde ella, nunca desde el catálogo
 * vigente: si la dueña cambia productos, precio o vigencia, o apaga el paquete entre el cobro y la entrega, la clienta recibe
 * lo que pagó. Contrato para la Fase 1:
 *   · el renglón se crea con `buildCreditPackSnapshot` (el ÚNICO que arma la foto) leyendo el paquete del SERVIDOR;
 *   · `fulfillCreditPacksForOrder` corre en la MISMA transacción que deja la orden pagada;
 *   · `held > 0` ⇒ el pago queda, pero la venta NO se da por entregada en silencio: hay una `MoneyAnomaly`
 *     `CREDIT_PACK_LINE_HELD` por renglón y la Fase 1 marca la venta retenida.
 * Tienda en línea (hz:433063d4:D18): la foto trae también la factura de cada producto (clave SAT, unidad, IVA; opcionales), y la
 * titular del renglón va en su propia fila `CreditPackLineTitular`, nunca en la foto (la foto sale en cada lector de renglones).
 */

export type CreditPackSnapshot = {
  v: 1
  creditPackId: string
  name: string
  /** Pesos, `toFixed(2)`. */
  price: string
  currency: string
  validityDays: number | null
  /** `unlimited` (D679): sólo en un renglón Ilimitado. Una foto vieja sin el campo es lo que se vendió entonces: normal.
   *  `satProductKey`, `satUnitKey`, `ivaTratamiento` (D18): la factura del producto al venderse, sólo en la foto de la tienda en
   *  línea. Una foto sin ellos (vieja, o de la caja del POS) es válida.
   *  `alsoProductIds` (hz:cf6cbc51:D5): las otras clases para las que sirve el renglón, ordenadas; sin otras, no va la llave. */
  items: {
    productId: string
    quantity: number
    unlimited?: boolean
    satProductKey?: string | null
    satUnitKey?: string | null
    ivaTratamiento?: IvaTratamiento
    alsoProductIds?: string[]
  }[]
  /** hz:79185340:D6: «Contar los días desde la primera clase reservada», sólo si estaba prendido (y con días). Sin la llave, normal:
   *  así la foto, su firma y la versión de la tienda de un paquete normal salen byte por byte como antes. */
  validityStartsOnFirstClass?: true
}

export const CreditPackSnapshotSchema: z.ZodType<CreditPackSnapshot> = z
  .object({
    v: z.literal(1),
    creditPackId: z.string().min(1),
    name: z.string(),
    price: z.string().regex(/^\d+\.\d{2}$/, 'Precio inválido en la foto del paquete'),
    currency: z.string().min(1),
    validityDays: z.number().int().positive().nullable(),
    items: z
      .array(
        z.object({
          productId: z.string().min(1),
          quantity: z.number().int().min(1),
          unlimited: z.boolean().optional(),
          satProductKey: z.string().nullable().optional(),
          satUnitKey: z.string().nullable().optional(),
          ivaTratamiento: z.nativeEnum(IvaTratamiento).optional(),
          alsoProductIds: z.array(z.string().min(1)).min(1).optional(),
        }),
      )
      .min(1, 'La foto del paquete no trae productos')
      .refine(items => {
        const clases = items.flatMap(i => [i.productId, ...(i.alsoProductIds ?? [])])
        return new Set(clases).size === clases.length
      }, 'Producto repetido en la foto del paquete'),
    validityStartsOnFirstClass: z.literal(true).optional(),
  })
  .refine(foto => !foto.validityStartsOnFirstClass || foto.validityDays != null, 'Desde la primera clase necesita días de vigencia.')
  .refine(
    // D679 (Codex código r2 #3): un Ilimitado siempre vence. Una foto así no se firma (el POS no ofrece ese paquete) ni se acepta.
    foto => foto.validityDays != null || !foto.items.some(i => i.unlimited),
    'Un paquete Ilimitado necesita días de vigencia.',
  )

/** La foto de lo vendido. Sin ids de `CreditPackItem`: cambian cada vez que la dueña edita el paquete. */
export function buildCreditPackSnapshot(pack: {
  id: string
  name: string
  price: Prisma.Decimal
  currency: string
  validityDays: number | null
  validityStartsOnFirstClass?: boolean
  items: CreditPackSnapshot['items']
}): CreditPackSnapshot {
  const foto: CreditPackSnapshot = {
    v: 1,
    creditPackId: pack.id,
    name: pack.name,
    price: pack.price.toFixed(2),
    currency: pack.currency,
    validityDays: pack.validityDays,
    // D679 (W6): la marca viaja con lo vendido. Un paquete normal sale igual que antes (sin la llave).
    // D18: la factura, sólo si viene: la foto de la caja del POS (que no la manda) sale idéntica a hoy.
    items: pack.items.map(i => ({
      productId: i.productId,
      quantity: i.quantity,
      ...(i.unlimited ? { unlimited: true } : {}),
      ...(i.satProductKey !== undefined ? { satProductKey: i.satProductKey } : {}),
      ...(i.satUnitKey !== undefined ? { satUnitKey: i.satUnitKey } : {}),
      ...(i.ivaTratamiento !== undefined ? { ivaTratamiento: i.ivaTratamiento } : {}),
      ...(i.alsoProductIds?.length ? { alsoProductIds: [...i.alsoProductIds].sort() } : {}),
    })),
    // hz:79185340:D6: al final y sólo prendido (con días): un paquete normal sale idéntico a antes.
    ...(pack.validityStartsOnFirstClass && pack.validityDays ? { validityStartsOnFirstClass: true as const } : {}),
  }
  // Antes de cobrar, no después: una foto que no se podría entregar no se vende (igual que `sellPackInPerson` con un
  // paquete sin artículos).
  if (!CreditPackSnapshotSchema.safeParse(foto).success) throw new BadRequestError('Este paquete no se puede vender: revisa sus productos')
  return foto
}

/**
 * La foto viaja por el POS, FIRMADA (D4, 5-nov). La lista de paquetes la manda a la app, que la guarda con la venta y la devuelve
 * al entregar, quizá horas después y sin haber tenido red: así se entrega lo vendido sin creerle a quien llama (`amountPaid` y los
 * productos salen de la firma, nunca del body). Llave derivada de `ACCESS_TOKEN_SECRET`, como `platformUnsubscribeToken.ts`.
 */
const FOTO_LABEL = 'avoqado-credit-pack-sale-v1'
/** Cubre una caja varios días sin red. Vencida, se entrega el paquete vigente, como antes de la foto. */
const FOTO_VIGENCIA_MS = 7 * 24 * 60 * 60 * 1000

function firmaDeLaFoto(cuerpo: string): string {
  const llave = crypto.createHmac('sha256', ACCESS_TOKEN_SECRET).update(FOTO_LABEL).digest()
  return crypto.createHmac('sha256', llave).update(cuerpo).digest('base64url')
}

/** null si el paquete no se podría entregar: no lleva foto y no rompe la lista. */
export function firmarFotoDelPaquete(pack: Parameters<typeof buildCreditPackSnapshot>[0]): string | null {
  let foto: CreditPackSnapshot
  try {
    foto = buildCreditPackSnapshot(pack)
  } catch {
    return null
  }
  const cuerpo = Buffer.from(JSON.stringify({ p: 'credit-pack-sale', exp: Date.now() + FOTO_VIGENCIA_MS, foto })).toString('base64url')
  return `${cuerpo}.${firmaDeLaFoto(cuerpo)}`
}

/** null ante cualquier cosa mal formada, alterada, vencida o de otro propósito. La firma se compara en tiempo constante. */
export function leerFotoDelPaquete(token: unknown): CreditPackSnapshot | null {
  if (typeof token !== 'string') return null
  const punto = token.indexOf('.')
  if (punto <= 0) return null
  const cuerpo = token.slice(0, punto)
  const dada = Buffer.from(token.slice(punto + 1))
  const esperada = Buffer.from(firmaDeLaFoto(cuerpo))
  if (dada.length !== esperada.length || !crypto.timingSafeEqual(dada, esperada)) return null
  try {
    const leido = JSON.parse(Buffer.from(cuerpo, 'base64url').toString())
    if (leido?.p !== 'credit-pack-sale' || typeof leido.exp !== 'number' || leido.exp <= Date.now()) return null
    const foto = CreditPackSnapshotSchema.safeParse(leido.foto)
    return foto.success ? foto.data : null
  } catch {
    return null
  }
}

export const CREDIT_PACK_LINE_HELD = 'CREDIT_PACK_LINE_HELD' as const

/**
 * A quién se le entrega el paquete de un renglón: su fila `CreditPackLineTitular` (tienda en línea) o, sin fila (la caja del POS),
 * el cliente de la cuenta. La ÚNICA lectura de la titular: la usan la entrega, el retiro y el saldo a favor de la devolución.
 */
export async function titularDelRenglonEnTx(
  tx: Prisma.TransactionClient,
  p: { orderItemId: string; orderCustomerId: string | null },
): Promise<string | null> {
  const fila = await tx.creditPackLineTitular.findUnique({ where: { orderItemId: p.orderItemId }, select: { customerId: true } })
  return fila?.customerId ?? p.orderCustomerId
}

/**
 * Retiene UN renglón pagado que no se entrega: su caso `CREDIT_PACK_LINE_HELD` en la bandeja de casos de dinero, con el negocio en
 * su columna (sin ella la bandeja dice «Sin negocio») y el folio de la cuenta. createMany + skipDuplicates = INSERT … ON CONFLICT DO
 * NOTHING (molde `giftCardAnomaly.ts`): un P2002 dentro de la transacción la dejaría abortada, y retener dos veces no deja dos casos
 * (uno ya retenido se queda con su motivo). `true` = el caso es nuevo.
 */
export async function retenerRenglonDePaqueteEnTx(
  tx: Prisma.TransactionClient,
  p: { venueId: string; orderId: string; orderItemId: string; creditPackId: string | null; motivo: string },
): Promise<boolean> {
  const cuenta = await tx.order.findFirst({ where: { id: p.orderId, venueId: p.venueId }, select: { orderNumber: true } })
  const insertadas = await tx.moneyAnomaly.createMany({
    data: [
      {
        category: CREDIT_PACK_LINE_HELD,
        stripeEventId: `order-item:${p.orderItemId}`,
        venueId: p.venueId,
        expectedState: {
          venueId: p.venueId,
          orderId: p.orderId,
          orderItemId: p.orderItemId,
          creditPackId: p.creditPackId,
          folio: cuenta?.orderNumber ?? null,
        },
        observedState: { motivo: p.motivo },
      },
    ],
    skipDuplicates: true,
  })
  if (insertadas.count === 0) return false
  logger.error('🚨 [CREDIT PACK] Renglón pagado que no se puede entregar: queda retenido', {
    venueId: p.venueId,
    orderId: p.orderId,
    orderItemId: p.orderItemId,
    motivo: p.motivo,
  })
  return true
}

/**
 * Entrega, UNA vez, los paquetes que venden los renglones de una orden ya pagada. Va DENTRO de la transacción que la deja
 * pagada. Nunca lee `CreditPackItem` ni el precio, la vigencia o `active` vigentes: sólo la foto, más la identidad del paquete
 * y de los productos (los que sigan siendo del negocio de la orden; un producto archivado se entrega igual).
 *
 * Idempotente: `FOR UPDATE` sobre los renglones serializa dos entregas de la misma orden, y `CreditPackPurchase.orderItemId`
 * único deja a lo más una compra por renglón. Lo imposible de entregar queda retenido con UNA anomalía por renglón.
 */
export async function fulfillCreditPacksForOrder(
  tx: TxConReintento,
  orderId: string,
  opts: { soloRenglones?: ReadonlyArray<string> } = {},
): Promise<{ delivered: number; skipped: number; held: number }> {
  await tx.$queryRaw`SELECT id FROM "OrderItem" WHERE "orderId" = ${orderId} AND "creditPackId" IS NOT NULL FOR UPDATE`

  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: {
      venueId: true,
      customerId: true,
      items: {
        where: { creditPackId: { not: null } },
        select: {
          id: true,
          quantity: true,
          total: true,
          creditPackId: true,
          creditPackSnapshot: true,
          creditPackPurchase: { select: { id: true } },
        },
      },
    },
  })
  if (!order) throw new NotFoundError('Orden no encontrada')

  const result = { delivered: 0, skipped: 0, held: 0 }
  // D18: `soloRenglones` = los que ya pasaron las condiciones de la entrega del folio (`entregaDelFolio.ts`), bajo el mismo candado.
  const elegidos = opts.soloRenglones ? order.items.filter(l => opts.soloRenglones!.includes(l.id)) : order.items
  const pendientes = elegidos.filter(l => !l.creditPackPurchase)
  result.skipped = elegidos.length - pendientes.length
  if (pendientes.length === 0) return result

  const lineas = pendientes.map(l => ({ linea: l, foto: CreditPackSnapshotSchema.safeParse(l.creditPackSnapshot) }))
  const fotos = lineas.flatMap(l => (l.foto.success ? [l.foto.data] : []))
  // Sólo identidad (el editor nunca cambia id ni venueId), en dos consultas para todos los renglones.
  const packIds = [...new Set(fotos.map(f => f.creditPackId))]
  const productIds = [...new Set(fotos.flatMap(f => f.items.flatMap(i => [i.productId, ...(i.alsoProductIds ?? [])])))]
  const packsDelVenue = new Set(
    (packIds.length
      ? await tx.creditPack.findMany({ where: { id: { in: packIds }, venueId: order.venueId }, select: { id: true }, take: packIds.length })
      : []
    ).map(p => p.id),
  )
  // SIN filtrar active/deletedAt: un producto archivado se entrega igual; sólo falta si se borró de verdad o es de otro negocio.
  const productosDelVenue = new Set(
    (productIds.length
      ? await tx.product.findMany({
          where: { id: { in: productIds }, venueId: order.venueId },
          select: { id: true },
          take: productIds.length,
        })
      : []
    ).map(p => p.id),
  )
  // La titular de cada renglón y si es clienta del negocio de la orden (D18: la de la tienda puede no ser el cliente de la cuenta).
  // ponytail: una lectura por renglón de paquete (un folio no repite paquete); en lote si un folio llegara a traer muchos.
  const titulares = new Map<string, string | null>()
  for (const { linea } of lineas) {
    titulares.set(linea.id, await titularDelRenglonEnTx(tx, { orderItemId: linea.id, orderCustomerId: order.customerId }))
  }
  const idsDeTitulares = [...new Set([...titulares.values()].filter((id): id is string => id != null))]
  const clientasDelVenue = new Set(
    (idsDeTitulares.length
      ? await tx.customer.findMany({
          where: { id: { in: idsDeTitulares }, venueId: order.venueId },
          select: { id: true },
          take: idsDeTitulares.length,
        })
      : []
    ).map(c => c.id),
  )

  for (const { linea, foto } of lineas) {
    // El primer motivo que aplique. Cambiar o quitar productos del paquete NO es motivo: se entrega la foto.
    const revisar = (): { motivo: string } | { f: CreditPackSnapshot; customerId: string; items: RenglonVendido[] } => {
      if (!foto.success) return { motivo: 'foto inválida' }
      if (foto.data.creditPackId !== linea.creditPackId) return { motivo: 'la foto es de otro paquete' }
      if (linea.quantity !== 1) return { motivo: `cantidad ${linea.quantity} (se vende de uno en uno)` }
      const titular = titulares.get(linea.id) ?? null
      if (!titular) return { motivo: 'la orden no tiene clienta' }
      if (!clientasDelVenue.has(titular)) return { motivo: 'la titular no es clienta del negocio' }
      if (!packsDelVenue.has(foto.data.creditPackId)) return { motivo: 'el paquete no es del negocio de la orden' }
      const items = foto.data.items.flatMap(i => {
        const clases = clasesAEntregar(i, id => productosDelVenue.has(id))
        return clases ? [{ id: null, ...clases, quantity: i.quantity, unlimited: i.unlimited }] : []
      })
      if (items.length !== foto.data.items.length) return { motivo: 'un producto de la foto no es del negocio de la orden' }
      return { f: foto.data, customerId: titular, items }
    }
    const r = revisar()

    if ('motivo' in r) {
      await retenerRenglonDePaqueteEnTx(tx, {
        venueId: order.venueId,
        orderId,
        orderItemId: linea.id,
        creditPackId: linea.creditPackId,
        motivo: r.motivo,
      })
      result.held++
      continue
    }

    const { f, customerId, items } = r
    const compra = await grantPackInTx(tx, {
      pack: {
        id: f.creditPackId,
        venueId: order.venueId,
        price: new Prisma.Decimal(f.price),
        active: true,
        validityDays: f.validityDays,
        validityStartsOnFirstClass: f.validityStartsOnFirstClass === true,
        maxPerCustomer: null,
        items,
      },
      venueId: order.venueId,
      customerId,
      amountPaid: linea.total,
      orderItemId: linea.id,
      countSpend: false,
    })
    await tx.activityLog.create({
      data: {
        venueId: order.venueId,
        action: 'CREDIT_PACK_DELIVERED_FROM_ORDER',
        entity: 'CreditPackPurchase',
        entityId: compra.id,
        data: {
          orderId,
          orderItemId: linea.id,
          creditPackId: f.creditPackId,
          customerId,
          amountPaid: linea.total.toFixed(2),
        },
      },
    })
    result.delivered++
  }

  return result
}
