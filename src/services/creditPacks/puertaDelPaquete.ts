import { CreditPurchaseStatus, PaymentType, Prisma } from '@prisma/client'
import { ConflictError, ForbiddenError, NotFoundError } from '@/errors/AppError'
import { cuentaPagadaYViva, entregarPaquetesSiProcedeEnTx } from '@/services/creditPacks/entregaDelFolio'
import { errorDePaquete, pesosSinSigno } from '@/services/creditPacks/erroresDelPaquete'
import {
  estadoDelPaqueteEnTx,
  recalcularCasoDelPaqueteEnTx,
  reglaDelPaquete,
  type EstadoDelPaquete,
} from '@/services/creditPacks/paqueteEnElFolio'
import { logAction } from '@/services/dashboard/activity-log.service'
import { bloquearCobroParaReembolso, devolucionesDeLaCuentaEnTx } from '@/services/dashboard/refund.dashboard.service'
import { isExchangeCreditTenderKind } from '@/services/exchanges/exchangePredicates'
import { TOPES_POR_ORDEN } from '@/services/fiscal/librosDeOrdenes'
import { isGiftCardTenderKind } from '@/services/giftCards/giftCardPredicados'
import { bloquearSaldosYComprasPorId } from '@/services/reservation/creditRedemption.service'
import { CREDIT_PACK_LINE_HELD, CreditPackSnapshotSchema, titularDelRenglonEnTx } from '@/services/shared/creditPacksOnPaidOrder'
import {
  decidirDestinoDelReembolso,
  errorDeNoAdmitido,
  esTenderDeSaldo,
  type DestinoEfectivo,
  type DondeIr,
  type PermisoDeReembolso,
} from '@/services/shared/destinoDelReembolso'
import { articulosDeLaDevolucion } from '@/services/shared/devolucionQuitaLealtad'
import { centavosDevueltosPorComponente, centavosYaDevueltos } from '@/services/shared/devueltoDeUnCobro'
import { VIGENCIA_DE_LA_LLAVE_MS } from '@/services/shared/llaveDelDescuentoDeMesa'
import { lockExistingOrderForPayment, ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { ETIQUETA_METODO, pesosACentavos, ultimosCuatro } from '@/services/shared/receiptLayout/prismaAdapter'
import { soloSaldoEfectivo } from '@/services/storeCredit/soloSaldoEfectivo'
import { issuePosRefund, opcionDeSaldoAFavor, soloSaldoLoImpide } from '@/services/storeCredit/storeCreditRefund.service'
import {
  devolverConEfectivo,
  esCobroConTarjeta,
  seDevuelveEnTerminal,
  type CobroParaDevolver,
  type DevolverCon,
} from '@/services/tpv/terminalRefundTarget'
import { operationHash } from '@/utils/operationHash'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'

/**
 * La puerta del paquete en el folio (hz:433063d4:D18, diseño §4): lo único que devuelve o retira un paquete vendido en la tienda.
 * Aquí empieza por lo que el panel necesita saber; los botones releen todo bajo el candado de la cuenta.
 */

/** Todo lo que pregunta la puerta: la ruta los lee juntos, con una sola lectura del puesto (`permisosEnElVenue`). */
export const PERMISOS_DEL_FOLIO = [
  'payments:read',
  'creditPacks:read',
  'creditPacks:delete',
  'payments:refund',
  'payments:refund-to-cash',
] as const
export type PermisoDelFolio = (typeof PERMISOS_DEL_FOLIO)[number]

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
    evidencia: Array<{
      refundPaymentId: string
      amountCents: number
      at: string
      terminal: string | null
      last4: string | null
      origen?: 'TERMINAL' | 'POR_FUERA'
      /** Quién la registró; sólo en las de fuera. */
      quien?: string | null
    }>
  }
  avisos: Array<{ id: string; amountCents: number; at: string }>
  /** Todas las de la cuenta: la hoja las manda de vuelta como `devolucionesDelFolioVistas`. */
  devolucionesDelFolio: Array<{ refundPaymentId: string; amountCents: number; at: string; deLaPuerta: boolean }>
  /**
   * Lo más que se puede devolver de la VENTA sin «Devolver paquete» (el tope de la regla, nunca negativo). Sin propina: el panel le suma la
   * que le quede al cobro. Sólo con `payments:read`.
   */
  topeSinPaqueteCents?: number
  /** Lo que el negocio lleva absorbido en esta cuenta, quiénes («Ana y Beto») y cuándo fue la última vez. `null` = nada. Sólo con `payments:read`. */
  absorcion?: { cents: number; quien: string | null; at: string } | null
  paquetes: Array<{
    orderItemId: string
    name: string
    totalCents: number
    /** 0 si no se ha devuelto nada y también si quien pregunta no puede ver los pagos (`payments:read`). */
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
    /** Lo que conviene devolver. Ya devuelto por la puerta: lo que falta de lo sugerido al retirar (con `payments:read`). `null` = a mano. */
    sugeridoCents: number | null
    cobros: Array<{
      paymentId: string
      metodo: string
      etiqueta: string
      last4: string | null
      quedanVentaCents: number
      quedanPropinaCents: number
      /**
       * La hora del cobro (`createdAt`, la misma que enseña «Pagos» en esa venta) y lo que se cobró (venta + propina): distinguen dos cobros
       * con la misma tarjeta. Opcionales para el panel.
       */
      at?: string
      totalCents?: number
      destinos: Array<{ destino: DestinoEfectivo; permisoRequerido: PermisoDeReembolso }>
      porFuera: boolean
      /** `true` sólo si es una tarjeta cobrada en una terminal de Avoqado: se devuelve ahí. `porFuera` también dice sí de otra terminal. */
      seDevuelveEnLaTerminal?: boolean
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
  createdAt: true,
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

const ORIGEN_DE_LA_PUERTA = { PUERTA: 'Panel', POR_FUERA: 'Por fuera' } as const

function leerDevolucion(fila: Prisma.PaymentGetPayload<{ select: typeof SELECT_DEVOLUCION }>) {
  const datos = (fila.processorData ?? {}) as { originalPaymentId?: string; dePaquete?: 'PUERTA' | 'POR_FUERA' }
  const ventaCents = Math.abs(pesosACentavos(fila.amount))
  // El escritor del panel, el POS y el MCP siempre escribe `dashboard`; la terminal, su procesador (`recordRefund`).
  const deLaTerminal = fila.processor !== 'dashboard'
  return {
    fila,
    originalPaymentId: datos.originalPaymentId,
    deLaPuerta: datos.dePaquete !== undefined,
    porFuera: datos.dePaquete === 'POR_FUERA',
    ventaCents,
    amountCents: ventaCents + Math.abs(pesosACentavos(fila.tipAmount)),
    at: fila.createdAt.toISOString(),
    quien: [fila.processedBy?.firstName, fila.processedBy?.lastName].filter(Boolean).join(' ') || null,
    deLaTerminal,
    // ponytail: sólo ANDROID y WINDOWS dejan su aparato; sin él (el panel, un iPad o el MCP) no se sabe cuál fue y se dice «Panel o POS».
    origen: deLaTerminal
      ? 'Terminal'
      : datos.dePaquete
        ? ORIGEN_DE_LA_PUERTA[datos.dePaquete]
        : fila.createdByDeviceUid
          ? 'POS'
          : 'Panel o POS',
  }
}
type Devolucion = ReturnType<typeof leerDevolucion>

const MEDIOS = [undefined, 'CASH', 'BANK_TRANSFER', 'STORE_CREDIT'] as const

const cobroParaDevolver = (fila: Prisma.PaymentGetPayload<{ select: typeof SELECT_COBRO }>): CobroParaDevolver => ({
  ...fila,
  tenderSystemKind: fila.tenderType?.systemKind ?? null,
})

/** LA decisión de a dónde sale y qué permiso pide, con las entradas de un cobro del panel: la usan el GET y el POST. */
const decidirDestino = (cobro: CobroParaDevolver, medio: DevolverCon | undefined) =>
  decidirDestinoDelReembolso({
    entrada: 'PANEL',
    // `CADENA_DE_MAQUINA` (un crédito de Cambio cuya raíz es la máquina) hoy no puede pagar un folio de la tienda.
    origen: cobro.cashMachineRef ? 'MAQUINA' : 'ORDINARIO',
    medio,
    esCreditoDeCambio: isExchangeCreditTenderKind(cobro.tenderSystemKind),
    esSaldo: esTenderDeSaldo(cobro.tenderSystemKind),
    cobro,
  })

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
    const decision = decidirDestino(cobro, medio)
    if (decision.admitido) destinos.set(decision.destinoEfectivo, decision.permisoRequerido)
  }
  return [...destinos].map(([destino, permisoRequerido]) => ({ destino, permisoRequerido }))
}

