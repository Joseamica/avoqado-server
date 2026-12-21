import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { shouldRetryDbConnectionError } from '@/utils/retry'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { utcTs } from '@/utils/sqlDates'
import { tomarGuardado } from '../alLlegar/tomarGuardado'
import { guardadoVivo } from '../alLlegar/vivo'
import { EXPIRY_BATCH_SIZE, SALIDA_SIN_BARRA_CIERRA_MIN, SALIDA_TECHO_MIN_HORAS, SALIDA_VIGENCIA_HORAS } from '../constants'
import { leerFoliosDeSalida, type CursorDeVencer } from '../folios.service'
import { expireOnlineOrder } from '../transitions.service'
import type { ReadCandidates, Reloj } from '../types'
import { plazosDeFolios, plazosDeSalida, type PlazosDeSalida } from './proyeccion'

/**
 * Shake al salir (hz:a5bfc2b4:D1): el ÚNICO que da por terminado un pedido de salida sin pagar, en el trabajo de cada 30 s y siempre con la
 * clase de HOY. Escribe sólo si algo cambia; con dinero vivo o con un cobro en curso no toca nada (`leerFoliosDeSalida`, y otra vez bajo el
 * candado). Devuelve cuántos cambió.
 */
export async function ajustarSalidas(reloj: Reloj, readCandidates: ReadCandidates = read => read()): Promise<number> {
  const guardados = await porPaginas({
    readCandidates,
    leer: despues => leerGuardados(reloj(), despues),
    llave: g => g.valeHasta,
    proyectar: filas => plazosDeSalida(prisma, filas),
    ajustar: (g, hoy) => ajustarGuardado(g, hoy, reloj),
  })
  const folios = await porPaginas({
    readCandidates,
    leer: leerFoliosDeSalida,
    llave: f => f.acceptDeadlineAt,
    proyectar: filas => plazosDeFolios(prisma, filas),
    ajustar: (f, plazo) => ajustarFolio(f, plazo!.pagarAntesDe, reloj),
  })
  if (guardados + folios > 0) logger.info('[OnlineOrdering] pedidos de salida puestos al día con su clase', { guardados, folios })
  return guardados + folios
}

/**
 * Todas las páginas, por llave estable (fecha, id). Sin tope a propósito: sólo entra lo vivo, que ya acota la barra de cada negocio, y un
 * tope dejaría a los últimos sin revisar en todas las pasadas. Uno que truena se registra y la pasada sigue.
 */
