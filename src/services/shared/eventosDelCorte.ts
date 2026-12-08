/**
 * hz:de3ca3e4:D1 (plan v11 C): el LECTOR ÚNICO de los movimientos de una caja.
 *
 * Regla única: un `CashDrawerEvent` con `posteriorAlCierre = true` (entró a la caja después de firmarla) NUNCA entra al esperado de su
 * sesión, ni a `overShort`, ni a `Shift.cashDifference`, ni a `actualAmount`, ni a la lista de movimientos que leen las apps viejas.
 * El corte firmado no se mueve: lo que llegó después se enseña aparte, debajo, como «Llegó después» (`llegoDespuesDe`).
 *
 * Todo lector del esperado o de la lista de movimientos de una sesión pasa por aquí (`DEL_CORTE` / `eventosDelCorte`). Lo vigila
 * `tests/unit/architecture/lectorUnicoDelCorte.test.ts`: un lector nuevo de `CashDrawerEvent` fuera de este archivo, sin el filtro y sin
 * una marca `ve-posteriores: <razón>` (búsqueda por llave, conciliador, «Sin caja»), falla.
 */
import { CashDrawerEventType, Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

/** El filtro del corte: sólo lo que entró antes de firmar. */
export const DEL_CORTE = { posteriorAlCierre: false } as const

/** `include`/`select` de la relación `events` de una sesión, sólo con lo del corte: `events: eventosDelCorte({ orderBy: … })`. */
export function eventosDelCorte<T extends Prisma.CashDrawerSession$eventsArgs>(args: T): T {
  return { ...args, where: { ...(args.where ?? {}), ...DEL_CORTE } }
}

/** Un movimiento que llegó después de firmar, como lo ve quien revisa el corte. Dinero en pesos, con signo. */
export interface MovimientoQueLlegoDespues {
  tipo: CashDrawerEventType
  /** Con signo: venta e ingreso suman (+), retiro y devolución restan (−). La venta ya trae su redondeo adentro: se cuenta una vez. */
  monto: number
  /** Cuándo entró (`createdAt`), ISO. */
  hora: string
  llave: string | null
  /** El aparato que lo subió, o el del cobro si lo escribió el servidor; `null` si no se sabe. */
  aparato: string | null
}

export interface LoQueLlegoDespues {
  llegoDespues: MovimientoQueLlegoDespues[]
  totalLlegoDespues: number
  /** `overShort − totalLlegoDespues`: la diferencia del corte si lo que llegó después se hubiera contado. `null` sin conteo. */
  diferenciaConLoQueLlego: number | null
}

const CON_SIGNO: Partial<Record<CashDrawerEventType, 1 | -1>> = { CASH_SALE: 1, PAY_IN: 1, PAY_OUT: -1 }

/** Llaves que escribe el servidor a partir de un cobro: de ellas sale el `paymentId` (y su aparato). */
const PREFIJOS_DEL_COBRO = ['srv-cash-sale:', 'srv-refund:', 'srv-third-party:']

export function paymentIdDeLaLlave(llave: string | null | undefined): string | null {
  if (!llave) return null
  const prefijo = PREFIJOS_DEL_COBRO.find(p => llave.startsWith(p))
  return prefijo ? llave.slice(prefijo.length) || null : null
}

interface EventoTardio {
  type: CashDrawerEventType
  amount: Prisma.Decimal | number | string
  createdAt: Date
  localId: string | null
  createdByDeviceUid: string | null
}

/** Puro: arma el bloque «Llegó después» de UNA sesión. */
export function armarLlegoDespues(
  overShort: Prisma.Decimal | number | string | null | undefined,
  eventos: EventoTardio[],
  aparatoDelPago: Map<string, string | null> = new Map(),
): LoQueLlegoDespues {
  let total = new Decimal(0)
  const llegoDespues: MovimientoQueLlegoDespues[] = []
  for (const e of eventos) {
    const signo = CON_SIGNO[e.type]
    if (!signo) continue
    const monto = new Decimal(e.amount.toString()).times(signo)
    total = total.plus(monto)
    const paymentId = paymentIdDeLaLlave(e.localId)
    llegoDespues.push({
      tipo: e.type,
      monto: monto.toDecimalPlaces(2).toNumber(),
      hora: e.createdAt.toISOString(),
      llave: e.localId,
      aparato: e.createdByDeviceUid ?? (paymentId ? (aparatoDelPago.get(paymentId) ?? null) : null),
    })
  }
  return {
    llegoDespues,
    totalLlegoDespues: total.toDecimalPlaces(2).toNumber(),
    diferenciaConLoQueLlego: overShort == null ? null : new Decimal(overShort.toString()).minus(total).toDecimalPlaces(2).toNumber(),
  }
}

/** Tope de movimientos tardíos que se listan por sesión (los totales no se recortan: salen de la base). */
const LISTA_POR_SESION = 200

type Lector = Pick<Prisma.TransactionClient, 'cashDrawerEvent' | 'payment'>

/**
 * «Llegó después» de varias sesiones CERRADAS en dos lecturas acotadas (+ una de los cobros para el aparato). Las sesiones abiertas
 * no tienen movimientos posteriores: se les contesta vacío sin leer.
 */
export async function llegoDespuesDe(
  db: Lector,
  venueId: string,
  sesiones: Array<{ id: string; status: string; overShort: Prisma.Decimal | number | string | null }>,
): Promise<Map<string, LoQueLlegoDespues>> {
  const cerradas = sesiones.filter(s => s.status === 'CLOSED')
  const resultado = new Map<string, LoQueLlegoDespues>()
  if (cerradas.length === 0) return resultado
  const ids = cerradas.map(s => s.id)
  const [eventos, sumas] = await Promise.all([
    db.cashDrawerEvent.findMany({
      where: { venueId, sessionId: { in: ids }, posteriorAlCierre: true },
      select: { sessionId: true, type: true, amount: true, createdAt: true, localId: true, createdByDeviceUid: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      // ponytail: un tope común para el lote; si una sesión llegara a pasarlo, la lista se acorta pero el total (abajo) no.
      take: LISTA_POR_SESION * ids.length,
    }),
    db.cashDrawerEvent.groupBy({
      by: ['sessionId', 'type'],
      where: { venueId, sessionId: { in: ids }, posteriorAlCierre: true },
      _sum: { amount: true },
      orderBy: [{ sessionId: 'asc' }, { type: 'asc' }],
      take: ids.length * Object.keys(CashDrawerEventType).length,
    }),
  ])
  const paymentIds = [...new Set(eventos.filter(e => !e.createdByDeviceUid).map(e => paymentIdDeLaLlave(e.localId)))].filter(
    (id): id is string => !!id,
  )
  const pagos =
    paymentIds.length > 0
      ? await db.payment.findMany({
          where: { venueId, id: { in: paymentIds } },
          select: { id: true, createdByDeviceUid: true },
          take: paymentIds.length,
        })
      : []
  const aparatoDelPago = new Map(pagos.map(p => [p.id, p.createdByDeviceUid]))
  for (const s of cerradas) {
    const bloque = armarLlegoDespues(
      s.overShort,
      eventos.filter(e => e.sessionId === s.id),
      aparatoDelPago,
    )
    // El total exacto, aunque la lista se haya acortado.
    const total = sumas
      .filter(g => g.sessionId === s.id)
      .reduce((t, g) => t.plus(new Decimal((g._sum.amount ?? 0).toString()).times(CON_SIGNO[g.type] ?? 0)), new Decimal(0))
    bloque.totalLlegoDespues = total.toDecimalPlaces(2).toNumber()
    bloque.diferenciaConLoQueLlego =
      s.overShort == null ? null : new Decimal(s.overShort.toString()).minus(total).toDecimalPlaces(2).toNumber()
    resultado.set(s.id, bloque)
  }
  return resultado
}

/** Vacío, para una sesión cerrada sin nada posterior (o cuando la lectura no aplica). */
export const NADA_LLEGO_DESPUES = (overShort: Prisma.Decimal | number | string | null | undefined): LoQueLlegoDespues =>
  armarLlegoDespues(overShort, [])
