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
import { utcTs } from '../../utils/sqlDates'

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
  /** Nombre de la Terminal que lo subió, o la del cobro si lo escribió el servidor; `null` si no se sabe («Aparato no disponible»). */
  aparato: string | null
  /** Aditivo: el id del movimiento (`CashDrawerEvent.id`); la tablet empata con él un movimiento suyo cuya llave perdió. */
  eventoId: string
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

/**
 * Codex v12 r1 #9: el candado por pago que comparten TODOS los que anotan un movimiento de un cobro (`srv-…`) y el barrido de avisos de
 * caja (`avisosDeCaja.ts`). Así el aviso «no entró a ninguna caja» nunca se guarda en medio de que su movimiento se escribe.
 * Varios pagos: en orden, para que dos escritores con pagos en común no se esperen en cruz. Orden de candados de quien anota: primero
 * la sesión (fila o `FOR UPDATE`), luego éstos; el barrido sólo toma éste y no espera a ninguna sesión: sin ciclo.
 */
export const llaveDelCandadoDelPago = (paymentId: string) => `aviso-caja:pago:${paymentId}`

export async function candadosDeLosPagos(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  localIds: Array<string | null | undefined>,
): Promise<void> {
  const pagos = [...new Set(localIds.map(paymentIdDeLaLlave).filter((id): id is string => !!id))].sort()
  for (const id of pagos) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${llaveDelCandadoDelPago(id)}))`
}

interface EventoTardio {
  id: string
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
      eventoId: e.id,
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
const SUMA_CON_SIGNO = Prisma.raw(`SUM(CASE WHEN type::text = 'PAY_OUT' THEN -amount ELSE amount END)`)

/**
 * Para cruzarlo con muchas cajas en UNA consulta (`CROSS JOIN LATERAL`): cuánto llegó después de cerrar, con signo, y si la caja tuvo algún
 * movimiento de dinero, tardío o no. `sesion` es el alias de la caja en quien llama.
 */
export const sqlMovimientosDeLaCaja = (sesion: 's') => Prisma.sql`(
  SELECT COALESCE(${SUMA_CON_SIGNO} FILTER (WHERE "posteriorAlCierre"), 0) AS "llegoDespues", COUNT(*) > 0 AS "tuvoMovimientos"
  FROM "CashDrawerEvent" WHERE "sessionId" = ${Prisma.raw(sesion)}.id AND type::text IN (${Prisma.join(TIPOS_CON_SIGNO)})
)`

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

type Lector = Pick<Prisma.TransactionClient, '$queryRaw'>

/** Qué página pedir: la siguiente de UNA sesión (`cursor` de su `llegoDespuesSiguiente`). Sin cursor, la primera de cada sesión. */
export interface PaginaDeLlegoDespues {
  sesionId?: string
  cursor?: string
}

/** Un renglón de la lectura única: el total de su sesión y, si hay, un movimiento de su página (con su cobro y su aparato ya resueltos). */
interface FilaTardia {
  sessionId: string
  total: Prisma.Decimal | number | string | null
  id: string | null
  type: CashDrawerEventType | null
  amount: Prisma.Decimal | number | string | null
  createdAt: Date | null
  localId: string | null
  aparato: string | null
  horaDelCobro: Date | null
}

/**
 * «Llegó después» de varias sesiones CERRADAS. Las sesiones abiertas no tienen movimientos posteriores: se les contesta vacío sin leer.
 *
 * Codex v12 r1 #11 y #13a: UNA sola consulta (una sola foto de la base): el total exacto de cada sesión y su página (`row_number` por
 * sesión, `LISTA_POR_SESION` + 1 para saber si hay más), con la hora del cobro y el nombre del aparato (#8: el que lo subió o el del
 * cobro, por `createdByDeviceUid` o por la terminal del pago; sin Terminal con nombre, `null`: nunca el identificador). Nunca una consulta por sesión.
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
  const despuesDelCursor =
    desde && pagina.sesionId
      ? Prisma.sql`AND (ev."sessionId" <> ${pagina.sesionId} OR (ev."createdAt", ev.id) > (${utcTs(desde.createdAt)}, ${desde.id}))`
      : Prisma.empty
  const filas = await db.$queryRaw<FilaTardia[]>`
    WITH ev AS (
      SELECT e.id, e."sessionId", e.type, e.amount, e."createdAt", e."localId", e."createdByDeviceUid"
      -- ve-posteriores: «Llegó después»: SÓLO lo posterior, aparte y debajo del corte
      FROM "CashDrawerEvent" e
      WHERE e."venueId" = ${venueId} AND e."sessionId" IN (${Prisma.join(ids)}) AND e."posteriorAlCierre" = true
        AND e.type::text IN (${Prisma.join(TIPOS_CON_SIGNO)})
    ),
    tot AS (
      SELECT "sessionId", ${SUMA_CON_SIGNO} AS total FROM ev GROUP BY "sessionId"
    ),
    pag AS (
      SELECT ev.*, row_number() OVER (PARTITION BY ev."sessionId" ORDER BY ev."createdAt", ev.id) AS rn
      FROM ev WHERE TRUE ${despuesDelCursor}
    )
    SELECT t."sessionId", t.total, f.id, f.type, f.amount, f."createdAt", f."localId",
           COALESCE(tu.name, tt.name) AS aparato,
           COALESCE(pay."clientCreatedAt", pay."createdAt") AS "horaDelCobro"
    FROM tot t
    LEFT JOIN pag f ON f."sessionId" = t."sessionId" AND f.rn <= ${LISTA_POR_SESION + 1}
    LEFT JOIN "Payment" pay ON pay."venueId" = ${venueId}
      AND pay.id = substring(f."localId" from '^srv-(?:cash-sale|refund|third-party):(.+)$')
    LEFT JOIN "Terminal" tu ON tu."venueId" = ${venueId} AND tu."deviceUid" = COALESCE(f."createdByDeviceUid", pay."createdByDeviceUid")
    LEFT JOIN "Terminal" tt ON tt.id = pay."terminalId" AND tt."venueId" = ${venueId}
    ORDER BY t."sessionId", f."createdAt", f.id
  `
  const porSesion = new Map<string, { total: Decimal; lista: FilaTardia[] }>()
  for (const f of filas) {
    const s = porSesion.get(f.sessionId) ?? { total: new Decimal((f.total ?? 0).toString()), lista: [] }
    if (f.id) s.lista.push(f)
    porSesion.set(f.sessionId, s)
  }
  for (const s of cerradas) {
    const datos = porSesion.get(s.id)
    const filasDeLaSesion = datos?.lista ?? []
    const hayMas = filasDeLaSesion.length > LISTA_POR_SESION
    const lista = hayMas ? filasDeLaSesion.slice(0, LISTA_POR_SESION) : filasDeLaSesion
    const cobros = new Map<string, DatosDelCobro>()
    const eventos = lista.map(f => {
      const paymentId = paymentIdDeLaLlave(f.localId)
      if (paymentId && f.horaDelCobro) cobros.set(paymentId, { aparato: null, hora: new Date(f.horaDelCobro) })
      // El aparato ya viene resuelto (el nombre de su Terminal, o null): va como el del movimiento.
      return {
        id: f.id!,
        type: f.type!,
        amount: f.amount ?? 0,
        createdAt: new Date(f.createdAt!),
        localId: f.localId,
        createdByDeviceUid: f.aparato,
      }
    })
    const bloque = armarLlegoDespues(s.overShort, eventos, cobros)
    bloque.llegoDespuesSiguiente = hayMas ? cursorDe(eventos[eventos.length - 1]) : null
    // El total exacto, aunque la lista venga en páginas.
    const total = datos?.total ?? new Decimal(0)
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
