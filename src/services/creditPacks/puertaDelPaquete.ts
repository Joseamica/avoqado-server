import { CreditPurchaseStatus, PaymentType, Prisma } from '@prisma/client'
import { NotFoundError } from '@/errors/AppError'
import { estadoDelPaqueteEnTx } from '@/services/creditPacks/paqueteEnElFolio'
import { devolucionesDeLaCuentaEnTx } from '@/services/dashboard/refund.dashboard.service'
import { isExchangeCreditTenderKind } from '@/services/exchanges/exchangePredicates'
import { TOPES_POR_ORDEN } from '@/services/fiscal/librosDeOrdenes'
import { isGiftCardTenderKind } from '@/services/giftCards/giftCardPredicados'
import {
  decidirDestinoDelReembolso,
  esTenderDeSaldo,
  type DestinoEfectivo,
  type PermisoDeReembolso,
} from '@/services/shared/destinoDelReembolso'
import { centavosDevueltosPorComponente, centavosYaDevueltos } from '@/services/shared/devueltoDeUnCobro'
import { ETIQUETA_METODO, pesosACentavos, ultimosCuatro } from '@/services/shared/receiptLayout/prismaAdapter'
import { soloSaldoEfectivo } from '@/services/storeCredit/soloSaldoEfectivo'
import { opcionDeSaldoAFavor, soloSaldoLoImpide } from '@/services/storeCredit/storeCreditRefund.service'
import { devolverConEfectivo, esCobroConTarjeta, seDevuelveEnTerminal, type CobroParaDevolver } from '@/services/tpv/terminalRefundTarget'
import prisma from '@/utils/prismaClient'

/**
 * La puerta del paquete en el folio (hz:433063d4:D18, diseño §4): lo único que devuelve o retira un paquete vendido en la tienda.
 * Aquí empieza por lo que el panel necesita saber; los botones releen todo bajo el candado de la cuenta.
 */

/** Lo que se guarda en `CreditPackPurchase.refundDecision` al devolver o retirar el paquete. Nunca sale crudo en una respuesta. */
export interface DecisionDelPaquete {
  origen: 'PUERTA' | 'RETIRAR' | 'POR_FUERA'
  staffId: string
  at: string
  importeCents: number
  clasesRetiradas: Array<{ productId: string; cantidad: number | null }>
  faltanteVistoCents: number | null
  /** Las devoluciones de la cuenta que ya existían al retirar: lo que llega después se reconoce por id, no por hora. */
  devolucionesAlRetirar: string[]
}

/** El contrato con el panel (`avoqado-web-dashboard/src/services/creditPackFolio.service.ts`). Todo en centavos. */
export type EstadoDelPaqueteEnElFolio = {
  puede: { devolver: boolean; retirar: boolean; absorber: boolean; quitarAviso: boolean }
  caso: null | {
    faltanteCents: number
    conservadoVentaCents: number
    pideCents: number
    evidencia: Array<{ refundPaymentId: string; amountCents: number; at: string; terminal: string | null; last4: string | null }>
  }
  avisos: Array<{ id: string; amountCents: number; at: string }>
  /** Todas las de la cuenta: la hoja las manda de vuelta como `devolucionesDelFolioVistas`. */
  devolucionesDelFolio: Array<{ refundPaymentId: string; amountCents: number; at: string; deLaPuerta: boolean }>
  paquetes: Array<{
    orderItemId: string
    name: string
    totalCents: number
    devueltoCents: number
    estado: 'SIN_PAGAR' | 'RETENIDO' | 'ENTREGADO' | 'DEVUELTO'
    devueltoFueraDespuesDelRetiroCents: number
    devolverMas: boolean
    compra: null | {
      id: string
      status: CreditPurchaseStatus
      clases: Array<{ productId: string; nombre: string; total: number | null; restantes: number | null }>
      ilimitado: boolean
      vencido: boolean
      /** Cuántos `CreditTransaction` tiene: sube con cada uso, también de un ilimitado. El panel lo regresa como `movimientosVistos`. */
      movimientos: number
    }
    sugeridoCents: number | null
    cobros: Array<{
      paymentId: string
      metodo: string
      etiqueta: string
      last4: string | null
      quedanVentaCents: number
      quedanPropinaCents: number
      destinos: Array<{ destino: DestinoEfectivo; permisoRequerido: PermisoDeReembolso }>
      porFuera: boolean
      devolucionesPrevias: Array<{ refundPaymentId: string; amountCents: number; quien: string | null; origen: string; at: string }>
    }>
  }>
}
type PaqueteEnElFolio = EstadoDelPaqueteEnElFolio['paquetes'][number]
type CobroEnElFolio = PaqueteEnElFolio['cobros'][number]