function leerCobro(
  fila: Prisma.PaymentGetPayload<{ select: typeof SELECT_COBRO }>,
  devoluciones: Devolucion[],
  storeCreditOnly: boolean,
): CobroEnElFolio {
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
    at: fila.createdAt.toISOString(),
    totalCents: ventaCents + propinaCents,
    destinos: destinosDelCobro(cobroParaDevolver(fila), storeCreditOnly),
    porFuera: esCobroConTarjeta(fila),
    seDevuelveEnLaTerminal: seDevuelveEnTerminal(fila),
    devolucionesPrevias: suyas.map(d => ({
      refundPaymentId: d.fila.id,
      amountCents: d.amountCents,
      quien: d.quien,
      origen: d.origen,
      at: d.at,
    })),
  }
}

/** El renglón que deja en la bitácora cada «El negocio absorbe». */
const ABSORBIO = 'CREDIT_PACK_SHORTFALL_ABSORBED'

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
 * Lo que falta devolver de un paquete que ya retiró la puerta: lo sugerido AL RETIRAR (`sugeridoDe` con las clases que se retiraron) menos lo
 * ya devuelto (`devueltoCents`: lo de su renglón y lo que salió después del retiro sin decir de qué). Un renglón retenido no tenía clases (su
 * decisión no trae ninguna): se sugirió el total. `null` = ilimitado, o vencido cuando se retiró.
 */
function sugeridoQueFalta(totalCents: number, c: Compra, decision: DecisionDelPaquete, devueltoCents: number): number | null {
  if (c.itemBalances.some(b => b.unlimited)) return null
  if (c.expiresAt !== null && c.expiresAt <= new Date(decision.at)) return null
  const retiradas = new Map(decision.clasesRetiradas.map(r => [r.productId, r.cantidad ?? 0]))
  const clases = c.itemBalances.reduce((s, b) => s + b.originalQuantity, 0)
  const sinUsar = c.itemBalances.reduce((s, b) => s + Math.min(b.originalQuantity, retiradas.get(b.productId) ?? 0), 0)
  const alRetirar = retiradas.size === 0 ? totalCents : Math.floor((totalCents * sinUsar) / clases)
  return Math.max(0, alRetirar - devueltoCents)
}

/**
 * Quiénes absorbieron lo que la cuenta lleva absorbido, en orden y sin repetir. La fila de la absorción sólo guarda al último; cada toque deja
 * su renglón en la bitácora en la misma transacción (`absorberFaltante`). Se toman del más nuevo hacia atrás hasta completar `absorbidoCents`:
 * los de antes de un retiro, que puso la cuenta en cero, ya no cuentan.
 */