async function porPaginas<F extends { id: string; venueId: string }, P>(o: {
  readCandidates: ReadCandidates
  leer: (despues: CursorDeVencer | null) => Promise<F[]>
  llave: (fila: F) => Date
  proyectar: (filas: F[]) => Promise<Map<string, P>>
  ajustar: (fila: F, hoy: P | undefined) => Promise<boolean>
}): Promise<number> {
  let cambiados = 0
  let despues: CursorDeVencer | null = null
  for (;;) {
    const cursor: CursorDeVencer | null = despues
    const { filas, pagina } = await o.readCandidates(async () => {
      const filas = await o.leer(cursor)
      // Un negocio con sus datos rotos (zona, horario) tumba la página entera: entonces cada fila se proyecta sola y sólo truena la suya.
      const pagina = await o.proyectar(filas).catch((error: unknown) => {
        if (shouldRetryDbConnectionError(error)) throw error
        return null
      })
      return { filas, pagina }
    })
    for (const fila of filas) {
      try {
        if (await o.ajustar(fila, (pagina ?? (await o.proyectar([fila]))).get(fila.id))) cambiados += 1
      } catch (error) {
        logger.error('[OnlineOrdering] no se pudo poner al día un pedido de salida (la pasada sigue)', {
          id: fila.id,
          venueId: fila.venueId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (filas.length < EXPIRY_BATCH_SIZE) return cambiados
    const ultima = filas[filas.length - 1]
    despues = { at: o.llave(ultima), id: ultima.id }
  }
}

type GuardadoVivo = { id: string; venueId: string; salidaDeReservaId: string; valeHasta: Date }

/**
 * ponytail: recorre entero el índice (venueId, status, valeHasta) para quedarse con lo vivo: 2–3 ms por página medidos con 100,000
 * guardados. Si algún día pesa, índice parcial (valeHasta, id) de los de salida que siguen GUARDADO: 0.05 ms medidos.
 */
const leerGuardados = (now: Date, despues: CursorDeVencer | null) => prisma.$queryRaw<GuardadoVivo[]>`
    SELECT id, "venueId", "salidaDeReservaId", "valeHasta" FROM "OnlineOrderGuardado"
    WHERE "salidaDeReservaId" IS NOT NULL AND status = 'GUARDADO'
      AND ${despues ? Prisma.sql`("valeHasta", id) > (${utcTs(despues.at)}, ${despues.id})` : Prisma.sql`"valeHasta" > ${utcTs(now)}`}
    ORDER BY "valeHasta" ASC, id ASC
    LIMIT ${EXPIRY_BATCH_SIZE}`

/**
 * Lo que le toca a un guardado vivo: sin clase en pie, CANCELADO; con clase pero sin barra a esa hora, espera a que corrijan el horario o la
 * clase, y si a SALIDA_SIN_BARRA_CIERRA_MIN de empezar sigue igual, CANCELADO; ya cerró la barra de ese día, no vale después de ahora (queda
 * VENCIDO y nunca se renueva); si la clase sigue y a su techo le queda poco, se alarga. `null`: nada.
 */
function cambioDelGuardado(
  valeHasta: Date,
  hoy: PlazosDeSalida | undefined,
  now: Date,
): Pick<Prisma.OnlineOrderGuardadoUpdateInput, 'status' | 'cerradoAt' | 'valeHasta'> | null {
  const yaNoAlcanza = hoy?.sinBarra && hoy.empieza.getTime() - now.getTime() <= SALIDA_SIN_BARRA_CIERRA_MIN * 60_000
  if (!hoy || yaNoAlcanza) return { status: 'CANCELADO', cerradoAt: now }
  if (hoy.cierre <= now) return { valeHasta: now }
  const techo = new Date(hoy.salida.getTime() + SALIDA_VIGENCIA_HORAS * 3_600_000)
  const queda = valeHasta.getTime() - now.getTime()
  return queda < SALIDA_TECHO_MIN_HORAS * 3_600_000 && techo > valeHasta ? { valeHasta: techo } : null
}

/** Con los candados de «Ya llegó» y cancelar, y la clase leída otra vez bajo ellos: el que llegó primero decide. */
async function ajustarGuardado(fila: GuardadoVivo, hoy: PlazosDeSalida | undefined, reloj: Reloj): Promise<boolean> {
  if (!cambioDelGuardado(fila.valeHasta, hoy, reloj())) return false
  return withDeadlockRetry(
    async tx => {
      const g = await tomarGuardado(tx, fila.venueId, fila.id)
      const now = reloj()
      if (!g || !guardadoVivo(g, now)) return false
      const cambio = cambioDelGuardado(g.valeHasta, (await plazosDeSalida(tx, [g])).get(g.id), now)
      if (!cambio) return false
      await tx.onlineOrderGuardado.update({ where: { id: g.id }, data: cambio })
      if (cambio.status) {
        await tx.activityLog.create({
          data: {
            action: 'ONLINE_ORDER_CANCELLED_CLASS',
            entity: 'OnlineOrderGuardado',
            entityId: g.id,
            staffId: null,
            venueId: g.venueId,
            data: { folio: g.folio },
          },
        })
      }
      return true
    },
    { etiqueta: 'ajustarSalidas', ...ORDER_LOCK_WAIT_BUDGET },
  )
}

type FolioDeSalida = Awaited<ReturnType<typeof leerFoliosDeSalida>>[number]

/**
 * Un folio ya abierto nunca se cancela porque cancelaron la clase (ella está en la barra): vence en su plazo de hoy, con la transición de
 * siempre, que bajo el candado de la orden relee el dinero, el cobro en curso y ese mismo plazo.
 */
async function ajustarFolio(f: FolioDeSalida, pagarAntesDe: Date, reloj: Reloj): Promise<boolean> {
  if (pagarAntesDe <= reloj()) {
    const plazoDeHoy = async (tx: Prisma.TransactionClient) => (await plazosDeFolios(tx, [f])).get(f.id)!.pagarAntesDe
    return (await expireOnlineOrder({ venueId: f.venueId, orderId: f.orderId, reloj, plazoDeHoy })).outcome === 'OK'
  }
  if (pagarAntesDe.getTime() === f.acceptDeadlineAt.getTime()) return false
  const { count } = await prisma.onlineOrder.updateMany({
    where: { id: f.id, venueId: f.venueId, status: 'PENDING_ACCEPTANCE' },
    data: { acceptDeadlineAt: pagarAntesDe },
  })
  return count === 1
}
