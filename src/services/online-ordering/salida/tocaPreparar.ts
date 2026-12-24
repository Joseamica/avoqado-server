import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import logger from '@/config/logger'
import { EXCHANGE_REFUND_ROLE } from '@/services/exchanges/exchangeMarks'
import { isValidOrderingHours, isWithinHours, proximaApertura } from '../hours'
import { clasesDeSalida, plazoDe, type ClaseDeSalida, type PlazosDeSalida } from './proyeccion'
import { ultimaDevolucion, ventaDevuelta } from './ventaDevuelta'
import { horaDePreparar, ventanaDeSalida } from './ventanaDeSalida'

/** Lo que hay que revisar antes de prepararlo. Viaja como dato porque la barra y la clienta leen textos distintos. */
export type AvisoDeSalida = 'CLASE_CANCELADA' | 'BARRA_CERRADA' | 'CON_DEVOLUCION'

const PARA_LA_BARRA: Record<AvisoDeSalida, string> = {
  CLASE_CANCELADA: 'Clase cancelada: confirma antes de preparar',
  BARRA_CERRADA: 'Su clase termina con la barra cerrada: confirma antes de preparar',
  CON_DEVOLUCION: 'Tiene devolución: revisa qué se prepara',
}

/** Lo que leen la caja, el papel y la pantalla de cocina; `null` si no hay nada que revisar. A la clienta no se le manda. */
export const textoParaLaBarra = (avisos: AvisoDeSalida[]): string | null => avisos.map(a => PARA_LA_BARRA[a]).join(' · ') || null

export interface EsperaDeSalida {
  /** A qué hora sale a la cocina; `null` sólo si la reserva o su clase ya no existen: toca ya. */
  sale: Date | null
  /** Su clase de hoy; cancelada, con la hora que tenía. `undefined` sólo si la reserva o su clase ya no existen. */
  hoy: PlazosDeSalida | undefined
  /** Esa salida como la lee la barra (`HH:mm`, en la zona del negocio); no viene si no hay clase o su zona no se entiende. */
  hora?: string
  /** La zona del negocio, para saber si salió otro día; viene con `hora`. */
  zona?: string
  /** Primero el de su clase (cancelada o, si sigue en pie, barra cerrada) y luego el de la devolución; vacío si no hay nada que revisar. */
  avisos: AvisoDeSalida[]
  /** La venta se devolvió completa: ya no se prepara. */
  devuelta: boolean
  /** Su venta trae el crédito de un «Cambio»: queda en cero sin que a ella le regresaran dinero. */
  conCambio: boolean
  /** Cuándo se le devolvió dinero por última vez, aunque fuera en parte; `null` si nunca. */
  ultimaDevolucion: Date | null
  /** Su clase, o su lugar en ella, se canceló. */
  cancelada: boolean
  /** Y ella pagó antes de que se cancelara. Falso si no quedó una de las dos horas. */
  pagoAntes: boolean
}

/**
 * La nota que leen el papel, la caja y la pantalla de cocina: lo que hay que revisar, para qué salida es y lo que pidió ella. La hora va
 * sólo si salió a su hora: la barra lo recibe unos minutos antes y, sin ella, la llama y nadie contesta; el que salió antes («Preparar ya»)
 * es de quien ya está ahí. Si sale otro día (cobro sin internet que sube tarde, barra cerrada) dice de cuál, o parecería de hoy. Devuelta completa cuando ya se había soltado, lo dice igual que la parcial: la barra puede tenerlo en la mano. Se
 * arma al leer y no se guarda. Lo que no es de salida se queda con su nota tal cual.
 */
export function notaDeSalida(e: EsperaDeSalida | undefined, arrivedAt: Date | null, nota: string | null): string | null {
  if (!e) return nota
  const aSuHora = e.hora && e.sale && arrivedAt && arrivedAt >= e.sale
  const avisos: AvisoDeSalida[] = e.devuelta && arrivedAt ? ['CON_DEVOLUCION'] : e.avisos
  return [textoParaLaBarra(avisos), aSuHora && paraCualSalida(e, arrivedAt), nota].filter(Boolean).join(' · ') || null
}

