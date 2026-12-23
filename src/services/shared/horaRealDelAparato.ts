/**
 * La hora REAL de una venta o un cobro hecho sin internet (encargo 18cc7f, hz:8024bc1c:D93, founder 16-nov «B», como Square).
 *
 * `Order.createdAt` y `Payment.createdAt` siguen siendo la hora de LLEGADA al servidor: ~25 reglas de dinero la leen así (corte de
 * efectivo, turnos, terminales, pago al personal, factura global; lista en
 * `docs/audit/2026-11-16-hora-real-sin-red/lectores-de-la-hora-de-llegada.md` del workspace) y NO se tocan. La hora del aparato va
 * aparte, en `clientCreatedAt` (Square: `Payment.created_at` = llegada y `offline_payment_details.client_created_at`), y sólo la
 * leen los REPORTES elegidos, con «hora real ?? llegada».
 *
 * 🔴 Invariante que los lectores necesitan: `llegada − 24 h < clientCreatedAt < llegada`, y `createdAt` a lo más una hora de la
 * llegada. Por eso un lector puede filtrar por la hora real con el índice de siempre (`venueId, createdAt`), ensanchado
 * `MARGEN_DE_LECTURA_ANTES_MS` hacia atrás y `MARGEN_DE_LECTURA_MS` hacia adelante.
 */
import { Prisma } from '@prisma/client'
import { utcTs } from '@/utils/sqlDates'
import { getContext } from '@/observability/executionContext'

/** Hasta cuánto antes de su llegada se acepta la hora del aparato (Square también da 24 h para subir un cobro sin red). */
export const VENTANA_HORA_DEL_APARATO_MS = 24 * 60 * 60 * 1000

/**
 * Cuánto ensancha un lector el rango de `createdAt` hacia ADELANTE: la ventana más una hora para lo que tarda la petición entre que
 * entra (`llegada`) y que se inserta la fila (`createdAt`).
 */
export const MARGEN_DE_LECTURA_MS = VENTANA_HORA_DEL_APARATO_MS + 60 * 60 * 1000

/**
 * Y hacia ATRÁS: una hora. Quien no tiene la llegada del controlador la toma dentro de la transacción, y `createdAt` puede salir unos
 * milisegundos ANTES que ella; sin este margen, un cobro cuyo reloj iba apenas adelantado podría quedar fuera de los dos días.
 */
export const MARGEN_DE_LECTURA_ANTES_MS = 60 * 60 * 1000

/** Epoch ms (número o texto de sólo dígitos), ISO o `Date` ⇒ `Date`; lo ilegible ⇒ `null`. */
function leerHora(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v
  if (typeof v === 'number') return Number.isFinite(v) ? new Date(v) : null
  if (typeof v === 'string' && v.trim() !== '') {
    const d = /^\d+$/.test(v) ? new Date(Number(v)) : new Date(v)
    return Number.isNaN(d.getTime()) ? null : d
  }
  return null
}

/**
 * La hora del aparato que se guarda en `clientCreatedAt`, o `null` (= la hora de llegada, como hoy).
 *
 * Sólo de la cola (`isOfflineReplay === true`); con una hora legible ESTRICTAMENTE antes de `llegada` y estrictamente después de
 * `llegada − 24 h`. Un reloj adelantado (hora ≥ llegada) o una hora más vieja que la ventana NO se recorta a la orilla: se descarta,
 * porque una orilla inventada también miente en el reporte. `llegada` es cuando ENTRÓ la petición.
 */
export function horaRealDelAparato(input: { isOfflineReplay?: boolean | null; createdAtLocal?: unknown }, llegada: Date): Date | null {
  if (input.isOfflineReplay !== true) return null
  const hora = leerHora(input.createdAtLocal)
  if (!hora) return null
  const t = hora.getTime()
  const l = llegada.getTime()
  if (!(t < l)) return null
  if (!(t > l - VENTANA_HORA_DEL_APARATO_MS)) return null
  return hora
}

/**
 * Codex código r3 · R3b: cuánto puede ir ADELANTADO el reloj del aparato para `capturadaAntesDeLlegar`. ANDROID manda la hora de captura
 * en toda venta de la reserva del efectivo, también la que sube al instante: un reloj unos minutos adelantado no la saca de la cola. No
 * abre nada: quien finge la cola ya puede poner cualquier hora pasada. Sólo esa decisión; `horaRealDelAparato` no la usa.
 */