async function quienesAbsorbieronEnTx(
  tx: Prisma.TransactionClient,
  cuenta: { venueId: string; orderId: string },
  absorbidoCents: number,
): Promise<string[]> {
  const toques = await tx.activityLog.findMany({
    where: { venueId: cuenta.venueId, entity: 'Order', entityId: cuenta.orderId, action: ABSORBIO },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: TOPES_POR_ORDEN.movimientos,
    select: { data: true, staff: { select: { firstName: true, lastName: true } } },
  })
  const nombres: string[] = []
  let faltan = absorbidoCents
  for (const toque of toques) {
    if (faltan <= 0) break
    faltan -= pesosACentavos((toque.data as { absorbed?: number } | null)?.absorbed ?? 0)
    nombres.unshift([toque.staff?.firstName, toque.staff?.lastName].filter(Boolean).join(' '))
  }
  return [...new Set(nombres.filter(Boolean))]
}

/**
 * Lo que el panel enseña del paquete de un folio, en UNA foto de la base (REPEATABLE READ, sin candados) y sin escribir. Cada parte sale
 * según el permiso de quien pregunta (`puede`): la compra y el sugerido con `creditPacks:read` o `creditPacks:delete` (quien retira confirma
 * las clases que vio); los cobros, el caso, los avisos y todo importe devuelto con `payments:read`; el estado de cada paquete y `puede`,
 * siempre. Los números son informativos: cada botón los vuelve a decidir bajo el candado de la cuenta. Una cuenta sin paquete sale vacía;
 * la de otro negocio, 404.
 */
