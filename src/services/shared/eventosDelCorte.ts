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
import { BadRequestError } from '../../errors/AppError'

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
  /**
   * La hora del COBRO, ISO (B9): si el movimiento sale de un pago (llave `srv-…`), la hora en que el aparato cobró
   * (`Payment.clientCreatedAt`) o, sin ella, la del pago (`Payment.createdAt`); si no hay pago, la del movimiento.
   */
  hora: string
  /** Cuándo se registró el movimiento en la caja (`createdAt`), ISO. */
  horaDeRegistro: string
  llave: string | null
  /** El aparato que lo subió, o el del cobro si lo escribió el servidor; `null` si no se sabe. */
  aparato: string | null
}

export interface LoQueLlegoDespues {
  /** Una página de la sesión (a lo más `LISTA_POR_SESION`), de la más vieja a la más nueva. */
  llegoDespues: MovimientoQueLlegoDespues[]
  /** Cursor opaco de la página siguiente de ESTA sesión (`?sesionId=<id>&llegoDespuesCursor=<cursor>`); `null` = no hay más. */
  llegoDespuesSiguiente: string | null
  /** Exacto: la suma de TODO lo posterior de la sesión, aunque la lista venga en páginas. */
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
  id?: string
  type: CashDrawerEventType
  amount: Prisma.Decimal | number | string
  createdAt: Date
  localId: string | null
  createdByDeviceUid: string | null
}

/** Lo que se sabe del cobro detrás de un movimiento: su aparato y su hora (la del aparato si la hubo, si no la del pago). */
export interface DatosDelCobro {
  aparato: string | null
  hora: Date
}

/** Puro: arma el bloque «Llegó después» de UNA sesión (una página; el total y el cursor los pone `llegoDespuesDe`). */
export function armarLlegoDespues(
  overShort: Prisma.Decimal | number | string | null | undefined,
  eventos: EventoTardio[],
  cobros: Map<string, DatosDelCobro> = new Map(),
): LoQueLlegoDespues {
  let total = new Decimal(0)
  const llegoDespues: MovimientoQueLlegoDespues[] = []
  for (const e of eventos) {
    const signo = CON_SIGNO[e.type]
    if (!signo) continue
    const monto = new Decimal(e.amount.toString()).times(signo)
    total = total.plus(monto)
    const paymentId = paymentIdDeLaLlave(e.localId)
    const cobro = paymentId ? cobros.get(paymentId) : undefined
    llegoDespues.push({
      tipo: e.type,
      monto: monto.toDecimalPlaces(2).toNumber(),
      hora: (cobro?.hora ?? e.createdAt).toISOString(),
      horaDeRegistro: e.createdAt.toISOString(),
      llave: e.localId,
      aparato: e.createdByDeviceUid ?? cobro?.aparato ?? null,
    })
  }
  return {
    llegoDespues,
    llegoDespuesSiguiente: null,
    totalLlegoDespues: total.toDecimalPlaces(2).toNumber(),
    diferenciaConLoQueLlego: overShort == null ? null : new Decimal(overShort.toString()).minus(total).toDecimalPlaces(2).toNumber(),
  }
}

/** Tope de movimientos tardíos por página y por sesión (los totales no se recortan: salen de la base). */
export const LISTA_POR_SESION = 200

const TIPOS_CON_SIGNO = Object.keys(CON_SIGNO) as CashDrawerEventType[]

/** Cursor opaco `(createdAt, id)` del último renglón de una página. */
function cursorDe(e: { createdAt: Date; id: string }): string {
  return Buffer.from(JSON.stringify([e.createdAt.toISOString(), e.id])).toString('base64url')
}

function leerCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const [hora, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    const createdAt = new Date(hora)
    if (typeof hora === 'string' && typeof id === 'string' && id && !isNaN(createdAt.getTime())) return { createdAt, id }
  } catch {
    // cae al 400 de abajo
  }
  throw new BadRequestError('llegoDespuesCursor no es válido', 'LLEGO_DESPUES_CURSOR_INVALIDO')
}

type Lector = Pick<Prisma.TransactionClient, 'cashDrawerEvent' | 'payment'>

