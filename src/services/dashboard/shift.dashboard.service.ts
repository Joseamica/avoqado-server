import { calculateExpectedAmount } from '../mobile/cash-drawer.mobile.service'
import { leerFotoDelDesglose } from '../shared/desgloseAlFirmar'
import logger from '../../config/logger'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { countCashCountCorrections, listCashCountCorrections, CashCountCorrectionEntry } from './cashCountCorrection.service'
import { countCorrectionBlock, CountCorrectionBlockCode, MAX_CORRECTIONS_PER_SHIFT } from './cashCountCorrection.rules'
import { logAction } from './activity-log.service'
import { lineRevenue } from './lineRevenue'
import { calculateCashReconciliation, calculateCashReconciliationFromExpected } from '../shared/cashReconciliation.service'
import { lockShiftLifecycleForVenue } from '../shared/shiftLifecycleLock'
import { ORDEN_DE_TARJETAS_SELECT } from '../giftCards/giftCardMarks'
import { tieneRenglonDeTarjeta } from '../giftCards/cuentaDeTarjetas'
import { totalSinPropinaDeLaCabecera } from '../shared/cuentaConAbono'
import { cobroQueLaLiquido } from '../shared/cuentaDeEncargo'
import { ventasDelTurnoSinTarjetas, ventasSinTarjetasPorTurno } from '../shared/ventasDelTurno'
import { efectivoFisicoDeCobros } from '../shared/efectivoFisico'
import { sinMarcaDeTurnoCerrado } from '../shared/paymentShiftClaim'
import { paymentCountsAsDrawerCash } from '../shared/tenderSemantics'
import { eventosDelCorte } from '../shared/eventosDelCorte'
import { conNombreDelCobro } from '../shared/nombreDelPago'
import { nombrePropio } from '../shared/seccionDelCobro'
import { escaparLike, plegarTexto, TABLA_DE_PLEGADO_SQL } from '../shared/customerSearch'
import { rangoDelImporte } from '../mobile/estimate.mobile.service'

interface ShiftFilters {
  staffId?: string
  startTime?: string
  endTime?: string
  /** Sólo la lista (`getShifts`): persona, subtotal o ID del corte. */
  search?: string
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
}

type ShiftCashValue = { toString(): string } | number | null | undefined

/** Preserve zero as a real count/difference while keeping an absent count null. */
export function serializeShiftCashReconciliation(shift: {
  endingCash: ShiftCashValue
  cashDeclared: ShiftCashValue
  cashDifference: ShiftCashValue
}): { endingCash: number | null; cashDeclared: number | null; cashDifference: number | null } {
  return {
    endingCash: shift.endingCash == null ? null : Number(shift.endingCash),
    cashDeclared: shift.cashDeclared == null ? null : Number(shift.cashDeclared),
    cashDifference: shift.cashDifference == null ? null : Number(shift.cashDifference),
  }
}

/** El subtotal que enseña la lista: en un corte cerrado es el guardado; en uno sin cerrar se calcula, sin las cargas de tarjetas de regalo. */
async function conSubtotal(venueId: string, { gte, lt }: { gte: number; lt: number }): Promise<Prisma.ShiftWhereInput[]> {
  const sinCerrar = await prisma.shift.findMany({
    where: { venueId, status: { not: 'CLOSED' } },
    select: { id: true, status: true },
    orderBy: { startTime: 'desc' },
    take: 200, // ponytail: los 200 más nuevos sin cerrar; lo normal es uno por caja. Si un negocio lo pasa, calcularlo en SQL.
  })
  const ventas = await ventasDeTurnosSinCerrar(venueId, sinCerrar)
  return [
    // `Decimal`: con el número suelto, 9.71 viaja como 9.710000000000001 y no encuentra el corte.
    { status: 'CLOSED', totalSales: { gte: new Prisma.Decimal(gte), lt: new Prisma.Decimal(lt) } },
    { id: { in: [...ventas].filter(([, total]) => total >= gte && total < lt).map(([id]) => id) } },
  ]
}

/**
 * «Buscar» de Cortes de caja (hz:fefe1a4f:D8): por la persona (sin acentos, con las palabras en cualquier orden), por el subtotal como
 * sale en la lista, o por el ID. `null` = no se busca nada.
 */