const SELECT_DEVOLUCION = {
  id: true,
  amount: true,
  tipAmount: true,
  status: true,
  createdAt: true,
  processor: true,
  processorData: true,
  maskedPan: true,
  createdByDeviceUid: true,
  processedBy: { select: { firstName: true, lastName: true } },
  terminal: { select: { name: true } },
} satisfies Prisma.PaymentSelect

const SELECT_COBRO = {
  id: true,
  amount: true,
  tipAmount: true,
  processorData: true,
  maskedPan: true,
  tenderLabel: true,
  // Lo que leen las reglas de destino (`CobroParaDevolver`).
  method: true,
  source: true,
  externalSource: true,
  tenderSatFormaPago: true,
  fundsFlow: true,
  tenderTypeId: true,
  tenderCountsAsCash: true,
  cashMachineRef: true,
  tenderType: { select: { systemKind: true } },
} satisfies Prisma.PaymentSelect

const SELECT_COMPRA = {
  id: true,
  orderItemId: true,
  status: true,
  expiresAt: true,
  refundDecision: true,
  itemBalances: {
    orderBy: { id: 'asc' },
    select: { productId: true, originalQuantity: true, remainingQuantity: true, unlimited: true, product: { select: { name: true } } },
  },
  _count: { select: { transactions: true } },
} satisfies Prisma.CreditPackPurchaseSelect
type Compra = Prisma.CreditPackPurchaseGetPayload<{ select: typeof SELECT_COMPRA }>

function leerDevolucion(fila: Prisma.PaymentGetPayload<{ select: typeof SELECT_DEVOLUCION }>) {
  const datos = (fila.processorData ?? {}) as { originalPaymentId?: string; dePaquete?: 'PUERTA' | 'POR_FUERA' }
  const ventaCents = Math.abs(pesosACentavos(fila.amount))
  // El escritor del panel, el POS y el MCP siempre escribe `dashboard`; la terminal, su procesador (`recordRefund`).
  const deLaTerminal = fila.processor !== 'dashboard'
  return {
    fila,
    originalPaymentId: datos.originalPaymentId,
    deLaPuerta: datos.dePaquete !== undefined,
    ventaCents,
    amountCents: ventaCents + Math.abs(pesosACentavos(fila.tipAmount)),
    at: fila.createdAt.toISOString(),
    quien: [fila.processedBy?.firstName, fila.processedBy?.lastName].filter(Boolean).join(' ') || null,
    deLaTerminal,
    // ponytail: sólo ANDROID y WINDOWS dejan su aparato; una del iPad o del MCP sale como «Panel» hasta que guarden su origen.
    origen: deLaTerminal ? 'Terminal' : datos.dePaquete === 'POR_FUERA' ? 'Por fuera' : fila.createdByDeviceUid ? 'POS' : 'Panel',
  }
}
type Devolucion = ReturnType<typeof leerDevolucion>

const MEDIOS = [undefined, 'CASH', 'BANK_TRANSFER', 'STORE_CREDIT'] as const

/**
 * A dónde se puede devolver este cobro desde el panel y qué permiso pide cada destino: lo que admite `decidirDestinoDelReembolso`, sin lo
 * que de todos modos rechaza el POST (la tarjeta de la terminal por el mismo medio, el saldo a favor sin llaves, «Sólo saldo a favor»)
 * y sin repetir el mismo medio con otro nombre (escoger «Efectivo» sobre un cobro en efectivo).
 */
function destinosDelCobro(cobro: CobroParaDevolver, storeCreditOnly: boolean): CobroEnElFolio['destinos'] {
  const destinos = new Map<DestinoEfectivo, PermisoDeReembolso>()
  for (const medio of MEDIOS) {
    if (medio === undefined && seDevuelveEnTerminal(cobro)) continue
    if (medio === 'STORE_CREDIT' && !opcionDeSaldoAFavor(cobro).available) continue
    if ((medio === 'CASH' || medio === 'BANK_TRANSFER') && devolverConEfectivo(cobro, medio) === undefined) continue
    const pagadoConSaldo = isGiftCardTenderKind(cobro.tenderSystemKind)
    if (soloSaldoLoImpide({ storeCreditOnly, reason: 'RETURNED_GOODS', refundMethod: medio, pagadoConSaldo })) continue
    const decision = decidirDestinoDelReembolso({
      entrada: 'PANEL',
      origen: cobro.cashMachineRef ? 'MAQUINA' : 'ORDINARIO',
      medio,
      esCreditoDeCambio: isExchangeCreditTenderKind(cobro.tenderSystemKind),
      esSaldo: esTenderDeSaldo(cobro.tenderSystemKind),
      cobro,
    })
    if (decision.admitido) destinos.set(decision.destinoEfectivo, decision.permisoRequerido)
  }
  return [...destinos].map(([destino, permisoRequerido]) => ({ destino, permisoRequerido }))
}

