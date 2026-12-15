import { CreditPurchaseStatus, Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { cuentaPagadaYViva } from '@/services/creditPacks/entregaDelFolio'
import { TOPES_POR_ORDEN } from '@/services/fiscal/librosDeOrdenes'
import { dineroDeLaCuenta } from '@/services/giftCards/giftCardLedger'
import { centavosDevueltosPorComponente } from '@/services/shared/devueltoDeUnCobro'
import { FULL_PAYMENT_TOLERANCE } from '@/services/shared/orderBalance'

/**
 * El dinero del paquete está apartado (hz:433063d4:D18, diseño §3.3): después de cualquier salida de dinero de una cuenta con
 * renglón de paquete, lo que la cuenta conserva de venta alcanza para lo que les queda a sus paquetes vivos. Aquí viven lo apartado,
 * la regla (el tope) y el caso de la cuenta `CREDIT_PACK_UNBACKED`, que sale de los números y no de los eventos. Una cuenta sin
 * renglón de paquete sale con una sola lectura barata (`null` / `NO_APLICA`): se porta exactamente como hoy.
 */

export const CREDIT_PACK_UNBACKED = 'CREDIT_PACK_UNBACKED' as const
export const llaveDelCasoDelPaquete = (orderId: string) => `paquete-sin-respaldo:${orderId}`

type Cuenta = { venueId: string; orderId: string }

const centavos = (d: Prisma.Decimal | string | number) => new Prisma.Decimal(d).mul(100).toDecimalPlaces(0).toNumber()
/** La tolerancia de centavo con que se cierra la cuenta (`orderBalance.ts`): un folio de $1,000 pagado con $999.99 no rompe la regla. */
const TOLERANCIA_CENTS = centavos(FULL_PAYMENT_TOLERANCE)
const PLAZO_MS = 3 * 24 * 60 * 60 * 1000

export interface RenglonApartado {
  orderItemId: string
  name: string
  totalCents: number
  devueltoPorLaPuertaCents: number
  compra: { id: string; status: CreditPurchaseStatus } | null
  retenido: boolean
}

async function tienePaquete(tx: Prisma.TransactionClient, p: Cuenta): Promise<boolean> {
  const renglon = await tx.orderItem.findFirst({
    where: { orderId: p.orderId, creditPackId: { not: null }, order: { venueId: p.venueId } },
    select: { id: true },
  })
  return renglon !== null
}

/**
 * Lo devuelto de cada renglón por renglones (`refundedItems` de las devoluciones COMPLETED, las mismas que resta `dineroDeLaCuenta`),
 * sumado en la base y sólo para los renglones dados. La ÚNICA suma de «lo devuelto del paquete»: el panel de la compra la reúsa.
 * Centavos por `orderItemId`; un renglón sin devoluciones no aparece.
 */
export async function devueltoPorRenglon(
  db: Pick<Prisma.TransactionClient, '$queryRaw'>,
  p: { venueId: string; orderIds: string[]; lineIds: string[] },
): Promise<Map<string, number>> {
  const devuelto = new Map<string, number>()
  if (p.lineIds.length === 0) return devuelto
  const filas = await db.$queryRaw<Array<{ orderItemId: string; cents: Prisma.Decimal }>>(Prisma.sql`
      SELECT e->>'orderItemId' AS "orderItemId",
             SUM(CASE WHEN jsonb_typeof(e->'amountCents') = 'number' THEN (e->>'amountCents')::numeric
                      WHEN jsonb_typeof(e->'amount') = 'number' THEN round((e->>'amount')::numeric * 100)
                      ELSE 0 END) AS cents
      FROM "Payment" p,
           jsonb_array_elements(CASE WHEN jsonb_typeof(p."processorData"->'refundedItems') = 'array'
                                     THEN p."processorData"->'refundedItems' ELSE '[]'::jsonb END) e
      WHERE p."venueId" = ${p.venueId} AND p."orderId" IN (${Prisma.join(p.orderIds)})
        AND p.type = 'REFUND' AND p.status = 'COMPLETED'
        AND e->>'orderItemId' IN (${Prisma.join(p.lineIds)})
      GROUP BY 1`)
  for (const f of filas) devuelto.set(f.orderItemId, Number(f.cents))
  return devuelto
}

async function leerApartado(tx: Prisma.TransactionClient, p: Cuenta) {
  const cuenta = await tx.order.findFirst({
    where: { id: p.orderId, venueId: p.venueId },
    select: {
      orderNumber: true,
      paymentStatus: true,
      status: true,
      items: {
        where: { creditPackId: { not: null } },
        orderBy: { id: 'asc' },
        select: { id: true, productName: true, total: true, creditPackPurchase: { select: { id: true, status: true } } },
      },
    },
  })
  const lineas = cuenta?.items ?? []
  const devuelto = await devueltoPorRenglon(tx, { venueId: p.venueId, orderIds: [p.orderId], lineIds: lineas.map(l => l.id) })
  const pagada = cuentaPagadaYViva(cuenta)
  const renglones: RenglonApartado[] = lineas.map(l => ({
    orderItemId: l.id,
    name: l.productName ?? '',
    totalCents: centavos(l.total),
    devueltoPorLaPuertaCents: devuelto.get(l.id) ?? 0,
    compra: l.creditPackPurchase,
    retenido: pagada && !l.creditPackPurchase,
  }))
  // Aparta el renglón entregado (compra viva, aunque la cuenta ya no diga PAID: las clases existen) o retenido; una compra REFUNDED
  // ya no da clases. Sin pagar, o anulada, no hay retenido: lo que no se entrega tampoco se aparta.
  const apartadoCents = renglones
    .filter(r => r.retenido || (r.compra !== null && r.compra.status !== 'REFUNDED'))
    .reduce((s, r) => s + Math.max(0, r.totalCents - r.devueltoPorLaPuertaCents), 0)
  return { apartadoCents, renglones, folio: cuenta?.orderNumber ?? null }
}

/**
 * Lo que le queda a cada renglón de paquete entregado o retenido cuya compra no está `REFUNDED`: su total menos lo devuelto de ese
 * renglón por renglones (sólo devoluciones COMPLETED, las mismas que resta `dineroDeLaCuenta`). **Retenido** = la cuenta está PAID y
 * viva (`cuentaPagadaYViva`, la condición (1) de la entrega) y el renglón no tiene compra: se deduce de la cuenta y la compra, no del
 * caso `CREDIT_PACK_LINE_HELD` (si alguien cerrara ese caso, la protección no se pierde). Una cuenta todavía sin pagar, o anulada,
 * aparta 0 por sus renglones sin compra.
 */
export async function apartadoDelPaqueteEnTx(
  tx: Prisma.TransactionClient,
  p: Cuenta,
): Promise<{ apartadoCents: number; renglones: RenglonApartado[] }> {
  const { apartadoCents, renglones } = await leerApartado(tx, p)
  return { apartadoCents, renglones }
}

/**
 * La regla: lo que el paquete todavía pide = `max(0, apartado − absorbido)`; el tope (lo más que se puede devolver de la venta sin
 * «Devolver paquete») = `conservado − pide`. Se rompe si el paquete pide algo y el tope pasa de la tolerancia de centavo.
 */
export function reglaDelPaquete(n: { conservadoVentaCents: number; apartadoCents: number; absorbidoCents: number }): {
  pideCents: number
  topeCents: number
  rota: boolean
  faltanteCents: number
} {
  const pideCents = Math.max(0, n.apartadoCents - n.absorbidoCents)
  const topeCents = n.conservadoVentaCents - pideCents
  const rota = pideCents > 0 && topeCents < -TOLERANCIA_CENTS
  return { pideCents, topeCents, rota, faltanteCents: rota ? -topeCents : 0 }
}

export type EstadoDelPaquete = ReturnType<typeof reglaDelPaquete> & {
  conservadoVentaCents: number
  apartadoCents: number
  absorbidoCents: number
  renglones: RenglonApartado[]
  folio: string | null
}

/** Los números de la regla de una cuenta, bajo el candado de quien llama. `null` = la cuenta no tiene renglón de paquete. */
export async function estadoDelPaqueteEnTx(tx: Prisma.TransactionClient, p: Cuenta): Promise<EstadoDelPaquete | null> {
  if (!(await tienePaquete(tx, p))) return null
  const { apartadoCents, renglones, folio } = await leerApartado(tx, p)
  const { conservado } = await dineroDeLaCuenta(tx, p)
  const absorcion = await tx.folioPackAbsorption.findFirst({
    where: { orderId: p.orderId, venueId: p.venueId },
    select: { absorbedCents: true },
  })
  const numeros = { conservadoVentaCents: centavos(conservado), apartadoCents, absorbidoCents: absorcion?.absorbedCents ?? 0 }
  return { ...numeros, ...reglaDelPaquete(numeros), renglones, folio }
}

/** ¿`ventaCents` de venta pasan del tope de la cuenta? La ÚNICA comparación: la usan el escritor común (`writeRefundInTx`) y quien avisa antes. */
export const pasaDelTope = (estado: Pick<EstadoDelPaquete, 'topeCents'>, ventaCents: number): boolean =>
  ventaCents > Math.max(0, estado.topeCents)

/** `pasaDelTope` para quien debe saberlo ANTES de escribir: el Cambio con su diferencia en la terminal. Sin renglón de paquete, nunca. */
export async function pasaDelTopeDelPaqueteEnTx(tx: Prisma.TransactionClient, p: Cuenta & { ventaCents: number }): Promise<boolean> {
  const estado = await estadoDelPaqueteEnTx(tx, p)
  return estado !== null && pasaDelTope(estado, p.ventaCents)
}

/**
 * ¿Un reembolso por importe de ese cobro tocaría el dinero del paquete? Lo que contestará `issueRefund` al confirmar (sin propina pedida a
 * mano: la venta se topa y lo demás sale de la propina que le queda al cobro), para la vista previa: sin candados y sin escribir. Sin
 * renglón de paquete, nunca, con una sola lectura.
 * No promete lo mismo que `issueRefund` en un cobro con devoluciones viejas sin clasificar (su venta y su propina no se saben por separado).
 */
export async function reembolsoTocaElPaquete(
  db: Prisma.TransactionClient,
  p: Cuenta & { paymentId: string; propinaCents: number; refundCents: number },
): Promise<boolean> {
  const estado = await estadoDelPaqueteEnTx(db, p)
  if (!estado) return false
  const devoluciones = await db.payment.findMany({
    where: { venueId: p.venueId, type: 'REFUND', processorData: { path: ['originalPaymentId'], equals: p.paymentId } },
    select: { amount: true, tipAmount: true, status: true },
    take: TOPES_POR_ORDEN.movimientos,
  })
  const propinaQueQueda = Math.max(0, p.propinaCents - centavosDevueltosPorComponente(devoluciones).tipCents)
  return pasaDelTope(estado, p.refundCents - Math.min(p.refundCents, propinaQueQueda))
}

/**
 * El caso de la cuenta, recalculado con los números de ahora. Quien llama ya tomó el candado de la cuenta; aquí se toma la fila del
 * caso `FOR UPDATE` por su llave y se crea, se reabre o se cierra según la regla (sin `abrirCasos`, que salta las llaves que ya
 * existen). Abierto y todavía roto: se actualizan su monto y sus números, sin plazo nuevo. Reabrir renueva el plazo de 3 días, limpia el
 * escalado y deja la decisión anterior en `observedState.historial`. Cerrar: `EXPLICADO`, por quien llama o el sistema.
 */
export async function recalcularCasoDelPaqueteEnTx(
  tx: Prisma.TransactionClient,
  p: Cuenta & { motivo: string; staffId?: string | null },
): Promise<'ABIERTO' | 'REABIERTO' | 'CERRADO' | 'SIN_CAMBIO' | 'NO_APLICA'> {
  const estado = await estadoDelPaqueteEnTx(tx, p)
  if (!estado) return 'NO_APLICA'
  const llave = llaveDelCasoDelPaquete(p.orderId)
  const tomar = async () => {
    const [fila] = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT id FROM "MoneyAnomaly" WHERE "stripeEventId" = ${llave} AND category = ${CREDIT_PACK_UNBACKED} FOR UPDATE`)
    return fila ? tx.moneyAnomaly.findUniqueOrThrow({ where: { id: fila.id } }) : null
  }
  const numeros = {
    amount: new Prisma.Decimal(estado.faltanteCents).div(100),
    expectedState: {
      venueId: p.venueId,
      orderId: p.orderId,
      folio: estado.folio,
      conservadoVentaCents: estado.conservadoVentaCents,
      apartadoCents: estado.apartadoCents,
      absorbidoCents: estado.absorbidoCents,
    },
  }

  let caso = await tomar()
  if (!caso) {
    if (!estado.rota) return 'SIN_CAMBIO'
    const { count } = await tx.moneyAnomaly.createMany({
      data: [
        {
          category: CREDIT_PACK_UNBACKED,
          stripeEventId: llave,
          venueId: p.venueId,
          ...numeros,
          observedState: { motivo: p.motivo, historial: [] },
        },
      ],
      skipDuplicates: true,
    })
    if (count === 1) {
      logger.warn('🚨 [CREDIT PACK] Folio con paquete sin respaldo: se abre su caso', { ...numeros.expectedState, motivo: p.motivo })
      return 'ABIERTO'
    }
    // Alguien la creó sin el candado de la cuenta: se sigue con la fila que ya existe.
    caso = await tomar()
    if (!caso) throw new Error(`El caso ${llave} no se pudo crear ni leer`)
  }

  if (caso.resolvedAt === null) {
    if (estado.rota) {
      await tx.moneyAnomaly.update({ where: { id: caso.id }, data: numeros })
      return 'SIN_CAMBIO'
    }
    await tx.moneyAnomaly.update({
      where: { id: caso.id },
      data: { resolvedAt: new Date(), resolvedBy: p.staffId ?? 'SYSTEM', resolutionKind: 'EXPLICADO', resolution: p.motivo },
    })
    return 'CERRADO'
  }

  if (!estado.rota) return 'SIN_CAMBIO'
  const observado = (caso.observedState ?? {}) as { historial?: unknown[] }
  const historial = [
    ...(Array.isArray(observado.historial) ? observado.historial : []),
    {
      resolvedAt: caso.resolvedAt.toISOString(),
      resolvedBy: caso.resolvedBy,
      resolutionKind: caso.resolutionKind,
      resolution: caso.resolution,
    },
  ]
  await tx.moneyAnomaly.update({
    where: { id: caso.id },
    data: {
      ...numeros,
      observedState: { ...observado, motivo: p.motivo, historial } as Prisma.InputJsonValue,
      resolvedAt: null,
      resolvedBy: null,
      resolutionKind: null,
      resolution: null,
      dueAt: new Date(Date.now() + PLAZO_MS),
      escalatedAt: null,
    },
  })
  logger.warn('🚨 [CREDIT PACK] Folio con paquete sin respaldo: se reabre su caso', { ...numeros.expectedState, motivo: p.motivo })
  return 'REABIERTO'
}