async function condicionDeBusqueda(venueId: string, search = ''): Promise<Prisma.ShiftWhereInput | null> {
  const texto = search.split('\u0000').join('').trim().slice(0, 100) // Postgres no acepta el byte nulo
  const palabras = plegarTexto(texto).split(/\s+/).filter(Boolean)
  if (!palabras.length) return null
  const nombre = Prisma.sql`translate(lower(concat_ws(' ', s."firstName", s."lastName")), ${TABLA_DE_PLEGADO_SQL.de}, ${TABLA_DE_PLEGADO_SQL.a})`
  // Sólo quien tiene cortes en ESTE negocio: son las personas de una caja, no una lista que crezca con las ventas.
  const personas = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT s."id" FROM "Staff" s
    WHERE s."id" IN (SELECT "staffId" FROM "Shift" WHERE "venueId" = ${venueId})
      AND ${Prisma.join(
        palabras.map(p => Prisma.sql`${nombre} LIKE ${`%${escaparLike(p)}%`} ESCAPE '!'`),
        ' AND ',
      )}`
  const importe = rangoDelImporte(texto)
  return {
    OR: [
      { staffId: { in: personas.map(p => p.id) } },
      ...(importe ? await conSubtotal(venueId, importe) : []),
      // Desde 4 caracteres: con menos, casi cualquier texto está dentro de algún ID. Y «1500» es un importe, no un pedazo de ID: sólo
      // números cuenta como ID desde los 8 que enseña la lista.
      ...(/^(?!\d{1,7}$)[a-z0-9]{4,}$/i.test(texto) ? [{ id: { contains: texto.toLowerCase() } }] : []),
    ],
  }
}

export async function getShifts(
  venueId: string,
  page: number,
  pageSize: number,
  filters: ShiftFilters = {},
): Promise<PaginationResponse<any>> {
  const { staffId, startTime, endTime } = filters

  const whereClause: any = {
    venueId: venueId,
  }

  if (startTime || endTime) {
    whereClause.startTime = {}

    if (startTime) {
      const parsedStartTime = new Date(startTime)
      if (!isNaN(parsedStartTime.getTime())) {
        whereClause.startTime.gte = parsedStartTime
      } else {
        throw new BadRequestError(`Invalid startTime: ${startTime}`)
      }
    }

    if (endTime) {
      const parsedEndTime = new Date(endTime)
      if (!isNaN(parsedEndTime.getTime())) {
        whereClause.startTime.lte = parsedEndTime
      } else {
        throw new BadRequestError(`Invalid endTime: ${endTime}`)
      }
    }

    if (Object.keys(whereClause.startTime).length === 0) {
      delete whereClause.startTime
    }
  }

  if (staffId) {
    whereClause.staffId = staffId
  }

  Object.assign(whereClause, await condicionDeBusqueda(venueId, filters.search))

  const skip = (page - 1) * pageSize

  const [shifts, totalCount] = await prisma.$transaction([
    prisma.shift.findMany({
      where: whereClause,
      include: {
        staff: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
        venue: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: [{ startTime: 'desc' }, { id: 'desc' }],
      skip,
      take: pageSize,
    }),
    prisma.shift.count({
      where: whereClause,
    }),
  ])

  const ventasSinCerrar = await ventasDeTurnosSinCerrar(venueId, shifts)
  const shiftsWithCalculations = shifts.map(shift => {
    // Determine effective status based on time logic
    const now = new Date()
    const effectiveStatus = shift.endTime && shift.endTime < now ? 'CLOSED' : shift.status

    return {
      id: shift.id,
      venueId: shift.venueId,
      staffId: shift.staffId,
      startTime: shift.startTime,
      endTime: shift.endTime,
      startingCash: Number(shift.startingCash),
      ...serializeShiftCashReconciliation(shift),
      totalSales: ventasSinCerrar.get(shift.id) ?? Number(shift.totalSales),
      totalTips: Number(shift.totalTips),
      totalOrders: shift.totalOrders,
      status: effectiveStatus,
      staff: shift.staff,
      venue: shift.venue,
    }
  })

  const totalPages = Math.ceil(totalCount / pageSize)

  return {
    data: shiftsWithCalculations,
    meta: {
      totalCount,
      pageSize,
      currentPage: page,
      totalPages,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
    },
  }
}

/**
 * Fase 5 de la unificación de caja: el arqueo del CAJÓN que cubrió este turno.
 *
 * `Shift` calculaba su propio "efectivo esperado" a partir de sus pagos y el cajón (Android +
 * TPV) el suyo: dos números para el mismo dinero. Aquí el turno EXPONE el del cajón — campo
 * nuevo y opcional, nada de lo que ya devolvía cambia. Una PAX vieja lo ignora; la nueva lo
 * usa en vez de calcular aparte. La liga exacta manda; para legacy se elige la sesión única
 * del mismo venue cuya ventana [openedAt, closedAt] cubre el cierre del turno y, si ninguna lo
 * cubre, la única que se traslapó. Si no hay, `null` y el turno se ve como hoy.
 * `counted` es explícito: una caja cerrada sin conteo nunca se pinta como cuadrada.
 */
// @param incluirEsperado ¿el llamante tiene `cash-drawer:view-expected`? Con `false` (el
// default) el esperado y el fondo se omiten MIENTRAS el cajón siga abierto: es el mismo
// conteo ciego que aplica el endpoint del cajón, y sin él bastaba abrir el detalle del turno
// para leer la cifra. Un cajón ya CERRADO revela siempre: ese resultado ya está firmado.
// @param shiftId el turno que se está resolviendo. Su liga exacta manda sin mirar fechas; sólo si
// no existe se consideran sesiones legacy SIN liga. Una ventana con dos legacy plausibles es
// ambigua: elegir la más nueva firmaría dinero contra un libro arbitrario.
type ShiftCashDrawerWindowStage = 'ANCHOR' | 'OVERLAP'
type ShiftCashDrawerLegacySelection =
  | { kind: 'NONE' }
  | { kind: 'ONE'; id: string }
  | { kind: 'AMBIGUOUS'; stage: ShiftCashDrawerWindowStage }

class AmbiguousShiftCashDrawerError extends Error {
  readonly code = 'AMBIGUOUS_SHIFT_CASH_DRAWER'

  constructor(readonly stage: ShiftCashDrawerWindowStage) {
    super(`Más de una gaveta legacy coincide con la ventana del turno (${stage})`)
    this.name = 'AmbiguousShiftCashDrawerError'
  }
}

class SelectedShiftCashDrawerUnavailableError extends Error {
  readonly code = 'SELECTED_SHIFT_CASH_DRAWER_UNAVAILABLE'

  constructor() {
    super('La gaveta legacy seleccionada cambió antes de poder hidratarla')
    this.name = 'SelectedShiftCashDrawerUnavailableError'
  }
}

export async function resolveShiftCashDrawer(
  venueId: string,
  startTime: Date | null,
  endTime?: Date | null,
  incluirEsperado = false,
  shiftId?: string,
  // H8 (Codex servidor r5): el detalle del turno lo lee con el cliente de SU foto (`RepeatableRead`), junto con el turno.
  db: Pick<Prisma.TransactionClient, 'cashDrawerSession'> = prisma,
  // Varias cajas (Task 5): la caja del turno; una gaveta sin liga sólo es candidata si es de ESA caja (null = la principal).
  cashRegisterId: string | null = null,
) {
  // hz:de3ca3e4:D1 (plan v11 C): el esperado de la gaveta del turno es el de su corte; lo que llegó después no entra.
  const include = { events: eventosDelCorte({ orderBy: { createdAt: 'asc' as const } }) }

  // Identidad durable: no compite con una fila legacy más nueva ni depende de que la ventana
  // histórica esté completa. `venueId` conserva el aislamiento aun cuando `shiftId` es único.
  const findLinkedSession = () =>
    shiftId ? db.cashDrawerSession.findFirst({ where: { venueId, shiftId }, include }) : Promise.resolve(null)
  let session = await findLinkedSession()
  if (!session && !startTime) {
    // Incluso sin ventana temporal, una liga puede haber aparecido después de la primera
    // lectura. Revalidarla evita convertir esa carrera en una ausencia financiera falsa.
    session = await findLinkedSession()
  }
  if (!session && !startTime) return null

  // 🔴 P1 (Codex 27-ago): se ancla al CIERRE del turno (o a "ahora" si sigue abierto), no a su inicio.
  // Turno 08–20 con cajón A (07–12) y B (12–20): el que operó al cerrar es B; anclar al inicio
  // devolvía A y la PAX enseñaba el arqueo de otro cajón sin decirlo. El índice único parcial
  // (fase 4) garantiza UNA caja abierta por venue en cada instante, así que "la que cubre el
  // ancla" es única. Si ninguna cubre el ancla (la caja se cerró antes que el turno), se cae a la
  // última que se traslapó con el turno. Cada etapa lee sólo dos identidades: 0 permite avanzar,
  // 1 elige, 2 prueba ambigüedad. Los eventos se hidratan DESPUÉS y sólo para la ganadora.
  const anchor = endTime ?? new Date()
  if (!session) {
    const selectLegacyCandidate = async (
      where: Record<string, unknown>,
      stage: ShiftCashDrawerWindowStage,
    ): Promise<ShiftCashDrawerLegacySelection> => {
      const candidates = await db.cashDrawerSession.findMany({
        where: { ...where, venueId, cashRegisterId, shiftId: null },
        select: { id: true },
        orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
        take: 2,
      })
      if (candidates.length > 1) return { kind: 'AMBIGUOUS', stage }
      if (candidates.length === 1) return { kind: 'ONE', id: candidates[0].id }
      return { kind: 'NONE' }
    }

    const anchorSelection = await selectLegacyCandidate(
      { openedAt: { lte: anchor }, OR: [{ closedAt: null }, { closedAt: { gte: anchor } }] },
      'ANCHOR',
    )
    const legacySelection =
      anchorSelection.kind === 'NONE'
        ? await selectLegacyCandidate({ openedAt: { lte: anchor }, OR: [{ closedAt: null }, { closedAt: { gte: startTime! } }] }, 'OVERLAP')
        : anchorSelection

    // La liga exacta tiene prioridad absoluta, también si nació después de la primera lectura.
    // Se revalida después de los scans y antes de interpretar cero como ausencia, lanzar por
    // ambigüedad o hidratar una legacy. Así una carrera con `asegurarLaLiga` no cae a TURNO ni
    // carga eventos de dos candidatas.
    session = await findLinkedSession()
    if (!session && legacySelection.kind === 'AMBIGUOUS') {
      throw new AmbiguousShiftCashDrawerError(legacySelection.stage)
    }
    if (!session && legacySelection.kind === 'ONE') {
      session = await db.cashDrawerSession.findFirst({
        // Mantener ambos filtros es deliberado: si la fila se ligó a otro turno durante la
        // carrera, no podemos leer su libro. Pero tampoco es "ausencia": hubo una identidad
        // elegida y perderla vuelve desconocida la autoridad financiera de este turno.
        where: { id: legacySelection.id, venueId, shiftId: null },
        include,
      })
      if (!session) throw new SelectedShiftCashDrawerUnavailableError()
    }
  }
  if (!session) return null
  const money = (v: unknown) => Number(Number(v).toFixed(2))
  const counted = session.actualAmount !== null && session.actualAmount !== undefined
  return {
    sessionId: session.id,
    status: session.status,
    deviceName: session.deviceName ?? null,
    openedByName: session.openedByName,
    closedByName: session.closedByName ?? null,
    openedAt: session.openedAt.toISOString(),
    closedAt: session.closedAt ? session.closedAt.toISOString() : null,
    ...(incluirEsperado || session.status !== 'OPEN'
      ? {
          startingAmount: money(session.startingAmount),
          // hz:de3ca3e4:D1 (plan v11 C): un corte firmado (cerrado con conteo y diferencia) enseña el esperado que se FIRMÓ, el mismo
          // con que «Corregir conteo» calcula; sin firma, el de sus movimientos.
          expectedAmount:
            session.status === 'CLOSED' && counted && session.overShort != null
              ? money(Number(session.actualAmount) - Number(session.overShort))
              : calculateExpectedAmount(session),
        }
      : {}),
    counted,
    actualAmount: counted ? money(session.actualAmount) : null,
    overShort: counted && session.overShort != null ? money(session.overShort) : null,
    // Sólo la caja ligada por `shiftId` permite corregir el conteo; la de la ventana de tiempo no.
    linkedToShift: !!shiftId && session.shiftId === shiftId,
    // hz:de3ca3e4:D1 (plan v12 §6, B8, aditivo): «Métodos de pago» tal como quedaron al firmar; ausente en cortes de antes.
    ...(session.status === 'CLOSED' && leerFotoDelDesglose(session.desgloseAlFirmar)
      ? { desgloseAlFirmar: leerFotoDelDesglose(session.desgloseAlFirmar)! }
      : {}),
  }
}

/** Lo que el detalle del turno lee de cada orden: renglones para los productos, y sus cobros para la forma de pago y
 *  para saber si se cobró dentro del turno. */
/**
 * Lo regalado en cortesía que NO quedó en `Order.subtotal`: la cortesía de Mesas (renglón en $0, `HIDDEN_COMP_LINE_WHERE` de
 * `salesGiveaways.ts`). La de Mostrador/«Cobrar» deja el renglón a precio lleno y ya está en el subtotal.
 */
function cortesiasFueraDelSubtotal(items: Array<{ isCortesia?: boolean | null; total?: unknown; discountAmount?: unknown }>): number {
  return items.reduce(
    (suma, item) => (item.isCortesia === true && Number(item.total ?? 0) === 0 ? suma + Number(item.discountAmount ?? 0) : suma),
    0,
  )
}

const ORDEN_DEL_DETALLE = {
  id: true,
  // Un encargo es venta del turno en que quedó pagado, y de quien cobró ese saldo (si se cerró sin cobro, de nadie).
  workOrderId: true,
  tags: true,
  shiftId: true,
  orderNumber: true,
  total: true,
  subtotal: true,
  discountAmount: true,
  taxAmount: true,
  serviceChargeAmount: true,
  contratoDePrecio: true,
  status: true,
  table: { select: { id: true, number: true } },
  createdAt: true,
  servedById: true,
  servedBy: { select: { id: true, firstName: true, lastName: true } },
  items: {
    select: {
      id: true,
      // Name the line was SOLD under (sales snapshot): a renamed product must not rewrite past shifts.
      productName: true,
      quantity: true,
      unitPrice: true,
      discountAmount: true,
      // Encargo 04edc5: la cortesía de Mesas deja el renglón en $0 y fuera del subtotal; la lista la suma de vuelta.
      total: true,
      isCortesia: true,
      // Both are REQUIRED by lineRevenue: without `modifiers` the
      // modifier revenue vanishes, without `weightQuantity` a weighing
      // is charged as a whole kilo.
      weightQuantity: true,
      modifiers: { select: { price: true, quantity: true } },
      // Con `total`, lineRevenue sabe si el extra se guardó por pieza o por renglón (hz:e1c9f36f:D2).
      originSystem: true,
      // Cierre r1 (R3): la marca de cuenta de tarjetas; no es una orden de venta del turno.
      giftCardId: true,
      product: { select: { id: true, name: true } },
    },
  },
  // Descuentos de cuenta repartidos: lineRevenue los resta como lineRevenueSql (pocas filas por orden).
  orderDiscounts: { select: { reparto: true } },
  payments: {
    where: { status: 'COMPLETED' },
    select: {
      id: true,
      method: true,
      cardBrand: true,
      maskedPan: true,
      shiftId: true,
      type: true,
      createdAt: true,
      posRawData: true,
      processedById: true,
    },
  },
} satisfies Prisma.OrderSelect

/** El turno del detalle con sus cobros y órdenes, leído con el cliente que se le pase (la foto de `getShiftById`). */
function leerElTurnoDelDetalle(db: Prisma.TransactionClient, venueId: string, shiftId: string) {
  return db.shift.findFirst({
    where: {
      id: shiftId,
      venueId: venueId,
    },
    include: {
      staff: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
        },
      },
      venue: {
        select: {
          id: true,
          name: true,
          timezone: true,
        },
      },
      // Include payments with processor data for card brand breakdown
      payments: {
        where: {
          status: 'COMPLETED',
        },
        select: {
          id: true,
          amount: true,
          tipAmount: true,
          method: true,
          // Etiqueta del tipo de pago para el desglose "expande Otros".
          // `externalSource` es el fallback de lo histórico (antes del catálogo).
          tenderLabel: true,
          externalSource: true,
          cardBrand: true,
          maskedPan: true,
          processorData: true,
          processedById: true,
          processedBy: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
            },
          },
          orderId: true,
          createdAt: true,
          // R3 (Codex #5 del cierre): la marca de cuenta de tarjetas; su cobro no es venta del turno ni del empleado.
          // Y si es de un encargo, desde cuándo es venta (`createdAt` de una pagada).
          order: { select: { ...ORDEN_DE_TARJETAS_SELECT, workOrderId: true, paymentStatus: true, createdAt: true } },
          type: true,
        },
        orderBy: {
          createdAt: 'desc',
        },
      },
      // Sólo las órdenes del turno con un cobro SIN turno (Testarudo sincroniza así sus turnos de SoftRestaurant).
      orders: {
        where: { payments: { some: { status: 'COMPLETED', shiftId: null } } },
        select: ORDEN_DEL_DETALLE,
      },
    },
  })
}

export async function getShiftById(
  venueId: string,
  shiftId: string,
  incluirEsperado = false,
  view: 'detail' | 'state' = 'detail',
): Promise<any | null> {
  // La terminal sólo necesita acreditar SU caja cerrada, sin cargar el corte completo.
  if (view === 'state') {
    return prisma.shift.findFirst({
      where: { id: shiftId, venueId },
      select: { id: true, venueId: true, status: true },
    })
  }
  // 🔴 Máquina de efectivo (D6, r6-8): los movimientos del turno y el desglose agregado de Efectivo salen de la MISMA foto de Postgres
  // (`RepeatableRead`, el mismo cliente de transacción). Antes un cobro que entraba entre las dos lecturas dejaba «Efectivo $100» con
  // hijos «Gaveta $100 · máquina $150» (r3 #8). F11 (Codex servidor r4): también las cuentas de los cobros del turno y el total de
  // respaldo de un turno sin cobros cargados: un turno vacío ya no dice «$150 vendidos» con cero pagos. Los campos no cambian.
  const foto = await prisma.$transaction(
    async tx => {
      const leido = await leerElTurnoDelDetalle(tx, venueId, shiftId)
      if (!leido) return null
      const efectivoPorLugar = await efectivoPorLugarDelTurno(venueId, leido.id, tx)
      // Las cuentas de los cobros estampados con el turno que la lectura del turno no trajo (una vez cada una).
      const yaLeidas = new Set(leido.orders.map(order => order.id))
      const faltantes = [...new Set(leido.payments.filter(p => p.type !== 'REFUND').map(p => p.orderId))].filter(id => !yaLeidas.has(id))
      const cobradas = faltantes.length
        ? await tx.order.findMany({
            where: { venueId, id: { in: faltantes } },
            select: ORDEN_DEL_DETALLE,
            // ids únicos del turno: el tope es exacto y nunca recorta.
            take: faltantes.length,
          })
        : []
      // Toda la lógica del desglose vive en `buildPaymentBreakdown` (función pura, con tests): desglosa por método REAL —débito y
      // crédito por separado— y calcula el porcentaje por marca contra la suma de tarjetas, no contra una cubeta 'CARD' que ya no existe.
      const desglose = buildPaymentBreakdown((await conNombreDelCobro(tx, venueId, leido.payments)) as any, efectivoPorLugar)
      // El respaldo del total (R3, Codex #5 del cierre) sólo se usa si los cobros cargados no suman ventas en un turno sin cerrar.
      const respaldo = leido.status !== 'CLOSED' && desglose.totalSales <= 0 ? await ventasDelTurnoSinTarjetas(venueId, leido.id, tx) : null
      // H8 (Codex servidor r5): la gaveta (su conteo y su diferencia) también sale de ESTA foto. La corrección de conteo escribe turno y
      // gaveta juntos; leída aparte, la misma respuesta decía «contado $100» en el turno y «$200» en la gaveta. Va al FINAL y atrapada:
      // el campo es aditivo (P2, Codex 27-ago) y lo leído antes ya no depende de cómo termine esta transacción de sólo lectura.
      // `shiftId` acota al turno: sin él, el detalle puede PINTAR la gaveta de otro turno junto a un `cashDifference` que se firmó contra
      // la propia — dos números para el mismo dinero.
      let cashDrawer: Awaited<ReturnType<typeof resolveShiftCashDrawer>> = null
      let cashDrawerReadFailed = false
      try {
        cashDrawer = await resolveShiftCashDrawer(
          venueId,
          leido.startTime ?? null,
          leido.endTime ?? null,
          incluirEsperado,
          shiftId,
          tx,
          leido.cashRegisterId,
        )
      } catch (err) {
        cashDrawerReadFailed = true
        logger.warn('[CASH-DRAWER] No se pudo adjuntar el arqueo del cajón al detalle del turno', {
          shiftId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      return { shift: leido, desglose, cobradas, respaldo, cashDrawer, cashDrawerReadFailed }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )

  if (!foto) {
    return null
  }
  const { shift, desglose, cobradas, respaldo, cashDrawer, cashDrawerReadFailed } = foto

  // Las órdenes del detalle son las cuentas COBRADAS en el turno, con la misma membresía que firma el cierre y que
  // enseña la lista (`readShiftPaymentsForClose` + `contarOrdenesCobradas`; no se importan porque shift.tpv.service
  // ya importa este archivo): (1) los cobros estampados con el turno y (2) los cobros sin turno de una orden del turno,
  // dentro de su horario. Medido en producción el 19-oct: así 0 de 511 turnos cerrados descuadran contra la lista (30
  // con `Order.shiftId`, que dejaba en 0 los turnos cuyas órdenes no traían turno y contaba CONFIRMED sin cobro). Una
  // cuenta pagada en partes cuenta una vez; una devolución sola, ninguna. El horario corta como el cierre
  // (`cobroSinTurnoPerteneceAlTurno`): cerrado, en su `endTime`; cerrándose, en su `updatedAt` (= claimedAt); abierto, ahora.
  const hasta = shift.endTime ?? (shift.status === 'CLOSING' ? shift.updatedAt : new Date())
  const ordersById = new Map<string, (typeof shift.orders)[number]>()
  // Toda orden ya leída se reusa, califique o no por la vía sin turno (p. ej. su único cobro sin turno es una devolución).
  const leidas = new Map(shift.orders.map(order => [order.id, order]))
  for (const order of shift.orders) {
    const cobradaSinTurno = order.payments.some(
      p =>
        p.shiftId === null &&
        p.type !== 'REFUND' &&
        p.createdAt >= shift.startTime &&
        p.createdAt <= hasta &&
        // Una venta que llegó con su turno ya cerrado no es de éste (hz:4c6cc82a:D11).
        sinMarcaDeTurnoCerrado(p.posRawData),
    )
    if (cobradaSinTurno) ordersById.set(order.id, order)
  }
  // Las cuentas de los cobros estampados con el turno, UNA vez cada una: una cuenta pagada en abonos no se trae N veces.
  const delTurno = [...new Set(shift.payments.filter(p => p.type !== 'REFUND').map(p => p.orderId))]
  for (const order of cobradas) leidas.set(order.id, order)
  for (const id of delTurno) {
    const order = leidas.get(id)
    if (order) ordersById.set(id, order)
  }
  const orders = [...ordersById.values()].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())

  // Determine effective status based on time logic
  const now = new Date()
  const effectiveStatus = shift.endTime && shift.endTime < now ? 'CLOSED' : shift.status

  const { paymentMethodBreakdown, cardBrandBreakdown, totalSales: calculatedTotalSales, totalTips: calculatedTotalTips } = desglose

  // R3 (full-testing v2 #2): la cuenta de tarjetas de regalo no es una orden de VENTA del turno: no entra a las órdenes por
  // empleado, a la lista, a los productos vendidos, al conteo ni al ticket promedio. Su dinero sí (cobros, efectivo y caja).
  // Ni el encargo que en este turno sólo abonó: es venta del turno en que quedó pagado.
  const ordenesDeVenta = orders.filter(order => !tieneRenglonDeTarjeta(order.items) && (!order.workOrderId || order.shiftId === shift.id))

  // ============================================================
  // Calculate Staff Breakdown (sales per employee)
  // ============================================================
  const staffMap = new Map<
    string,
    {
      staffId: string
      name: string
      sales: number
      tips: number
      ordersCount: number
      paymentsCount: number
    }
  >()

  // Process payments to get sales and tips per staff
  for (const payment of shift.payments) {
    const staffId = payment.processedById
    if (!staffId) continue

    const staffName = payment.processedBy ? `${payment.processedBy.firstName} ${payment.processedBy.lastName}` : 'Sin asignar'
    // R3: vender tarjetas de regalo no es venta del empleado (el desglose por método sí conserva ese dinero).
    const amount = esCobroDeCuentaDeTarjetas(payment) ? 0 : Number(payment.amount || 0)
    const tipAmount = Number(payment.tipAmount || 0)

    if (staffMap.has(staffId)) {
      const existing = staffMap.get(staffId)!
      existing.sales += amount
      existing.tips += tipAmount
      existing.paymentsCount += 1
    } else {
      staffMap.set(staffId, {
        staffId,
        name: staffName,
        sales: amount,
        tips: tipAmount,
        ordersCount: 0,
        paymentsCount: 1,
      })
    }
  }

  // Process orders to get order count per staff
  for (const order of ordenesDeVenta) {
    // El encargo se le cuenta a quien cobró el saldo (ya está en la lista por ese cobro), no a su vendedor.
    const staffId = order.workOrderId ? cobroQueLaLiquido(order)?.processedById : order.servedById
    if (!staffId) continue

    const staffName = order.servedBy ? `${order.servedBy.firstName} ${order.servedBy.lastName}` : 'Sin asignar'

    if (staffMap.has(staffId)) {
      const existing = staffMap.get(staffId)!
      existing.ordersCount += 1
    } else {
      staffMap.set(staffId, {
        staffId,
        name: staffName,
        sales: 0,
        tips: 0,
        ordersCount: 1,
        paymentsCount: 0,
      })
    }
  }

  const staffBreakdown = Array.from(staffMap.values())
    .map(staff => ({
      ...staff,
      sales: Number(staff.sales.toFixed(2)),
      tips: Number(staff.tips.toFixed(2)),
      tipPercentage: staff.sales > 0 ? Number(((staff.tips / staff.sales) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.sales - a.sales)

  // ============================================================
  // Calculate Top Products
  // ============================================================
  const productMap = new Map<string, { name: string; quantity: number; revenue: number }>()

  for (const order of ordenesDeVenta) {
    for (const item of order.items) {
      const productName = item.productName || item.product?.name || 'Unknown Product'
      const quantity = item.quantity || 1
      // Revenue is net of the line's own discount — charging it at list price
      // overstated every shift that sold a combo or a discounted item.
      const revenue = lineRevenue(item, order.orderDiscounts)

      if (productMap.has(productName)) {
        const existing = productMap.get(productName)!
        existing.quantity += quantity
        existing.revenue += revenue
      } else {
        productMap.set(productName, {
          name: productName,
          quantity,
          revenue,
        })
      }
    }
  }

  const topProducts = Array.from(productMap.values())
    .map(product => ({
      ...product,
      revenue: Number(product.revenue.toFixed(2)),
    }))
    .sort((a, b) => b.quantity - a.quantity)
    .slice(0, 20) // Top 20 products

  // ============================================================
  // Format orders for response (with payment method info)
  // ============================================================
  const formattedOrders = ordenesDeVenta.slice(0, 50).map(order => {
    const orderPayment = order.payments[0] // Get first payment for display
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      total: Number(order.total || 0),
      // 🔴 Encargo 04edc5 (founder «C»): la venta bruta lleva lo regalado (convención de `salesGiveaways.ts`, como Square). La
      // cortesía de Mostrador ya está en `subtotal` (renglón a precio lleno); la de Mesas (renglón en $0) no: se suma aquí para
      // que la misma venta diga lo mismo con las dos. El total cobrado no cambia.
      subtotal: Number((Number(order.subtotal || 0) + cortesiasFueraDelSubtotal(order.items)).toFixed(2)),
      tableName: order.table?.number ? `${order.table.number}` : null,
      staffName: order.servedBy ? `${order.servedBy.firstName} ${order.servedBy.lastName}` : null,
      staffId: order.servedById,
      paymentMethod: orderPayment?.method || null,
      cardBrand: orderPayment?.cardBrand || null,
      cardLast4: orderPayment?.maskedPan ? orderPayment.maskedPan.slice(-4) : null,
      createdAt: order.createdAt,
      itemsCount: order.items.reduce((sum, item) => sum + item.quantity, 0),
      items: order.items.map(item => ({
        name: item.productName || item.product?.name || 'Unknown Product',
        quantity: item.quantity,
        price: Number(item.unitPrice || 0),
        // Aditivo (encargo 04edc5): el renglón fue regalado, en cualquiera de sus dos formas.
        isCortesia: item.isCortesia === true,
      })),
    }
  })

  // ============================================================
  // Format payments for response
  // ============================================================
  const formattedPayments = shift.payments.map(payment => ({
    id: payment.id,
    amount: Number(payment.amount || 0),
    tipAmount: Number(payment.tipAmount || 0),
    total: Number(payment.amount || 0) + Number(payment.tipAmount || 0),
    method: payment.method,
    cardBrand: payment.cardBrand || (payment.processorData as any)?.cardBrand || null,
    cardLast4: payment.maskedPan ? payment.maskedPan.slice(-4) : null,
    staffName: payment.processedBy ? `${payment.processedBy.firstName} ${payment.processedBy.lastName}` : null,
    staffId: payment.processedById,
    orderId: payment.orderId,
    createdAt: payment.createdAt,
  }))

  // Use calculated totals if they're more accurate than stored values. R3 (Codex #5 del cierre): el guardado de un turno SIN cerrar es
  // el acumulado en vivo, que cuenta las cargas de tarjetas; su respaldo es la agregación que ya las excluye.
  const finalTotalSales =
    calculatedTotalSales > 0 ? calculatedTotalSales : shift.status === 'CLOSED' ? Number(shift.totalSales) : Number(respaldo ?? 0)
  const finalTotalTips = calculatedTotalTips > 0 ? calculatedTotalTips : Number(shift.totalTips)

  // Lo vendido, para el ticket promedio: lo cobrado, pero cada encargo entra con su total en el turno en que es venta y no con sus abonos. Lo
  // que se le devuelve ya vendido sí resta, como en cualquier venta.
  const cobradoDeEncargos = shift.payments
    .filter(({ order, type, createdAt }) => {
      const reembolso = type === 'REFUND' && order?.paymentStatus === 'PAID' && createdAt > order.createdAt
      return order?.workOrderId && !reembolso
    })
    .reduce((suma, p) => suma + Number(p.amount), 0)
  const vendidoDeEncargos = ordenesDeVenta
    .filter(order => order.workOrderId)
    .reduce((suma, order) => suma + totalSinPropinaDeLaCabecera(order).toNumber(), 0)
  const vendido = finalTotalSales - cobradoDeEncargos + vendidoDeEncargos

  // Aditivos, como `cashDrawer`: si truenan, el detalle no se vuelve un 500. `TOO_MANY` sólo se muestra: la corrección la
  // rechaza con su propio CASH_COUNT_TOO_MANY, contando igual que aquí.
  let countCorrection: {
    allowed: boolean
    blockedReason: CountCorrectionBlockCode | 'TOO_MANY' | null
    correctionCount?: number
  } = { allowed: false, blockedReason: null }
  let countCorrections: CashCountCorrectionEntry[] = []
  try {
    const [correctionCount, list] = await Promise.all([
      countCashCountCorrections(prisma, venueId, shiftId),
      listCashCountCorrections(venueId, shiftId),
    ])
    const block = countCorrectionBlock(
      shift as any,
      cashDrawer
        ? {
            linkedToShift: cashDrawer.linkedToShift,
            status: cashDrawer.status,
            actualAmount: cashDrawer.actualAmount,
            overShort: cashDrawer.overShort,
          }
        : null,
    )
    // Si la caja no se pudo leer, no se sabe si se puede: bloqueado sin razón, nunca «no tiene caja ligada».
    const blockedReason = cashDrawerReadFailed ? null : (block ?? (correctionCount >= MAX_CORRECTIONS_PER_SHIFT ? 'TOO_MANY' : null))
    countCorrection = { allowed: !cashDrawerReadFailed && blockedReason === null, blockedReason, correctionCount }
    countCorrections = list
  } catch (err) {
    countCorrection = { allowed: false, blockedReason: null }
    countCorrections = []
    logger.warn('[COUNT-CORRECTION] No se pudo adjuntar la corrección de conteo al detalle del turno', {
      shiftId,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  return {
    id: shift.id,
    venueId: shift.venueId,
    staffId: shift.staffId,
    turnId: (shift as any).turnId,
    startTime: shift.startTime,
    endTime: shift.endTime,
    startingCash: Number(shift.startingCash),
    ...serializeShiftCashReconciliation(shift),
    totalSales: finalTotalSales,
    totalTips: finalTotalTips,
    totalOrders: ordenesDeVenta.length,
    status: effectiveStatus,
    staff: shift.staff,
    venue: shift.venue,
    createdAt: (shift as any).createdAt,
    updatedAt: (shift as any).updatedAt,
    // Fase 5 de la unificación de caja: el arqueo del cajón que cubrió el turno (aditivo, puede ser null)
    cashDrawer,
    countCorrection,
    countCorrections,
    // NEW: Detailed breakdowns
    payments: formattedPayments,
    orders: formattedOrders,
    paymentMethodBreakdown,
    cardBrandBreakdown,
    staffBreakdown,
    topProducts,
    // Summary stats
    stats: {
      totalPayments: shift.payments.length,
      totalOrders: ordenesDeVenta.length,
      totalProducts: topProducts.reduce((sum, p) => sum + p.quantity, 0),
      avgOrderValue: ordenesDeVenta.length > 0 ? Number((vendido / ordenesDeVenta.length).toFixed(2)) : 0,
      avgTipPercentage: finalTotalSales > 0 ? Number(((finalTotalTips / finalTotalSales) * 100).toFixed(1)) : 0,
    },
  }
}

export async function getShiftsSummary(venueId: string, filters: ShiftFilters = {}): Promise<ShiftSummaryResponse> {
  const { staffId, startTime, endTime } = filters

  const whereClause: any = {
    venueId: venueId,
  }

  if (startTime || endTime) {
    whereClause.startTime = {}

    if (startTime) {
      const parsedStartTime = new Date(startTime)
      if (!isNaN(parsedStartTime.getTime())) {
        whereClause.startTime.gte = parsedStartTime
      } else {
        throw new BadRequestError(`Invalid startTime: ${startTime}`)
      }
    }

    if (endTime) {
      const parsedEndTime = new Date(endTime)
      if (!isNaN(parsedEndTime.getTime())) {
        whereClause.startTime.lte = parsedEndTime
      } else {
        throw new BadRequestError(`Invalid endTime: ${endTime}`)
      }
    }

    if (Object.keys(whereClause.startTime).length === 0) {
      delete whereClause.startTime
    }
  }

  if (staffId) {
    whereClause.staffId = staffId
  }

  const shifts = await prisma.shift.findMany({
    where: whereClause,
    include: {
      staff: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
        },
      },
    },
  })

  let totalSales = 0
  let totalTips = 0
  let totalOrders = 0

  const staffTipsMap: Map<string, { name: string; amount: number; count: number }> = new Map()

  const ventasSinCerrar = await ventasDeTurnosSinCerrar(venueId, shifts)
  for (const shift of shifts) {
    totalSales += ventasSinCerrar.get(shift.id) ?? Number(shift.totalSales)
    totalTips += Number(shift.totalTips)
    totalOrders += shift.totalOrders

    const staffId = shift.staffId
    const staffName = shift.staff ? `${shift.staff.firstName} ${shift.staff.lastName}` : 'Unknown'
    const tipAmount = Number(shift.totalTips)

    if (staffId && tipAmount > 0) {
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

  let totalRatings = 0
  try {
    const reviewWhereClause: any = {
      venueId,
    }

    if (startTime || endTime) {
      reviewWhereClause.createdAt = {}

      if (startTime) {
        reviewWhereClause.createdAt.gte = new Date(startTime)
      }
      if (endTime) {
        reviewWhereClause.createdAt.lte = new Date(endTime)
      }
    }

    totalRatings = await prisma.review.count({
      where: reviewWhereClause,
    })
  } catch (error) {
    logger.warn('Error counting reviews:', error)
  }

  const averageTipPercentage = totalSales > 0 ? (totalTips / totalSales) * 100 : 0

  const waiterTips = Array.from(staffTipsMap.entries())
    .map(([id, data]) => ({
      staffId: id,
      name: data.name,
      amount: data.amount,
      count: data.count,
    }))
    .sort((a, b) => b.amount - a.amount)

  return {
    dateRange: {
      startTime: startTime ? new Date(startTime) : null,
      endTime: endTime ? new Date(endTime) : null,
    },
    summary: {
      totalSales: totalSales,
      totalTips: totalTips,
      ordersCount: totalOrders,
      averageTipPercentage: Number(averageTipPercentage.toFixed(2)),
      ratingsCount: totalRatings,
    },
    waiterTips: waiterTips,
  }
}

/**
 * Delete a shift by ID
 * @param venueId Venue ID
 * @param shiftId Shift ID to delete
 * @param performedBy Staff ID del actor — QUIÉN borró el corte (ver el asiento de abajo)
 * @returns boolean indicating if shift was deleted
 */
export async function deleteShift(venueId: string, shiftId: string, performedBy?: string): Promise<boolean> {
  try {
    logger.info('Deleting shift', { venueId, shiftId })

    // First check if shift exists and belongs to the venue
    const existingShift = await prisma.shift.findFirst({
      where: {
        id: shiftId,
        venueId: venueId,
      },
    })

    if (!existingShift) {
      logger.warn('Shift not found for deletion', { venueId, shiftId })
      return false
    }

    // 🔴 CLOSING se juzga por el estado CRUDO, nunca por el "efectivo" de abajo. Esa derivación
    // por reloj declara CLOSED cualquier turno cuyo `endTime` ya pasó — y el cierre ESCRIBE `endTime`
    // mientras trabaja, así que un turno en pleno cierre se vería como cerrado y la guarda no
    // dispararía. `CLOSING` es el compare-and-set del cierre (`shift.tpv.service.ts`): significa que
    // alguien está contando el efectivo AHORA. Borrar ahí deja al cierre sin fila que actualizar,
    // falla a medias, y suelta las órdenes, pagos, comisiones y la gaveta.
    // P1.4 de la auditoría de Codex (3-sep-2026).
    if (existingShift.status === 'CLOSING') {
      logger.warn('Cannot delete a shift that is being closed', { venueId, shiftId })
      throw new BadRequestError('No se puede borrar un corte de caja que se está cerrando. Espera a que el cierre termine.')
    }

    // Check if shift is still open using time-based logic
    const now = new Date()
    const effectiveStatus = existingShift.endTime && existingShift.endTime < now ? 'CLOSED' : existingShift.status

    if (effectiveStatus === 'OPEN') {
      logger.warn('Cannot delete open shift', { venueId, shiftId, status: existingShift.status, effectiveStatus })
      throw new BadRequestError('Cannot delete an open shift. Please close the shift first.')
    }

    // 🔴 S3 «Efectivo sin red en el turno correcto» (Codex r8 código #1): borrar un turno SUELTA la liga de su caja (`SetNull`). Si la
    // caja sigue ABIERTA (el cierre va en dos pasos y el segundo falló), queda «abierta sin turno» y la venta tardía de la cola de un
    // aparato cae en el turno vivo. El turno se borra sólo cuando su caja ya cerró, y en el MISMO `DELETE` (atómico, sin ventana).
    // «Corregir conteo» (Codex r1 F2): el borrado va turno → caja (su `SET NULL`) y la corrección va caja → turno. Sin coordinarlos se
    // traban (40P01): los dos toman primero el candado del ciclo del negocio.
    const borrados = await prisma.$transaction(async tx => {
      await lockShiftLifecycleForVenue(tx, venueId)
      return tx.shift.deleteMany({
        where: { id: shiftId, venueId, NOT: { cashDrawerSession: { is: { status: 'OPEN' } } } },
      })
    })
    if (borrados.count === 0) {
      logger.warn('Cannot delete a shift whose cash drawer is still open', { venueId, shiftId })
      throw new BadRequestError('No se puede borrar un corte de caja cuya caja sigue abierta. Cierra la caja primero.')
    }

    logger.info('Shift deleted successfully', { venueId, shiftId })

    // 🔴 QUIÉN y QUÉ. El borrado es DURO: la fila se va, y las órdenes, pagos, comisiones y la
    // sesión de gaveta que apuntaban al turno quedan SUELTAS (`onDelete: SetNull`) en vez de irse
    // con él. O sea que el dinero sobrevive y el corte que lo firmó no: este asiento es la única
    // constancia que queda. Sin autor decía que un turno dejó de existir y no quién lo decidió,
    // mientras `SHIFT_UPDATED` —que toca el MISMO descuadre— sí lo registra.
    const pesos = (value: unknown) => (value == null ? null : Number(value).toFixed(2))
    logAction({
      venueId,
      action: 'SHIFT_DELETED',
      entity: 'Shift',
      entityId: shiftId,
      staffId: performedBy,
      data: {
        // Acotado al corte firmado, en pesos y como texto (mismo vocabulario que `SHIFT_UPDATED`).
        // Un NULL se conserva NULL: un cierre sin conteo no tuvo un 0.00 — no tuvo conteo, y
        // volcarlo como cero afirmaría que alguien contó y cuadró.
        status: existingShift.status,
        startTime: existingShift.startTime,
        endTime: existingShift.endTime,
        startingCash: pesos(existingShift.startingCash),
        cashDeclared: pesos(existingShift.cashDeclared),
        cashDifference: pesos(existingShift.cashDifference),
        totalSales: pesos(existingShift.totalSales),
        totalTips: pesos(existingShift.totalTips),
        totalOrders: existingShift.totalOrders,
      },
    })

    return true
  } catch (error) {
    logger.error('Error deleting shift', { venueId, shiftId, error })
    throw error
  }
}

/**
 * Update shift data interface
 */
export interface UpdateShiftData {
  startingCash?: number
  endingCash?: number | null
  totalSales?: number
  totalTips?: number
  totalOrders?: number
  staffId?: string

  /**
   * 🔴 EL CICLO DE VIDA NO SE EDITA DESDE AQUÍ — y por eso siguen declarados: para que
   * `rechazarCambioDeCicloDeVida` pueda mirarlos con tipos y no con `any`. Escribir cualquiera
   * de los tres produce un par incoherente que el resto del sistema no sabe leer:
   *
   *   · `status='OPEN'` con `endTime` puesto ⇒ nadie lo ve (las tres lecturas del turno vivo
   *     exigen `endTime: null`) pero el único parcial `Shift(venueId) WHERE status='OPEN'` sí:
   *     abrir turno o caja da **409 `CASH_SHIFT_ALREADY_OPEN` para siempre**, y `claimShiftForClose`
   *     tampoco lo cierra. Sólo lo destraba un UPDATE a mano en Postgres.
   *   · `endTime: null` sobre un turno cerrado lo hace pasar por abierto ante la PAX mientras
   *     `turnoAbiertoDeLaCaja` sigue devolviendo `null` ⇒ el día entero cobra sin turno.
   *   · `startTime` mueve la ventana con la que se resuelven la gaveta y los cobros huérfanos
   *     del turno: cambia el descuadre YA firmado sin tocar un solo cobro.
   *
   * El turno se abre y se cierra por su propio carril (`shared/turnoDeCaja.ts`), que es el único
   * que sostiene el candado de «uno abierto por negocio».
   */
  status?: never
  endTime?: never
  startTime?: never
}

/** Los tres campos de arriba, con el porqué que se le devuelve a quien los mande. */
const CAMPOS_DE_CICLO_DE_VIDA: ReadonlyArray<[string, string]> = [
  ['status', 'No se puede cambiar el estado de la caja desde aquí: ábrela o ciérrala desde el POS o la terminal'],
  ['endTime', 'No se puede cambiar la hora de cierre de la caja desde aquí'],
  ['startTime', 'No se puede cambiar la hora de apertura de la caja desde aquí'],
]

/**
 * 🔴 La REGLA, no la forma. Zod ya acota el cuerpo en la ruta (`schemas/dashboard/shift.schema.ts`),
 * pero a un servicio se le llama sin pasar por Express —scripts, otro servicio, una ruta futura—,
 * y este defecto deja al negocio sin poder abrir caja. Se comprueba ANTES de resolver la gaveta,
 * de escribir y de auditar: nada se toca.
 */
function rechazarCambioDeCicloDeVida(data: UpdateShiftData): void {
  const cuerpo = data as Record<string, unknown>
  for (const [campo, mensaje] of CAMPOS_DE_CICLO_DE_VIDA) {
    // `in`, no truthiness ni `!== undefined`: `{"endTime": null}` es exactamente la variante que
    // deja el día entero sin turno, y es la que un `!= null` dejaría pasar.
    if (campo in cuerpo && cuerpo[campo] !== undefined) throw new BadRequestError(mensaje)
  }
}

/**
 * Cash over/short for a shift: what was counted minus what should be in the drawer.
 *
 * 🔴 This used to be `endingCash - startingCash`, which is not a cash difference at all —
 * it is the net change in the drawer. A shift that sold $5,000 in cash and balanced to the
 * peso reported "+$5,000 over". The number on the shift-difference report was noise, not
 * control, and it read as a huge surplus on every shift that sold anything.
 *
 * A cash difference is COUNTED − EXPECTED, where expected is the float plus the cash the
 * system recorded as taken in:
 *
 *     expected   = startingCash + cashSales
 *     difference = counted − expected        (negative = short, positive = over)
 *
 * KNOWN LIMITATION, stated rather than hidden: pay-ins and pay-outs are not part of
 * `expected`, because `CashDrawerSession` is not linked to `Shift` — it hangs off venue +
 * staff, so drawer events cannot be attributed to a shift without guessing by time overlap,
 * and guessing here mis-attributes real money. A venue that takes cash out mid-shift will
 * therefore show a shortfall equal to what it took out. That is still strictly better than
 * the old formula, and it is wrong in the direction that makes someone look, not the
 * direction that hides a hole.
 *
 * Returns `null` when nobody counted the drawer. A fabricated 0 would read as "balanced",
 * which is the one answer we must never invent.
 */
/** Cómo debe pintarse el método, para que la UI no adivine con "todo lo que no es efectivo". */
export type PaymentMethodKind = 'CASH' | 'CARD' | 'OTHER'

const METHOD_KIND: Record<string, PaymentMethodKind> = {
  CASH: 'CASH',
  CREDIT_CARD: 'CARD',
  DEBIT_CARD: 'CARD',
}

const METHOD_LABEL: Record<string, string> = {
  CASH: 'Efectivo',
  CREDIT_CARD: 'Tarjeta de crédito',
  DEBIT_CARD: 'Tarjeta de débito',
  DIGITAL_WALLET: 'Cartera digital',
  BANK_TRANSFER: 'Transferencia',
  CRYPTOCURRENCY: 'Cripto',
  OTHER: 'Otro',
}

export interface PaymentMethodBreakdownRow {
  /** El método REAL (`CREDIT_CARD`, `DEBIT_CARD`…), no la cubeta vieja 'CASH'|'CARD'. */
  method: string
  kind: PaymentMethodKind
  /** Español, listo para pintar — evita que cada cliente invente su propia traducción. */
  label: string
  total: number
  tips: number
  count: number
  percentage: number
  /**
   * Desglose por NOMBRE del tipo de pago dentro de este método — el "expande Otros"
   * de Square. Sólo aparece cuando hay más de una etiqueta bajo el mismo método
   * (típicamente `OTHER`: "Uber Eats", "Terminal BBVA", "Vale de despensa").
   *
   * ADITIVO: las filas de arriba no cambian, así que el dashboard, el MCP
   * (`src/mcp/tools/shifts.ts`) y el corte del TPV siguen leyendo lo mismo.
   * Para pagos viejos sin tender cae a `externalSource`, que era la única pista
   * que existía antes del catálogo.
   */
  children?: Array<{ label: string; total: number; tips: number; count: number }>
  /** hz:801a9cf9:D10: sólo en tarjeta, las marcas de ESTE método (`percentage`, contra su total). `cardBrandBreakdown` las junta todas. */
  cardBrands?: CardBrandRow[]
}

type CardBrandRow = { brand: string; total: number; count: number; percentage: number }
type TotalesPorMarca = Map<string, { total: number; count: number }>

function sumarMarca(marcas: TotalesPorMarca, brand: string, amount: number): void {
  const e = marcas.get(brand)
  marcas.set(brand, { total: (e?.total ?? 0) + amount, count: (e?.count ?? 0) + 1 })
}

/** Las marcas con su % de `total`. Con un total de 0 (cobrado y devuelto entero) no hay de qué sacar porcentaje: 0, nunca 10000 %. */
function filasDeMarcas(marcas: TotalesPorMarca, total: number): CardBrandRow[] {
  const enCero = Math.abs(total) < 0.005
  return Array.from(marcas.entries())
    .map(([brand, data]) => ({
      brand,
      total: Number(data.total.toFixed(2)),
      count: data.count,
      percentage: enCero ? 0 : Number(((data.total / total) * 100).toFixed(1)),
    }))
    .sort((a, b) => b.total - a.total)
}

/** R3: ¿el cobro es de una cuenta de tarjetas? La misma lectura que el cierre (`aggregateShiftPayments`). */
function esCobroDeCuentaDeTarjetas(payment: { order?: { items?: ReadonlyArray<unknown> | null } | null }): boolean {
  return (payment.order?.items?.length ?? 0) > 0
}

/**
 * R3 (Codex #5 del cierre): las ventas de las filas de turnos SIN cerrar. Su `totalSales` guardado es el acumulado en vivo, que suma
 * cualquier cobro (también las cargas de tarjetas); el cierre lo reemplaza por el total firmado. Cierre r1: UNA consulta agrupada
 * para todos los turnos sin cerrar de la página o del rango, no una por fila.
 */
async function ventasDeTurnosSinCerrar(venueId: string, shifts: Array<{ id: string; status: string }>): Promise<Map<string, number>> {
  const ventas = await ventasSinTarjetasPorTurno(
    venueId,
    shifts.filter(s => s.status !== 'CLOSED').map(s => s.id),
  )
  return new Map([...ventas].map(([id, v]) => [id, Number(v)]))
}

/**
 * Desglose del corte por método de pago REAL + marcas de tarjeta.
 *
 * Antes agrupaba con `payment.method === 'CASH' ? 'CASH' : 'CARD'`, así que el dueño no veía
 * débito contra crédito aunque la base ya lo guardaba por separado, y una transferencia se
 * pintaba como tarjeta.
 *
 * 🔴 Por qué esto es una función aparte y con tests: el cambio "obvio" de una línea NO era
 * seguro. El denominador de los porcentajes por marca era `paymentMethodMap.get('CARD')`; al
 * desaparecer esa llave el denominador caía a 1 y una venta VISA de $1,000 se pintaba como
 * **100000%**. Aquí el denominador es la suma de los pagos con tarjeta de verdad.
 *
 * Además, las marcas se recogen SÓLO de pagos con tarjeta: antes cualquier pago que no fuera
 * efectivo entraba al mapa de marcas, así que una transferencia inventaba una marca "OTHER".
 */
type TotalesDelLugar = { total: number; tips: number; count: number }

/**
 * 🔴 Máquina de efectivo (R5 #11, Codex r2 #12): las VENTAS en efectivo del turno por DÓNDE quedó el billete —«Gaveta» (la autoridad del
 * cajón, `tenderSemantics`) y «Efectivo · máquina» (su folio)— con sus propinas, SUMADAS EN POSTGRES por destino: dos consultas
 * agrupadas de pocas filas, nunca recorrer los pagos cargados. `null` = el turno no tuvo ventas de la máquina y Efectivo responde como
 * hoy. Lo CASH que no es de ninguna de las dos conserva su etiqueta: los hijos siempre suman la cabecera (mismo filtro que la carga).
 */
export async function efectivoPorLugarDelTurno(
  venueId: string,
  shiftId: string,
  db: Pick<Prisma.TransactionClient, 'payment'> = prisma,
): Promise<Map<string, TotalesDelLugar> | null> {
  const where = { venueId, shiftId, status: 'COMPLETED' as const, method: 'CASH' as const }
  const [maquina, resto] = await Promise.all([
    db.payment.aggregate({
      where: { ...where, cashMachineRef: { not: null } },
      _sum: { amount: true, tipAmount: true },
      _count: { _all: true },
    }),
    db.payment.groupBy({
      by: ['fundsFlow', 'tenderTypeId', 'tenderCountsAsCash', 'tenderLabel', 'externalSource'],
      where: { ...where, cashMachineRef: null },
      _sum: { amount: true, tipAmount: true },
      _count: { _all: true },
    }),
  ])
  if (!maquina?._count?._all) return null
  const lugares = new Map<string, TotalesDelLugar>()
  const sumar = (lugar: string, total: unknown, tips: unknown, count: number) => {
    const e = lugares.get(lugar) ?? { total: 0, tips: 0, count: 0 }
    e.total += Number(total ?? 0)
    e.tips += Number(tips ?? 0)
    e.count += count
    lugares.set(lugar, e)
  }
  sumar('Efectivo · máquina', maquina._sum.amount, maquina._sum.tipAmount, maquina._count._all)
  for (const g of resto) {
    const enElCajon = paymentCountsAsDrawerCash({
      method: 'CASH',
      fundsFlow: g.fundsFlow,
      tenderTypeId: g.tenderTypeId,
      tenderCountsAsCash: g.tenderCountsAsCash,
    })
    sumar(enElCajon ? 'Gaveta' : g.tenderLabel || g.externalSource || 'Efectivo', g._sum.amount, g._sum.tipAmount, g._count._all)
  }
  return lugares
}

export function buildPaymentBreakdown(
  payments: Array<{
    amount: unknown
    tipAmount: unknown
    method: string
    cardBrand?: string | null
    processorData?: unknown
    tenderLabel?: string | null
    externalSource?: string | null
    /** R3: la marca de cuenta de tarjetas (`ORDEN_DE_TARJETAS_SELECT`). Sin `order`, el cobro cuenta como venta, como siempre. */
    order?: { items?: ReadonlyArray<unknown> | null } | null
  }>,
  /** Máquina de efectivo (R5 #11, Codex r2 #12): los hijos de Efectivo ya sumados en Postgres (`efectivoPorLugarDelTurno`). */
  efectivoPorLugar: Map<string, TotalesDelLugar> | null = null,
): {
  paymentMethodBreakdown: PaymentMethodBreakdownRow[]
  cardBrandBreakdown: CardBrandRow[]
  totalSales: number
  totalTips: number
} {
  const methodMap = new Map<string, { total: number; tips: number; count: number }>()
  // método → etiqueta → totales. La etiqueta viene del snapshot del tender (congelado
  // al cobrar) y, para lo histórico, del `externalSource` de texto libre.
  const labelMap = new Map<string, Map<string, { total: number; tips: number; count: number }>>()
  const conNombre = new Set<string>()
  const cardBrandMap: TotalesPorMarca = new Map()
  const marcasPorMetodo = new Map<string, TotalesPorMarca>()
  let totalSales = 0
  // Todo el dinero cobrado: el denominador de los % por método (una carga de tarjetas sí entró, aunque no sea venta).
  let totalCobrado = 0
  let totalTips = 0
  let cardTotal = 0

  for (const payment of payments) {
    const amount = Number(payment.amount || 0)
    const tipAmount = Number(payment.tipAmount || 0)
    // R3 (Codex #5 del cierre): la venta de tarjetas de regalo no es venta del turno; su dinero sí va al desglose por método.
    if (!esCobroDeCuentaDeTarjetas(payment)) totalSales += amount
    totalCobrado += amount
    totalTips += tipAmount

    const method = payment.method || 'OTHER'
    const kind = METHOD_KIND[method] ?? 'OTHER'

    const existing = methodMap.get(method)
    if (existing) {
      existing.total += amount
      existing.tips += tipAmount
      existing.count += 1
    } else {
      methodMap.set(method, { total: amount, tips: tipAmount, count: 1 })
    }

    // hz:801a9cf9:D9: el nombre congelado al cobrar o, sin él, el de su fuente como en el corte de la caja («Tarjeta (otra terminal)»).
    // Lo que no tiene nombre va al renglón de su método («Transferencia», «Otro», «Efectivo»): sin él, un reembolso bajaba el total pero
    // ningún renglón. Efectivo, como siempre: si NADA tiene nombre no lleva renglones, y con ventas de la máquina se parte por lugar
    // (`efectivoPorLugarDelTurno`). La tarjeta se parte por marca: la que no tiene nombre no agrega renglón.
    const deLaFuente = nombrePropio({ tenderLabel: null, tenderTypeName: null, externalSource: payment.externalSource ?? null })
    const nombre = kind === 'OTHER' ? payment.tenderLabel?.trim() || deLaFuente : payment.tenderLabel || payment.externalSource
    if (nombre || kind === 'OTHER') conNombre.add(method)
    const tenderLabel = nombre || (kind === 'CARD' ? null : (METHOD_LABEL[method] ?? method))
    if (tenderLabel) {
      const byLabel = labelMap.get(method) ?? new Map()
      const le = byLabel.get(tenderLabel)
      if (le) {
        le.total += amount
        le.tips += tipAmount
        le.count += 1
      } else {
        byLabel.set(tenderLabel, { total: amount, tips: tipAmount, count: 1 })
      }
      labelMap.set(method, byLabel)
    }

    // Marcas: SÓLO de pagos con tarjeta real.
    if (kind === 'CARD') {
      cardTotal += amount
      const processorData = payment.processorData as any
      const brand = payment.cardBrand || processorData?.cardBrand || processorData?.card_brand || 'OTHER'
      const normalizedBrand = String(brand).toUpperCase()
      const delMetodo = marcasPorMetodo.get(method) ?? new Map()
      marcasPorMetodo.set(method, delMetodo)
      sumarMarca(cardBrandMap, normalizedBrand, amount)
      sumarMarca(delMetodo, normalizedBrand, amount)
    }
  }

  // Máquina de efectivo: con ventas de la máquina, los hijos de Efectivo son los de Postgres (un turno sin ella responde lo de hoy).
  if (efectivoPorLugar) {
    labelMap.set('CASH', efectivoPorLugar)
    conNombre.add('CASH')
  }

  const salesDenominator = totalCobrado || 1

  return {
    paymentMethodBreakdown: Array.from(methodMap.entries())
      .map(([method, data]) => ({
        method,
        kind: METHOD_KIND[method] ?? 'OTHER',
        label: METHOD_LABEL[method] ?? method,
        total: Number(data.total.toFixed(2)),
        tips: Number(data.tips.toFixed(2)),
        count: data.count,
        percentage: Number(((data.total / salesDenominator) * 100).toFixed(1)),
        ...(marcasPorMetodo.has(method) ? { cardBrands: filasDeMarcas(marcasPorMetodo.get(method)!, data.total) } : {}),
        ...(conNombre.has(method)
          ? {
              children: Array.from(labelMap.get(method)!.entries())
                .map(([label, d]) => ({
                  label,
                  total: Number(d.total.toFixed(2)),
                  tips: Number(d.tips.toFixed(2)),
                  count: d.count,
                }))
                .sort((a, b) => b.total - a.total),
            }
          : {}),
      }))
      .sort((a, b) => b.total - a.total),
    cardBrandBreakdown: filasDeMarcas(cardBrandMap, cardTotal),
    totalSales,
    totalTips,
  }
}

export function computeCashDifference(input: {
  countedCash: number | null
  startingCash: number
  /**
   * Lo que ENTRÓ AL CAJÓN por el turno: ventas en efectivo **más la propina cobrada en
   * efectivo**. NO es la cifra de ventas — el billete de propina también está físicamente
   * adentro, así que excluirlo reportaba un sobrante falso del tamaño de las propinas.
   */
  cashInDrawer: number
  /**
   * El esperado de la GAVETA cuando hay una (Task 5): fondo + cada venta + cada ingreso −
   * cada retiro. Cuando viene, MANDA sobre `startingCash + cashInDrawer`, que es ciega a los
   * retiros y al refondeo a media jornada. Sin gaveta se omite y la fórmula del turno queda
   * byte a byte.
   */
  expectedCash?: number | null
}): number | null {
  if (input.countedCash === null || input.countedCash === undefined) return null
  // 🔴 `!= null` y NUNCA una comprobación por verdad/falsedad: un esperado de CERO (la gaveta
  // que se vació entera) es un esperado, y `if (expectedCash)` lo leería como "no hay gaveta"
  // devolviendo el descuadre ciego. Es el mismo motivo por el que el cierre usa `??` y no `||`.
  const { difference } =
    input.expectedCash != null
      ? calculateCashReconciliationFromExpected(input.countedCash, input.expectedCash)
      : calculateCashReconciliation(input.countedCash, input.startingCash, input.cashInDrawer)
  const rounded = difference.toDecimalPlaces(2).toNumber()
  return Object.is(rounded, -0) ? 0 : rounded
}

/** De dónde salió el esperado con el que se firmó un descuadre. Mismo vocabulario que el cierre. */
export type FuenteDelEsperado = 'CAJON' | 'TURNO' | 'DESCONOCIDO'

export interface EsperadoDelTurno {
  /** El esperado de la gaveta, o `null` cuando manda la fórmula del turno. */
  esperado: number | null
  sessionId: string | null
  fuente: FuenteDelEsperado
  /** hz:de3ca3e4:D1 (plan v11 C): la gaveta está CERRADA CON CONTEO, o sea su corte está firmado y no se reescribe. */
  firmada?: boolean
}

/**
 * El esperado de la gaveta que cubrió un turno YA CERRADO.
 *
 * 🔴 No es `esperadoDelCajonAbierto`: aquélla sólo mira cajas `OPEN`, porque el cierre corre
 * con el cajero enfrente. Aquí el turno ya se cerró y su gaveta también, así que hay que
 * resolverla como la resuelve el dashboard:
 *
 *   1. **la LIGADA** por `CashDrawerSession.shiftId` (`@unique`, columna de esta fase). Es
 *      exacta y no depende de ninguna fecha, así que corregir la hora de cierre no puede
 *      cambiar de gaveta.
 *   2. **por ventana de tiempo** (`resolveShiftCashDrawer`) para todo lo anterior a la
 *      migración, que no tiene liga y no puede tenerla — es lo que dice el propio comentario
 *      de la columna en el schema.
 *
 * `fuente` existe para no tener que adivinar por verdad/falsedad: `TURNO` es "no hay gaveta y
 * manda la fórmula de siempre"; `DESCONOCIDO` es "no se pudo leer", y ahí el descuadre
 * guardado NO se toca — degradar en silencio a la fórmula ciega sería reescribir un número
 * bueno con uno malo, que es justo el defecto que esto viene a cerrar.
 */
export async function esperadoDeLaGavetaDelTurno(
  venueId: string,
  shift: { id: string; startTime: Date | null; endTime: Date | null; cashRegisterId?: string | null },
  // ¿el llamante tiene `cash-drawer:view-expected`? Con una gaveta todavía ABIERTA y sin ese
  // permiso NO se resuelve el esperado, y el resultado es `DESCONOCIDO` — nunca la fórmula
  // ciega. Caer a ella sería reintroducir el defecto justo para quien no puede ver el número, y
  // escribirlo sería servir el esperado de una caja abierta por la puerta de atrás: la respuesta
  // devuelve `cashDifference`, así que un `PUT {"endingCash":0}` daría `−esperado` de vuelta.
  puedeVerEsperado: boolean,
): Promise<EsperadoDelTurno> {
  try {
    const cashDrawer = await resolveShiftCashDrawer(
      venueId,
      shift.startTime,
      shift.endTime,
      puedeVerEsperado,
      shift.id,
      prisma,
      shift.cashRegisterId ?? null,
    )
    if (!cashDrawer) return { esperado: null, sessionId: null, fuente: 'TURNO' }
    const esperado = 'expectedAmount' in cashDrawer ? cashDrawer.expectedAmount : null
    // Hay gaveta, pero su esperado viene oculto por el conteo ciego: se sabe que la fórmula del
    // turno NO es la autoridad, así que tampoco se usa.
    if (typeof esperado !== 'number') return { esperado: null, sessionId: cashDrawer.sessionId, fuente: 'DESCONOCIDO' }
    return { esperado, sessionId: cashDrawer.sessionId, fuente: 'CAJON', firmada: cashDrawer.status === 'CLOSED' && cashDrawer.counted }
  } catch (error) {
    logger.warn('[Shift Update] No se pudo resolver la gaveta del turno; el descuadre guardado no se toca', {
      venueId,
      shiftId: shift.id,
      error: error instanceof Error ? error.message : String(error),
    })
    return { esperado: null, sessionId: null, fuente: 'DESCONOCIDO' }
  }
}

/**
 * Update a shift by ID (MANAGER para arriba — ver el comentario de la ruta en dashboard.routes.ts)
 * @param venueId Venue ID
 * @param shiftId Shift ID to update
 * @param data Update data
 * @returns Updated shift
 */
export async function updateShift(
  venueId: string,
  shiftId: string,
  data: UpdateShiftData,
  contexto: { performedBy?: string; puedeVerEsperado?: boolean } = {},
): Promise<any> {
  const { performedBy, puedeVerEsperado = false } = contexto
  logger.info('Updating shift', { venueId, shiftId, fields: Object.keys(data) })

  // ANTES de cualquier lectura: corregir un turno no es cambiarle el ciclo de vida.
  rechazarCambioDeCicloDeVida(data)

  // First check if shift exists and belongs to the venue
  const existingShift = await prisma.shift.findFirst({
    where: {
      id: shiftId,
      venueId: venueId,
    },
  })

  if (!existingShift) {
    logger.warn('Shift not found for update', { venueId, shiftId })
    return null
  }

  // `updatedAt` es el cutoff durable del claim OPEN → CLOSING: el cierre final y el watchdog lo
  // usan como testigo del mismo CAS. El editor debe detenerse ANTES de resolver gaveta, escribir
  // dinero o auditar; moverlo ampliaría la membresía del reporte mientras el cierre ya calculó su
  // snapshot con el instante anterior.
  if (existingShift.status === 'CLOSING') {
    throw new ConflictError('El cierre de caja ya está en proceso. Intenta de nuevo en unos momentos.', 'SHIFT_CLOSE_IN_PROGRESS')
  }

  // 🔴 El conteo de un corte con caja ligada ya no se cambia por aquí: «Corregir conteo» mueve turno y caja juntos, con
  // candado y bitácora. Sólo cuenta si el PUT trae `endingCash` (incluido `null`); `totalSales`/`totalTips` siguen igual.
  if (data.endingCash !== undefined) {
    const cajaLigada = await prisma.cashDrawerSession.findFirst({ where: { venueId, shiftId }, select: { id: true } })
    if (cajaLigada) throw new ConflictError('Para corregir el conteo usa «Corregir conteo»', 'CASH_COUNT_USE_CORRECTION')
  }
  // hz:de3ca3e4:D1 (Codex v12 r1, ajeno): el fondo de un corte FIRMADO (caja ligada, cerrada con conteo) tampoco se reescribe aquí;
  // igual que `cashDifference`. Mandar el mismo valor (la pantalla manda el turno entero) sigue pasando.
  if (data.startingCash !== undefined && Number(data.startingCash) !== Number(existingShift.startingCash)) {
    const firmada = await prisma.cashDrawerSession.findFirst({
      where: { venueId, shiftId, status: 'CLOSED', actualAmount: { not: null } },
      select: { id: true },
    })
    if (firmada) throw new ConflictError('El fondo de un corte firmado ya no se cambia', 'CORTE_FIRMADO')
  }

  // Build update data object, only including provided fields
  const updateData: any = {}

  if (data.startingCash !== undefined) {
    updateData.startingCash = data.startingCash
  }
  if (data.endingCash !== undefined) {
    const normalizedCashCount = data.endingCash === null ? null : Number(data.endingCash)
    updateData.endingCash = normalizedCashCount
    updateData.cashDeclared = normalizedCashCount
  }
  if (data.totalSales !== undefined) {
    updateData.totalSales = data.totalSales
  }
  if (data.totalTips !== undefined) {
    updateData.totalTips = data.totalTips
  }
  if (data.totalOrders !== undefined) {
    updateData.totalOrders = data.totalOrders
  }
  if (data.staffId !== undefined) {
    // 🔴 AISLAMIENTO POR TENANT (P2.3). La FK de `Shift.staffId` sólo exige que el `Staff` exista,
    // así que sin esta comprobación un MANAGER del venue A podía reasignarle la autoría de un
    // corte a un empleado del venue B. Se pregunta por el venue DE LA RUTA, que es el que el
    // permiso ya autorizó — no por el del turno.
    const perteneceAlNegocio = await prisma.staffVenue.findFirst({
      where: { staffId: data.staffId, venueId },
      select: { id: true },
    })
    if (!perteneceAlNegocio) {
      throw new BadRequestError('Ese empleado no pertenece a este negocio')
    }
    updateData.staffId = data.staffId
  }

  // 🔴 EL ESPERADO SALE DE LA GAVETA, igual que el del cierre (Task 5). Sin esto, editar un turno
  // desde el dashboard —aunque sólo se corrija `totalSales`, que es lo único que la pantalla manda
  // hoy— reescribía el descuadre con la fórmula CIEGA: el 0.00 que el cierre firmó contra la
  // gaveta volvía a firmarse en −2,500.00, con el dueño como autor de un faltante que nadie tuvo.
  //
  // La ventana es la GUARDADA, nunca la del cuerpo: qué gaveta operó es un hecho histórico, y
  // resolverla contra una fecha que alguien está editando en este mismo request podría cambiar de
  // gaveta y con ella el número firmado.
  // 🔴 `Number(...)` sobre lo que llegó en el cuerpo, y no es paranoia: la ruta ya lleva
  // `validateRequest(UpdateShiftSchema)` desde el 4-sep-2026, pero a este SERVICIO se le llama sin
  // pasar por Express (scripts, otros servicios), así que un `startingCash: "500"` sigue pudiendo
  // entrar tal cual. Prisma lo acepta (string → Decimal), pero en JS `"500" + 1800` es la
  // CONCATENACIÓN `"5001800"` y el `.toFixed` de la bitácora reventaría con el `update` YA
  // commiteado: un 500 sobre una edición que sí se guardó, y sin fila de auditoría.
  const effectiveStartingCash = data.startingCash !== undefined ? Number(data.startingCash) : Number(existingShift.startingCash)

  // 🔴 EL CONTEO ES `cashDeclared`, NUNCA `endingCash`. `endingCash` no es lo que alguien contó:
  // en un cierre sin conteo es el total del cajón, y en uno legacy vale `startingCash + declarado`
  // — o sea que tomarlo por conteo cuenta el fondo DOS veces y firma un sobrante fantasma del
  // tamaño del fondo. Medido contra la base local: dos cortes de Desktop con `cashDifference` en
  // NULL recibían +500.00 al editarlos, que era exactamente su fondo.
  //
  // Un `endingCash` en el cuerpo SÍ manda: ahí el dueño está corrigiendo el conteo con la hoja
  // enfrente, y entre dos conteos gana el más nuevo.
  const countedCash =
    data.endingCash !== undefined
      ? data.endingCash === null
        ? null
        : Number(data.endingCash)
      : existingShift.cashDeclared == null
        ? null
        : Number(existingShift.cashDeclared)

  // Ventas en efectivo + propina en efectivo: lo que hay físicamente en el cajón. Sólo alimenta
  // la fórmula del turno, que es el respaldo para el venue sin módulo de caja.
  const cashInDrawer = Number(existingShift.totalCashPayments ?? 0) + Number(existingShift.totalCashTips ?? 0)

  // 🔴 EL ESPERADO SALE DE LA GAVETA, igual que el del cierre (Task 5). Sin esto, editar un turno
  // desde el dashboard —aunque sólo se corrija `totalSales`, que es lo único que la pantalla manda
  // hoy— reescribía el descuadre con la fórmula CIEGA: el 0.00 que el cierre firmó contra la
  // gaveta volvía a firmarse en −2,500.00, con el dueño como autor de un faltante que nadie tuvo.
  //
  // Sin conteo NO se consulta: la mayoría de los turnos cerrados no tienen uno, y ahí resolver la
  // gaveta son hasta 3 consultas con una carga de eventos sin tope para no escribir nada.
  //
  // La ventana es la GUARDADA, nunca la del cuerpo: qué gaveta operó es un hecho histórico, y
  // resolverla contra una fecha que alguien está editando en este mismo request podría cambiar de
  // gaveta y con ella el número firmado.
  const gaveta =
    countedCash == null
      ? null
      : await esperadoDeLaGavetaDelTurno(
          venueId,
          {
            id: existingShift.id,
            startTime: existingShift.startTime,
            endTime: existingShift.endTime,
            cashRegisterId: existingShift.cashRegisterId,
          },
          puedeVerEsperado,
        )

  // Rappi 2b (T11): sin gaveta, la fórmula del turno también suma lo cobrado por cuenta de Rappi en sus cobros (está en el cajón y
  // no es venta ni propina). Sólo se consulta cuando la fórmula del turno es la que manda.
  const tercerosDelTurno = async () => {
    const r = await prisma.payment.aggregate({
      where: { venueId, shiftId: existingShift.id, status: 'COMPLETED', thirdPartyCashAmount: { gt: 0 } },
      _sum: { thirdPartyCashAmount: true },
    })
    return Number(r?._sum?.thirdPartyCashAmount ?? 0)
  }
  // 🔴 Máquina de efectivo (A5): `totalCashPayments`/`totalCashTips` son VENTAS en efectivo y traen también lo que cobró la
  // máquina, cuyo billete NO está en el cajón. Se resta lo que `efectivoFisicoDeCobros` (la autoridad de `tenderSemantics`) deja
  // fuera del cajón, sobre lo FIRMADO: con cobros sin `fundsFlow` (todo lo anterior) resta 0 y el esperado de un corte firmado
  // no se mueve aunque sus cobros hayan cambiado después. Una consulta agrupada por cómo entró el dinero: pocas filas, no el día.
  const efectivoFueraDelCajon = async () => {
    const grupos = await prisma.payment.groupBy({
      // Varias cajas (vc-r2 #9): `sinCaja` también, porque lo de un aparato sin caja no está en el cajón.
      by: ['method', 'fundsFlow', 'tenderCountsAsCash', 'sinCaja'],
      where: { venueId, shiftId: existingShift.id, status: 'COMPLETED' },
      _sum: { amount: true, tipAmount: true, cashRoundingAmount: true },
    })
    const fisico = efectivoFisicoDeCobros(
      grupos.map(g => ({
        method: g.method,
        fundsFlow: g.fundsFlow,
        tenderCountsAsCash: g.tenderCountsAsCash,
        sinCaja: g.sinCaja,
        amount: g._sum.amount,
        tipAmount: g._sum.tipAmount,
        cashRoundingAmount: g._sum.cashRoundingAmount,
      })),
    )
    // En `number`, como el resto de esta fórmula: `computeCashDifference` la pasa a Decimal y redondea a centavos.
    // Redondeo de efectivo: `alCajon` lo trae (está en el cajón y no en `totalCashPayments`), así que aquí resta NEGATIVO y el
    // esperado sube justo el ajuste (+$0.08 por una venta de $39.92 cobrada como $40.00).
    return fisico.ventasEnEfectivo.add(fisico.propinasEnEfectivo).toNumber() - fisico.alCajon.toNumber()
  }
  const mandaLaFormulaDelTurno = gaveta != null && gaveta.fuente !== 'DESCONOCIDO' && gaveta.esperado == null
  const cashInDrawerConTerceros = mandaLaFormulaDelTurno
    ? cashInDrawer + (await tercerosDelTurno()) - (await efectivoFueraDelCajon())
    : cashInDrawer
  const expectedCash =
    gaveta == null || gaveta.fuente === 'DESCONOCIDO' ? null : (gaveta.esperado ?? effectiveStartingCash + cashInDrawerConTerceros)

  // hz:de3ca3e4:D1 (plan v11 C): con la gaveta FIRMADA (cerrada con conteo) el editor no reescribe la diferencia: el corte firmado no
  // se mueve, y lo que llegó después ya no está en su esperado. Corregir el conteo va por «Corregir conteo».
  const difference =
    gaveta == null || gaveta.fuente === 'DESCONOCIDO' || gaveta.firmada
      ? null
      : computeCashDifference({
          countedCash,
          startingCash: effectiveStartingCash,
          cashInDrawer: cashInDrawerConTerceros,
          expectedCash: gaveta.esperado,
        })
  if (data.endingCash === null) {
    updateData.cashDifference = null
  } else if (difference !== null) {
    updateData.cashDifference = difference
  }

  // El chequeo temprano evita trabajo inútil, pero no basta: el cierre puede reclamar el turno
  // entre esa lectura y esta escritura. `updatedAt` + estado + `endTime` son el snapshot observado;
  // sólo quien todavía lo ve idéntico puede editarlo. Así el claim conserva exactamente su cutoff.
  const updatedShift = await prisma.$transaction(async tx => {
    await lockShiftLifecycleForVenue(tx, venueId)
    const wonUpdate = await tx.shift.updateMany({
      where: {
        id: shiftId,
        venueId,
        status: existingShift.status,
        endTime: existingShift.endTime,
        updatedAt: existingShift.updatedAt,
      },
      data: updateData,
    })

    if (wonUpdate.count !== 1) {
      throw new ConflictError(
        'El corte de caja cambió mientras se estaba editando. Actualiza e intenta de nuevo.',
        'SHIFT_CONCURRENT_UPDATE',
      )
    }

    // `updateMany` es necesario para el CAS y no hidrata relaciones. Se relee únicamente DESPUÉS
    // de ganar, todavía bajo la autoridad del lifecycle; si desaparece tampoco se audita.
    const saved = await tx.shift.findFirst({
      where: {
        id: shiftId,
        venueId,
      },
      include: {
        staff: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
        venue: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    })

    if (!saved) {
      throw new ConflictError(
        'El corte de caja cambió mientras se estaba editando. Actualiza e intenta de nuevo.',
        'SHIFT_CONCURRENT_UPDATE',
      )
    }
    return saved
  })

  // Determine effective status based on time logic
  const now = new Date()
  const effectiveStatus = updatedShift.endTime && updatedShift.endTime < now ? 'CLOSED' : updatedShift.status

  logger.info('Shift updated successfully', { venueId, shiftId })

  // 🔴 En PESOS y con la AUTORIDAD del esperado a la vista: el dashboard renderiza este jsonb tal
  // cual al dueño, y dos ediciones del mismo turno con números distintos son indistinguibles si no
  // dice de dónde salió cada uno. Mismo vocabulario que la bitácora del cierre (`SHIFT_CLOSED`).
  const pesos = (value: number) => value.toFixed(2)
  logAction({
    venueId,
    action: 'SHIFT_UPDATED',
    entity: 'Shift',
    entityId: shiftId,
    staffId: performedBy,
    data: {
      // Acotado: Zod descarta lo desconocido en la ruta, pero al servicio se le puede llamar sin
      // pasar por ella. Registrar QUÉ se intentó tocar es útil; copiar mil llaves inventadas a la
      // tabla de auditoría, no.
      fields: Object.keys(data).slice(0, 20),
      ...(gaveta ? { expectedSource: gaveta.fuente } : {}),
      ...(gaveta?.sessionId ? { cashDrawerSessionId: gaveta.sessionId } : {}),
      ...(expectedCash != null ? { expectedCash: pesos(expectedCash) } : {}),
      ...(countedCash != null ? { countedCash: pesos(countedCash) } : {}),
      ...(difference != null ? { cashDifference: pesos(difference) } : {}),
    },
  })

  return {
    id: updatedShift.id,
    venueId: updatedShift.venueId,
    staffId: updatedShift.staffId,
    startTime: updatedShift.startTime,
    endTime: updatedShift.endTime,
    startingCash: Number(updatedShift.startingCash),
    ...serializeShiftCashReconciliation(updatedShift),
    totalSales: Number(updatedShift.totalSales),
    totalTips: Number(updatedShift.totalTips),
    totalOrders: updatedShift.totalOrders,
    status: effectiveStatus,
    staff: updatedShift.staff,
    venue: updatedShift.venue,
  }
}