function leerCobro(
  fila: Prisma.PaymentGetPayload<{ select: typeof SELECT_COBRO }>,
  devoluciones: Devolucion[],
  storeCreditOnly: boolean,
): CobroEnElFolio {
  const cobro: CobroParaDevolver = { ...fila, tenderSystemKind: fila.tenderType?.systemKind ?? null }
  const suyas = devoluciones.filter(d => d.originalPaymentId === fila.id)
  // Las mismas cuentas que `bloquearCobroParaReembolso`, sin candado: venta y propina por separado, y un histórico sin clasificar topa el
  // total. Lo apartado por una devolución a tarjeta de Stripe no aplica: un folio con paquete se paga en la caja.
  const filas = suyas.map(d => d.fila)
  const devuelto = centavosDevueltosPorComponente(filas)
  const total = centavosYaDevueltos({ processorData: fila.processorData, filas })
  const ventaCents = pesosACentavos(fila.amount)
  const propinaCents = pesosACentavos(fila.tipAmount)
  const queda = Math.max(0, ventaCents + propinaCents - total)
  const sinClasificar = total > devuelto.salesCents + devuelto.tipCents
  return {
    paymentId: fila.id,
    metodo: fila.method,
    etiqueta: fila.tenderLabel ?? ETIQUETA_METODO[fila.method] ?? 'Otro',
    last4: ultimosCuatro(fila.maskedPan),
    quedanVentaCents: sinClasificar ? queda : Math.min(queda, Math.max(0, ventaCents - devuelto.salesCents)),
    quedanPropinaCents: Math.min(queda, Math.max(0, propinaCents - devuelto.tipCents)),
    destinos: destinosDelCobro(cobro, storeCreditOnly),
    porFuera: esCobroConTarjeta(cobro),
    devolucionesPrevias: suyas.map(d => ({
      refundPaymentId: d.fila.id,
      amountCents: d.amountCents,
      quien: d.quien,
      origen: d.origen,
      at: d.at,
    })),
  }
}

const estaVencida = (c: Compra) => c.status === 'EXPIRED' || (c.expiresAt !== null && c.expiresAt <= new Date())

/** `total × clases sin usar ÷ clases del paquete`, centavos hacia abajo. `null` = el gerente escribe el importe. */
function sugeridoDe(totalCents: number, c: Compra): number | null {
  const clases = c.itemBalances.reduce((s, b) => s + b.originalQuantity, 0)
  const sinUsar = c.itemBalances.reduce((s, b) => s + Math.min(b.originalQuantity, b.remainingQuantity), 0)
  if (c.status === 'REFUNDED' || estaVencida(c) || clases === 0) return null
  if (sinUsar === clases) return totalCents
  return c.itemBalances.some(b => b.unlimited) ? null : Math.floor((totalCents * sinUsar) / clases)
}

/**
 * Lo que el panel enseña del paquete de un folio, en UNA foto de la base (REPEATABLE READ, sin candados) y sin escribir. Cada parte sale
 * según el permiso de quien pregunta (`puede`): la compra y el sugerido con `creditPacks:read`; los cobros, el caso, los avisos y las
 * devoluciones con `payments:read`; el estado de cada paquete y `puede`, siempre. Los números son informativos: cada botón los vuelve a
 * decidir bajo el candado de la cuenta. Una cuenta sin paquete sale vacía; la de otro negocio, 404.
 */
