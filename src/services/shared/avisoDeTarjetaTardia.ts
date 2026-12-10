import { Prisma } from '@prisma/client'

import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { abrirCasos, type CasoNuevo } from '../moneyCases/abrirCasos'

/** Una tarjeta que llega a registrarse menos de esto después de su intento no es «tardía»: es el registro normal. */
export const TARDIA_DESDE_MS = 60_000
const METODOS_DE_TARJETA = ['CREDIT_CARD', 'DEBIT_CARD'] as const
const esTarjeta = (m: string | null | undefined) => METODOS_DE_TARJETA.includes(m as (typeof METODOS_DE_TARJETA)[number])

export const ACCION_TARJETA_CONFIRMADA_TARDE = 'LATE_CARD_RECORDED'

/** La hora del intento guardada en `processorData` (epoch ms del SERVIDOR). Ilegible o después de `llegada` ⇒ null: no se avisa. */
export function leerHoraDelIntento(valor: unknown, llegada: Date): Date | null {
  const ms = typeof valor === 'number' ? valor : typeof valor === 'string' && /^\d{1,16}$/.test(valor) ? Number(valor) : NaN
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > llegada.getTime()) return null
  return new Date(ms)
}

/**
 * Lo que se guarda en `processorData` de la tarjeta: la hora del intento en el reloj del SERVIDOR (`llegada − edad`), sólo si es
 * tarjeta y la edad es legible. La TPV manda una DURACIÓN medida con su propio reloj (`edadDelIntentoMs`), así que un reloj del
 * aparato adelantado o atrasado no cambia nada (Codex r3 #5). Guardarla en la MISMA transacción del Payment es lo que deja repetir el
 * aviso en un reintento con su llave (si el servidor murió antes del aviso).
 */
export function horaDelIntentoParaGuardar(p: { method?: string | null; edadDelIntentoMs?: unknown }, llegada: Date) {
  if (!esTarjeta(p.method)) return {}
  const edad = p.edadDelIntentoMs
  if (typeof edad !== 'number' || !Number.isSafeInteger(edad) || edad < 0) return {}
  return { intentoAbiertoEn: llegada.getTime() - edad }
}

/** La llave del caso de una tarjeta tardía en la bandeja: la tarjeta. La comparten el aviso y el detector del vigilante. */
export const llaveDelCasoDeTarjetaTardia = (paymentId: string) => `tarjeta-tardia:${paymentId}`

/** Lo que el aviso guarda en la bitácora (`ActivityLog.data`) y de lo que nace su caso. */
export type DatosDeTarjetaTardia = {
  paymentId: string
  orderId: string | null
  terminalId: string | null
  amount: number
  tipAmount: number
  attemptStartedAt: string
  recordedAt: string
  minutesLate: number
}

/** El caso de la bandeja de una tarjeta tardía (hz:cf0cb7d8:D2): monto = tarjeta + propina, en pesos. */
export function casoDeTarjetaTardia(paymentId: string, venueId: string | null, datos: DatosDeTarjetaTardia): CasoNuevo {
  return {
    category: ACCION_TARJETA_CONFIRMADA_TARDE,
    key: llaveDelCasoDeTarjetaTardia(paymentId),
    venueId,
    amount: new Prisma.Decimal(datos.amount ?? 0).plus(datos.tipAmount ?? 0).toFixed(2),
    expectedState: {
      orderId: datos.orderId,
      motivo: 'El banco aprobó tarde esta tarjeta de Pago rápido: revisar si esa venta ya se había cobrado de otra forma (efectivo)',
    },
    observedState: datos,
  }
}

export type TarjetaGuardada = {
  id: string
  venueId: string
  orderId: string | null
  terminalId: string | null
  method: string | null
  status: string
  amount: Prisma.Decimal | number
  tipAmount?: Prisma.Decimal | number | null
  createdAt: Date
  processorData: unknown
  processedById?: string | null
}

