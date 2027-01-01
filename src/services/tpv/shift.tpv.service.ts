import { resolveShiftCashDrawer } from '../dashboard/shift.dashboard.service'
import { createHash } from 'crypto'
import { PaymentFundsFlow, PaymentMethod, PaymentType, Prisma, Shift, ShiftStatus, TpvShiftOperation } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import logger from '../../config/logger'
import { BadRequestError, ConflictError, ForbiddenError, InternalServerError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { STAFF_PUBLIC_SELECT } from '../../utils/staffPublicSelect'
import { publishCommand } from '../../communication/rabbitmq/publisher'
import socketManager from '../../communication/sockets'
import { paymentCountsAsDrawerCash } from '../shared/tenderSemantics'
import { efectivoFisicoDeCobros } from '../shared/efectivoFisico'
import { dondeHoraRealEntre } from '../shared/horaRealDelAparato'
import { cajaDeLaPeticion, cajaKey } from '../shared/cajaDelAparato'
import { isCashReconciliationEnabled } from '../access/cashReconciliationAccess.service'
import { getUserAccess, hasPermission as hasEffectivePermission } from '../access/access.service'
import { operaConTodosLosPermisos } from '../access/marcaBlanca'
import {
  calculateCashReconciliationFromExpected,
  normalizeCashReconciliationRequest,
  type CashReconciliationOutcome,
  type NormalizedCashReconciliationRequest,
} from '../shared/cashReconciliation.service'
import { SHIFT_CLOSE_STALE_MS } from './shiftCloseClaim.constants'
import {
  abrirTurnoDeCaja,
  cajaDeLaFila,
  cerrarTurnoDeCaja,
  esperadoDeLaGavetaFirmada,
  esperadoDelCajonAbierto,
} from '../shared/turnoDeCaja'
import type { GavetaYaFirmada, TpvOpeningOperation } from '../shared/turnoDeCaja'
import { olvidarCajasAbiertas } from '../shared/cajasAbiertasEnMemoria'
import { subirVersionDeCajas } from '../shared/versionDeCajas'
import { asegurarLaLiga } from '../shared/parejaDeCierre'
import { lockShiftLifecycleForVenue } from '../shared/shiftLifecycleLock'
import { ORDEN_DE_TARJETAS_SELECT, WHERE_ORDEN_DE_TARJETAS, WHERE_ORDEN_SIN_TARJETAS } from '../giftCards/giftCardMarks'
import { cobroQueLaLiquido } from '../shared/cuentaDeEncargo'
import { ventasDelTurnoSinTarjetas } from '../shared/ventasDelTurno'
import { COBRO_SIN_MARCA_DE_TURNO_CERRADO } from '../shared/paymentShiftClaim'
import { AutorizacionNoSirveError } from '../mobile/permission-override.mobile.service'
import {
  AutorizacionDelCierre,
  autorizacionAbreLaConsulta,
  gastarAutorizacionDelCierreEnTx,
  revisarAutorizacionDelCierre,
} from './autorizacionDelCierre'

interface ShiftFilters {
  staffId?: string
  startTime?: string
  endTime?: string
  /** Sólo `getShiftsSummary`: «Órdenes» sin las que se terminaron de cobrar después de `endTime`. */
  soloCompletadasAlCorte?: boolean
}

interface PaginationResponse<T> {
  data: T[]
  meta: {
    totalCount: number
    pageSize: number
    currentPage: number
    totalPages: number
    hasNextPage: boolean
    hasPrevPage: boolean
    diagnostics?: any
  }
}

interface ShiftSummaryResponse {
  dateRange: {
    startTime: Date | null
    endTime: Date | null
  }
  summary: {
    totalSales: number
    totalTips: number
    ordersCount: number
    averageTipPercentage: number
    ratingsCount: number
  }
  waiterTips: Array<{
    staffId: string
    name: string
    amount: number
    count: number
  }>
  paymentMethods: Array<{
    method: string
    total: number
    percentage: number
  }>
  salesTrend: Array<{
    label: string
    value: number
  }>
  staffSales: Array<{
    staffId: string
    name: string
    totalSales: number
    totalOrders: number
    totalTips: number
  }>
}

/**
 * Get current active shift for a venue
 * ✅ REAL-TIME TOTALS: Calculates payment totals dynamically from actual payments
 * This ensures TPV always shows accurate shift totals even before closing
 * @param orgId Organization ID (for future authorization)
 * @param venueId Venue ID
 * @param posName POS name (optional)
 * @returns Current active shift with calculated totals or null
 */
export async function getCurrentShift(venueId: string, _orgId?: string, _posName?: string): Promise<Shift | null> {
  // Look up shift in database
  const shift = await prisma.shift.findFirst({
    where: {
      venueId: venueId,
      // Varias cajas: el turno de la caja de la terminal que pregunta (la principal si no tiene caja o su app no las conoce).
      cashRegisterId: cajaKey(await cajaDeLaPeticion(prisma, venueId)),
      endTime: null, // Shift must still be open (endTime es DateTime?)
      // ✅ Removemos startTime: { not: null } porque startTime es requerido
    },
    orderBy: {
      startTime: 'desc', // Get the most recent open shift
    },
  })

  if (!shift) {
    return null
  }

  // ============================================================
  // ✅ REAL-TIME CALCULATION: Calculate current shift totals from payments
  // This ensures TPV displays accurate totals before shift is closed
  // ============================================================
  // 🔴 AGREGA EN LA BASE, no en el hilo de Node (P2.5 de la auditoría del 4-sep-2026). Esto era un
  // `findMany` sin `take` y sin `venueId`, y es el endpoint que la PAX SONDEA cada pocos segundos:
  // antes leía los cobros de una persona y desde la Fase 1 lee los de todo el negocio durante todo
  // el día. `groupBy` devuelve una fila por método —cinco como mucho— con la suma hecha en Postgres,
  // en `Decimal` y por tanto exacta: el mismo número que salía del bucle, sin hidratar nada.
  const porMetodo = await prisma.payment.groupBy({
    by: ['method'],
    where: {
      venueId,
      shiftId: shift.id,
      status: 'COMPLETED',
    },
    _sum: { amount: true, tipAmount: true },
  })

  let totalCashPayments = new Decimal(0)
  let totalCardPayments = new Decimal(0)
  let totalVoucherPayments = new Decimal(0)
  let totalOtherPayments = new Decimal(0)
  let totalSales = new Decimal(0)
  let totalTips = new Decimal(0)

  for (const fila of porMetodo) {
    const amount = new Decimal(fila._sum?.amount ?? 0)
    const tipAmount = new Decimal(fila._sum?.tipAmount ?? 0)

    totalTips = totalTips.add(tipAmount)

    // Group by payment method — el MISMO reparto de siempre, incluido el `default` a «otros».
    switch (fila.method) {
      case 'CASH':
        totalCashPayments = totalCashPayments.add(amount)
        break
      case 'CREDIT_CARD':
      case 'DEBIT_CARD':
        totalCardPayments = totalCardPayments.add(amount)
        break
      case 'DIGITAL_WALLET':
        totalVoucherPayments = totalVoucherPayments.add(amount)
        break
      case 'BANK_TRANSFER':
      case 'OTHER':
      default:
        totalOtherPayments = totalOtherPayments.add(amount)
        break
    }
  }

  totalSales = await ventasDelTurnoSinTarjetas(venueId, shift.id)

  // Get order count — 🔴 sin la cuenta de tarjetas de regalo (R3, pendientes 1a): no es una orden de venta del turno.
  const orderCount = await prisma.order.count({
    where: {
      venueId,
      shiftId: shift.id,
      status: {
        in: ['CONFIRMED', 'COMPLETED'],
      },
      NOT: WHERE_ORDEN_DE_TARJETAS,
    },
  })

  // Get products sold count — misma suma, hecha en la base. Era el segundo `findMany` sin `take`
  // de este endpoint: traía una fila por RENGLÓN vendido en el día sólo para sumarle la cantidad.
  // Una tarjeta vendida no es un producto vendido (R3): sus renglones no cuentan.
  const renglones = await prisma.orderItem.aggregate({
    where: {
      giftCardId: null,
      order: {
        venueId,
        shiftId: shift.id,
        status: {
          in: ['CONFIRMED', 'COMPLETED'],
        },
      },
    },
    _sum: { quantity: true },
  })

  const totalProductsSold = renglones._sum?.quantity ?? 0

  // Return shift with calculated totals
  return {
    ...shift,
    totalSales: totalSales,
    totalTips: totalTips,
    totalOrders: orderCount,
    totalCashPayments: totalCashPayments,
    totalCardPayments: totalCardPayments,
    totalVoucherPayments: totalVoucherPayments,
    totalOtherPayments: totalOtherPayments,
    totalProductsSold: totalProductsSold,
  }
}

/**
 * D24 (Testarudo, 22-nov-2026): CUÁL caja del negocio está abierta, sin cifras. La terminal la necesita para pasarse sola a la
 * caja de hoy cuando la suya se cerró en otro aparato, aunque quien esté dentro sea de Cocina (sin `shifts:read`): la ruta pide
 * el permiso de cobrar. Por eso aquí no hay ventas, propinas, órdenes ni efectivo esperado; el fondo sí, porque es lo que la
 * terminal guarda de su caja y ya lo ve quien la abre. Elige la abierta igual que [getCurrentShift].
 * `knownShiftId` dice cómo está una caja que la terminal ya conoce (como el `view=state` del panel), sólo de ESTA sucursal.
 */
export async function getShiftIdentity(venueId: string, knownShiftId?: string) {
  const abierta = await prisma.shift.findFirst({
    // Varias cajas: la caja abierta de la caja de esta terminal, igual que [getCurrentShift].
    where: { venueId, cashRegisterId: cajaKey(await cajaDeLaPeticion(prisma, venueId)), endTime: null },
    orderBy: { startTime: 'desc' },
    select: {
      id: true,
      venueId: true,
      status: true,
      startTime: true,
      staffId: true,
      startingCash: true,
      cashDrawerSession: { select: { id: true } },
    },
  })
  const known = knownShiftId
    ? await prisma.shift.findFirst({ where: { id: knownShiftId, venueId }, select: { id: true, venueId: true, status: true } })
    : null
  if (!abierta) return { shift: null, known }
  const { cashDrawerSession, ...identidad } = abierta
  return { shift: { ...identidad, cashDrawerSessionId: cashDrawerSession?.id ?? null }, known }
}

/** Un instante legible, o `null` si el dato falta o no se puede leer. Nunca lanza. */
function instanteDe(valor: unknown): number | null {
  if (valor === null || valor === undefined) return null
  const ms = valor instanceof Date ? valor.getTime() : new Date(valor as string | number).getTime()
  return Number.isFinite(ms) ? ms : null
}

/**
 * ¿Un cobro SIN turno propio pertenece a ESTE turno? Sólo si ocurrió DENTRO de su ventana.
 *
 * 🔴 Gobierna EXCLUSIVAMENTE el respaldo histórico de `getShifts` —los cobros con `shiftId` nulo
 * que cuelgan de una orden del turno (órdenes de pos-sync)—, NUNCA la rama estampada. Un cobro
 * que trae su propio `Payment.shiftId` cuenta sin condiciones: ése lo resolvió el servidor
 * (`shared/turnoDeCaja.ts`) y es la autoridad. Medido el 3-sep-2026 en la base local: 19 cobros
 * con su `shiftId` propio caen fuera de la ventana de ese mismo turno ($6 874.06) — acotarlos
 * borraría dinero bien atribuido, que es peor que el defecto que se está arreglando.
 *
 * Sin este techo, el respaldo aceptaba CUALQUIER cobro sin turno de una orden del turno, incluido
 * uno ocurrido DESPUÉS del cierre: dinero que entra retrospectivamente a un turno ya firmado.
 * Medido: los 8 cobros con esa forma en la base local caen tras el cierre de su turno, entre
 * 1 701 y 3 015 horas después (70–125 días), $4 638.00.
 *
 * Es el mismo patrón que `gavetaCerrable` (`shared/turnoDeCaja.ts:888`): ventana + `OR` sobre el id.
 *
 * 🔴 El techo depende del ESTADO, no sólo de `endTime`: OPEN real queda abierto; CLOSING usa
 * `updatedAt`, que `claimShiftForClose` fija al `claimedAt` del CAS; CLOSED usa `endTime`. Durante
 * CLOSING ese `updatedAt` es además el testigo que exigen el cierre final y el watchdog, por lo que
 * ningún editor/cobro puede moverlo (los writers vecinos llevan CAS/guard de estado).
 *
 * FALLA CERRADO: un estado/cutoff ausente o ilegible nunca adopta un huérfano. Un renglón que se
 * cae de la pantalla se ve y se investiga; dinero que se cuenta en un turno que no lo cobró, no.
 */
export function cobroSinTurnoPerteneceAlTurno(
  cobro: { createdAt?: Date | string | null },
  turno: {
    status?: ShiftStatus | string | null
    startTime?: Date | string | null
    endTime?: Date | string | null
    updatedAt?: Date | string | null
  },
): boolean {
  const ocurrio = instanteDe(cobro?.createdAt)
  const abre = instanteDe(turno?.startTime)
  if (ocurrio === null || abre === null) return false
  if (ocurrio < abre) return false

  if (turno.status === ShiftStatus.OPEN) return turno.endTime === null
  if (turno.status === ShiftStatus.CLOSING) {
    if (turno.endTime !== null) return false
    const claimedAt = instanteDe(turno.updatedAt)
    return claimedAt !== null && ocurrio <= claimedAt
  }
  if (turno.status === ShiftStatus.CLOSED) {
    const cierra = instanteDe(turno.endTime)
    return cierra !== null && ocurrio <= cierra
  }
  return false
}

/**
 * 🔴 TECHO DEL SERVIDOR para la lista de turnos. Nunca se confía en el `pageSize` del cliente
 * (`.claude/rules/bounded-queries-and-server-load.md`). Se RECORTA, no se rechaza: un 400 rompería
 * a una PAX vieja que pidiera de más, y lo que se quiere es acotar el trabajo, no negar la pantalla.
 *
 * 50 y no 100 porque desde la Fase 1 **un turno = un día entero del negocio**: el ledger reporta
 * 128 órdenes y $18,206.75 en UN turno de Testarudo. `meta.pageSize` devuelve el valor ya
 * recortado, así que el cliente ve lo que de verdad se aplicó.
 */
export const TOPE_DE_TURNOS_POR_PAGINA = 50

/** Páginas del barrido de cobros. Mismo tamaño que el cursor del cierre, por la misma razón. */
const COBROS_POR_PAGINA = 500

/** Lo único que la pantalla de Turnos necesita de los cobros: tres números, no la lista. */
interface RollupDelTurno {
  totalSales: Decimal
  totalTips: Decimal
  tipsCount: number
}

const ROLLUP_VACIO = (): RollupDelTurno => ({ totalSales: new Decimal(0), totalTips: new Decimal(0), tipsCount: 0 })

// La marca de tarjetas de regalo para los `select` que alimentan `aggregateShiftPayments` vive en `giftCardMarks` (cierre r1: así el
// panel la usa sin importar este archivo, que ya importa `shift.dashboard.service`). Se re-exporta para el script de reatribución.
export { ORDEN_DE_TARJETAS_SELECT }

/**
 * La proyección MÍNIMA de un `Payment` con la que se pueden calcular los totales de un turno —
 * exactamente lo que selecciona el cierre. Vive aquí arriba porque la usan DOS: el cursor del
 * cierre (`readShiftPaymentsForClose`) y el rollup de la lista de turnos, que es el de más arriba
 * en el archivo.
 *
 * 🔴 Los tres campos de `tenderSemantics` son OBLIGATORIOS (aunque nulos) a propósito: si fueran
 * opcionales, un `select` que olvide `tenderCountsAsCash` compilaría y el vale de despensa dejaría
 * de contar en el cajón sin que nada avise. Es la trampa del mock que ya costó una vez («el mock
 * pasa el campo gratis, el `select` real no»).
 */
const SHIFT_PAYMENT_TOTALS_SELECT = {
  id: true,
  amount: true,
  tipAmount: true,
  // Rappi 2b: lo cobrado por cuenta de Rappi (entra al efectivo esperado como `totalDrawerExtra`).
  thirdPartyCashAmount: true,
  // Redondeo de efectivo: está en el cajón (`alCajon` de `efectivoFisicoDeCobros`) pero no es venta ni propina.
  cashRoundingAmount: true,
  // Varias cajas (vc-r2 #9): un cobro de un aparato sin caja es venta, pero no está en ningún cajón.
  sinCaja: true,
  method: true,
  fundsFlow: true,
  tenderTypeId: true,
  tenderCountsAsCash: true,
  // R3: la marca de cuenta de tarjetas de regalo; la leen `aggregateShiftPayments` y `contarOrdenesCobradas`. Con ella, la de encargo y
  // el turno en que fue venta.
  order: { select: { ...ORDEN_DE_TARJETAS_SELECT, workOrderId: true, shiftId: true } },
  // Con qué contar las ÓRDENES cobradas del turno (`contarOrdenesCobradas`).
  orderId: true,
  type: true,
} satisfies Prisma.PaymentSelect

/** La proyección del cobro que el rollup necesita: los totales + con qué decidir de quién es. */
const COBRO_DEL_ROLLUP_SELECT = {
  ...SHIFT_PAYMENT_TOTALS_SELECT,
  // 🔴 Los tres de abajo NO son opcionales. `shiftId` decide la rama; `createdAt` es el techo del
  // respaldo histórico; `order.shiftId` es la única vía del huérfano. Si alguien los quita del
  // `select`, `turnoDelCobro` FALLA CERRADO (devuelve null) en vez de adivinar — un renglón que se
  // cae de la pantalla se ve y se investiga; dinero contado en dos turnos, no.
  shiftId: true,
  createdAt: true,
  // Varias cajas (vc-r3 #5): el huérfano sólo es del turno de SU caja, como en el cierre (`shiftPaymentsForCloseWhere`).
  cashRegisterId: true,
  // `order` se repite completo: un spread de arriba lo pisaría y se perdería la marca de tarjetas.
  order: { select: { shiftId: true, ...ORDEN_DE_TARJETAS_SELECT } },
} satisfies Prisma.PaymentSelect

type CobroDelRollup = Prisma.PaymentGetPayload<{ select: typeof COBRO_DEL_ROLLUP_SELECT }>

/** El turno al que pertenece un cobro, o `null` si no es de ninguno de los de esta página. */
function turnoDelCobro(cobro: CobroDelRollup, turnos: Map<string, TurnoParaRollup>): string | null {
  // 🔴 Falla CERRADO ante un `select` estrechado: sin el campo no se adivina. Con `!== null` a
  // secas, un cobro que llegara sin `shiftId` caería a la rama del huérfano y podría sumarse a un
  // turno que no lo cobró — el mismo dinero contado dos veces, con las pruebas en verde porque sus
  // fixtures sí traen el campo.
  if (cobro.shiftId === undefined) return null

  // (1) Estampado por el servidor: su identidad gana a la fecha, sin condiciones.
  if (cobro.shiftId !== null) return turnos.has(cobro.shiftId) ? cobro.shiftId : null

  // (2) Respaldo histórico: el huérfano de una orden CON turno (pos-sync). Con techo — un cobro
  // posterior al cierre no entra retrospectivamente a un turno ya firmado.
  const delaOrden = cobro.order?.shiftId
  if (!delaOrden) return null
  const turno = turnos.get(delaOrden)
  if (!turno) return null
  if ((cobro.cashRegisterId ?? null) !== turno.cashRegisterId) return null
  return cobroSinTurnoPerteneceAlTurno(cobro, turno) ? delaOrden : null
}

type TurnoParaRollup = Pick<Shift, 'id' | 'status' | 'startTime' | 'endTime' | 'updatedAt' | 'cashRegisterId'>

/**
 * 🔴 LOS TOTALES DE LA LISTA DE TURNOS, SIN HIDRATAR EL DÍA ENTERO.
 *
 * Hasta el 4-sep-2026 esto salía de un `include` anidado sin un solo `take`:
 * `shift.orders → payments → allocations` más `shift.payments`. Antes de la Fase 1 traía casi nada
 * (78 de 92 cobros de Testarudo tenían `shiftId` nulo), pero desde que **un turno es un día entero
 * del negocio** la MISMA consulta pasó a materializar todas las órdenes, todos sus cobros y todas
 * sus asignaciones × `pageSize` turnos en el hilo de Node — la clase de defecto que tumbó
 * producción el 1-sep (memoria `include-sin-tope-en-un-detalle`), en el camino que la PAX consulta
 * a diario. Y `allocations` ni siquiera se leía nunca.
 *
 * Ahora es UNA consulta plana, paginada por cursor y **plegada página a página**: la memoria queda
 * en 500 filas de 8 columnas pase lo que pase, en vez de crecer con la historia del negocio. Los
 * totales los sigue calculando `aggregateShiftPayments` —la MISMA aritmética Decimal que el
 * cierre—, así que la pantalla no puede divergir del corte firmado; sumar por páginas da lo mismo
 * porque son sumas exactas de Decimal.
 *
 * La membresía es la misma de antes, escrita ahora en el `where` en vez de en un `filter` de JS:
 * cobro COMPLETED del venue, estampado con uno de estos turnos **o** huérfano de una orden de uno
 * de estos turnos. El techo del huérfano lo sigue poniendo `cobroSinTurnoPerteneceAlTurno`, que
 * depende del estado de CADA turno y por eso no baja al SQL.
 */
async function rollupDeCobrosPorTurno(
  venueId: string,
  turnos: TurnoParaRollup[],
  filtros: { staffId?: string; desde?: Date; hasta?: Date },
): Promise<Map<string, RollupDelTurno>> {
  const acumulado = new Map<string, RollupDelTurno>()
  if (turnos.length === 0) return acumulado

  // Varias cajas: la caja de cada turno, validada contra la sucursal (una de otra sucursal cuenta como la principal). Una consulta por
  // caja DISTINTA de la página, no por turno.
  const cajaValida = new Map<string | null, string | null>()
  for (const id of new Set(turnos.map(t => t.cashRegisterId ?? null))) {
    cajaValida.set(id, id ? cajaKey(await cajaDeLaFila(prisma, venueId, id)) : null)
  }
  const porId = new Map(turnos.map(t => [t.id, { ...t, cashRegisterId: cajaValida.get(t.cashRegisterId ?? null) ?? null }]))
  const ids = [...porId.keys()]
  const { staffId, desde, hasta } = filtros
  const rangoDeFechas = desde || hasta ? { createdAt: { ...(desde ? { gte: desde } : {}), ...(hasta ? { lte: hasta } : {}) } } : {}

  const where: Prisma.PaymentWhereInput = {
    venueId,
    // 🔴 SÓLO lo que de verdad se cobró. `b4bit.service.ts` crea el `Payment` en PENDING con el
    // turno ya estampado y lo pasa a FAILED al cancelarse: sin este filtro, un cobro cripto que
    // nunca entró salía como venta del turno. Mismo predicado que `getCurrentShift` y el CIERRE.
    // NO se filtra por `type`: el reembolso llega con `amount` negativo y RESTA solo.
    status: 'COMPLETED',
    ...(staffId ? { processedById: staffId } : {}),
    ...rangoDeFechas,
    OR: [
      { shiftId: { in: ids } },
      // El huérfano se alcanza sólo por su orden, y la orden respeta el mismo rango de fechas que
      // respetaba el `include` de las órdenes. Una venta tardía de un turno cerrado nunca (Codex servidor r1 #2).
      { shiftId: null, order: { venueId, shiftId: { in: ids }, ...rangoDeFechas }, ...COBRO_SIN_MARCA_DE_TURNO_CERRADO },
    ],
  }

  let cursor: string | undefined
  for (;;) {
    const pagina: CobroDelRollup[] = await prisma.payment.findMany({
      where,
      select: COBRO_DEL_ROLLUP_SELECT,
      orderBy: { id: 'asc' },
      take: COBROS_POR_PAGINA,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })

    const deEstaPagina = new Map<string, CobroDelRollup[]>()
    for (const cobro of pagina) {
      const turnoId = turnoDelCobro(cobro, porId)
      if (!turnoId) continue
      const lista = deEstaPagina.get(turnoId)
      if (lista) lista.push(cobro)
      else deEstaPagina.set(turnoId, [cobro])
    }

    for (const [turnoId, cobros] of deEstaPagina) {
      const totales = aggregateShiftPayments(cobros)
      const previo = acumulado.get(turnoId) ?? ROLLUP_VACIO()
      acumulado.set(turnoId, {
        totalSales: previo.totalSales.add(totales.totalSales),
        totalTips: previo.totalTips.add(totales.totalTips),
        tipsCount: previo.tipsCount + cobros.filter(p => Number(p.tipAmount || 0) > 0).length,
      })
    }

    if (pagina.length < COBROS_POR_PAGINA) return acumulado

    const siguiente = pagina[pagina.length - 1]?.id
    if (!siguiente || siguiente === cursor) {
      throw new InternalServerError('No se pudo avanzar el cursor de cobros de la lista de turnos')
    }
    cursor = siguiente
  }
}

/**
 * Get shifts for a venue with pagination and filtering
 * @param orgId Organization ID (for future authorization)
 * @param venueId Venue ID
 * @param pageSize Number of items per page
 * @param pageNumber Page number
 * @param filters Filter options
 * @returns Paginated shift results
 */
export async function getShifts(
  venueId: string,
  pageSize: number,
  pageNumber: number,
  filters: ShiftFilters = {},
  _orgId?: string,
): Promise<PaginationResponse<any>> {
  const { staffId, startTime, endTime } = filters
  // 🔴 El techo lo pone el SERVIDOR, no el cliente. `meta.pageSize` devuelve el valor recortado.
  pageSize = Math.min(Math.max(Math.trunc(pageSize) || 1, 1), TOPE_DE_TURNOS_POR_PAGINA)

  // Parse date filters once for reuse
  let parsedStartTime: Date | undefined
  let parsedEndTime: Date | undefined

  if (startTime) {
    parsedStartTime = new Date(startTime)
    if (isNaN(parsedStartTime.getTime())) {
      throw new BadRequestError(`Invalid startTime: ${startTime}`)
    }
  }

  if (endTime) {
    parsedEndTime = new Date(endTime)
    if (isNaN(parsedEndTime.getTime())) {
      throw new BadRequestError(`Invalid endTime: ${endTime}`)
    }
  }

  // Build payment filter for date range
  const paymentDateFilter: any = {}
  if (parsedStartTime || parsedEndTime) {
    paymentDateFilter.createdAt = {}
    if (parsedStartTime) {
      paymentDateFilter.createdAt.gte = parsedStartTime
    }
    if (parsedEndTime) {
      paymentDateFilter.createdAt.lte = parsedEndTime
    }
  }

  // Build the base query filters for shifts
  const whereClause: any = {
    venueId: venueId,
  }

  // If date filters are provided, include shifts that:
  // 1. Were active during the period
  // 2. Have payments in the period
  if (parsedStartTime || parsedEndTime) {
    whereClause.OR = [
      // Include open shifts (they might have today's payments)
      { endTime: null },
      // Include closed shifts that overlap with the date range
      {
        // Shift was active during this period
        AND: [
          parsedStartTime ? { startTime: { lte: parsedEndTime || parsedStartTime } } : {},
          parsedEndTime
            ? {
                OR: [{ endTime: null }, { endTime: { gte: parsedStartTime || parsedEndTime } }],
              }
            : {},
        ].filter(obj => Object.keys(obj).length > 0),
      },
      // Or shift has payments in this period
      {
        payments: {
          some: paymentDateFilter,
        },
      },
    ]
  }

  // Calculate pagination values
  const skip = (pageNumber - 1) * pageSize

  // Get the shifts with related data
  //
  // 🔴 SIN `include` de órdenes ni de cobros. Aquí vivía un `orders → payments → allocations` sin
  // un solo `take`, que desde la Fase 1 —un turno = un día entero del negocio— materializaba el día
  // completo × `pageSize` turnos. Los totales salen ahora de `rollupDeCobrosPorTurno`, acotado por
  // cursor. `staff` se queda: es una fila por turno y la respuesta la expone.
  const [shifts, totalCount] = await prisma.$transaction([
    prisma.shift.findMany({
      where: whereClause,
      include: { staff: { select: STAFF_PUBLIC_SELECT } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: pageSize,
    }),
    prisma.shift.count({
      where: whereClause,
    }),
  ])

  // Los totales de cada turno, en UNA consulta plana y acotada por cursor. La membresía es la
  // misma que antes (estampado, o huérfano de una orden del turno con techo por su ventana) y la
  // aritmética la misma (`aggregateShiftPayments`); lo que cambia es que ya no se hidrata el día.
  const rollup = await rollupDeCobrosPorTurno(venueId, shifts, { staffId, desde: parsedStartTime, hasta: parsedEndTime })

  const shiftsWithCalculations = shifts.map(shift => {
    const totales = rollup.get(shift.id) ?? ROLLUP_VACIO()
    const tipSum = totales.totalTips.toNumber()
    const paymentSum = totales.totalSales.toNumber()
    const tipsCount = totales.tipsCount

    // Calculate average tip percentage
    const avgTipPercentage = paymentSum > 0 ? (tipSum / paymentSum) * 100 : 0

    return {
      ...shift,
      // Se conservan en `undefined` a propósito: el contrato de la respuesta no cambia (nunca
      // llegaron al JSON) y así queda escrito que esas dos llaves NO se sirven desde aquí.
      orders: undefined,
      payments: undefined,
      // Add calculated values
      tipsSum: tipSum,
      tipsCount,
      paymentSum: paymentSum,
      avgTipPercentage: Number(avgTipPercentage.toFixed(2)),
      // Include staff information if filtered by staffId
      staffInfo: staffId
        ? {
            staffId: staffId,
            tipsCount,
            tipsSum: tipSum,
            avgTipPercentage: Number(avgTipPercentage.toFixed(2)),
          }
        : undefined,
    }
  })

  // Calculate pagination metadata
  const totalPages = Math.ceil(totalCount / pageSize)

  const response: PaginationResponse<any> = {
    data: shiftsWithCalculations,
    meta: {
      totalCount,
      pageSize,
      currentPage: pageNumber,
      totalPages,
      hasNextPage: pageNumber < totalPages,
      hasPrevPage: pageNumber > 1,
    },
  }

  // Add diagnostic information if no results
  if (totalCount === 0) {
    const totalVenueShifts = await prisma.shift.count({
      where: { venueId },
    })

    const diagnosticInfo: any = {
      venueExists: (await prisma.venue.findUnique({ where: { id: venueId } })) !== null,
      totalVenueShifts,
      filters: {
        dateRange: startTime || endTime ? true : false,
        staffId: staffId ? true : false,
      },
    }

    // Try to get the most recent shift for this venue
    const latestShift = await prisma.shift.findFirst({
      where: { venueId },
      orderBy: { createdAt: 'desc' },
      select: { id: true, createdAt: true },
    })

    if (latestShift) {
      diagnosticInfo.latestShiftDate = latestShift.createdAt
    }

    // If staffId was provided, check if staff member exists
    if (staffId) {
      const staffMember = await prisma.staff.findFirst({
        where: {
          id: staffId,
          venues: {
            some: {
              venueId: venueId,
            },
          },
        },
      })

      diagnosticInfo.staffExists = !!staffMember
      if (staffMember) {
        diagnosticInfo.staffInfo = {
          id: staffMember.id,
          firstName: staffMember.firstName,
          lastName: staffMember.lastName,
        }
      }
    }

    response.meta.diagnostics = diagnosticInfo
  }

  return response
}

/**
 * Las órdenes que a la hora del `corte` ya estaban terminadas, para comparar «hoy hasta ahora» con «ayer hasta esta hora»: una cuenta
 * abierta a las 11:55 y cobrada a las 12:10 no era una orden a las 12:00 (hz:3f3a16d1:D6).
 *
 * 🔴 `completedAt` solo no alcanza: el cobro en efectivo de la tablet cierra la orden sin escribirlo, y lo cobrado sin internet lo lleva
 * con la hora en que LLEGÓ. Por eso manda la hora real de sus cobros: ninguno después del corte.
 */
function yaTerminadasAl(venueId: string, corte: Date): Prisma.OrderWhereInput {
  const despues = new Date(corte.getTime() + 1)
  const cobro = { venueId, status: 'COMPLETED' as const, OR: [{ type: null }, { type: { not: PaymentType.REFUND } }] }
  return {
    payments: { none: dondeHoraRealEntre(cobro, despues, null) },
    OR: [
      { completedAt: null },
      { completedAt: { lte: corte } },
      { payments: { some: { ...cobro, createdAt: { gte: despues }, clientCreatedAt: { lte: corte } } } }, // sin internet: llegó tarde
    ],
  }
}

/**
 * Get shift summary with totals and waiter breakdown
 * @param orgId Organization ID (for future authorization)
 * @param venueId Venue ID
 * @param filters Filter options
 * @returns Shift summary data
 */
export async function getShiftsSummary(venueId: string, filters: ShiftFilters = {}, _orgId?: string): Promise<ShiftSummaryResponse> {
  const { staffId, startTime, endTime, soloCompletadasAlCorte } = filters

  // Parse date filters once for reuse
  let parsedStartTime: Date | undefined
  let parsedEndTime: Date | undefined

  if (startTime) {
    parsedStartTime = new Date(startTime)
    if (isNaN(parsedStartTime.getTime())) {
      throw new BadRequestError(`Invalid startTime: ${startTime}`)
    }
  }

  if (endTime) {
    parsedEndTime = new Date(endTime)
    if (isNaN(parsedEndTime.getTime())) {
      throw new BadRequestError(`Invalid endTime: ${endTime}`)
    }
  }

  // Auditorías de Codex (2026-09-01, P2 y luego P1 pre-push): el resumen usa UNA ventana
  // efectiva y la fija ANTES de armar cualquier consulta. Con fechas del cliente, la del
  // cliente; sin startTime, 24 h antes del endTime (o de ahora). La comparten los TURNOS
  // (solapamiento + pagos dentro del periodo), los huérfanos, las reseñas y el dateRange.
  // Antes la ventana sólo regía huérfanos y reseñas: los turnos seguían otra regla (sólo
  // abiertos, con TODO su historial) y dateRange declaraba 24 h que sus totales no cumplían.
  if (!parsedStartTime) {
    parsedStartTime = new Date((parsedEndTime ?? new Date()).getTime() - 24 * 60 * 60 * 1000)
  }
  const effectiveStartTime: Date = parsedStartTime
  const effectiveEndTime: Date | null = parsedEndTime ?? null
  // Por la hora REAL, la misma cuenta que el «Historial» (`queryPeriods`): lo cobrado sin internet es del día en que se cobró, no del día
  // en que llegó (hz:3f3a16d1:D7). Turnos, cobros y órdenes; las reseñas no tienen hora del aparato y siguen por su llegada.
  const enLaVentana = <W extends object>(where: W) => dondeHoraRealEntre(where, effectiveStartTime, effectiveEndTime)

  // Build the base query filters for shifts
  const whereClause: any = {
    venueId: venueId,
    // Include all shifts that are open OR have payments in the date range
    OR: [
      // Include open shifts (they might have today's payments)
      { endTime: null },
      // Include closed shifts that overlap with the date range
      ...(parsedStartTime || parsedEndTime
        ? [
            {
              // Shift was active during this period
              AND: [
                parsedStartTime ? { startTime: { lte: parsedEndTime || parsedStartTime } } : {},
                parsedEndTime
                  ? {
                      OR: [{ endTime: null }, { endTime: { gte: parsedStartTime || parsedEndTime } }],
                    }
                  : {},
              ].filter(obj => Object.keys(obj).length > 0),
            },
            // Or shift has payments in this period
            {
              payments: {
                some: enLaVentana({ venueId }),
              },
            },
          ]
        : []),
    ],
  }

  // Get shifts with related data
  const shifts = await prisma.shift.findMany({
    where: whereClause,
    include: {
      payments: {
        select: {
          id: true,
          amount: true,
          tipAmount: true,
          processedById: true,
          createdAt: true,
          clientCreatedAt: true,
          method: true,
          // «Órdenes» por persona (`contarOrdenesCobradas`).
          orderId: true,
          type: true,
          // R3 (r1 B-3): la marca de cuenta de tarjetas (un renglón basta), la misma de `SHIFT_PAYMENT_TOTALS_SELECT`.
          order: SHIFT_PAYMENT_TOTALS_SELECT.order,
          processedBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
        },
        where: enLaVentana({
          // 🔴 SÓLO cobros COMPLETED — la MISMA regla que ya aplica la mitad huérfana de este
          // mismo resumen (`orphanPaymentWhere`, abajo) y que el cierre. Sin ella un `Payment`
          // PENDING de B4Bit —creado con el turno ya estampado— sumaba a `totalSales` y seguía
          // sumando después de quedar FAILED, en la MISMA cifra que la mitad huérfana calculaba
          // bien: dos mitades del mismo total con reglas distintas.
          status: 'COMPLETED' as const,
          ...(staffId ? { processedById: staffId } : {}),
        }),
      },
    },
  })

  // Also fetch orphan payments (shiftId = null) — venues without shifts module
  // These payments exist but aren't associated with any shift.
  // 🔴 SIN fechas del cliente, esta rama se acota a las últimas 24 h. Sin esa ventana
  // materializaba TODOS los huérfanos históricos en el hilo único — Testarudo tiene
  // 32,646 (pagos importados de otro POS, sin turno): la misma clase de bomba que
  // tumbó producción el 2026-09-01 con el detalle del venue. La pantalla de turnos de
  // la PAX habla del día en curso; con fechas explícitas, la ventana del cliente manda.
  // Guardia: tests/unit/services/tpv/shiftsSummary.huerfanosAcotados.test.ts
  const orphanPaymentWhere = enLaVentana({
    venueId,
    shiftId: null,
    status: 'COMPLETED' as const,
    ...(staffId ? { processedById: staffId } : {}),
  })

  const orphanPayments = await prisma.payment.findMany({
    where: orphanPaymentWhere,
    select: {
      id: true,
      amount: true,
      tipAmount: true,
      processedById: true,
      createdAt: true,
      clientCreatedAt: true,
      method: true,
      // «Órdenes» por persona (`contarOrdenesCobradas`).
      orderId: true,
      type: true,
      // R3 (r1 B-3): la marca de cuenta de tarjetas (un renglón basta), la misma de `SHIFT_PAYMENT_TOTALS_SELECT`.
      order: SHIFT_PAYMENT_TOTALS_SELECT.order,
      processedBy: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
    },
  })

  // Las órdenes COMPLETADAS de la sucursal en la misma ventana, tengan turno o no: la cuenta del «Historial». No se cuentan turno por turno:
  // una mesa abierta sin internet lleva su hora real de ayer y el turno de hoy, y si ese turno no toca el periodo la orden no salía ningún
  // día (hz:3f3a16d1:D7, auditoría r1). S0.2 (tarjetas 1b): la cuenta de tarjetas no es una orden.
  // Con el corte cambia sólo este número: «por persona» cuenta las cuentas con un cobro suyo en la ventana, que ya es lo de esa hora.
  const totalOrders = await prisma.order.count({
    where: enLaVentana({
      venueId,
      status: 'COMPLETED' as const,
      ...WHERE_ORDEN_SIN_TARJETAS,
      ...(soloCompletadasAlCorte && effectiveEndTime ? { AND: yaTerminadasAl(venueId, effectiveEndTime) } : {}),
    }),
  })

  // El encargo liquidado en la ventana es venta de quien cobró el saldo, no de quien cobró un abono. Sin encargos, no se consulta.
  const deEncargos = [...shifts.flatMap(s => s.payments), ...orphanPayments].filter(p => p.order?.workOrderId)
  const conEncargo = [...new Set(deEncargos.map(p => p.orderId))]
  const liquidados = conEncargo.length
    ? await prisma.order.findMany({
        take: conEncargo.length,
        where: enLaVentana({ venueId, id: { in: conEncargo }, paymentStatus: 'PAID' as const }),
        select: {
          shiftId: true,
          createdAt: true,
          discountAmount: true,
          payments: { where: { status: 'COMPLETED' }, select: { id: true, type: true, shiftId: true, createdAt: true } },
        },
      })
    : []
  const queLiquidaron = new Set(liquidados.map(cuenta => cobroQueLaLiquido(cuenta)?.id))

  // Calculate summary data
  let totalTips = 0
  let totalSales = 0
  let totalRatings = 0

  // Create a map to track tips per staff member
  const staffTipsMap: Map<string, { name: string; amount: number; count: number }> = new Map()

  // Create a map to track sales per staff member
  // `cobros` se guarda para contar ÓRDENES al final: una cuenta dividida en 3 pagos es una (hz:3f3a16d1:D3).
  const staffSalesMap: Map<string, { name: string; totalSales: number; totalTips: number; cobros: typeof orphanPayments }> = new Map()

  // Create maps for payment methods and time-series data
  const paymentMethodMap: Map<string, number> = new Map()
  const allPayments: Array<{ createdAt: Date; amount: number }> = []

  // Process all shifts
  for (const shift of shifts) {
    // Process payments
    for (const payment of shift.payments) {
      // Add to total sales
      const paymentAmount = Number(payment.amount || 0)
      const tipAmount = Number(payment.tipAmount || 0)

      if (!isNaN(paymentAmount)) {
        // R3 (r1 B-3; B5 r1): la venta de tarjetas no suma a las ventas del resumen, ni a las de cada cajero, ni a la tendencia; su
        // método y su cajón, sí (dinero que entró). Las propinas, como siempre.
        const esVentaDeTarjetas = (payment.order?.items?.length ?? 0) > 0
        const venta = esVentaDeTarjetas ? 0 : paymentAmount
        totalSales += venta

        // Track payment method
        const method = payment.method || 'OTHER'
        paymentMethodMap.set(method, (paymentMethodMap.get(method) || 0) + paymentAmount)

        // Store for time-series data
        if (!esVentaDeTarjetas) {
          allPayments.push({
            createdAt: payment.clientCreatedAt ?? payment.createdAt,
            amount: paymentAmount,
          })
        }

        // Track per-staff sales
        const pStaffId = payment.processedById
        if (pStaffId) {
          const sName = payment.processedBy ? `${payment.processedBy.firstName} ${payment.processedBy.lastName}` : 'Unknown'
          if (staffSalesMap.has(pStaffId)) {
            const d = staffSalesMap.get(pStaffId)!
            d.totalSales += venta
            d.totalTips += tipAmount
            d.cobros.push(payment)
          } else {
            staffSalesMap.set(pStaffId, { name: sName, totalSales: venta, totalTips: tipAmount, cobros: [payment] })
          }
        }
      }

      if (!isNaN(tipAmount)) {
        totalTips += tipAmount

        // Track tips per staff member
        const staffId = payment.processedById
        const staffName = payment.processedBy ? `${payment.processedBy.firstName} ${payment.processedBy.lastName}` : 'Unknown'

        if (staffId) {
          if (staffTipsMap.has(staffId)) {
            const staffData = staffTipsMap.get(staffId)!
            staffData.amount += tipAmount
            staffData.count += 1
          } else {
            staffTipsMap.set(staffId, {
              name: staffName,
              amount: tipAmount,
              count: 1,
            })
          }
        }
      }
    }
  }

  // Process orphan payments (no shift association)
  for (const payment of orphanPayments) {
    const paymentAmount = Number(payment.amount || 0)
    const tipAmount = Number(payment.tipAmount || 0)

    if (!isNaN(paymentAmount)) {
      // R3 (r1 B-3; B5 r1): la venta de tarjetas no suma a las ventas del resumen, ni a las de cada cajero, ni a la tendencia; su
      // método y su cajón, sí (dinero que entró). Las propinas, como siempre.
      const esVentaDeTarjetas = (payment.order?.items?.length ?? 0) > 0
      const venta = esVentaDeTarjetas ? 0 : paymentAmount
      totalSales += venta

      const method = payment.method || 'OTHER'
      paymentMethodMap.set(method, (paymentMethodMap.get(method) || 0) + paymentAmount)

      if (!esVentaDeTarjetas) {
        allPayments.push({
          createdAt: payment.clientCreatedAt ?? payment.createdAt,
          amount: paymentAmount,
        })
      }

      // Track per-staff sales (orphan payments)
      const oStaffId = payment.processedById
      if (oStaffId) {
        const sName = payment.processedBy ? `${payment.processedBy.firstName} ${payment.processedBy.lastName}` : 'Unknown'
        if (staffSalesMap.has(oStaffId)) {
          const d = staffSalesMap.get(oStaffId)!
          d.totalSales += venta
          d.totalTips += tipAmount
          d.cobros.push(payment)
        } else {
          staffSalesMap.set(oStaffId, { name: sName, totalSales: venta, totalTips: tipAmount, cobros: [payment] })
        }
      }
    }

    if (!isNaN(tipAmount)) {
      totalTips += tipAmount

      const pStaffId = payment.processedById
      const staffName = payment.processedBy ? `${payment.processedBy.firstName} ${payment.processedBy.lastName}` : 'Unknown'

      if (pStaffId) {
        if (staffTipsMap.has(pStaffId)) {
          const staffData = staffTipsMap.get(pStaffId)!
          staffData.amount += tipAmount
          staffData.count += 1
        } else {
          staffTipsMap.set(pStaffId, {
            name: staffName,
            amount: tipAmount,
            count: 1,
          })
        }
      }
    }
  }

  // Get review count for these shifts
  try {
    const reviewWhereClause: any = {
      venueId,
      // Misma ventana efectiva que el resto del resumen (P2 de la auditoría).
      createdAt: {
        gte: effectiveStartTime,
        ...(effectiveEndTime ? { lte: effectiveEndTime } : {}),
      },
    }

    totalRatings = await prisma.review.count({
      where: reviewWhereClause,
    })
  } catch (error) {
    logger.warn('Error counting reviews:', error)
    // Continue without review count
  }

  // Calculate average tip percentage
  const averageTipPercentage = totalSales > 0 ? (totalTips / totalSales) * 100 : 0

  // Convert staff tips map to sorted array
  const waiterTips = Array.from(staffTipsMap.entries())
    .map(([id, data]) => ({
      staffId: id,
      name: data.name,
      amount: data.amount,
      count: data.count,
    }))
    .sort((a, b) => b.amount - a.amount) // Sort by highest amount first

  // Convert payment method map to array
  // R3 (r1 B-3): sobre la suma de los métodos (incluye la venta de tarjetas, que sí entró); con `totalSales` sumarían más de 100 %.
  const totalDeMetodos = Array.from(paymentMethodMap.values()).reduce((suma, total) => suma + total, 0)
  const paymentMethodBreakdown = Array.from(paymentMethodMap.entries()).map(([method, total]) => ({
    method: method,
    total: Number(total.toFixed(2)),
    percentage: totalDeMetodos > 0 ? Number(((total / totalDeMetodos) * 100).toFixed(2)) : 0,
  }))

  // Generate time-series sales data based on date range
  const salesTrend = generateSalesTrend(allPayments, parsedStartTime, parsedEndTime)

  return {
    // La ventana EFECTIVA, nunca null/null: si el cliente no mandó fechas, aquí se
    // declara el default de 24 h con el que se calculó todo lo de arriba.
    dateRange: {
      startTime: effectiveStartTime,
      endTime: effectiveEndTime,
    },
    summary: {
      totalSales: totalSales,
      totalTips: totalTips,
      ordersCount: totalOrders,
      averageTipPercentage: Number(averageTipPercentage.toFixed(2)),
      ratingsCount: totalRatings,
    },
    waiterTips: waiterTips,
    paymentMethods: paymentMethodBreakdown,
    salesTrend: salesTrend,
    staffSales: Array.from(staffSalesMap.entries())
      .map(([id, d]) => ({
        staffId: id,
        name: d.name,
        totalSales: +d.totalSales.toFixed(2),
        totalOrders: contarOrdenesCobradas(d.cobros, cobro => queLiquidaron.has(cobro.id)),
        totalTips: +d.totalTips.toFixed(2),
      }))
      .sort((a, b) => b.totalSales - a.totalSales),
  }
}

/**
 * Generate time-series sales data based on payment timestamps
 */
function generateSalesTrend(
  payments: Array<{ createdAt: Date; amount: number }>,
  startTime?: Date,
  endTime?: Date,
): Array<{ label: string; value: number }> {
  if (payments.length === 0) {
    return []
  }

  const now = new Date()
  const start = startTime || new Date(Math.min(...payments.map(p => p.createdAt.getTime())))
  const end = endTime || now

  const diffMs = end.getTime() - start.getTime()
  const diffDays = diffMs / (1000 * 60 * 60 * 24)

  // Determine granularity based on date range
  if (diffDays <= 1) {
    // Hourly for single day
    return generateHourlySalesTrend(payments)
  } else if (diffDays <= 7) {
    // Daily for week
    return generateDailySalesTrend(payments)
  } else if (diffDays <= 31) {
    // Weekly for month
    return generateWeeklySalesTrend(payments)
  } else {
    // Monthly for longer periods
    return generateMonthlySalesTrend(payments)
  }
}

function generateHourlySalesTrend(payments: Array<{ createdAt: Date; amount: number }>): Array<{ label: string; value: number }> {
  const hourlyMap: Map<string, number> = new Map()

  payments.forEach(payment => {
    const hour = payment.createdAt.getHours()
    const label = `${hour.toString().padStart(2, '0')}:00`
    hourlyMap.set(label, (hourlyMap.get(label) || 0) + payment.amount)
  })

  return Array.from(hourlyMap.entries())
    .map(([label, value]) => ({ label, value: Number(value.toFixed(2)) }))
    .sort((a, b) => a.label.localeCompare(b.label))
}

function generateDailySalesTrend(payments: Array<{ createdAt: Date; amount: number }>): Array<{ label: string; value: number }> {
  const dailyMap: Map<string, number> = new Map()
  const days = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']

  payments.forEach(payment => {
    const dayOfWeek = payment.createdAt.getDay()
    const label = days[dayOfWeek]
    dailyMap.set(label, (dailyMap.get(label) || 0) + payment.amount)
  })

  return Array.from(dailyMap.entries()).map(([label, value]) => ({ label, value: Number(value.toFixed(2)) }))
}

function generateWeeklySalesTrend(payments: Array<{ createdAt: Date; amount: number }>): Array<{ label: string; value: number }> {
  const weeklyMap: Map<string, number> = new Map()

  payments.forEach(payment => {
    const weekNumber = Math.floor((payment.createdAt.getDate() - 1) / 7) + 1
    const label = `Sem ${weekNumber}`
    weeklyMap.set(label, (weeklyMap.get(label) || 0) + payment.amount)
  })

  return Array.from(weeklyMap.entries())
    .map(([label, value]) => ({ label, value: Number(value.toFixed(2)) }))
    .sort((a, b) => {
      const weekA = parseInt(a.label.split(' ')[1])
      const weekB = parseInt(b.label.split(' ')[1])
      return weekA - weekB
    })
}

function generateMonthlySalesTrend(payments: Array<{ createdAt: Date; amount: number }>): Array<{ label: string; value: number }> {
  const monthlyMap: Map<string, number> = new Map()
  const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic']

  payments.forEach(payment => {
    const monthIndex = payment.createdAt.getMonth()
    const label = months[monthIndex]
    monthlyMap.set(label, (monthlyMap.get(label) || 0) + payment.amount)
  })

  return Array.from(monthlyMap.entries()).map(([label, value]) => ({ label, value: Number(value.toFixed(2)) }))
}

/**
 * Interface for shift closing data
 */
interface ShiftCloseData {
  cashDeclared: number
  cardDeclared: number
  vouchersDeclared: number
  otherDeclared: number
  notes?: string
}

export interface CashReconciliationResult {
  outcome: CashReconciliationOutcome | 'CONFLICT'
  countedCash?: string
  cashDifference?: string
  /**
   * Fase 5 de la unificación de caja: el arqueo del CAJÓN físico que cubrió este turno
   * (Android + TPV al cobrar). Campo NUEVO y OPCIONAL: sólo viaja cuando hay una caja que
   * cubre el turno; una PAX vieja lo ignora. La PAX nueva lo muestra junto a su propia
   * conciliación para que el cajero vea las DOS verdades — y si no coinciden, se note.
   */
  cashDrawer?: {
    sessionId: string
    status: string
    deviceName: string | null
    openedAt: string
    closedAt: string | null
    /** Ausente si quien cierra no tiene `cash-drawer:view-expected` y el cajón sigue abierto. */
    expectedAmount?: number
    counted: boolean
    actualAmount: number | null
    overShort: number | null
  }
}

export interface ShiftCloseRequestContext {
  orgId?: string
  actorStaffId?: string
  ipAddress?: string
  userAgent?: string
  /** Deterministic clock for stale-claim recovery tests; HTTP callers use the real clock. */
  now?: () => Date
  /** Permisos 4d-3: el cierre lo autorizó el PIN de un gerente (`autorizacionDelCierre.ts`). */
  autorizacionDelCierre?: { token: string }
  /** Interno: la autorización ya revisada antes de reclamar el turno. */
  autorizado?: AutorizacionDelCierre
  operation?: {
    operationId: string
    terminalSerial: string
    closedAtLocal?: string
    isOfflineReplay: boolean
    openingOperationId?: string
    cashDrawerSessionId?: string
    declaredStaffId?: string
  }
  /**
   * 🔴 Este cierre lo disparó el CIERRE DE LA GAVETA (la tablet), no la PAX. Dos consecuencias, y
   * las dos son de dinero:
   *
   *   · el esperado ya viene resuelto por la gaveta que se acaba de cerrar — volver a buscarlo
   *     daría `null` (ya no está abierta) y el turno recalcularía contra su fondo congelado;
   *   · **no se cierra ninguna gaveta al terminar.** Sin esta guarda, el turno cerraría «la gaveta
   *     abierta del negocio», que en ese instante puede ser la que alguien acaba de abrir para el
   *     siguiente relevo: su turno nuevo se quedaría sin caja y el cajero de la tarde contando una
   *     gaveta que se cerró sola.
   */
  cerrandoDesdeElCajon?: { sessionId: string; esperado: Decimal | null }
  /** Interno (ronda 6): este intento ya le entregó el turno a la gaveta firmada por otro; no se entrega dos veces. */
  yaSeEntregoALaGaveta?: true
}

export interface ShiftCloseExecutionResult {
  shift: Shift
  reconciliation: CashReconciliationResult
  operation?: CloseOperationResult
}

interface CloseOperationResult {
  operationId: string
  kind: 'CLOSE'
  state: 'PENDING' | 'APPLIED' | 'CONFLICT'
  closedAtLocal: string | null
  submittedCountedCash: string | null
  countApplied: boolean
  cashDrawerSessionId: string | null
  pairStatus: 'NONE' | 'PENDING' | 'COMPLETE' | 'UNAVAILABLE'
  /** Permisos 4d-3: nombre del gerente que autorizó con su PIN (sólo en un cierre autorizado). */
  autorizadoPor?: string
  /** Permisos 4d-3: quien contó en un cierre con el PIN de un gerente (Codex código r1 #7). */
  contadoPor?: string
}

interface PreparedCloseOperation {
  id: string
  terminalSerial: string
  requestHash: string
  requestJson: Prisma.InputJsonObject
}

function closeOperationMismatch(): ConflictError {
  return new ConflictError('La operación de caja ya existe con otro contrato.', 'SHIFT_OPERATION_CONTRACT_MISMATCH')
}

/** Only the close contract is retained: never persist authentication or arbitrary body fields. */
function prepareCloseOperation(
  venueId: string,
  shiftId: string,
  rawBody: unknown,
  context: ShiftCloseRequestContext,
): PreparedCloseOperation {
  const operation = context.operation!
  if (!/^c[a-z0-9]{24}$/.test(operation.operationId)) throw new BadRequestError('operationId debe ser un cuid v1 válido')
  const body = rawBody && typeof rawBody === 'object' ? (rawBody as Record<string, unknown>) : {}
  const keys = ['cashReconciliationAction', 'countedCash', 'cashDeclared', 'cardDeclared', 'vouchersDeclared', 'otherDeclared', 'notes']
  const fields = (value: Record<string, unknown>) =>
    Object.fromEntries(
      keys
        .filter(k => value[k] !== undefined)
        .map(k => [
          k,
          value[k] !== null && typeof value[k] === 'object'
            ? { invalidType: 'object', fingerprint: createHash('sha256').update(JSON.stringify(value[k])).digest('hex') }
            : value[k],
        ]),
    )
  const contract = {
    kind: 'CLOSE',
    venueId,
    shiftId,
    terminalSerial: operation.terminalSerial,
    closedAtLocal: operation.closedAtLocal ? new Date(operation.closedAtLocal).toISOString() : null,
    isOfflineReplay: operation.isOfflineReplay,
    openingOperationId: operation.openingOperationId ?? null,
    cashDrawerSessionId: operation.cashDrawerSessionId ?? null,
    // Sólo en el cierre autorizado: el contrato de los demás no cambia (su llave sigue dando la misma huella).
    ...(context.autorizacionDelCierre ? { delegado: true } : {}),
    ...fields(body),
    ...(body.closeData && typeof body.closeData === 'object' ? { closeData: fields(body.closeData as Record<string, unknown>) } : {}),
  }
  return {
    id: operation.operationId,
    terminalSerial: operation.terminalSerial,
    requestHash: createHash('sha256').update(JSON.stringify(contract)).digest('hex'),
    requestJson: { ...contract, declaredStaffId: operation.declaredStaffId ?? null } as Prisma.InputJsonObject,
  }
}

function closeOperationResult(
  row: Pick<TpvShiftOperation, 'id' | 'requestJson' | 'cashDrawerSessionId'>,
  state: CloseOperationResult['state'],
  countApplied = false,
): CloseOperationResult {
  const request = row.requestJson as Record<string, unknown>
  return {
    operationId: row.id,
    kind: 'CLOSE',
    state,
    closedAtLocal: typeof request.closedAtLocal === 'string' ? request.closedAtLocal : null,
    submittedCountedCash: typeof request.countedCash === 'string' ? request.countedCash : null,
    countApplied,
    cashDrawerSessionId: row.cashDrawerSessionId,
    pairStatus: row.cashDrawerSessionId ? 'PENDING' : 'NONE',
  }
}

function savedCloseResult(value: Prisma.JsonValue): ShiftCloseExecutionResult {
  const result = JSON.parse(JSON.stringify(value)) as ShiftCloseExecutionResult
  if (!result.shift || !result.operation || !result.reconciliation)
    throw new InternalServerError('La operación de cierre no tiene un resultado recuperable')
  const shift = result.shift as unknown as Record<string, unknown>
  for (const key of ['startTime', 'endTime', 'createdAt', 'updatedAt']) if (shift[key] != null) shift[key] = new Date(shift[key] as string)
  for (const key of [
    'startingCash',
    'endingCash',
    'cashDifference',
    'cashDeclared',
    'cardDeclared',
    'vouchersDeclared',
    'otherDeclared',
    'totalSales',
    'totalTips',
    'totalCashTips',
    'totalCashPayments',
    'totalCardPayments',
    'totalVoucherPayments',
    'totalOtherPayments',
  ]) {
    if (shift[key] != null) shift[key] = new Decimal(shift[key] as string)
  }
  return result
}

async function recordCloseConflict(
  tx: Prisma.TransactionClient,
  row: TpvShiftOperation,
  shift: Shift,
  actorStaffId?: string,
): Promise<ShiftCloseExecutionResult> {
  const result: ShiftCloseExecutionResult = {
    shift,
    reconciliation: { outcome: 'CONFLICT' },
    operation: closeOperationResult(row, 'CONFLICT'),
  }
  const updated = await tx.tpvShiftOperation.updateMany({
    where: { id: row.id, venueId: row.venueId, state: 'PENDING' },
    data: { state: 'CONFLICT', resultJson: JSON.parse(JSON.stringify(result)) },
  })
  if (updated.count !== 1) throw shiftCloseInProgress()
  await tx.activityLog.create({
    data: {
      venueId: row.venueId,
      staffId: actorStaffId ?? row.actorStaffId,
      action: 'TPV_SHIFT_CLOSE_CONFLICT',
      entity: 'Shift',
      entityId: shift.id,
      data: {
        operationId: row.id,
        submittedCountedCash: result.operation!.submittedCountedCash,
        appliedCountedCash: shift.cashDeclared?.toFixed(2) ?? null,
        closedById: shift.closedById,
      },
    },
  })
  return result
}

/** Read the actual linked half; a CLOSED shift alone never proves a CLOSED drawer. */
async function refreshClosePair(result: ShiftCloseExecutionResult, venueId: string): Promise<ShiftCloseExecutionResult> {
  if (!result.operation?.cashDrawerSessionId) return result
  const drawer = await prisma.cashDrawerSession
    .findFirst({
      where: { id: result.operation.cashDrawerSessionId, venueId, shiftId: result.shift.id },
      select: { status: true },
    })
    .catch(error => {
      logger.warn('[Shift Close] No se pudo consultar la mitad de gaveta ya firmada', {
        venueId,
        shiftId: result.shift.id,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    })
  return {
    ...result,
    operation: { ...result.operation, pairStatus: !drawer ? 'UNAVAILABLE' : drawer.status === 'CLOSED' ? 'COMPLETE' : 'PENDING' },
  }
}

async function requireShiftOperationAccess(actorStaffId: string | undefined, venueId: string, permission: string | null): Promise<void> {
  if (!actorStaffId) throw new ForbiddenError('Se requiere una persona autorizada en este negocio')
  const access = await getUserAccess(actorStaffId, venueId).catch(error => {
    if (error instanceof Error && error.message === `User ${actorStaffId} has no access to venue ${venueId}`) {
      throw new ForbiddenError('La persona ya no tiene acceso a este negocio')
    }
    throw error
  })
  // The access-service overload evaluates its already-resolved list, without re-expanding role defaults.
  // `null` (Permisos 4d-3): basta con ser del negocio; lo que autoriza es el PIN del gerente, que el llamador ya revisó.
  if (permission !== null && !operaConTodosLosPermisos(access) && !hasEffectivePermission(access, permission)) {
    throw new ForbiddenError('La persona no tiene permiso para esta operación de caja')
  }
}

/**
 * Permisos 4d-3 (Codex plan r4 #6): la identidad de la caja abierta la puede leer cualquier persona del negocio, para que el botón
 * «Cerrar caja» (que pide el PIN de un gerente a quien no tiene la casilla) aparezca también en una terminal recién activada. El fondo
 * sólo lo ve quien puede cobrar o leer turnos, como antes (D24); a los demás les llega `startingCash: null`.
 */
export async function getShiftIdentityParaLaSesion(actorStaffId: string | undefined, venueId: string, knownShiftId?: string) {
  if (!actorStaffId) throw new ForbiddenError('Se requiere una persona autorizada en este negocio')
  const access = await getUserAccess(actorStaffId, venueId).catch(error => {
    if (error instanceof Error && error.message === `User ${actorStaffId} has no access to venue ${venueId}`) {
      throw new ForbiddenError('La persona ya no tiene acceso a este negocio')
    }
    throw error
  })
  const veElFondo =
    operaConTodosLosPermisos(access) || hasEffectivePermission(access, 'payments:create') || hasEffectivePermission(access, 'shifts:read')
  const r = await getShiftIdentity(venueId, knownShiftId)
  return veElFondo || !r.shift ? r : { ...r, shift: { ...r.shift, startingCash: null } }
}

/** Exact lookup, never a current-shift or recent-history substitute. MCP callers supply venue guard instead of a terminal. */
/**
 * Permisos 4d-3: lo que recibe quien cerró o consultó con el PIN de un gerente: la caja, su desenlace y quién contó y autorizó, SIN
 * cifras del corte (Codex plan r2 H4; código r1 #2: también el POST del cierre, su reenvío y su conflicto).
 */
export function comprobanteSinCifras(result: ShiftCloseExecutionResult) {
  const shift = result.shift
  return {
    operation: result.operation!,
    reconciliation: { outcome: result.reconciliation.outcome },
    shift: {
      id: shift.id,
      status: shift.status,
      startTime: shift.startTime.toISOString(),
      endTime: shift.endTime?.toISOString() ?? null,
      closedById: shift.closedById,
      cashDeclared: null,
      cashDifference: null,
    },
  }
}

export async function getShiftOperationForVenue(
  venueId: string,
  operationId: string,
  terminalSerial?: string,
  actorStaffId?: string,
  tokenDelCierre?: string,
) {
  // Permisos 4d-3 (Codex plan r3 #5, r4 #3): con el token del PIN que autorizó ESTE cierre, quien no lee turnos recupera su desenlace
  // (APPLIED o CONFLICT) sin las cifras del corte.
  const conToken = tokenDelCierre !== undefined
  let cajaDeLaLlave: string | null = null
  if (conToken) {
    await requireShiftOperationAccess(actorStaffId, venueId, null)
    const llave = await autorizacionAbreLaConsulta(prisma, venueId, operationId, tokenDelCierre)
    if (!llave) throw new AutorizacionNoSirveError('CIERRE')
    cajaDeLaLlave = llave.shiftId
  } else if (actorStaffId) await requireShiftOperationAccess(actorStaffId, venueId, 'shifts:read')
  const resolved = await prisma.$transaction(async tx => {
    await lockShiftLifecycleForVenue(tx, venueId)
    const row = await tx.tpvShiftOperation.findFirst({ where: { id: operationId, venueId, ...(terminalSerial ? { terminalSerial } : {}) } })
    if (!row) throw new NotFoundError('No se encontró esta operación de caja')
    // Codex código r1 #4: con el token, sólo el CIERRE de la caja de la llave.
    if (cajaDeLaLlave && (row.kind !== 'CLOSE' || row.shiftId !== cajaDeLaLlave)) throw new AutorizacionNoSirveError('CIERRE')
    if (row.kind !== 'CLOSE') {
      const result = row.resultJson as Record<string, unknown> | null
      return {
        opening: {
          operationId: row.id,
          kind: row.kind,
          state: row.state,
          shiftId: row.shiftId,
          cashDrawerSessionId: row.cashDrawerSessionId,
          openingDisposition: result?.openingDisposition ?? null,
        },
      }
    }
    if (row.state !== 'PENDING') return { result: savedCloseResult(row.resultJson!) }
    const shift = row.shiftId ? await tx.shift.findFirst({ where: { id: row.shiftId, venueId } }) : null
    if (shift && (shift.status === 'CLOSED' || shift.endTime !== null))
      return { result: await recordCloseConflict(tx, row, shift, actorStaffId) }
    return { pending: closeOperationResult(row, 'PENDING') }
  })
  if (resolved.opening) return { operation: resolved.opening, shift: null, reconciliation: null }
  if (resolved.pending) return { operation: resolved.pending, shift: null, reconciliation: null }
  const result = await refreshClosePair(resolved.result!, venueId)
  const shift = result.shift
  if (conToken) return comprobanteSinCifras(result)
  return {
    operation: result.operation!,
    reconciliation: result.reconciliation,
    shift: {
      id: shift.id,
      status: shift.status,
      startTime: shift.startTime.toISOString(),
      endTime: shift.endTime?.toISOString() ?? null,
      closedById: shift.closedById,
      cashDeclared: shift.cashDeclared?.toFixed(2) ?? null,
      cashDifference: shift.cashDifference?.toFixed(2) ?? null,
    },
  }
}

/**
 * Lo que la ruta de la PAX devuelve al abrir: la fila de `Shift` de siempre MÁS el id del cajón
 * físico con el que quedó ligada.
 *
 * 🔴 **ADITIVO.** `cashDrawerSessionId` es un campo NUEVO; ninguna app instalada lo lee y ninguna
 * puede romperse por recibirlo (la PAX mapea `ShiftDto` con Gson, que ignora las llaves que no
 * declara). Nunca se quita ni se renombra un campo de esta respuesta.
 */
export type ShiftConCajon = Shift & {
  cashDrawerSessionId: string
  localId?: string | null
  cajaCreada?: boolean
  shiftCreado?: boolean
  reintento?: boolean
  openingDisposition?: 'OWN' | 'ADOPTED'
  fondoAplicado?: string
}

export type OpenShiftOperationContext = TpvOpeningOperation & { localId: string; openedAt?: Date }

/**
 * Abre el turno de caja de la terminal — la puerta de la PAX (`POST /tpv/venues/:id/shifts/open`).
 *
 * 🔴 **Desde la Fase 2 (3-sep-2026) esta ruta NO abre un `Shift` a secas: abre EL TURNO DE CAJA DEL
 * NEGOCIO**, que es un solo gesto con dos registros ligados (`abrirTurnoDeCaja` en
 * `shared/turnoDeCaja.ts`). El negocio abría dos cosas cada mañana —la Caja en la tablet con su
 * fondo y el Turno en la PAX con otro— para UNA sola gaveta física: Testarudo, 1-sep-2026, $2,000 a
 * las 07:38 en el Sunmi y $0 a las 08:12 en la PAX.
 *
 * **Quien llama sigue siendo la ruta de SIEMPRE, y ése es el punto**: las PAX en la calle reciben el
 * gesto único sin actualizarse, y el servidor se puede desplegar solo.
 *
 * ── Qué cambia para la PAX, y qué no ───────────────────────────────────────────────────────
 *
 * · La respuesta es la fila de `Shift` de siempre —los mismos campos, sin relaciones nuevas— MÁS
 *   `cashDrawerSessionId`, aditivo y opcional para cualquier cliente que no lo lea.
 * · Con un turno ya abierto ya **no** contesta 400 «There is already an open shift»: LIGA y
 *   devuelve el que hay. Es lo que permite que una apertura repetida no rebote, y de paso la PAX
 *   deja de enseñar «ciérralo antes de abrir otro» sobre un turno que es suyo.
 * · Con un cierre EN CURSO contesta 409 `SHIFT_CLOSE_IN_PROGRESS`, que es la verdad —antes decía
 *   400 «ya hay uno abierto, ciérralo», que era falso—. `ShiftViewModel.translateError` de la PAX
 *   ya traduce ese 409 a «La caja se está cerrando en otra terminal. Espera unos segundos», sin
 *   tocar una línea de la app.
 *
 * @param venueId Venue ID
 * @param staffId Staff que abre el turno
 * @param startingCash Fondo tecleado. Sólo manda si NO hay ya una caja o un turno abiertos con su
 *   propio fondo: el dinero que alguien contó gana sobre el que alguien tecleó después.
 * @param stationId Estación del POS integrado (opcional)
 * @param _orgId Se conserva por compatibilidad de firma; la autorización vive en el middleware
 */
export async function openShiftForVenue(
  venueId: string,
  staffId: string,
  startingCash: number,
  stationId?: string,
  _orgId?: string,
  operation?: OpenShiftOperationContext,
): Promise<ShiftConCajon> {
  logger.info('Opening new shift for venue', {
    venueId,
    staffId,
    startingCash,
    stationId,
  })

  const apertura = await abrirTurnoDeCaja({
    venueId,
    staffId,
    startingCash: startingCash || 0,
    stationId,
    source: 'TURNO_TPV',
    ...(operation ? { localId: operation.localId, openedAt: operation.openedAt, tpvOperation: operation } : {}),
  })

  // La fila COMPLETA, sin `include`: es exactamente lo que `prisma.shift.create` devolvía y lo que
  // la PAX mapea hoy (`ShiftDto`, con `staff` opcional que llega nulo). Un `include` nuevo aquí le
  // cambiaría el payload a una app que nadie va a actualizar.
  const shift = await prisma.shift.findUnique({ where: { id: apertura.shiftId } })
  if (!shift) {
    // Imposible salvo que alguien borre el turno entre la transacción y esta lectura. Se reporta
    // como error del servidor y no como «no encontrado»: el turno SÍ se abrió.
    throw new InternalServerError('El turno se abrió pero no se pudo releer')
  }

  logger.info('Shift opened successfully', {
    shiftId: shift.id,
    venueId,
    staffId,
    creado: apertura.shiftCreado,
    cashDrawerSessionId: apertura.cashDrawerSessionId,
  })

  // 🔴 El aviso en tiempo real sólo cuando el turno se CREÓ. Si sólo se ligó, nadie abrió nada y
  // anunciar `shift_opened` le pintaría al dashboard una apertura que no ocurrió.
  // `logAction(SHIFT_OPENED)` ya lo escribe `abrirTurnoDeCaja`, con el mismo `data` de siempre.
  if (apertura.shiftCreado && !apertura.reintento) {
    try {
      const broadcastingService = socketManager.getBroadcastingService()
      if (broadcastingService) {
        broadcastingService.broadcastShiftEvent(venueId, 'opened', {
          shiftId: shift.id,
          staffId: shift.staffId,
          staffName: apertura.staffName,
          status: 'OPEN',
          startTime: shift.startTime.toISOString(),
          venueId,
        })
        logger.info('✅ Broadcasted shift_opened event to dashboard', { shiftId: shift.id, venueId })
      }
    } catch (error) {
      logger.error('❌ Failed to broadcast shift_opened event', {
        shiftId: shift.id,
        venueId,
        error: error instanceof Error ? error.message : 'Unknown error',
      })
    }
  }

  return {
    ...shift,
    cashDrawerSessionId: apertura.cashDrawerSessionId,
    ...(operation
      ? {
          localId: apertura.localId,
          cajaCreada: apertura.cajaCreada,
          shiftCreado: apertura.shiftCreado,
          reintento: apertura.reintento,
          openingDisposition: apertura.openingDisposition,
          fondoAplicado: apertura.fondoAplicado,
        }
      : {}),
  }
}

type ClosableShift = Shift & {
  venue: {
    posType: string
    posStatus: string
    name: string
  }
}

interface EffectiveCloseRequest extends NormalizedCashReconciliationRequest {
  ignoreReason?: string
}

function moneyString(value: Decimal): string {
  return value.toFixed(2)
}

function shiftCloseInProgress(): ConflictError {
  return new ConflictError('El cierre de caja ya está en proceso. Intenta de nuevo en unos momentos.', 'SHIFT_CLOSE_IN_PROGRESS')
}

async function findClosableShift(
  db: Pick<Prisma.TransactionClient, 'shift'>,
  venueId: string,
  shiftId: string,
): Promise<ClosableShift | null> {
  return db.shift.findFirst({
    where: { id: shiftId, venueId },
    include: {
      venue: {
        select: {
          posType: true,
          posStatus: true,
          name: true,
        },
      },
    },
  }) as Promise<ClosableShift | null>
}

/**
 * Claims a shift using OPEN -> CLOSING compare-and-set. A fresh claim is never stolen;
 * a process-abandoned claim older than five minutes can be recovered with a second CAS.
 */
async function claimShiftForClose(
  venueId: string,
  shiftId: string,
  now: () => Date,
  operation?: PreparedCloseOperation,
  actorStaffId?: string,
): Promise<{ shift: ClosableShift; claimedAt: Date; operationRow?: TpvShiftOperation } | { result: ShiftCloseExecutionResult }> {
  return prisma.$transaction(async tx => {
    await lockShiftLifecycleForVenue(tx, venueId)
    let operationRow = operation ? await tx.tpvShiftOperation.findFirst({ where: { id: operation.id, venueId } }) : null
    if (operationRow) {
      if (
        operationRow.kind !== 'CLOSE' ||
        operationRow.shiftId !== shiftId ||
        operationRow.terminalSerial !== operation!.terminalSerial ||
        operationRow.requestHash !== operation!.requestHash
      )
        throw closeOperationMismatch()
      if (operationRow.state !== 'PENDING') return { result: savedCloseResult(operationRow.resultJson!) }
    }
    const shift = await findClosableShift(tx, venueId, shiftId)
    if (!shift) {
      throw new NotFoundError('Shift not found or does not belong to this venue')
    }
    if (operation) {
      // A historic PENDING row is evidence, not an eternal lock after release/watchdog.
      if (shift.status === ShiftStatus.CLOSING && shift.endTime === null) {
        const owner = await tx.tpvShiftOperation.findFirst({
          where: {
            venueId,
            shiftId,
            kind: 'CLOSE',
            state: 'PENDING',
            resultJson: { path: ['claimedAt'], equals: shift.updatedAt.toISOString() },
          },
        })
        if (owner && owner.id !== operation.id) throw shiftCloseInProgress()
      }
      const drawer = await tx.cashDrawerSession.findFirst({ where: { venueId, shiftId }, select: { id: true } })
      const requestedDrawer = operation.requestJson.cashDrawerSessionId
      if (requestedDrawer && requestedDrawer !== drawer?.id) throw closeOperationMismatch()
      const openingId = operation.requestJson.openingOperationId
      if (openingId) {
        const opening = await tx.tpvShiftOperation.findFirst({
          where: { id: String(openingId), venueId, kind: 'OPEN', shiftId, terminalSerial: operation.terminalSerial, state: 'APPLIED' },
        })
        if (!opening) throw closeOperationMismatch()
      }
      operationRow ??= await tx.tpvShiftOperation.create({
        data: {
          id: operation.id,
          venueId,
          kind: 'CLOSE',
          terminalSerial: operation.terminalSerial,
          actorStaffId: actorStaffId!,
          requestJson: operation.requestJson,
          requestHash: operation.requestHash,
          shiftId,
          cashDrawerSessionId: drawer?.id ?? null,
          state: 'PENDING',
        },
      })
      if (shift.endTime !== null || shift.status === ShiftStatus.CLOSED)
        return { result: await recordCloseConflict(tx, operationRow, shift, actorStaffId) }
    } else if (shift.status === ShiftStatus.CLOSING && shift.endTime === null) {
      const owner = await tx.tpvShiftOperation.findFirst({
        where: {
          venueId,
          shiftId,
          kind: 'CLOSE',
          state: 'PENDING',
          resultJson: { path: ['claimedAt'], equals: shift.updatedAt.toISOString() },
        },
      })
      if (owner) throw shiftCloseInProgress()
    }
    if (shift.endTime !== null || shift.status === ShiftStatus.CLOSED) {
      throw new BadRequestError('Esta caja ya se cerró: pudo cerrarla otra persona u otro aparato. Actualiza la pantalla.')
    }
    // Esta muestra pertenece al estado autoritativo que acabamos de releer bajo el lock.
    // Tomarla antes permitiría que un lifecycle writer moviera `startTime` mientras
    // esperábamos y dejara un intervalo imposible (`startTime > claimedAt`).
    const claimedAt = now()

    const claim = await tx.shift.updateMany({
      where: {
        id: shiftId,
        venueId,
        status: ShiftStatus.OPEN,
        endTime: null,
      },
      data: {
        status: ShiftStatus.CLOSING,
        updatedAt: claimedAt,
      },
    })
    const recordClaim = async (claimedShift: ClosableShift) => {
      if (operationRow) {
        await tx.tpvShiftOperation.updateMany({
          where: { id: operationRow.id, venueId, state: 'PENDING' },
          data: { resultJson: { claimedAt: claimedAt.toISOString() } },
        })
      }
      return { shift: claimedShift, claimedAt, ...(operationRow ? { operationRow } : {}) }
    }
    if (claim.count === 1) return recordClaim(shift)

    const latest = await findClosableShift(tx, venueId, shiftId)
    if (!latest) {
      throw new NotFoundError('Shift not found or does not belong to this venue')
    }
    if (latest.endTime !== null || latest.status === ShiftStatus.CLOSED) {
      throw new BadRequestError('Esta caja ya se cerró: pudo cerrarla otra persona u otro aparato. Actualiza la pantalla.')
    }

    const staleBefore = new Date(claimedAt.getTime() - SHIFT_CLOSE_STALE_MS)
    if (latest.status === ShiftStatus.CLOSING && latest.updatedAt instanceof Date && latest.updatedAt.getTime() < staleBefore.getTime()) {
      const recovered = await tx.shift.updateMany({
        where: {
          id: shiftId,
          venueId,
          status: ShiftStatus.CLOSING,
          endTime: null,
          updatedAt: latest.updatedAt,
        },
        data: {
          status: ShiftStatus.CLOSING,
          updatedAt: claimedAt,
        },
      })
      if (recovered.count === 1) return recordClaim(latest)
    }

    throw shiftCloseInProgress()
  })
}

async function releaseShiftCloseClaim(
  venueId: string,
  shiftId: string,
  claimedAt: Date,
  operation?: PreparedCloseOperation,
): Promise<void> {
  try {
    await prisma.$transaction(async tx => {
      await lockShiftLifecycleForVenue(tx, venueId)
      const owner = await tx.tpvShiftOperation.findFirst({
        where: {
          venueId,
          shiftId,
          kind: 'CLOSE',
          state: 'PENDING',
          resultJson: { path: ['claimedAt'], equals: claimedAt.toISOString() },
        },
      })
      if (operation ? owner?.id !== operation.id : owner) return
      const released = await tx.shift.updateMany({
        where: {
          id: shiftId,
          venueId,
          status: ShiftStatus.CLOSING,
          endTime: null,
          updatedAt: claimedAt,
        },
        data: { status: ShiftStatus.OPEN },
      })
      if (released.count === 1 && operation) {
        await tx.tpvShiftOperation.updateMany({
          where: { id: operation.id, venueId, state: 'PENDING', resultJson: { path: ['claimedAt'], equals: claimedAt.toISOString() } },
          data: { resultJson: { claimedAt: null } },
        })
      }
    })
  } catch (releaseError) {
    logger.error('[Shift Close] Failed to release CLOSING claim after rollback', {
      venueId,
      shiftId,
      error: releaseError instanceof Error ? releaseError.message : String(releaseError),
    })
  }
}

async function publishShiftCloseToPos(venueId: string, shift: ClosableShift, request: EffectiveCloseRequest): Promise<void> {
  if (shift.venue.posType !== 'SOFTRESTAURANT' || shift.venue.posStatus !== 'CONNECTED' || !shift.externalId) return

  const legacy = request.source === 'LEGACY' ? request.legacyCloseData : undefined
  try {
    await publishCommand('command.softrestaurant.' + venueId, {
      entity: 'Shift',
      action: 'CLOSE',
      payload: {
        shiftId: shift.externalId,
        // Preserve the existing SoftRestaurant wire contract. The new physical-count
        // protocol is intentionally not reinterpreted as the legacy declaration.
        cashDeclared: legacy?.cashDeclared || 0,
        cardDeclared: legacy?.cardDeclared || 0,
        vouchersDeclared: legacy?.vouchersDeclared || 0,
        otherDeclared: legacy?.otherDeclared || 0,
      },
    })
  } catch (error) {
    logger.error('Failed to send shift close command to POS', error)
  }
}

/**
 * Quién CERRÓ el turno (hz:1d10e3f9:D2). La terminal guarda a la persona que tocó «Cerrar caja» y la reenvía tal cual; un cierre
 * hecho sin red se entrega con la sesión de quien esté dentro al volver la conexión, y ésa sólo es quien lo ENTREGÓ (queda en
 * `TpvShiftOperation.actorStaffId` y en la bitácora).
 *
 * Se le cree a la terminal sólo si esa persona es del equipo ACTIVO de este negocio, igual que al vendedor que manda el aparato
 * en una venta. Si ya la dieron de baja o la eliminaron (o el id es ajeno o inventado), el cierre queda a nombre de quien lo
 * entregó y la bitácora guarda lo que dijo la terminal: es la misma regla que el founder fijó para las ventas de la cola
 * («C», 21-nov: «a nombre de quien lo termina, con nota»; `vendedorDadoDeBaja.ts`). Quien entrega pasa su propia revisión de
 * sesión y permiso (`requireShiftOperationAccess`), así que nadie gana un permiso por lo que diga el cuerpo.
 *
 * `declaradoComprobado`: `null` si no hubo nada que comprobar (la terminal no declaró a nadie, o es la misma persona).
 */
async function resolverQuienCerro(
  venueId: string,
  context: ShiftCloseRequestContext,
): Promise<{ quienCerro: string | null; declaradoComprobado: boolean | null }> {
  const sesion = context.actorStaffId ?? null
  const declarado = context.operation?.declaredStaffId
  // Permisos 4d-3: la autorización del gerente se pidió para ESA persona: ella contó, aunque su membresía ya no esté activa (Codex plan r4 #4).
  if (context.autorizado && declarado) return { quienCerro: declarado, declaradoComprobado: true }
  if (!declarado || declarado === sesion) return { quienCerro: sesion, declaradoComprobado: null }
  const esDelEquipo = await prisma.staffVenue.findFirst({ where: { staffId: declarado, venueId, active: true }, select: { id: true } })
  return esDelEquipo ? { quienCerro: declarado, declaradoComprobado: true } : { quienCerro: sesion, declaradoComprobado: false }
}

/**
 * Aviso en vivo de «turno cerrado». Dice quién CERRÓ (`closedById`), no quién abrió: el panel sólo pinta ese nombre, y con
 * el gesto único pueden ser personas distintas. Si el cierre no trae persona, se cae a quien abrió, para que el aviso siga
 * diciendo de qué turno es.
 *
 * 🔴 Si la lectura del nombre falla, el aviso sale igual y sin nombre: el cierre ya quedó guardado y el panel tiene que
 * recargar su lista. Exportada sólo para su prueba.
 *
 * 🔴 `quienTocoCerrar` es la persona que la terminal guardó al tocar «Cerrar caja». Si es de este negocio, ya es la que quedó
 * en `closedById` (`resolverQuienCerro`) y sale su nombre. Si no se le pudo creer, en `closedById` quedó quien entregó el
 * cierre: no coinciden, no se puede acreditar a ninguna de las dos y el aviso sale sin nombre.
 */
export async function broadcastClosedShift(venueId: string, updatedShift: Shift, quienTocoCerrar?: string): Promise<void> {
  try {
    const broadcastingService = socketManager.getBroadcastingService()
    if (!broadcastingService) return

    const quienId = updatedShift.closedById ?? updatedShift.staffId
    const sinAcreditar = Boolean(quienTocoCerrar && updatedShift.closedById && quienTocoCerrar !== updatedShift.closedById)
    const persona = sinAcreditar
      ? null
      : // `Promise.resolve().then(...)`: cualquier fallo de esta lectura, también uno que truene al momento, deja el aviso sin nombre
        // en vez de dejar al panel sin aviso.
        await Promise.resolve()
          .then(() => prisma.staff.findUnique({ where: { id: quienId }, select: { firstName: true, lastName: true } }))
          .catch(error => {
            logger.warn('No se pudo leer el nombre para el aviso de turno cerrado; sale sin nombre', {
              shiftId: updatedShift.id,
              venueId,
              error: error instanceof Error ? error.message : String(error),
            })
            return null
          })

    broadcastingService.broadcastShiftEvent(venueId, 'closed', {
      shiftId: updatedShift.id,
      staffId: quienId,
      staffName: persona ? `${persona.firstName} ${persona.lastName}`.trim() : '',
      status: 'CLOSED',
      startTime: updatedShift.startTime.toISOString(),
      endTime: updatedShift.endTime?.toISOString(),
      venueId,
    })
  } catch (error) {
    logger.error('Failed to broadcast shift_closed event', {
      shiftId: updatedShift.id,
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * La proyección MÍNIMA de un `Payment` con la que se pueden calcular los totales de un turno —
 * exactamente lo que selecciona el cierre.
 *
 * 🔴 Los tres campos de `tenderSemantics` son OBLIGATORIOS (aunque nulos) a propósito: si fueran
 * opcionales, un `select` que olvide `tenderCountsAsCash` compilaría y el vale de despensa
 * dejaría de contar en el cajón sin que nada avise. Es la trampa del mock que ya costó una vez
 * («el mock pasa el campo gratis, el `select` real no»).
 */
export interface ShiftPaymentForTotals {
  amount: Decimal | number | string | null
  tipAmount: Decimal | number | string | null
  /** Rappi 2b: lo cobrado por cuenta de un tercero; está en el cajón pero no es venta ni propina. */
  thirdPartyCashAmount?: Decimal | number | string | null
  /** Redondeo de efectivo: lo suma `efectivoFisicoDeCobros` al cajón; nunca a ventas ni propinas. */
  cashRoundingAmount?: Decimal | number | string | null
  /** Varias cajas (vc-r2 #9): de un aparato sin caja; es venta, pero no entra al efectivo esperado. */
  sinCaja?: boolean | null
  method: PaymentMethod | string
  fundsFlow: PaymentFundsFlow | string | null
  tenderTypeId: string | null
  tenderCountsAsCash: boolean | null
  /**
   * Aceptado para que un llamador pueda pasar su fila tal cual, pero la agregación NO lo mira:
   * el cierre nunca ramificó por `type`. Un REFUND ya viene con `amount` negativo y por eso
   * resta solo. Ramificar aquí sería cambiar la regla, no extraerla.
   */
  type?: PaymentType | string | null
  /**
   * Tarjetas de regalo (R3): si la cuenta del cobro es de tarjetas, NO suma a `totalSales` (sí a los totales por método: el dinero
   * entró). Opcional: sin `order`, todo cuenta como siempre. Sin firma de índice a propósito (B5 r1, M-3): un `select` que trae
   * `order` SIN la marca (`ORDEN_DE_TARJETAS_SELECT`) no compila, en vez de contar la venta de tarjetas en silencio.
   */
  order?: { items?: ReadonlyArray<unknown> | null } | null
}

/** Los ocho totales con los que se cierra un turno. Todos `Decimal`: dinero nunca en float. */
export interface ShiftPaymentTotals {
  totalSales: Decimal
  totalTips: Decimal
  totalCashPayments: Decimal
  totalCardPayments: Decimal
  totalVoucherPayments: Decimal
  totalOtherPayments: Decimal
  totalCashTips: Decimal
  totalDrawerExtra: Decimal
}

/**
 * Los totales de un turno a partir de sus cobros COMPLETED.
 *
 * Extraída VERBATIM del cuerpo de `closeShiftUsingRequest` (tarea 9, «turno de caja del
 * negocio»): mismas ramas por método, misma `totalCashTips`, mismo `totalDrawerExtra`. Existe
 * para que el script de reatribución histórica (`scripts/reatribuir-cobros-al-turno.ts`)
 * recalcule un turno con LA MISMA regla que el cierre en vez de con una copia — si divergieran,
 * el turno reparado y el turno cerrado dirían cifras distintas del mismo dinero.
 *
 * Pura: sin base, sin reloj, sin `venueId`. Lo que decide qué está en el cajón NO es
 * `method === 'CASH'` sino `paymentCountsAsDrawerCash` (la autoridad de `tenderSemantics`).
 */
export function aggregateShiftPayments(payments: ShiftPaymentForTotals[]): ShiftPaymentTotals {
  // Las VENTAS en efectivo (`totalCashPayments`) y la propina en efectivo (`totalCashTips`, ver abajo) salen del mismo ayudante con
  // el que el cierre, el cierre viejo y la edición del corte calculan lo que hay en el cajón: una sola definición (máquina de
  // efectivo A5). La venta de la máquina SÍ es venta en efectivo; lo que no está en el cajón lo decide `efectivoFisicoDeCobros`.
  const { ventasEnEfectivo: totalCashPayments, propinasEnEfectivo: totalCashTips } = efectivoFisicoDeCobros(payments)
  let totalCardPayments = new Decimal(0)
  let totalVoucherPayments = new Decimal(0)
  let totalOtherPayments = new Decimal(0)
  let totalSales = new Decimal(0)
  let totalTips = new Decimal(0)
  // 🔴 Propina cobrada EN EFECTIVO — se lleva aparte de `totalCashPayments` a propósito.
  //
  // `totalCashPayments` es la cifra de VENTAS en efectivo y la consumen el MCP
  // (`src/mcp/tools/shifts.ts`), `cashSales` del dashboard y `salesTotal`
  // (`shared-query.service.ts`). Sumarle la propina ahí arreglaría el arqueo inflando
  // las ventas — cambiar un bug por otro peor.
  //
  // Pero el billete de propina SÍ entró físicamente al cajón junto con la venta, así
  // que el efectivo esperado tiene que incluirlo o el cierre reporta un sobrante falso
  // del tamaño de las propinas (era la contradicción contra
  // `cashCloseout.dashboard.service.ts`, que sí las sumaba). El dueño cuenta, ve el
  // desglose en el ticket y reparte DESPUÉS: por eso no hace falta registrar un egreso.
  //
  // La propina de TARJETA no entra a `totalCashTips`: ese dinero llega por el depósito del banco.

  // Dinero que SÍ está en el cajón sin ser venta en efectivo: tender personalizado con
  // countsAsPhysicalCash (vale de despensa, method=OTHER). Entra al efectivo esperado
  // pero NUNCA a `totalCashPayments` (que es la cifra de VENTAS en efectivo — ver arriba).
  // Con la data actual (sin tender snapshots) esto es siempre 0: comportamiento idéntico.
  let totalDrawerExtra = new Decimal(0)

  payments.forEach(payment => {
    const amount = new Decimal(payment.amount || 0)
    const tipAmount = new Decimal(payment.tipAmount || 0)
    // R3: la venta de tarjetas de regalo no es venta del turno; el efectivo esperado no cambia (lo deciden las ramas de abajo).
    const esVentaDeTarjetas = (payment.order?.items?.length ?? 0) > 0
    if (!esVentaDeTarjetas) totalSales = totalSales.add(amount)
    totalTips = totalTips.add(tipAmount)

    // Varias cajas (vc-r2 #9): lo de un aparato sin caja no está en ningún cajón.
    const alCajon = !payment.sinCaja && paymentCountsAsDrawerCash(payment)
    if (payment.method !== 'CASH' && alCajon) {
      totalDrawerExtra = totalDrawerExtra.add(amount).add(tipAmount)
    }
    // Rappi 2b (T11): lo cobrado por cuenta de Rappi está en el cajón (su PAY_IN) pero no es venta ni propina.
    if (payment.thirdPartyCashAmount != null && alCajon) {
      totalDrawerExtra = totalDrawerExtra.add(new Decimal(payment.thirdPartyCashAmount))
    }

    switch (payment.method) {
      case 'CASH':
        // `totalCashPayments` y `totalCashTips` ya los sumó `efectivoFisicoDeCobros` (arriba).
        break
      case 'CREDIT_CARD':
      case 'DEBIT_CARD':
        totalCardPayments = totalCardPayments.add(amount)
        break
      case 'DIGITAL_WALLET':
        totalVoucherPayments = totalVoucherPayments.add(amount)
        break
      case 'BANK_TRANSFER':
      case 'OTHER':
      default:
        totalOtherPayments = totalOtherPayments.add(amount)
        break
    }
  })

  return {
    totalSales,
    totalTips,
    totalCashPayments,
    totalCardPayments,
    totalVoucherPayments,
    totalOtherPayments,
    totalCashTips,
    totalDrawerExtra,
  }
}

/**
 * El cierre necesita el total completo, pero nunca hidrata una colección sin techo en una sola
 * consulta. `id` es único e inmutable: sirve como orden y cursor deterministas aun cuando varios
 * cobros compartan el mismo `createdAt`.
 */
const SHIFT_CLOSE_PAYMENT_PAGE_SIZE = 500

// (`SHIFT_PAYMENT_TOTALS_SELECT` vive arriba, junto al rollup de la lista de turnos: los dos lo usan.)

export type ShiftPaymentPageRow = Prisma.PaymentGetPayload<{ select: typeof SHIFT_PAYMENT_TOTALS_SELECT }>

/**
 * Las ÓRDENES cobradas de un turno: órdenes distintas con al menos un cobro que no es reembolso.
 * Un pago dividido es UNA orden; un «Pago rápido» sin renglones también cuenta; un reembolso
 * (testigo standalone o devolución de una venta) no suma una orden. Es lo que Square llama
 * «order count» y Toast «number of checks».
 *
 * 🔴 Hasta el 18-oct-2026 el cierre guardaba aquí `orderItems.length` — renglones de producto.
 * Los productos viven en `totalProductsSold`, no en este número.
 */
export function contarOrdenesCobradas<
  Cobro extends {
    orderId: string
    type?: PaymentType | string | null
    /**
     * 🔴 R3 (tarjetas de regalo): la marca `ORDEN_DE_TARJETAS_SELECT`, OBLIGATORIA a propósito — un llamador cuyo `select` no la
     * trae no compila, en vez de contar la venta de tarjetas como orden del turno en silencio. Una cuenta de tarjetas cobrada en el
     * turno no es una orden del negocio (tampoco suma a `totalSales`, ver `aggregateShiftPayments`).
     *
     * `workOrderId`, igual de obligatorio: los abonos de un encargo caen en otros turnos, y sin él cada uno contaría una orden.
     */
    order: { items: ReadonlyArray<unknown>; workOrderId: string | null } | null
  },
>(
  payments: ReadonlyArray<Cobro>,
  /** Si la cuenta de encargo de este cobro es venta de lo que se cuenta: en un turno, si `order.shiftId` es ese turno. */
  encargoVendido: (cobro: Cobro) => boolean,
): number {
  return new Set(
    payments
      .filter(p => p.type !== 'REFUND' && !p.order?.items?.length && (!p.order?.workOrderId || encargoVendido(p)))
      .map(p => p.orderId),
  ).size
}

/**
 * La membresía canónica del snapshot firmado:
 *
 * 1. un cobro COMPLETED estampado con el turno cuenta siempre (su identidad gana a la fecha);
 * 2. un huérfano COMPLETED sólo se adopta si pertenece al mismo venue, su Order pertenece al
 *    turno y ocurrió dentro de `[startTime, claimedAt]`, ambos extremos inclusivos.
 *
 * `shiftId: null` es literal a propósito: un campo ausente/undefined nunca es evidencia de
 * orfandad. El cierre sólo lee; no backfillea ni reescribe el Payment.
 */
function shiftPaymentsForCloseWhere(
  venueId: string,
  shiftId: string,
  startTime: Date,
  claimedAt: Date,
  cajaDelTurno: string | null,
): Prisma.PaymentWhereInput {
  return {
    venueId,
    status: 'COMPLETED',
    OR: [
      { shiftId },
      {
        shiftId: null,
        // Varias cajas (vc-r3 #5): un cobro sin turno sólo lo adopta el turno de SU caja (la principal: `null`, también «Ninguna»).
        cashRegisterId: cajaDelTurno,
        createdAt: { gte: startTime, lte: claimedAt },
        order: { venueId, shiftId },
        // 🔴 Codex servidor r1 #2: una venta tardía de un turno cerrado (`ventaDeTurnoCerrado`) no la firma este corte.
        ...COBRO_SIN_MARCA_DE_TURNO_CERRADO,
      },
    ],
  }
}

export async function readShiftPaymentsForClose(
  venueId: string,
  shiftId: string,
  startTime: Date,
  claimedAt: Date,
  cajaDelTurno: string | null,
): Promise<ShiftPaymentPageRow[]> {
  const payments: ShiftPaymentPageRow[] = []
  let cursorId: string | undefined

  while (true) {
    const page = await prisma.payment.findMany({
      where: shiftPaymentsForCloseWhere(venueId, shiftId, startTime, claimedAt, cajaDelTurno),
      select: SHIFT_PAYMENT_TOTALS_SELECT,
      orderBy: { id: 'asc' },
      take: SHIFT_CLOSE_PAYMENT_PAGE_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    })

    payments.push(...page)
    if (page.length < SHIFT_CLOSE_PAYMENT_PAGE_SIZE) return payments

    const nextCursor = page[page.length - 1]?.id
    if (!nextCursor || nextCursor === cursorId) {
      throw new InternalServerError('No se pudo avanzar el cursor de cobros durante el cierre del turno')
    }
    cursorId = nextCursor
  }
}

async function closeShiftUsingRequest(
  venueId: string,
  shiftId: string,
  request: EffectiveCloseRequest,
  context: ShiftCloseRequestContext,
  operation?: PreparedCloseOperation,
): Promise<ShiftCloseExecutionResult> {
  // Antes de reclamar el turno: si esta lectura falla, no queda nada a medias y la terminal reintenta.
  const { quienCerro, declaradoComprobado } = await resolverQuienCerro(venueId, context)
  const claim = await claimShiftForClose(venueId, shiftId, context.now ?? (() => new Date()), operation, context.actorStaffId)
  if ('result' in claim) return refreshClosePair(claim.result, venueId)
  const { shift, claimedAt, operationRow } = claim

  try {
    // A previous operation result wins before re-evaluating mutable venue configuration.
    if (
      operation &&
      request.source === 'NEW' &&
      request.action === 'COUNTED' &&
      request.outcome === 'APPLIED' &&
      !(await isCashReconciliationEnabled(venueId))
    ) {
      request = { ...request, outcome: 'IGNORED_DISABLED', ignoreReason: 'cash reconciliation is disabled' }
    }
    // Varias cajas: la caja del turno validada contra la sucursal (una de otra sucursal cuenta como la principal).
    const cajaDelTurno = shift.cashRegisterId ? cajaKey(await cajaDeLaFila(prisma, venueId, shift.cashRegisterId)) : null
    const shiftPayments = await readShiftPaymentsForClose(venueId, shiftId, shift.startTime, claimedAt, cajaDelTurno)

    // Los ocho totales salen de `aggregateShiftPayments` (arriba en este archivo). Vive fuera
    // para que el script de reatribución histórica recalcule un turno con LA MISMA regla; los
    // comentarios de por qué `totalCashTips` y `totalDrawerExtra` van aparte viven con ella.
    const {
      totalSales,
      totalTips,
      totalCashPayments,
      totalCardPayments,
      totalVoucherPayments,
      totalOtherPayments,
      totalCashTips,
      totalDrawerExtra,
    } = aggregateShiftPayments(shiftPayments)
    const totalOrders = contarOrdenesCobradas(shiftPayments, cobro => cobro.order.shiftId === shiftId)

    // 🔴 Sin los renglones de la cuenta de tarjetas de regalo (R3, pendientes 1a, Codex r1 #1): la suma se firma abajo como productos
    // vendidos. Las órdenes ya no salen de aquí (`contarOrdenesCobradas`, que también salta la cuenta de tarjetas).
    const orderItems = await prisma.orderItem.findMany({
      where: {
        giftCardId: null,
        order: {
          shiftId,
          status: { in: ['COMPLETED'] },
        },
      },
      select: {
        id: true,
        quantity: true,
        productName: true,
        product: { select: { name: true } },
      },
    })
    const totalProductsSold = orderItems.reduce((sum, item) => sum + item.quantity, 0)

    const inventoryMovements = await prisma.rawMaterialMovement.findMany({
      where: {
        type: 'USAGE',
        // En cantidad 0 sólo mueve dinero (la corrección de lo vendido sin existencia): no es un consumo del turno.
        quantity: { not: 0 },
        createdAt: {
          gte: shift.startTime,
          lte: claimedAt,
        },
        rawMaterial: { venueId },
      },
      include: {
        rawMaterial: {
          select: {
            id: true,
            name: true,
            sku: true,
            unit: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    })

    const inventoryConsumedMap = new Map<
      string,
      {
        rawMaterialId: string
        name: string
        sku: string | null
        unit: string
        quantityConsumed: number
        movementsCount: number
      }
    >()

    inventoryMovements.forEach(movement => {
      const key = movement.rawMaterialId
      const quantity = Math.abs(Number(movement.quantity || 0))
      const existing = inventoryConsumedMap.get(key)
      if (existing) {
        existing.quantityConsumed += quantity
        existing.movementsCount += 1
      } else {
        inventoryConsumedMap.set(key, {
          rawMaterialId: movement.rawMaterialId,
          name: movement.rawMaterial.name,
          sku: movement.rawMaterial.sku,
          unit: movement.rawMaterial.unit,
          quantityConsumed: quantity,
          movementsCount: 1,
        })
      }
    })
    const inventoryConsumed = Array.from(inventoryConsumedMap.values())

    const shiftDuration = Math.floor((claimedAt.getTime() - shift.startTime.getTime()) / 1000 / 60)
    const reportData = {
      shift: {
        id: shiftId,
        startTime: shift.startTime,
        endTime: claimedAt,
        durationMinutes: shiftDuration,
        venueName: shift.venue.name,
      },
      sales: {
        total: totalSales.toNumber(),
        totalTips: totalTips.toNumber(),
        totalOrders,
        productsSold: totalProductsSold,
      },
      paymentMethods: {
        cash: totalCashPayments.toNumber(),
        card: totalCardPayments.toNumber(),
        voucher: totalVoucherPayments.toNumber(),
        other: totalOtherPayments.toNumber(),
      },
      inventory: {
        uniqueRawMaterialsConsumed: inventoryConsumed.length,
        totalMovements: inventoryMovements.length,
        details: inventoryConsumed,
      },
      products: {
        totalSold: totalProductsSold,
        uniqueProducts: new Set(orderItems.map(item => item.productName || item.product?.name || 'Unknown')).size,
        items: orderItems.map(item => ({
          name: item.productName || item.product?.name || 'Unknown',
          quantity: item.quantity,
        })),
      },
    }

    // Lo que HAY en el cajón por este turno: ventas en efectivo + propina cobrada en
    // efectivo + tenders que cuentan como efectivo físico (vales). Es la cifra del
    // arqueo, distinta de `totalCashPayments` (ventas) que alimenta los reportes.
    // Ver los comentarios donde se acumulan `totalCashTips` y `totalDrawerExtra`.
    // 🔴 Máquina de efectivo (A5): de lo cobrado en efectivo sólo cuenta lo que está EN EL CAJÓN (`alCajon`); lo que cobró la
    // máquina es venta en efectivo pero el billete se quedó allá. Sin cobros de la máquina, `alCajon` = ventas + propinas en
    // efectivo, como siempre. `alCajonSinPropina` es lo mismo sin propina (con el redondeo), para el respaldo del cierre viejo.
    const { alCajon, alCajonSinPropina } = efectivoFisicoDeCobros(shiftPayments)
    const cashInDrawer = alCajon.add(totalDrawerExtra)

    // 🔴 EL ESPERADO SALE DE LA GAVETA, no de un fondo congelado en la apertura (Task 5).
    //
    // `startingCash + cashInDrawer` es ciego a los retiros (`PAY_OUT`) y a que la gaveta se
    // refonde a media jornada — `Shift.startingCash` es un ESCALAR y no puede describir dos
    // sesiones de caja el mismo día. El detalle, con los dos escenarios medidos, vive en
    // `esperadoDelCajonAbierto`. Sin gaveta (el venue que no usa el módulo de caja) se cae a la
    // fórmula de siempre, byte a byte.
    //
    // Cuando el cierre lo dispara la propia gaveta, el esperado llega ya resuelto: buscarlo aquí
    // daría `null` porque esa caja acaba de cerrarse.
    //
    // 🔴 UNA LECTURA, UN COMMIT (Codex vc-r3-final #9 y #10). La lectura del esperado, las dos firmas (turno y gaveta), la respuesta
    // que se guarda con la llave de la operación y la bitácora van en ESTA transacción, con los candados en el orden de siempre: ciclo
    // de vida del turno → gaveta (`FOR UPDATE`, en `esperadoDelCajonAbierto`) → turno. Así:
    //   · nada entra entre la lectura y las firmas: una venta, un reembolso o lo que reponga el conciliador espera al commit y llega a
    //     una gaveta ya cerrada (#9: antes la gaveta firmaba la foto + «lo de antes de abrir que entró después» y se perdía un retiro);
    //   · lo que se guarda con la llave es exactamente lo que se responde: no hay re-firma después del commit (#10: el reintento
    //     devolvía la diferencia de antes de corregir).
    // Todo o nada: si cerrar la gaveta falla, no se cierra el turno; se libera el reclamo y la TPV reintenta con la misma llave.
    const firmado = await prisma.$transaction(async tx => {
      await lockShiftLifecycleForVenue(tx, venueId)
      const owner = await tx.tpvShiftOperation.findFirst({
        where: {
          venueId,
          shiftId,
          kind: 'CLOSE',
          state: 'PENDING',
          resultJson: { path: ['claimedAt'], equals: claimedAt.toISOString() },
        },
      })
      if (operation ? owner?.id !== operation.id : owner) throw shiftCloseInProgress()

      const cierraLaGaveta = !context.cerrandoDesdeElCajon
      // Desde la gaveta: su firma releída bajo su candado (Codex vc-codigo-r5 #1, `esperadoDeLaGavetaFirmada`). Desde la TPV: si la
      // gaveta de este turno ya la firmó otro, `esperadoDelCajonAbierto` lanza `GavetaYaFirmada` y esta TPV no firma (ver el `catch`).
      const cajon = context.cerrandoDesdeElCajon
        ? {
            sessionId: context.cerrandoDesdeElCajon.sessionId,
            esperado:
              (await esperadoDeLaGavetaFirmada(tx, venueId, context.cerrandoDesdeElCajon.sessionId)) ??
              context.cerrandoDesdeElCajon.esperado,
          }
        : await esperadoDelCajonAbierto(venueId, shiftId, claimedAt, tx)

      // La gaveta queda ligada a su turno: la reposición tardía sólo re-firma el turno de una gaveta que diga su `shiftId`, y el
      // barrido de parejas sólo repara lo que está ligado. Va en esta transacción; si otra gaveta se liga a este turno en el mismo
      // instante (P2002), el cierre entero se deshace y se reintenta: nada queda a medias. Cuando el cierre lo dispara la propia
      // gaveta, esa pareja ya la resolvió quien llamó.
      if (cajon && cierraLaGaveta) await asegurarLaLiga(tx, venueId, shiftId, cajon.sessionId)

      const expectedCash = cajon?.esperado ?? new Decimal(shift.startingCash || 0).add(cashInDrawer)
      let outcome: CashReconciliationOutcome = request.outcome
      let ignoreReason = request.ignoreReason ?? request.reason
      let endingCash = cashInDrawer
      let cashDeclared: Decimal | null = null
      let cashDifference: Decimal | null = null
      let calculatedDifference: Decimal | null = null

      if (request.source === 'NEW' && request.action === 'COUNTED' && request.countedCash && outcome === 'APPLIED') {
        const calculation = calculateCashReconciliationFromExpected(request.countedCash, expectedCash)
        endingCash = new Decimal(request.countedCash)
        cashDeclared = new Decimal(request.countedCash)
        calculatedDifference = new Decimal(calculation.difference)

        if (calculation.fitsDifferenceColumn) {
          cashDifference = calculatedDifference
        } else {
          outcome = 'IGNORED_OVERFLOW'
          ignoreReason = 'cash difference exceeds Decimal(10,2)'
        }
      } else if (request.source === 'LEGACY' && request.legacyCloseData) {
        const legacyCash = new Decimal(request.legacyCloseData.cashDeclared ?? 0)
        endingCash = request.legacyCloseData.cashDeclared ? new Decimal(shift.startingCash || 0).add(legacyCash) : alCajonSinPropina
        cashDeclared = request.legacyCloseData.cashDeclared ? legacyCash : null
        // Preserve the active Desktop/legacy database contract: declarations remain stored and
        // continue driving endingCash, but H0.6 does not retrofit a reconciliation difference.
        // Only the explicit, entitled COUNTED protocol owns Shift.cashDifference.
      }

      const legacy = request.source === 'LEGACY' ? request.legacyCloseData : undefined
      const finalData = {
        endTime: claimedAt,
        status: ShiftStatus.CLOSED,
        // 🔴 QUIÉN cerró. `staffId` es quien ABRIÓ, y con el gesto único no tienen por qué ser la
        // misma persona. Nunca se cae a `shift.staffId`: copiarlo afirmaría que quien abrió también
        // cerró, que es exactamente el supuesto que esta columna existe para dejar de hacer.
        // Tampoco es siempre la sesión: un cierre hecho sin red lo entrega quien esté dentro después (`resolverQuienCerro`).
        closedById: quienCerro,
        endingCash,
        cashDeclared,
        cashDifference,
        cardDeclared: legacy?.cardDeclared ? new Decimal(legacy.cardDeclared) : null,
        vouchersDeclared: legacy?.vouchersDeclared ? new Decimal(legacy.vouchersDeclared) : null,
        otherDeclared: legacy?.otherDeclared ? new Decimal(legacy.otherDeclared) : null,
        totalSales,
        totalTips,
        totalOrders,
        notes: legacy?.notes || null,
        totalCashPayments,
        totalCashTips,
        totalCardPayments,
        totalVoucherPayments,
        totalOtherPayments,
        totalProductsSold,
        inventoryConsumed: inventoryConsumed as Prisma.InputJsonValue,
        reportData: reportData as Prisma.InputJsonValue,
      }

      const auditData: Record<string, string | number | boolean | undefined> = {
        source: request.source,
        action: request.action,
        outcome,
        expectedCash: moneyString(expectedCash),
        // De DÓNDE salió ese esperado. Sin esto, dos cierres del mismo venue con números distintos
        // son indistinguibles para quien audita.
        expectedSource: cajon?.esperado ? 'CAJON' : 'TURNO',
        ...(cajon ? { cashDrawerSessionId: cajon.sessionId } : {}),
        ignoreReason,
        endingCash: endingCash.toNumber(),
        totalSales: totalSales.toNumber(),
        totalTips: totalTips.toNumber(),
        ...(operation
          ? {
              operationId: operation.id,
              closedAtLocal: String(operation.requestJson.closedAtLocal ?? ''),
              isOfflineReplay: String(operation.requestJson.isOfflineReplay),
              declaredStaffId: context.operation?.declaredStaffId,
            }
          : {}),
        // Quién cerró y, si lo entregó la sesión de otra persona, quién lo entregó (`resolverQuienCerro`).
        closedById: quienCerro ?? undefined,
        ...(declaradoComprobado === null ? {} : { declaredStaffIdVerified: declaradoComprobado }),
        ...(quienCerro !== (context.actorStaffId ?? null) ? { deliveredByStaffId: context.actorStaffId } : {}),
      }
      if (request.countedCash) auditData.countedCash = moneyString(new Decimal(request.countedCash))
      if (cashDifference) auditData.cashDifference = moneyString(cashDifference)
      if (outcome === 'IGNORED_OVERFLOW' && calculatedDifference) {
        auditData.calculatedDifference = moneyString(calculatedDifference)
      }
      if (legacy) {
        auditData.declaredCash = moneyString(new Decimal(legacy.cashDeclared ?? 0))
        auditData.cashDiscrepancy =
          legacy.cashDeclared != null ? new Decimal(legacy.cashDeclared).sub(alCajonSinPropina).toNumber() : undefined
      }

      const reconciliation: CashReconciliationResult = { outcome }
      if (request.source === 'NEW' && request.action === 'COUNTED' && request.countedCash)
        reconciliation.countedCash = moneyString(new Decimal(request.countedCash))
      if (outcome === 'APPLIED' && cashDifference) reconciliation.cashDifference = moneyString(cashDifference)
      const operationResult = operationRow
        ? {
            ...closeOperationResult(operationRow, 'APPLIED', outcome === 'APPLIED' && cashDeclared !== null),
            ...(context.autorizado ? { autorizadoPor: context.autorizado.autorizadoPor, contadoPor: context.autorizado.contadoPor } : {}),
          }
        : undefined
      // Permisos 4d-3: la autorización se vuelve a encontrar y se gasta en ESTA transacción, la que firma (Codex plan r3 #1).
      if (context.autorizado) {
        await revisarAutorizacionDelCierre(tx, {
          venueId,
          shiftId,
          operationId: operation!.id,
          token: context.autorizado.token,
          staffId: context.operation!.declaredStaffId,
        })
        await gastarAutorizacionDelCierreEnTx(tx, venueId, context.autorizado.token, claimedAt)
        auditData.autorizadoPorStaffVenueId = context.autorizado.autorizadoPorStaffVenueId
        auditData.autorizadoPor = context.autorizado.autorizadoPor
      }
      const finalized = await tx.shift.updateMany({
        where: {
          id: shiftId,
          venueId,
          status: ShiftStatus.CLOSING,
          endTime: null,
          updatedAt: claimedAt,
        },
        data: finalData,
      })
      if (finalized.count !== 1) throw shiftCloseInProgress()

      const closedShift = await tx.shift.findUnique({ where: { id: shiftId } })
      if (!closedShift) throw new NotFoundError('Shift disappeared while closing')

      // 🔴 UN GESTO, DOS REGISTROS (Task 5): cerrar el turno cierra también la gaveta, con el MISMO esperado que acaba de firmar
      // el turno (la misma lectura, bajo el mismo candado). Sin gaveta no se le inventa una.
      //
      // 🔴 El conteo sólo viaja si de verdad se APLICÓ. Si el protocolo se ignoró —por el candado del venue, por un cuerpo inválido
      // o por desbordar `Decimal(10,2)`— la gaveta se cierra SIN conteo: escribirlo ahí colaría por la puerta de atrás justo lo que
      // el candado deja fuera, y dejaría las dos mitades diciendo cosas distintas del mismo dinero.
      //
      // ⚠️ CONSECUENCIA DECLARADA: no hay evento de socket para el estado de la gaveta (la tablet SONDEA). Lo que la tablet cobre
      // antes de su siguiente sondeo cae `outsideDrawer`; se cierra con un evento de socket para la gaveta, no aquí.
      if (cajon && cierraLaGaveta) {
        await cerrarTurnoDeCaja({
          venueId,
          staffId: quienCerro,
          staffName: null,
          source: 'TURNO_TPV',
          yaCerrado: { shiftId },
          conteo: outcome === 'APPLIED' && cashDeclared ? cashDeclared : null,
          esperadoDelCajon: cajon.esperado,
          note: legacy?.notes ?? null,
          now: () => claimedAt,
          tx,
        })
      }

      if (operationRow) {
        const stored = await tx.tpvShiftOperation.updateMany({
          where: {
            id: operationRow.id,
            venueId,
            state: 'PENDING',
            requestHash: operation!.requestHash,
            resultJson: { path: ['claimedAt'], equals: claimedAt.toISOString() },
          },
          data: {
            state: 'APPLIED',
            actorStaffId: context.actorStaffId!,
            resultJson: JSON.parse(JSON.stringify({ shift: closedShift, reconciliation, operation: operationResult })),
          },
        })
        if (stored.count !== 1) throw shiftCloseInProgress()
      }

      await tx.activityLog.create({
        data: {
          staffId: context.actorStaffId ?? shift.staffId ?? null,
          venueId,
          action: 'SHIFT_CLOSED',
          entity: 'Shift',
          entityId: shift.id,
          data: auditData as Prisma.InputJsonValue,
          ipAddress: context.ipAddress ?? null,
          userAgent: context.userAgent ?? null,
        },
      })

      // hz:de3ca3e4:D1 (salida A, S1): la gaveta se cerró en ESTA transacción; el número de las cajas sube como última escritura.
      if (cajon && cierraLaGaveta) await subirVersionDeCajas(tx, venueId)
      return { closedShift, outcome, reconciliation, operationResult, gavetaTocada: !!cajon && cierraLaGaveta }
    })
    const { outcome, reconciliation, operationResult } = firmado
    const updatedShift = firmado.closedShift
    // Tras el commit: el siguiente sondeo de la sucursal vuelve a leer qué caja está abierta.
    if (firmado.gavetaTocada) olvidarCajasAbiertas(venueId)

    logger.info('Shift closed successfully with an atomic claim', {
      shiftId,
      venueId,
      source: request.source,
      outcome,
    })

    // External effects are attempted only after the Shift + ActivityLog transaction commits.
    await publishShiftCloseToPos(venueId, shift, request)

    // 🔴 El aviso «turno cerrado» sale DESPUÉS de cerrar la gaveta ligada (hz:1d10e3f9:D1).
    // El DASHBOARD recarga el detalle del turno al recibirlo; si el aviso salía antes, esa recarga
    // podía caer entre los dos guardados y pintar «Caja física · Sigue abierta» con el turno ya
    // cerrado, y no llegaba un segundo aviso que lo corrigiera. Desde vc-r3-final #9 los dos se guardan en el mismo commit, y
    // `broadcastClosedShift` nunca lanza.
    // En el cierre que viene DESDE la gaveta, ésta ya está guardada antes de llegar aquí.
    await broadcastClosedShift(venueId, updatedShift, context.operation?.declaredStaffId)

    if (operationResult) return refreshClosePair({ shift: updatedShift, reconciliation, operation: operationResult }, venueId)
    // Fase 5: la PAX LEE el cajón. Se adjunta el arqueo de la caja física que cubrió el
    // turno (campo opcional; se omite si no hay caja). Es informativo — nunca puede hacer
    // fallar un cierre que ya está commiteado, por eso el try/catch.
    try {
      // P2 (Codex): el turno YA está cerrado y commiteado; la PAX espera 12 s. Una consulta lenta no
      // puede convertir un cierre exitoso en un NetworkError: si tarda más de 1.5 s, va sin el campo.
      const drawer = await Promise.race([
        // `shiftId` acota al turno (espejo de `gavetaCerrable`): la PAX no puede imprimir el
        // arqueo de la gaveta de OTRO turno junto al conteo de éste.
        resolveShiftCashDrawer(
          venueId,
          updatedShift.startTime,
          updatedShift.endTime ?? new Date(),
          false,
          shiftId,
          undefined,
          updatedShift.cashRegisterId,
        ),
        new Promise<null>(resolve => setTimeout(() => resolve(null), 1500).unref?.()),
      ])
      // 🔴 Con el conteo ciego, `expectedAmount` puede venir ausente (cajón todavía ABIERTO y
      // quien cierra sin `cash-drawer:view-expected`). En ese caso NO se adjunta el bloque:
      // `CashDrawerSummaryDto.expectedAmount` es un `Double` NO nullable en la PAX y Gson
      // rellena un primitivo ausente con 0.0, así que la terminal imprimiría "Esperado en el
      // cajón: $0.00" — una cifra de dinero FALSA. El objeto entero sí es opcional allá
      // (`cashDrawer: CashDrawerSummaryDto? = null`) y la pantalla ya sabe no pintar la
      // sección, que es exactamente lo que debe pasar cuando no se puede mostrar el número.
      if (drawer && drawer.expectedAmount !== undefined) {
        reconciliation.cashDrawer = {
          sessionId: drawer.sessionId,
          // P1 (Codex 27-ago): la PAX debe poder decir DE QUÉ caja es el número — aparato y horario.
          status: drawer.status,
          deviceName: drawer.deviceName,
          openedAt: drawer.openedAt,
          closedAt: drawer.closedAt,
          expectedAmount: drawer.expectedAmount,
          counted: drawer.counted,
          actualAmount: drawer.actualAmount,
          overShort: drawer.overShort,
        }
      }
    } catch (err) {
      logger.warn('[CASH-DRAWER] No se pudo adjuntar el arqueo del cajón al cierre del turno', {
        shiftId: updatedShift.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }

    return { shift: updatedShift, reconciliation }
  } catch (error) {
    await releaseShiftCloseClaim(venueId, shiftId, claimedAt, operation)
    // Por nombre y no por `instanceof`: varias pruebas simulan `turnoDeCaja` entero.
    if (error instanceof Error && error.name === 'GavetaYaFirmada') {
      if (context.yaSeEntregoALaGaveta) throw shiftCloseInProgress()
      return entregarElTurnoALaGaveta(venueId, shiftId, (error as GavetaYaFirmada).sessionId, request, context, operation)
    }
    throw error
  }
}

/**
 * 🔴 Ronda 6 (founder, dirección B: «sólo firma el primero que empezó a cerrar»). La CAJERA cerró la gaveta en el POS ($450 contados)
 * antes de que esta TPV reclamara el turno, y el turno quedó abierto porque la TPV lo reclamó entre los dos commits del POS. Esta TPV
 * no firma ni copia esa firma con su nombre (Codex vc-codigo-r5 #2):
 *
 *   1. el turno lo cierra la otra mitad del gesto de quien SÍ firmó (`cerrarTurnoDeCaja` desde la gaveta, el mismo camino que el POS y
 *      el barrido de parejas): su conteo, su esperado releído bajo el candado de la gaveta y su nombre;
 *   2. y este cierre se vuelve a pedir: encuentra el turno cerrado y responde lo de siempre cuando otro cerró primero
 *      (`recordCloseConflict`: CONFLICT, su conteo sin aplicar, guardado con su llave; sin llave, el «ya se cerró» de siempre).
 *
 * Si el turno no quedó cerrado (otro lo reclamó en medio), el segundo intento no vuelve a entregar: 409 «en curso» y la TPV reintenta
 * con su llave; el barrido de parejas cierra el turno en el siguiente minuto.
 */
async function entregarElTurnoALaGaveta(
  venueId: string,
  shiftId: string,
  sessionId: string,
  request: EffectiveCloseRequest,
  context: ShiftCloseRequestContext,
  operation?: PreparedCloseOperation,
): Promise<ShiftCloseExecutionResult> {
  const g = await prisma.cashDrawerSession.findFirst({
    where: { id: sessionId, venueId },
    select: { actualAmount: true, overShort: true, closedByStaffId: true, closedByName: true },
  })
  if (g?.actualAmount != null) {
    await cerrarTurnoDeCaja({
      venueId,
      staffId: g.closedByStaffId,
      staffName: g.closedByName,
      source: 'CAJA_MOVIL',
      yaCerrado: { cashDrawerSessionId: sessionId },
      // Sólo ESTE turno: si la caja ya tiene otro abierto, no se le firma este conteo.
      shiftIdDeLaGaveta: shiftId,
      conteo: g.actualAmount,
      esperadoDelCajon: g.overShort != null ? g.actualAmount.sub(g.overShort) : null,
    })
  }
  return closeShiftUsingRequest(venueId, shiftId, request, { ...context, yaSeEntregoALaGaveta: true }, operation)
}

/**
 * Long-lived direct-call contract retained for scripts and trusted callers. Passing closeData
 * remains the legacy declaration path and never consults the new paid-feature gate.
 */
export async function closeShiftForVenue(venueId: string, shiftId: string, closeData?: ShiftCloseData, orgId?: string): Promise<Shift> {
  const normalized = normalizeCashReconciliationRequest(closeData ?? {})
  const result = await closeShiftUsingRequest(venueId, shiftId, normalized, { orgId })
  return result.shift
}

/**
 * Cierra el turno porque se acaba de cerrar LA GAVETA desde la tablet — la otra mitad del gesto
 * único (`cerrarTurnoDeCaja` en `shared/turnoDeCaja.ts`, que es quien llama).
 *
 * 🔴 **No pasa por el candado del protocolo de conciliación de la PAX, a propósito.** Ese candado
 * (`isCashReconciliationEnabled`) gobierna si la TERMINAL le pide al cajero que cuente. Aquí el
 * cajero YA contó, por `POST /mobile/…/cash-drawer/close`, que es core, gratis y exige
 * `actualAmount`. Volver a pedir permiso dejaría a la gaveta diciendo «faltan $50» y al turno
 * callado sobre el mismo dinero — dos verdades para el mismo billete, que es justo lo que la
 * unificación quita. (Decisión declarada de la Task 5; si el founder la revierte, se cambia aquí.)
 *
 * 🔴 Y el esperado viaja con el conteo: lo calculó la gaveta sobre SUS eventos, así que las dos
 * mitades firman el mismo número por construcción y no por coincidencia.
 */
export async function cerrarTurnoPorCierreDeCaja(
  venueId: string,
  shiftId: string,
  opciones: {
    /** Lo que el cajero contó en la gaveta. `null` = nadie contó, y no se inventa nada. */
    conteo: Decimal | null
    /** El esperado de ESA gaveta, ya resuelto. */
    esperadoDelCajon: Decimal | null
    actorStaffId?: string | null
    cashDrawerSessionId: string
  },
): Promise<Shift> {
  const request: EffectiveCloseRequest =
    opciones.conteo != null
      ? { source: 'NEW', action: 'COUNTED', outcome: 'APPLIED', countedCash: opciones.conteo }
      : { source: 'NONE', outcome: 'NOT_REQUESTED' }

  const resultado = await closeShiftUsingRequest(venueId, shiftId, request, {
    actorStaffId: opciones.actorStaffId ?? undefined,
    cerrandoDesdeElCajon: { sessionId: opciones.cashDrawerSessionId, esperado: opciones.esperadoDelCajon },
  })
  return resultado.shift
}

/** HTTP-facing additive wrapper with request-scoped reconciliation outcome. */
export async function closeShiftForVenueWithResult(
  venueId: string,
  shiftId: string,
  rawBody: unknown,
  context: ShiftCloseRequestContext = {},
): Promise<ShiftCloseExecutionResult> {
  const normalized = normalizeCashReconciliationRequest(rawBody)
  const effective: EffectiveCloseRequest = { ...normalized }
  let operation: PreparedCloseOperation | undefined
  if (context.operation) {
    operation = prepareCloseOperation(venueId, shiftId, rawBody, context)
    if (!operation.terminalSerial) throw new ForbiddenError('Se requiere una terminal autenticada para este cierre')
    if (context.autorizacionDelCierre) {
      // Permisos 4d-3: una sola regla (Codex plan r4 #2). Con autorización, SIEMPRE se exige la de ESTE cierre, aunque quien lo sube
      // tenga el permiso; y se revisa ANTES de reclamar el turno (r3 #1).
      await requireShiftOperationAccess(context.actorStaffId, venueId, null)
      context = {
        ...context,
        autorizado: await revisarAutorizacionDelCierre(prisma, {
          venueId,
          shiftId,
          operationId: operation.id,
          token: context.autorizacionDelCierre.token,
          staffId: context.operation!.declaredStaffId,
        }),
      }
    } else await requireShiftOperationAccess(context.actorStaffId, venueId, 'tpv-shifts:close')
  } else if (context.autorizacionDelCierre) throw new BadRequestError('El cierre con autorización del gerente necesita su operación')

  if (!operation && normalized.source === 'NEW' && normalized.action === 'COUNTED' && normalized.outcome === 'APPLIED') {
    const enabled = await isCashReconciliationEnabled(venueId)
    if (!enabled) {
      effective.outcome = 'IGNORED_DISABLED'
      effective.ignoreReason = 'cash reconciliation is disabled'
    }
  }

  try {
    return await closeShiftUsingRequest(venueId, shiftId, effective, context, operation)
  } catch (error) {
    if (operation && (error as { code?: string }).code === 'P2002') throw closeOperationMismatch()
    throw error
  }
}