export async function estadoDelPaqueteEnElFolio(p: {
  venueId: string
  orderId: string
  puede: (permiso: PermisoDelFolio) => boolean
}): Promise<EstadoDelPaqueteEnElFolio> {
  const cuenta = { venueId: p.venueId, orderId: p.orderId }
  const leeCobros = p.puede('payments:read')
  const devuelve = p.puede('payments:refund')
  const retira = p.puede('creditPacks:delete')
  const leePaquetes = p.puede('creditPacks:read') || retira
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
      const nombraUnPaquete = (processorData: Prisma.JsonValue) =>
        (articulosDeLaDevolucion(processorData) ?? []).some(i => renglones.includes(i.orderItemId))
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

      const absorcion =
        leeCobros && estado.absorbidoCents > 0
          ? await tx.folioPackAbsorption.findFirst({ where: cuenta, select: { absorbedCents: true, updatedAt: true } })
          : null
      const quienesAbsorbieron = absorcion ? await quienesAbsorbieronEnTx(tx, cuenta, absorcion.absorbedCents) : []

      const paquetes = estado.renglones.map((r): PaqueteEnElFolio => {
        const compra = compras.get(r.orderItemId) ?? null
        const devuelta = compra?.status === 'REFUNDED'
        const decision = devuelta ? (compra.refundDecision as unknown as DecisionDelPaquete | null) : null
        const devueltoCents = r.devueltoPorLaPuertaCents
        // Lo que salió después del retiro sin pasar por la puerta. La pura propina no es dinero del paquete.
        const fueraDespues = decision
          ? completadas.filter(d => !d.deLaPuerta && d.ventaCents > 0 && !decision.devolucionesAlRetirar.includes(d.fila.id))
          : []
        const sugerido = () => {
          if (!compra) return r.retenido ? r.totalCents : null
          if (decision?.origen !== 'PUERTA') return sugeridoDe(r.totalCents, compra)
          // Sale de lo ya devuelto: sólo para quien ve los pagos.
          if (!leeCobros) return null
          // Por importe no se sabe si fue de este paquete: se toma que sí (en dos paquetes, en los dos), porque sugerir de menos es lo seguro. La
          // que nombra sus artículos no baja nada: un paquete sólo se nombra por la puerta, y eso ya está en `devueltoCents`.
          const porImporteCents = fueraDespues
            .filter(d => !articulosDeLaDevolucion(d.fila.processorData)?.length)
            .reduce((s, d) => s + d.ventaCents, 0)
          return sugeridoQueFalta(r.totalCents, compra, decision, devueltoCents + porImporteCents)
        }
        return {
          orderItemId: r.orderItemId,
          name: r.name,
          totalCents: r.totalCents,
          devueltoCents: leeCobros ? devueltoCents : 0,
          estado: compra ? (devuelta ? 'DEVUELTO' : 'ENTREGADO') : r.retenido ? 'RETENIDO' : 'SIN_PAGAR',
          devueltoFueraDespuesDelRetiroCents: leeCobros ? fueraDespues.reduce((s, d) => s + d.amountCents, 0) : 0,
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
          sugeridoCents: leePaquetes ? sugerido() : null,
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
                // De dónde sale el faltante: la venta que devolvió la terminal o que se anotó «por fuera», sin su propina. Lo devuelto por el
                // renglón de un paquete se enseña en ese paquete, no aquí (aceptado, extremadamente raro: un comprobante a nombre de uno YA
                // retirado también puede causarlo).
                evidencia: completadas
                  .filter(d => (d.deLaTerminal || d.porFuera) && d.ventaCents > 0 && !nombraUnPaquete(d.fila.processorData))
                  .map(d => ({
                    refundPaymentId: d.fila.id,
                    amountCents: d.ventaCents,
                    at: d.at,
                    terminal: d.fila.terminal?.name ?? null,
                    last4: ultimosCuatro(d.fila.maskedPan),
                    ...(d.porFuera ? { origen: 'POR_FUERA' as const, quien: d.quien } : { origen: 'TERMINAL' as const }),
                  })),
              }
            : null,
        avisos: avisos.map(a => ({ id: a.id, amountCents: a.amountCents, at: a.createdAt.toISOString() })),
        devolucionesDelFolio: leeCobros
          ? devoluciones.map(d => ({ refundPaymentId: d.fila.id, amountCents: d.amountCents, at: d.at, deLaPuerta: d.deLaPuerta }))
          : [],
        ...(leeCobros && {
          topeSinPaqueteCents: Math.max(0, estado.topeCents),
          absorcion: absorcion && {
            cents: absorcion.absorbedCents,
            quien: quienesAbsorbieron.join(' y ') || null,
            at: absorcion.updatedAt.toISOString(),
          },
        }),
        paquetes,
      }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
}

// ── «Devolver paquete» y «Devolver más» ───────────────────────────────────────────────────────────────────────────────────────────

export type ClasesVistas = Array<{ productId: string; restantes: number | null }>
type Renglon = { venueId: string; orderId: string; orderItemId: string }

/**
 * Lo que tiene la compra AHORA, si es lo que vio quien confirma: sus saldos y después la compra, con los candados y el orden del canje
 * (`bloquearSaldosYComprasPorId`; `yaBloqueados` = quien llama los tomó en su lote). Un canje que se confirmó mientras la hoja estaba abierta cambia los restantes o,
 * si es de un ilimitado, el número de movimientos: se cuenta, no se compara por hora.
 */
async function releerClasesEnTx(
  tx: Prisma.TransactionClient,
  p: { compraId: string; clasesVistas: ClasesVistas; movimientosVistos: number; yaBloqueados?: true },
) {
  if (!p.yaBloqueados) {
    const { itemBalances } = await tx.creditPackPurchase.findUniqueOrThrow({
      where: { id: p.compraId },
      select: { itemBalances: { select: { id: true } } },
    })
    await bloquearSaldosYComprasPorId(
      tx,
      itemBalances.map(b => b.id),
    )
  }
  const compra = await tx.creditPackPurchase.findUniqueOrThrow({
    where: { id: p.compraId },
    select: {
      id: true,
      status: true,
      customerId: true,
      itemBalances: { select: { id: true, productId: true, remainingQuantity: true, unlimited: true } },
      _count: { select: { transactions: true } },
    },
  })
  if (compra.status === 'REFUNDED') throw errorDePaquete('PACK_ALREADY_REFUNDED')
  const firma = (clases: ClasesVistas) => JSON.stringify(clases.map(c => `${c.productId}:${c.restantes}`).sort())
  const ahora = compra.itemBalances.map(b => ({ productId: b.productId, restantes: b.unlimited ? null : b.remainingQuantity }))
  if (firma(ahora) !== firma(p.clasesVistas) || compra._count.transactions !== p.movimientosVistos)
    throw errorDePaquete('PACK_CLASSES_CHANGED')
  return compra
}

const MOTIVO_DEL_RETIRO: Record<DecisionDelPaquete['origen'], string> = {
  PUERTA: 'Devolver paquete',
  RETIRAR: 'Retirar el paquete',
  POR_FUERA: 'Ya se devolvió por fuera',
}

/**
 * La ÚNICA que retira un paquete del folio; quien llama ya tiene la cuenta bloqueada y sólo escribe por `tx`. La compra queda `REFUNDED`
 * y en 0, con su movimiento, su bitácora y la decisión. Un renglón retenido nunca tuvo clases: nace su compra ya `REFUNDED` en 0, a nombre
 * de la titular, y se cierra su caso `CREDIT_PACK_LINE_HELD`. Lo que el negocio había absorbido deja de contar (diseño 4.2). No recalcula
 * el caso de la cuenta: lo hace quien llama, una vez, con todos sus asientos ya escritos.
 */
export async function retirarPaqueteEnTx(
  tx: Prisma.TransactionClient,
  p: Renglon & {
    origen: DecisionDelPaquete['origen']
    staffId: string
    importeCents: number
    clasesVistas: ClasesVistas
    movimientosVistos: number
    faltanteVistoCents: number | null
    yaBloqueados?: true
  },
): Promise<void> {
  const renglon = await tx.orderItem.findFirst({
    where: { id: p.orderItemId, creditPackId: { not: null }, order: { id: p.orderId, venueId: p.venueId } },
    select: {
      total: true,
      creditPackId: true,
      creditPackSnapshot: true,
      creditPackPurchase: { select: { id: true } },
      order: { select: { customerId: true, paymentStatus: true, status: true } },
    },
  })
  if (!renglon) throw new NotFoundError('Este folio no tiene ese paquete')
  // Sin compra sólo se retira un renglón RETENIDO (la cuenta pagada y viva, la condición de la entrega): una compra `REFUNDED` en un folio
  // sin pagar dejaría a la clienta sin sus clases cuando lo termine de pagar.
  if (!renglon.creditPackPurchase && !cuentaPagadaYViva(renglon.order)) throw errorDePaquete('PACK_NOT_PAID')
  const compra = renglon.creditPackPurchase
    ? await releerClasesEnTx(tx, {
        compraId: renglon.creditPackPurchase.id,
        clasesVistas: p.clasesVistas,
        movimientosVistos: p.movimientosVistos,
        yaBloqueados: p.yaBloqueados,
      })
    : null
  const ahora = new Date()
  const motivo = MOTIVO_DEL_RETIRO[p.origen]
  const decision: DecisionDelPaquete = {
    origen: p.origen,
    staffId: p.staffId,
    at: ahora.toISOString(),
    importeCents: p.importeCents,
    clasesRetiradas: (compra?.itemBalances ?? []).map(b => ({
      productId: b.productId,
      cantidad: b.unlimited ? null : Math.max(0, b.remainingQuantity),
    })),
    faltanteVistoCents: p.faltanteVistoCents,
    devolucionesAlRetirar: await devolucionesDeLaCuentaEnTx(tx, p.venueId, p.orderId),
  }
  const refundDecision = decision as unknown as Prisma.InputJsonValue

  let compraId: string
  let customerId: string
  if (compra) {
    ;({ id: compraId, customerId } = compra)
    // El autor del movimiento es su alta en la sucursal; el dueño de la organización puede no tener una (la decisión sí dice quién fue).
    const alta = await tx.staffVenue.findUnique({
      where: { staffId_venueId: { staffId: p.staffId, venueId: p.venueId } },
      select: { id: true },
    })
    await tx.creditTransaction.createMany({
      data: compra.itemBalances
        .filter(b => b.remainingQuantity > 0)
        .map(b => ({
          venueId: p.venueId,
          customerId,
          creditPackPurchaseId: compraId,
          creditItemBalanceId: b.id,
          type: 'REFUND' as const,
          quantity: -b.remainingQuantity,
          orderId: p.orderId,
          reason: motivo,
          createdById: alta?.id ?? null,
        })),
    })
    await tx.creditItemBalance.updateMany({ where: { creditPackPurchaseId: compraId }, data: { remainingQuantity: 0 } })
    await tx.creditPackPurchase.update({ where: { id: compraId }, data: { status: 'REFUNDED', refundDecision } })
  } else {
    const titular = await titularDelRenglonEnTx(tx, { orderItemId: p.orderItemId, orderCustomerId: renglon.order.customerId })
    if (!titular) throw errorDePaquete('PACK_NO_TITULAR')
    customerId = titular
    // Sólo para enseñar «0 de 10»: si la foto no se lee o un producto ya no existe (por eso se retuvo), el dinero se devuelve igual.
    const foto = CreditPackSnapshotSchema.safeParse(renglon.creditPackSnapshot)
    const vendidas = foto.success ? foto.data.items : []
    const productos = await tx.product.findMany({
      where: { venueId: p.venueId, id: { in: vendidas.map(i => i.productId) } },
      select: { id: true },
      take: vendidas.length,
    })
    ;({ id: compraId } = await tx.creditPackPurchase.create({
      data: {
        venueId: p.venueId,
        customerId,
        creditPackId: renglon.creditPackId!,
        amountPaid: renglon.total,
        orderItemId: p.orderItemId,
        status: 'REFUNDED',
        refundDecision,
        itemBalances: {
          create: vendidas
            .filter(i => productos.some(x => x.id === i.productId))
            .map(i => ({
              productId: i.productId,
              originalQuantity: i.quantity,
              remainingQuantity: 0,
              unlimited: i.unlimited === true,
            })),
        },
      },
      select: { id: true },
    }))
    await tx.moneyAnomaly.updateMany({
      where: {
        venueId: p.venueId,
        category: CREDIT_PACK_LINE_HELD,
        stripeEventId: `order-item:${p.orderItemId}`,
        resolvedAt: null,
      },
      data: {
        resolvedAt: ahora,
        resolvedBy: p.staffId,
        // «Retirar el paquete» no mueve dinero; los otros dos caminos sí lo devuelven.
        resolutionKind: p.origen === 'RETIRAR' ? 'EXPLICADO' : 'DEVUELTO',
        resolution: `Retirado sin entregar: «${motivo}»`,
      },
    })
  }

  const absorcion = await tx.folioPackAbsorption.findFirst({
    where: { orderId: p.orderId, venueId: p.venueId, absorbedCents: { gt: 0 } },
    select: { id: true, absorbedCents: true },
  })
  if (absorcion) await tx.folioPackAbsorption.update({ where: { id: absorcion.id }, data: { absorbedCents: 0 } })

  await tx.activityLog.create({
    data: {
      venueId: p.venueId,
      staffId: p.staffId,
      action: 'CREDIT_PACK_PURCHASE_REFUNDED',
      entity: 'CreditPackPurchase',
      entityId: compraId,
      data: {
        reason: motivo,
        origen: p.origen,
        customerId,
        orderId: p.orderId,
        orderItemId: p.orderItemId,
        amount: p.importeCents / 100, // pesos
        clasesRetiradas: decision.clasesRetiradas,
        // Lo que el negocio había absorbido en esta cuenta y dejó de contar, en pesos.
        ...(absorcion ? { absorbedCleared: absorcion.absorbedCents / 100 } : {}),
      },
    },
  })
}

/**
 * Lo que la puerta no devuelve, sea cual sea el importe: un paquete sin pagar, una cuenta con la regla rota, un paquete que se retiró por
 * otro camino o un renglón al que ya no le queda nada. Corre bajo el candado de la cuenta.
 */
async function exigirQueSePuedaDevolverEnTx(tx: Prisma.TransactionClient, p: Renglon) {
  const estado = await estadoDelPaqueteEnTx(tx, p)
  const renglon = estado?.renglones.find(r => r.orderItemId === p.orderItemId)
  if (!estado || !renglon) throw new NotFoundError('Este folio no tiene ese paquete')
  if (!renglon.compra && !renglon.retenido) throw errorDePaquete('PACK_NOT_PAID')
  if (estado.rota) throw errorDePaquete('PACK_RULE_BROKEN')
  const quedaCents = renglon.totalCents - renglon.devueltoPorLaPuertaCents
  const retirada = renglon.compra?.status === 'REFUNDED'
  if (retirada) {
    const { refundDecision } = await tx.creditPackPurchase.findUniqueOrThrow({
      where: { id: renglon.compra!.id },
      select: { refundDecision: true },
    })
    if ((refundDecision as unknown as DecisionDelPaquete | null)?.origen !== 'PUERTA') throw errorDePaquete('PACK_ALREADY_REFUNDED')
  }
  if (quedaCents <= 0) throw errorDePaquete('PACK_ALREADY_REFUNDED')
  return { estado, quedaCents, retirada, compraId: renglon.compra?.id ?? null }
}

/**
 * Lo del paquete dentro del reembolso de hoy (`bajoCandado` de `issueRefund`): con la cuenta y el cobro bloqueados, después del sobre y de
 * la gaveta y antes del turno y del asiento. Todo se revisa ANTES de escribir, y si algo lanza aquí o después, la transacción entera se
 * cae: ni clases retiradas ni dinero fuera. Puede correr dos veces (reintento por bloqueo mutuo): sólo escribe por `tx`.
 */
export async function alDevolverElPaqueteEnTx(
  tx: Prisma.TransactionClient,
  p: Renglon & { paymentId: string; amountCents: number; clasesVistas: ClasesVistas; movimientosVistos: number; staffId: string },
): Promise<void> {
  // (1) ¿Se puede devolver?
  const { estado, quedaCents, retirada, compraId } = await exigirQueSePuedaDevolverEnTx(tx, p)
  // (2) Las clases, como las vio el gerente.
  if (compraId && !retirada) await releerClasesEnTx(tx, { compraId, clasesVistas: p.clasesVistas, movimientosVistos: p.movimientosVistos })
  // (3) Los topes, con el cobro releído: lo que le queda de venta al cobro, al renglón y a la cuenta.
  const cobro = await bloquearCobroParaReembolso(tx, { venueId: p.venueId, paymentId: p.paymentId, expectedOrderId: p.orderId })
  const ventaDelCobro =
    cobro.unclassifiedPriorRefundCents > 0 ? Infinity : pesosACentavos(Number(cobro.original.amount)) - cobro.refundedSalesCents
  const cabe = Math.max(0, Math.min(quedaCents, cobro.remainingBeforeCents, ventaDelCobro, estado.conservadoVentaCents))
  if (p.amountCents > cabe) throw errorDePaquete('PACK_OVER_LINE', { n: pesosSinSigno(cabe) })
  // Y la regla, con el retiro y este importe ya contados: retirar suelta lo de este renglón, pero lo absorbido deja de contar.
  const despues = reglaDelPaquete({
    conservadoVentaCents: estado.conservadoVentaCents - p.amountCents,
    apartadoCents: retirada ? estado.apartadoCents : estado.apartadoCents - quedaCents,
    absorbidoCents: retirada ? estado.absorbidoCents : 0,
  })
  // Sólo puede ser por OTRO paquete (lo de éste ya está descontado): no hay caso que resolver, y `n` es lo más que sí cabe.
  if (despues.rota) throw errorDePaquete('PACK_OTHER_PACK_SHORT', { n: pesosSinSigno(Math.max(0, p.amountCents + despues.topeCents)) })
  // (4) El retiro. «Devolver más»: ya se retiró, sólo sale dinero.
  if (!retirada)
    await retirarPaqueteEnTx(tx, { ...p, origen: 'PUERTA', importeCents: p.amountCents, faltanteVistoCents: null, yaBloqueados: true })
}

/** El `refundMethod` del reembolso de hoy para cada destino; sin él, por el mismo medio (o la gaveta, si lo cobró la máquina). */
export const refundMethodDeDestino: Record<DestinoEfectivo, DevolverCon | undefined> = {
  GAVETA: undefined,
  MISMO_MEDIO: undefined,
  EFECTIVO_ESCOGIDO: 'CASH',
  TRANSFERENCIA: 'BANK_TRANSFER',
  SALDO_A_FAVOR: 'STORE_CREDIT',
}

const destinoNoAdmitido = (mensaje: string, dondeIr: DondeIr[]) =>
  errorDeNoAdmitido({ admitido: false, codigo: 'NO_ADMITIDO_EN_ESTA_ENTRADA', mensaje, dondeIr })

/**
 * «Devolver paquete» y, sobre uno que ya retiró la puerta, «Devolver más»: UN cobro por operación y una sola transacción, la del reembolso
 * de hoy (`issuePosRefund`) con su llave, sus candados, «Sólo saldo a favor», la terminal devolviendo ese cobro y sus efectos. Afuera, sólo
 * lo que no cambia entre un envío y su reenvío: que el cobro y el renglón sean de esta cuenta, y el destino con su permiso. La respuesta no
 * dice «qué hizo» (un reenvío recibe el mismo reembolso): dice cómo quedó el renglón.
 */
export async function devolverPaquete(
  p: Renglon & {
    staffId: string
    puede: (permiso: PermisoDelFolio) => boolean
    idempotencyKey: string
    paymentId: string
    amountCents: number
    destino: DestinoEfectivo
    clasesVistas: ClasesVistas
    movimientosVistos: number
    devolucionesDelFolioVistas: string[]
  },
): Promise<{ refundPaymentId: string; paquete: PaqueteEnElFolio }> {
  const { venueId, orderId, orderItemId, paymentId, amountCents, staffId } = p
  const renglon = { venueId, orderId, orderItemId }
  const [linea, fila] = await Promise.all([
    prisma.orderItem.findFirst({
      where: { id: orderItemId, creditPackId: { not: null }, order: { id: orderId, venueId } },
      select: { order: { select: { customerId: true } } },
    }),
    prisma.payment.findFirst({ where: { id: paymentId, venueId, orderId }, select: SELECT_COBRO }),
  ])
  if (!linea) throw new NotFoundError('Este folio no tiene ese paquete')
  if (!fila) throw new NotFoundError('Este cobro no es de la cuenta del paquete')

  const refundMethod = refundMethodDeDestino[p.destino]
  const cobro = cobroParaDevolver(fila)
  const decision = decidirDestino(cobro, refundMethod)
  if (!decision.admitido) throw errorDeNoAdmitido(decision)
  if (refundMethod === undefined && seDevuelveEnTerminal(cobro))
    throw destinoNoAdmitido(
      'Este paquete se pagó con tarjeta: devuélvelo en la terminal con la tarjeta de la clienta y luego toca «Retirar el paquete» en el folio.',
      ['TPV', 'SALDO_A_FAVOR'],
    )
  // Nunca sale por un lado distinto del que confirmó el gerente (el de la máquina sale de la gaveta, no «por el mismo medio»).
  if (decision.destinoEfectivo !== p.destino)
    throw destinoNoAdmitido('Este cobro no se devuelve así: vuelve a abrir «Devolver paquete» y elige uno de sus destinos.', ['PANEL'])
  if (!p.puede(decision.permisoRequerido))
    // El permiso, con el nombre que le pone el panel en «Roles y permisos».
    throw new ForbiddenError(
      'Para devolver en efectivo necesitas el permiso «Reembolsar en efectivo un cobro que no fue en efectivo».',
      'REFUND_NEEDS_REFUND_TO_CASH',
    )

  const titular =
    refundMethod === 'STORE_CREDIT' ? await titularDelRenglonEnTx(prisma, { orderItemId, orderCustomerId: linea.order.customerId }) : null
  if (refundMethod === 'STORE_CREDIT' && !titular) throw errorDePaquete('PACK_NO_TITULAR')

  const { refundId } = await issuePosRefund({
    venueId,
    paymentId,
    staffId,
    idempotencyKey: p.idempotencyKey,
    permisoConcedido: decision.permisoRequerido,
    refundMethod,
    ...(titular ? { customerId: titular } : {}),
    reason: 'RETURNED_GOODS',
    note: 'Devolver paquete',
    // Antes que los topes del importe: «la terminal ya devolvió dinero de este folio» dice más que «sólo le quedan $0.00».
    reglasBajoCandado: async tx => void (await exigirQueSePuedaDevolverEnTx(tx, renglon)),
    paquete: {
      orderItemId,
      amountCents,
      devolucionesDelFolioVistas: p.devolucionesDelFolioVistas,
      bajoCandado: tx =>
        alDevolverElPaqueteEnTx(tx, {
          ...renglon,
          paymentId,
          amountCents,
          clasesVistas: p.clasesVistas,
          movimientosVistos: p.movimientosVistos,
          staffId,
        }),
    },
  })
  const { paquetes } = await estadoDelPaqueteEnElFolio({ venueId, orderId, puede: p.puede })
  return { refundPaymentId: refundId, paquete: paquetes.find(x => x.orderItemId === orderItemId)! }
}

// ── El caso de la cuenta: «Retirar el paquete», «El negocio absorbe» y «Entendido» ────────────────────────────────────────────────

/**
 * `YA_TIENE_DINERO`: no se retiró ni se absorbió nada; la cuenta volvió a alcanzar (un cobro tardío, otro gerente) y su caso quedó
 * cerrado. Ese mismo toque sí entrega los paquetes retenidos que ya alcanzan (`entregarPaquetesSiProcedeEnTx`).
 */
export type ResultadoDelCaso = { resultado: 'RETIRADO' | 'ABSORBIDO' | 'YA_TIENE_DINERO' }
/** Lo que dice el caso de un paquete retenido que se entregó con ese toque. */
const MOTIVO_DE_LA_ENTREGA: Record<ResultadoDelCaso['resultado'], string> = {
  RETIRADO: 'Entregado: se retiró otro paquete del folio',
  ABSORBIDO: 'Entregado: el negocio absorbió el faltante',
  YA_TIENE_DINERO: 'Entregado: el folio ya no tiene faltante',
}
type DecisionEnElFolio = {
  venueId: string
  orderId: string
  staffId: string
  puede: (permiso: PermisoDelFolio) => boolean
  idempotencyKey: string
}

/**
 * Lo común de «Retirar el paquete» y «El negocio absorbe» (diseño §4.2): una transacción que no mueve dinero, con la cuenta bloqueada todo el
 * tiempo. Candados: la cuenta → los saldos por id → la compra que se retira → la entrega (los renglones de paquete de esa cuenta, sus casos
 * retenidos y su `CreditPack`) → el caso de la cuenta; nunca cobros, sobres, cajas ni turnos.
 *
 * Al final entrega lo retenido que ya alcanza (`entregarPaquetesSiProcedeEnTx`), también al retirar otro paquete o si el dinero volvió solo:
 * no espera a la revisión nocturna. El que se retira nunca se entrega: ya tiene su compra `REFUNDED`. Tomar esas filas con los saldos en la
 * mano es seguro: nadie que escriba saldos de un folio (canje, cancelación, «Sí llegó», ajuste, «Canjear») las trae tomadas. Editar un
 * paquete sí toma el `CreditPack` y luego saldos, pero sólo los ligados a su catálogo (`creditPackItemId`), y los de un folio nacen de la foto.
 *
 * Con `faltanteVistoCents` (se tocó desde el caso) los números se releen antes de actuar: un cobro tardío u otro gerente pudo cambiarlos
 * mientras el folio estaba abierto. El caso se recalcula una vez, al final. La llave del panel se guarda con su respuesta en la misma
 * transacción: un reenvío recibe la original, y un rechazo no deja nada, tampoco su llave.
 */
async function decidirEnElFolio(
  p: DecisionEnElFolio & { faltanteVistoCents: number | null },
  o: {
    ruta: string
    huella: unknown
    motivo: string
    /** Lo que se rechaza sea cual sea el faltante. */
    exigir?: (estado: EstadoDelPaquete) => void
    actuar: (tx: TxConReintento, estado: EstadoDelPaquete) => Promise<ResultadoDelCaso['resultado']>
  },
): Promise<ResultadoDelCaso> {
  const cuenta = { venueId: p.venueId, orderId: p.orderId }
  const requestHash = operationHash(o.huella)
  return withDeadlockRetry(
    async tx => {
      if (!(await lockExistingOrderForPayment(tx, cuenta))) throw new NotFoundError('Cuenta no encontrada')
      const { organizationId } = await tx.venue.findUniqueOrThrow({ where: { id: p.venueId }, select: { organizationId: true } })
      const llave = {
        organizationId,
        actorStaffId: p.staffId,
        endpoint: `POST /venues/${p.venueId}/orders/${p.orderId}/credit-packs/${o.ruta}`,
        idempotencyKey: p.idempotencyKey,
      }
      const previa = await tx.idempotencyRequest.findUnique({ where: { organizationId_actorStaffId_endpoint_idempotencyKey: llave } })
      if (previa) {
        if (previa.requestHash !== requestHash)
          throw new ConflictError('La llave de idempotencia ya pertenece a otra operación', 'IDEMPOTENCY_KEY_REUSED')
        return previa.responseBody as ResultadoDelCaso
      }

      const estado = await estadoDelPaqueteEnTx(tx, cuenta)
      if (!estado) throw new NotFoundError('Este folio no tiene paquete')
      o.exigir?.(estado)
      const delCaso = p.faltanteVistoCents !== null
      const { faltanteCents, conservadoVentaCents, pideCents } = estado
      if (delCaso && estado.rota && faltanteCents !== p.faltanteVistoCents)
        // Los números del caso piden el mismo permiso que para verlo.
        throw errorDePaquete('PACK_CASE_CHANGED', p.puede('payments:read') ? { faltanteCents, conservadoVentaCents, pideCents } : undefined)
      const yaTieneDinero = delCaso && !estado.rota
      const respuesta: ResultadoDelCaso = { resultado: yaTieneDinero ? 'YA_TIENE_DINERO' : await o.actuar(tx, estado) }
      await entregarPaquetesSiProcedeEnTx(tx, cuenta, { staffId: p.staffId, motivo: MOTIVO_DE_LA_ENTREGA[respuesta.resultado] })
      await recalcularCasoDelPaqueteEnTx(tx, {
        ...cuenta,
        staffId: p.staffId,
        motivo: yaTieneDinero ? 'El folio ya no tiene faltante' : o.motivo,
      })
      await tx.idempotencyRequest.create({
        data: {
          ...llave,
          requestHash,
          responseStatus: 200,
          responseBody: respuesta,
          expiresAt: new Date(Date.now() + VIGENCIA_DE_LA_LLAVE_MS),
        },
      })
      return respuesta
    },
    { etiqueta: 'decidirEnElFolio', ...ORDER_LOCK_WAIT_BUDGET },
  )
}

/**
 * «Retirar el paquete», desde el caso o desde su renglón: la clienta se queda sin las clases que le quedaban y no se mueve dinero. Retirar
 * pone en 0 lo que el negocio había absorbido, así que con dos paquetes el caso puede seguir abierto, o reabrirse, con lo que le falta al otro.
 */
export function retirarPaquete(
  p: DecisionEnElFolio & {
    orderItemId: string
    clasesVistas: ClasesVistas
    movimientosVistos: number
    /** El faltante que enseñaba el caso; `null` = desde el renglón. */
    faltanteVistoCents: number | null
  },
): Promise<ResultadoDelCaso> {
  const { venueId, orderId, orderItemId, staffId, clasesVistas, movimientosVistos, faltanteVistoCents } = p
  return decidirEnElFolio(p, {
    ruta: `${orderItemId}/retire`,
    huella: { clasesVistas, movimientosVistos, faltanteVistoCents },
    motivo: MOTIVO_DEL_RETIRO.RETIRAR,
    // Antes que el faltante: de un paquete que otro gerente ya retiró se dice eso, no que el folio volvió a tener su dinero.
    exigir: ({ renglones }) => {
      const renglon = renglones.find(r => r.orderItemId === orderItemId)
      if (!renglon) throw new NotFoundError('Este folio no tiene ese paquete')
      if (!renglon.compra && !renglon.retenido) throw errorDePaquete('PACK_NOT_PAID')
      if (renglon.compra?.status === 'REFUNDED') throw errorDePaquete('PACK_ALREADY_REFUNDED')
    },
    actuar: async tx => {
      await retirarPaqueteEnTx(tx, {
        venueId,
        orderId,
        orderItemId,
        origen: 'RETIRAR',
        staffId,
        importeCents: 0,
        clasesVistas,
        movimientosVistos,
        faltanteVistoCents,
      })
      return 'RETIRADO'
    },
  })
}

/**
 * «El negocio absorbe»: la clienta se queda con sus clases y la cuenta guarda cuánto puso el negocio. Se suma a lo absorbido antes (nunca lo
 * resta) y no pasa de lo que los paquetes vivos todavía piden. Un paquete retenido porque la cuenta ya no conservaba su dinero se entrega en
 * este mismo toque (`decidirEnElFolio`). Si después sale más dinero, el mismo caso se reabre por la diferencia.
 */
export function absorberFaltante(p: DecisionEnElFolio & { faltanteVistoCents: number }): Promise<ResultadoDelCaso> {
  const { venueId, orderId, staffId, faltanteVistoCents } = p
  return decidirEnElFolio(p, {
    ruta: 'absorb',
    huella: { faltanteVistoCents },
    motivo: 'El negocio absorbe',
    actuar: async (tx, { pideCents }) => {
      const absorbeCents = Math.min(faltanteVistoCents, pideCents)
      const { absorbedCents } = await tx.folioPackAbsorption.upsert({
        where: { orderId },
        create: { venueId, orderId, absorbedCents: absorbeCents, faltanteVistoCents, staffId },
        update: { absorbedCents: { increment: absorbeCents }, faltanteVistoCents, staffId },
        select: { absorbedCents: true },
      })
      await tx.activityLog.create({
        data: {
          venueId,
          staffId,
          action: ABSORBIO,
          entity: 'Order',
          entityId: orderId,
          // En pesos: lo de este toque, el faltante que vio y lo absorbido en total.
          data: { absorbed: absorbeCents / 100, shortfallSeen: faltanteVistoCents / 100, absorbedTotal: absorbedCents / 100 },
        },
      })
      return 'ABSORBIDO'
    },
  })
}

/** «Entendido»: quita el aviso de una devolución de la terminal que no rompió la regla. Otro toque no cambia quién lo quitó ni cuándo. */
export async function quitarAvisoDelFolio(p: { venueId: string; orderId: string; noticeId: string; staffId: string }): Promise<void> {
  const aviso = await prisma.folioPackNotice.findFirst({
    where: { id: p.noticeId, venueId: p.venueId, orderId: p.orderId },
    select: { id: true, amountCents: true, refundPaymentId: true },
  })
  if (!aviso) throw new NotFoundError('Aviso no encontrado')
  const { count } = await prisma.folioPackNotice.updateMany({
    where: { id: aviso.id, dismissedAt: null },
    data: { dismissedAt: new Date(), dismissedByStaffId: p.staffId },
  })
  if (count === 0) return
  await logAction({
    venueId: p.venueId,
    staffId: p.staffId,
    action: 'CREDIT_PACK_NOTICE_DISMISSED',
    entity: 'FolioPackNotice',
    entityId: aviso.id,
    data: { orderId: p.orderId, refundPaymentId: aviso.refundPaymentId, amount: aviso.amountCents / 100 }, // pesos
  })
}