/** Qué página pedir: la siguiente de UNA sesión (`cursor` de su `llegoDespuesSiguiente`). Sin cursor, la primera de cada sesión. */
export interface PaginaDeLlegoDespues {
  sesionId?: string
  cursor?: string
}

/**
 * «Llegó después» de varias sesiones CERRADAS. Las sesiones abiertas no tienen movimientos posteriores: se les contesta vacío sin leer.
 *
 * Lecturas: una suma por sesión y tipo (el total exacto y quién tiene algo), una página por cada sesión que SÍ tiene algo posterior
 * (cada una con su propio tope: nunca se comparten entre cortes) y una de los cobros (aparato y hora).
 */
export async function llegoDespuesDe(
  db: Lector,
  venueId: string,
  sesiones: Array<{ id: string; status: string; overShort: Prisma.Decimal | number | string | null }>,
  pagina: PaginaDeLlegoDespues = {},
): Promise<Map<string, LoQueLlegoDespues>> {
  if (pagina.cursor && !pagina.sesionId) throw new BadRequestError('llegoDespuesCursor necesita sesionId', 'LLEGO_DESPUES_CURSOR_INVALIDO')
  const desde = pagina.cursor ? leerCursor(pagina.cursor) : null
  const cerradas = sesiones.filter(s => s.status === 'CLOSED')
  const resultado = new Map<string, LoQueLlegoDespues>()
  if (cerradas.length === 0) return resultado
  const ids = cerradas.map(s => s.id)
  const sumas = await db.cashDrawerEvent.groupBy({
    by: ['sessionId', 'type'],
    where: { venueId, sessionId: { in: ids }, posteriorAlCierre: true },
    _sum: { amount: true },
    orderBy: [{ sessionId: 'asc' }, { type: 'asc' }],
    take: ids.length * Object.keys(CashDrawerEventType).length,
  })
  const conAlgo = [...new Set(sumas.map(g => g.sessionId))]
  // ponytail: una consulta por sesión CON algo posterior (casi siempre 0 o 1 por página; a lo más el tamaño de la página, ≤ 100).
  // Si un historial llegara a traer muchas, un `ROW_NUMBER() OVER (PARTITION BY "sessionId")` las junta en una.
  const paginas = await Promise.all(
    conAlgo.map(sessionId =>
      db.cashDrawerEvent.findMany({
        where: {
          venueId,
          sessionId,
          posteriorAlCierre: true,
          type: { in: TIPOS_CON_SIGNO },
          ...(desde && sessionId === pagina.sesionId
            ? { OR: [{ createdAt: { gt: desde.createdAt } }, { createdAt: desde.createdAt, id: { gt: desde.id } }] }
            : {}),
        },
        select: { id: true, sessionId: true, type: true, amount: true, createdAt: true, localId: true, createdByDeviceUid: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: LISTA_POR_SESION + 1,
      }),
    ),
  )
  const porSesion = new Map(conAlgo.map((id, i) => [id, paginas[i]]))
  const paymentIds = [...new Set(paginas.flat().map(e => paymentIdDeLaLlave(e.localId)))].filter((id): id is string => !!id)
  const pagos =
    paymentIds.length > 0
      ? await db.payment.findMany({
          where: { venueId, id: { in: paymentIds } },
          select: { id: true, createdByDeviceUid: true, clientCreatedAt: true, createdAt: true },
          take: paymentIds.length,
        })
      : []
  const cobros = new Map<string, DatosDelCobro>(
    pagos.map(p => [p.id, { aparato: p.createdByDeviceUid, hora: p.clientCreatedAt ?? p.createdAt }]),
  )
  for (const s of cerradas) {
    const filas = porSesion.get(s.id) ?? []
    const hayMas = filas.length > LISTA_POR_SESION
    const lista = hayMas ? filas.slice(0, LISTA_POR_SESION) : filas
    const bloque = armarLlegoDespues(s.overShort, lista, cobros)
    bloque.llegoDespuesSiguiente = hayMas ? cursorDe(lista[lista.length - 1]) : null
    // El total exacto, aunque la lista venga en páginas.
    const total = sumas
      .filter(g => g.sessionId === s.id)
      .reduce((t, g) => t.plus(new Decimal((g._sum?.amount ?? 0).toString()).times(CON_SIGNO[g.type] ?? 0)), new Decimal(0))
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