/**
 * D7 (encargo a25cd7; founder 2-nov «B»: se deja cobrar y sólo se avisa). En PAGO RÁPIDO cada `/fast` crea su propia venta, así que
 * no hay cuenta con la cual chocar: si una tarjeta quedó «por confirmar», la cajera pudo cobrar esa venta de otra forma (efectivo) y
 * DESPUÉS el banco la aprueba (la TPV la registra sola, tarde). Entran dos ventas y nadie se entera. Aquí se avisa al dueño cada vez
 * que llega aprobada una tarjeta TARDE (su intento se abrió ≥ 1 min antes de registrarse): «revisa si se cobró de otra forma».
 *
 * A propósito NO se empareja con un efectivo: dos rondas de Codex mostraron que adivinar «qué efectivo era» (orden de llegada,
 * hora del aparato, otras ventas del mismo importe) siempre deja huecos; la persona lo resuelve viendo la terminal y la hora.
 *
 * 🔴 Nunca rechaza ni demora: se llama con `void` después del commit, sin consultas de más en un cobro normal (sólo la tarjeta
 * tardía pregunta si ya avisó). Sin la edad del intento (TPV que no la manda) no hay aviso, como hoy. Con cuenta
 * (`recordOrderPayment`) no aplica: ahí la tarjeta tardía ya salta como sobrepago si pasa de la cuenta.
 * 🟡 Es un aviso de MEJOR ESFUERZO, como su hermano `avisarEfectivoConTarjetaEnDuda` (founder «B»: el cobro manda, el aviso
 * acompaña). Límites conocidos y aceptados tras cinco rondas de Codex (la familia no bajaba; se paró ahí, regla del método):
 *  · si la bitácora falla justo al escribir y la TPV ya no reintenta, no hay aviso;
 *  · si el registro en vivo entró sin edad y sólo un reintento la trae, el aviso sale pero la hora no se guarda en la tarjeta;
 *  · cerca del minuto, el tiempo que tarda el reintento en llegar puede dejar una tarjeta de ~1 min sin aviso.
 * El dinero nunca depende de esto: los dos Payment quedan y el dueño los ve en sus ventas.
 */
export async function revisarTarjetaTardia(
  tarjeta: TarjetaGuardada,
  /** La hora del intento que trae un reintento con la llave, si la guardada no la tiene (epoch ms del servidor). */
  intentoEntrante?: number,
): Promise<void> {
  try {
    if (tarjeta.status !== 'COMPLETED' || !esTarjeta(tarjeta.method)) return
    const pd = tarjeta.processorData && typeof tarjeta.processorData === 'object' ? (tarjeta.processorData as Record<string, unknown>) : {}
    const intento = leerHoraDelIntento(pd.intentoAbiertoEn ?? intentoEntrante, tarjeta.createdAt)
    if (!intento || tarjeta.createdAt.getTime() - intento.getTime() < TARDIA_DESDE_MS) return
    const { id: paymentId, venueId } = tarjeta
    const datos: DatosDeTarjetaTardia = {
      paymentId,
      orderId: tarjeta.orderId,
      terminalId: tarjeta.terminalId,
      amount: Number(tarjeta.amount),
      tipAmount: Number(tarjeta.tipAmount ?? 0),
      attemptStartedAt: intento.toISOString(),
      recordedAt: tarjeta.createdAt.toISOString(),
      minutesLate: Math.round((tarjeta.createdAt.getTime() - intento.getTime()) / 60_000),
    }
    // UNA vez por tarjeta, también con dos revisiones a la vez (el registro y su reintento): candado corto por tarjeta (Codex r3 #1).
    // Es su propia transacción, después del commit del cobro: si falla, el cobro ya quedó.
    const escrito = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`late-card-recorded:${paymentId}`}))::text`
      const yaEsta = await tx.activityLog.findFirst({
        where: { venueId, action: ACCION_TARJETA_CONFIRMADA_TARDE, entityId: paymentId },
        select: { id: true },
      })
      if (yaEsta) return false
      await tx.activityLog.create({
        data: {
          action: ACCION_TARJETA_CONFIRMADA_TARDE,
          entity: 'Payment',
          entityId: paymentId,
          venueId,
          staffId: tarjeta.processedById ?? null,
          data: datos,
        },
      })
      return true
    })
    // Better Stack vigila «🚨 [Tarjeta tardía]».
    if (escrito) {
      logger.error('🚨 [Tarjeta tardía] Llegó aprobada tarde una tarjeta de Pago rápido: revisar si esa venta se cobró de otra forma', {
        venueId,
        ...datos,
      })
    }
    // Bandeja de casos de dinero (hz:cf0cb7d8:D2): la tarjeta tardía abre su caso. Va APARTE del aviso y DESPUÉS del 🚨 (Codex r1
    // y r2): si la bandeja falla o se tarda, el aviso y el 🚨 de siempre ya quedaron. Y se intenta en CADA revisión de una tarjeta
    // tardía, también si el aviso ya estaba (de antes de la bandeja, o de una revisión cuyo caso falló): la llave es la tarjeta, así
    // que nunca nacen dos.
    try {
      await abrirCasos(prisma, [casoDeTarjetaTardia(paymentId, venueId, datos)])
    } catch (error) {
      logger.warn('⚠️ [Tarjeta tardía] no se pudo abrir el caso en la bandeja; el aviso y el cobro ya quedaron', {
        venueId,
        paymentId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  } catch (error) {
    logger.warn('⚠️ [Tarjeta tardía] no se pudo dejar el aviso de la tarjeta tardía; el cobro ya quedó', {
      venueId: tarjeta.venueId,
      paymentId: tarjeta.id,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}