function paraCualSalida({ hora, zona, hoy }: EsperaDeSalida, solto: Date): string {
  const dia = (d: Date) => formatInTimeZone(d, zona!, 'yyyy-MM-dd')
  return dia(solto) === dia(hoy!.salida)
    ? `Para la salida de las ${hora}`
    : `Para la salida del ${formatInTimeZone(hoy!.salida, zona!, 'EEEE d', { locale: es })} a las ${hora}`
}

/** ¿Ya toca el que se pagó antes y espera? */
export const tocaPreparar = (e: EsperaDeSalida, ahora: Date): boolean => !e.sale || e.sale <= ahora

/**
 * ¿Toca al pagarlo? También si su clase ya terminó, aunque el horario diga que la barra está cerrada, o si pagó cuando ya estaba cancelada:
 * está en la barra y ya no va a entrar a nada. Quien pagó antes de que se cancelara conserva su hora, aunque su cobro suba después. Cancelada
 * y devuelta completa no: «aceptar» la cierra sin prepararla.
 */
export const tocaAlPagar = (e: EsperaDeSalida, ahora: Date): boolean =>
  tocaPreparar(e, ahora) || (e.cancelada && !e.devuelta && !e.pagoAntes) || (!!e.hoy && e.hoy.salida <= ahora)

/**
 * Shake al salir (hz:a5bfc2b4:D1): a qué hora sale a la cocina cada pedido ya pagado, y con qué avisos. La hora no depende de cuándo se
 * pregunte: si dependiera, con la barra abierta en ese momento saldría horas antes de su clase. Dos lecturas por página, de uno o de varios
 * negocios, y sólo lee. Lo ya pagado nunca se queda sin hora: lo que no se entiende sale a la de su clase, y si falla la base, truena
 * (quien llama reintenta). Lo que no es de salida no está en el mapa.
 */
export async function esperasDeSalida(
  db: Prisma.TransactionClient,
  filas: Array<{ id: string; venueId: string; orderId: string; salidaDeReservaId: string | null }>,
): Promise<Map<string, EsperaDeSalida>> {
  const deSalida = filas.filter(f => f.salidaDeReservaId)
  if (deSalida.length === 0) return new Map()
  const clases = new Map((await clasesDeSalida(db, deSalida)).map(c => [c.id, c]))
  const ventas = new Map((await leerVentas(db, deSalida)).map(v => [v.orderId, v]))
  const registrados = new Set<string>()
  return new Map(
    deSalida.map(f => {
      const [clase, venta] = [clases.get(f.id), ventas.get(f.orderId)]
      const deSuClase = clase ? horaDeSalir(clase, f.venueId, registrados) : { sale: null, hoy: undefined, avisos: [] }
      const { devuelta, conCambio, ultimaDevolucion } = venta ?? { devuelta: false, conCambio: false, ultimaDevolucion: null }
      const deLaVenta: AvisoDeSalida[] = ultimaDevolucion ? ['CON_DEVOLUCION'] : []
      // Devuelta completa ya no se prepara: no hay nada que revisar.
      const avisos = devuelta ? [] : [...deSuClase.avisos, ...deLaVenta]
      const pagoAntes = !!venta?.pagadaEn && !!clase?.canceladaEn && venta.pagadaEn < clase.canceladaEn
      return [f.id, { ...deSuClase, avisos, devuelta, conCambio, ultimaDevolucion, cancelada: !!clase && !clase.enPie, pagoAntes }]
    }),
  )
}

/**
 * ¿Este pedido de salida, pagado y todavía sin aceptar, espera su hora (`tocaAlPagar`)? El que ya espera se rige por `tocaPreparar`. El que
 * no es de salida no lee nada.
 */