export const TOLERANCIA_RELOJ_ADELANTADO_MS = 5 * 60 * 1000

/**
 * ¿La venta de la cola (`isOfflineReplay === true`) dice cuándo se capturó, con una hora legible antes de `llegada` (o adelantada menos de
 * `TOLERANCIA_RELOJ_ADELANTADO_MS`)? Como `horaRealDelAparato` pero sin el piso de 24 h: no fecha nada; sólo dice que la venta pudo
 * ocurrir antes de llegar (una cola que tardó un fin de semana también ya ocurrió). Tarjeta de sellos, Codex código r2 · R3.
 */
export function capturadaAntesDeLlegar(input: { isOfflineReplay?: boolean | null; createdAtLocal?: unknown }, llegada: Date): boolean {
  if (input.isOfflineReplay !== true) return false
  const hora = leerHora(input.createdAtLocal)
  return hora !== null && hora.getTime() < llegada.getTime() + TOLERANCIA_RELOJ_ADELANTADO_MS
}

/**
 * La LLEGADA de la petición: cuando entró al servidor (la estampa `requestLogger` en el contexto, antes de middlewares, candados o
 * colas). Todos los escritores la usan, para que la ventana de 24 h no dependa de cuánto tardó el procesamiento (Codex D93 r2 #2 y
 * r3: la pasada exhaustiva de esa familia). Fuera de una petición (un job, una prueba), la que dé quien llama, o ahora.
 */
export function llegadaDeLaPeticion(siNoHay?: Date): Date {
  const t = getContext()?.llegadaAt
  return typeof t === 'number' && Number.isFinite(t) ? new Date(t) : (siNoHay ?? new Date())
}

/** Con el reloj del aparato en la mano se le cree una semana: el local cerró sin internet y no subió nada hasta después de descansar. */
const ESPERA_CON_SU_RELOJ_MS = 7 * VENTANA_HORA_DEL_APARATO_MS

/**
 * A qué hora se hizo en el aparato lo que llega ahora (hz:nube0000:na45839e), aunque su reloj esté corrido: la llegada menos lo que
 * esperó en él, y esa espera la miden dos horas del MISMO reloj. Sin `x-device-time` se le cree al aparato, y sólo 24 h. Si la espera
 * no cabe en la ventana (o la hora no se lee), `null`: no se sabe.
 */
export function horaDelToque(createdAtLocal: unknown): Date | null {
  const tocada = leerHora(createdAtLocal)
  if (!tocada) return null
  const llegada = llegadaDeLaPeticion().getTime()
  const reloj = getContext()?.relojDelAparato
  const espera = (reloj ?? llegada) - tocada.getTime()
  const tope = reloj === undefined ? VENTANA_HORA_DEL_APARATO_MS : ESPERA_CON_SU_RELOJ_MS
  return espera >= 0 && espera < tope ? new Date(llegada - espera) : null
}

/**
 * La misma hora, para la tarjeta que la terminal registra tarde: en vez de `createdAtLocal`, que le movería la fecha a la lealtad, manda
 * cuántos ms pasaron en su reloj desde que abrió el intento (`edadDelIntentoMs`). Llega sin validar: lo que no es una edad, `null`.
 */
export function horaPorEdad(edad: unknown): Date | null {
  const creible = typeof edad === 'number' && Number.isInteger(edad) && edad >= 0 && edad < ESPERA_CON_SU_RELOJ_MS
  return creible ? new Date(llegadaDeLaPeticion().getTime() - edad) : null
}

/**
 * La hora de una marca de cocina sobre una comanda que entró a las `entro`, o `null`: un toque más de un minuto ANTES de que la comanda
 * existiera no es creíble; uno apenas antes (dos aparatos) queda en la entrada.
 */
export function marcaCreible(hora: Date | null | undefined, entro: Date): Date | null {
  return hora && hora.getTime() >= entro.getTime() - 60_000 ? new Date(Math.max(hora.getTime(), entro.getTime())) : null
}

/** La hora de la marca que llega ahora: la de su toque o, si no se supo o no se cree, la llegada. */
export function horaDeLaMarca(entro: Date): Date {
  return marcaCreible(getContext()?.toque?.hora, entro) ?? llegadaDeLaPeticion()
}