export async function estadoDelPaqueteEnElFolio(p: {
  venueId: string
  orderId: string
  puede: (permiso: string) => boolean
}): Promise<EstadoDelPaqueteEnElFolio> {
  const cuenta = { venueId: p.venueId, orderId: p.orderId }
  const leeCobros = p.puede('payments:read')
  const leePaquetes = p.puede('creditPacks:read')
  const devuelve = p.puede('payments:refund')
  const retira = p.puede('creditPacks:delete')
  const puede = { devolver: devuelve && retira, retirar: retira, absorber: retira && leeCobros, quitarAviso: devuelve }

  return prisma.$transaction(
    async tx => {
      if (!(await tx.order.findFirst({ where: { id: p.orderId, venueId: p.venueId }, select: { id: true } })))
        throw new NotFoundError('Cuenta no encontrada')
      const estado = await estadoDelPaqueteEnTx(tx, cuenta)
      if (!estado) return { puede, caso: null, avisos: [], devolucionesDelFolio: [], paquetes: [] }

      // Los ids salen de la MISMA lectura con que el POST compara `devolucionesDelFolioVistas`.
      const ids = await devolucionesDeLaCuentaEnTx(tx, p.venueId, p.orderId)
      const devoluciones = (
        await tx.payment.findMany({
          where: { ...cuenta, id: { in: ids } },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: ids.length,
          select: SELECT_DEVOLUCION,
        })
      ).map(leerDevolucion)
      const completadas = devoluciones.filter(d => d.fila.status === 'COMPLETED')

      const ajustes = await tx.venueSettings.findUnique({ where: { venueId: p.venueId }, select: { storeCreditOnly: true } })
      const cobros = (
        await tx.payment.findMany({
          where: { ...cuenta, status: 'COMPLETED', OR: [{ type: null }, { type: { not: PaymentType.REFUND } }] },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: TOPES_POR_ORDEN.movimientos,
          select: SELECT_COBRO,
        })
      ).map(fila => leerCobro(fila, completadas, soloSaldoEfectivo(ajustes?.storeCreditOnly)))

      const renglones = estado.renglones.map(r => r.orderItemId)
      const compras = new Map(
        (
          await tx.creditPackPurchase.findMany({
            where: { venueId: p.venueId, orderItemId: { in: renglones } },
            take: renglones.length,
            select: SELECT_COMPRA,
          })
        ).map(c => [c.orderItemId, c]),
      )
      const avisos = leeCobros
        ? await tx.folioPackNotice.findMany({
            where: { ...cuenta, dismissedAt: null },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            take: TOPES_POR_ORDEN.movimientos,
            select: { id: true, amountCents: true, createdAt: true },
          })
        : []

      const paquetes = estado.renglones.map((r): PaqueteEnElFolio => {
        const compra = compras.get(r.orderItemId) ?? null
        const devuelta = compra?.status === 'REFUNDED'
        const decision = devuelta ? (compra.refundDecision as unknown as DecisionDelPaquete | null) : null
        const devueltoCents = r.devueltoPorLaPuertaCents
        return {
          orderItemId: r.orderItemId,
          name: r.name,
          totalCents: r.totalCents,
          devueltoCents,
          estado: compra ? (devuelta ? 'DEVUELTO' : 'ENTREGADO') : r.retenido ? 'RETENIDO' : 'SIN_PAGAR',
          devueltoFueraDespuesDelRetiroCents: decision
            ? completadas
                .filter(d => !d.deLaPuerta && !decision.devolucionesAlRetirar.includes(d.fila.id))
                .reduce((s, d) => s + d.amountCents, 0)
            : 0,
          devolverMas: decision?.origen === 'PUERTA' && devueltoCents < r.totalCents && cobros.some(c => c.quedanVentaCents > 0),
          compra:
            compra && leePaquetes
              ? {
                  id: compra.id,
                  status: compra.status,
                  clases: compra.itemBalances.map(b => ({
                    productId: b.productId,
                    nombre: b.product.name,
                    total: b.unlimited ? null : b.originalQuantity,
                    restantes: b.unlimited ? null : b.remainingQuantity,
                  })),
                  ilimitado: compra.itemBalances.some(b => b.unlimited),
                  vencido: estaVencida(compra),
                  movimientos: compra._count.transactions,
                }
              : null,
          sugeridoCents: !leePaquetes ? null : compra ? sugeridoDe(r.totalCents, compra) : r.retenido ? r.totalCents : null,
          cobros: leeCobros ? cobros : [],
        }
      })

      return {
        puede,
        // Sale de los números de ahora, no de la fila del caso: uno que ya no corresponde no se enseña.
        caso:
          leeCobros && estado.rota
            ? {
                faltanteCents: estado.faltanteCents,
                conservadoVentaCents: estado.conservadoVentaCents,
                pideCents: estado.pideCents,
                // Las devoluciones de la terminal que bajaron lo conservado (la pura propina no lo baja).
                evidencia: completadas
                  .filter(d => d.deLaTerminal && d.ventaCents > 0)
                  .map(d => ({
                    refundPaymentId: d.fila.id,
                    amountCents: d.amountCents,
                    at: d.at,
                    terminal: d.fila.terminal?.name ?? null,
                    last4: ultimosCuatro(d.fila.maskedPan),
                  })),
              }
            : null,
        avisos: avisos.map(a => ({ id: a.id, amountCents: a.amountCents, at: a.createdAt.toISOString() })),
        devolucionesDelFolio: leeCobros
          ? devoluciones.map(d => ({ refundPaymentId: d.fila.id, amountCents: d.amountCents, at: d.at, deLaPuerta: d.deLaPuerta }))
          : [],
        paquetes,
      }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
}