export async function esperaSuHora(
  db: Prisma.TransactionClient,
  p: { id: string; venueId: string; orderId: string; salidaDeReservaId: string | null; arrivedAt: Date | null },
  ahora: Date,
): Promise<boolean> {
  if (!p.salidaDeReservaId || p.arrivedAt) return false
  return !tocaAlPagar((await esperasDeSalida(db, [p])).get(p.id)!, ahora)
}

/** Su `horaDePreparar`; con la barra cerrada a esa hora, cuando abra, aunque ella ya se haya ido. */
function horaDeSalir(
  c: ClaseDeSalida,
  venueId: string,
  registrados: Set<string>,
): Pick<EsperaDeSalida, 'sale' | 'hoy' | 'hora' | 'zona' | 'avisos'> {
  const quiere = horaDePreparar(c)
  const cancelada: AvisoDeSalida[] = c.enPie ? [] : ['CLASE_CANCELADA']
  let hora: string | undefined
  try {
    hora = formatInTimeZone(c.salida, c.timezone, 'HH:mm')
    if (c.hours && !isValidOrderingHours(c.hours)) throw new Error('El horario de la tienda no se puede leer')
    // Sin horario no hay restricción: a su hora. Y si no abre en 7 días, a su salida: tarde o temprano sale.
    const sale =
      !c.hours || isWithinHours(c.hours, quiere, c.timezone) ? quiere : (proximaApertura(c.hours, quiere, c.timezone) ?? c.salida)
    const cerrada = c.enPie && !isWithinHours(c.hours, c.salida, c.timezone)
    return { sale, hoy: plazoDe(c, ventanaDeSalida(c)), hora, zona: c.timezone, avisos: cerrada ? ['BARRA_CERRADA'] : cancelada }
  } catch (error) {
    // Una vez por negocio: todos sus pedidos comparten horario y zona.
    if (!registrados.has(venueId)) {
      registrados.add(venueId)
      logger.error('[OnlineOrdering] horario o zona ilegibles: sus pedidos de salida salen a la hora de su clase', {
        venueId,
        timezone: c.timezone,
        error: error instanceof Error ? error.message : String(error),
      })
    }
    return { sale: quiere, hoy: plazoDe(c, null), hora, zona: c.timezone, avisos: cancelada }
  }
}

/**
 * De la venta de cada pedido: cuándo pagó ella (la hora del aparato si le cobró sin red; anterior al pedido no es creíble: reloj atrasado),
 * si se devolvió completa, si trae un «Cambio» y su última devolución.
 */
const leerVentas = (db: Prisma.TransactionClient, filas: Array<{ venueId: string; orderId: string }>) =>
  db.$queryRaw<
    Array<{ orderId: string; pagadaEn: Date | null; devuelta: boolean; conCambio: boolean; ultimaDevolucion: Date | null }>
  >(Prisma.sql`
    SELECT o.id AS "orderId",
      CASE WHEN o."loyaltySaleAt" >= o."createdAt" THEN o."loyaltySaleAt" ELSE o."loyaltyEligibleAt" END AS "pagadaEn",
      (${ventaDevuelta}) AS devuelta, ${ultimaDevolucion} AS "ultimaDevolucion",
      EXISTS (
        SELECT 1 FROM "Payment" p WHERE p."orderId" = o.id AND p."venueId" = o."venueId" AND p.status = 'COMPLETED'
          AND p.type = 'REFUND' AND p."processorData"->'exchange'->>'role' = ${EXCHANGE_REFUND_ROLE.CREDIT}
      ) AS "conCambio"
    FROM unnest(${filas.map(f => f.orderId)}::text[], ${filas.map(f => f.venueId)}::text[]) AS f("orderId", "venueId")
    JOIN "Order" o ON o.id = f."orderId" AND o."venueId" = f."venueId"`)