/** `{ clientCreatedAt }` para un `create`, o `{}` (la llamada queda idéntica a la de hoy). */
export function conHoraRealDelAparato(
  input: { isOfflineReplay?: boolean | null; createdAtLocal?: unknown },
  llegada: Date,
): { clientCreatedAt?: Date } {
  const hora = horaRealDelAparato(input, llegada)
  return hora ? { clientCreatedAt: hora } : {}
}

/**
 * Filtro Prisma «la hora real cae en [desde, hasta]», ENVOLVIENDO el `where` que ya tenías en un `AND` (nunca se mezcla con sus
 * propias llaves `OR`/`AND`, como las del filtro por tipo de tarjeta). El `createdAt` ensanchado deja que Postgres use el índice
 * `(venueId, createdAt)`; la condición exacta es la del `OR`. Sin `desde` o sin `hasta` (`null`), ese lado queda abierto, como un
 * `createdAt: { gte }` a secas (D4).
 */
export function dondeHoraRealEntre<W extends object>(where: W, desde: Date | null, hasta: Date | null): { AND: [W, RangoDeHoraReal] } {
  const rango: Rango = { ...(desde && { gte: desde }), ...(hasta && { lte: hasta }) }
  const ensanchado: Rango = {
    ...(desde && { gte: new Date(desde.getTime() - MARGEN_DE_LECTURA_ANTES_MS) }),
    ...(hasta && { lte: new Date(hasta.getTime() + MARGEN_DE_LECTURA_MS) }),
  }
  return { AND: [where, { createdAt: ensanchado, OR: [{ clientCreatedAt: rango }, { clientCreatedAt: null, createdAt: rango }] }] }
}

type Rango = { gte?: Date; lte?: Date }
/** La forma del filtro de `dondeHoraRealEntre`: sólo `createdAt` y `clientCreatedAt`, que tienen `Order` y `Payment` (D4: también órdenes). */
type RangoDeHoraReal = { createdAt: Rango; OR: [{ clientCreatedAt: Rango }, { clientCreatedAt: null; createdAt: Rango }] }

/** Texto SQL de la hora real de la fila (`alias` vacío = columnas sin calificar). */
export function sqlHoraReal(alias = ''): string {
  const a = alias ? `${alias}.` : ''
  return `COALESCE(${a}"clientCreatedAt", ${a}"createdAt")`
}

/**
 * Texto SQL «la hora real cae en [desde, hasta]» para `$queryRawUnsafe`. `desde` y `hasta` son expresiones `timestamp` sin zona
 * en UTC ya armadas por quien llama (p. ej. `utcTsParam(2)` o `$2::timestamp`): este texto no interpola valores, sólo las repite.
 */
export function sqlRangoHoraReal(alias: string, desde: string, hasta: string): string {
  const a = alias ? `${alias}.` : ''
  const horas = MARGEN_DE_LECTURA_MS / (60 * 60 * 1000)
  const horasAntes = MARGEN_DE_LECTURA_ANTES_MS / (60 * 60 * 1000)
  return (
    `${a}"createdAt" >= (${desde}) - INTERVAL '${horasAntes} hours' AND ${a}"createdAt" <= (${hasta}) + INTERVAL '${horas} hours'` +
    ` AND ${sqlHoraReal(alias)} >= ${desde} AND ${sqlHoraReal(alias)} <= ${hasta}`
  )
}

/** Rango inclusivo para `$queryRaw` con plantilla. Con `hasta: null`, no se pone techo al reporte. */
export function sqlRangoHoraRealSql(alias: string, desde: Date, hasta: Date | null): Prisma.Sql {
  const a = alias ? `${alias}.` : ''
  const llegada = Prisma.raw(`${a}"createdAt"`)
  const real = Prisma.raw(sqlHoraReal(alias))
  const antes = Prisma.raw(`INTERVAL '${MARGEN_DE_LECTURA_ANTES_MS / (60 * 60 * 1000)} hours'`)
  if (hasta === null) return Prisma.sql`${llegada} >= ${utcTs(desde)} - ${antes} AND ${real} >= ${utcTs(desde)}`

  const despues = Prisma.raw(`INTERVAL '${MARGEN_DE_LECTURA_MS / (60 * 60 * 1000)} hours'`)
  return Prisma.sql`${llegada} >= ${utcTs(desde)} - ${antes} AND ${llegada} <= ${utcTs(hasta)} + ${despues} AND ${real} >= ${utcTs(desde)} AND ${real} <= ${utcTs(hasta)}`
}
