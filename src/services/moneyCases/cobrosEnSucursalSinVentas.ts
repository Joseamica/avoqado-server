import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { abrirCasos, type CasoNuevo } from './abrirCasos'

/**
 * Bandeja de casos de dinero (hz:cf0cb7d8:D4, dirección «B» del founder, 10-dic): un procesador ya cobró y el cobro se registró en
 * una sucursal con las ventas apagadas. El SERVIDOR ya deja ese aviso en la bitácora del negocio DESPUÉS de guardar el cobro
 * (`avisarDineroEnSucursalSinVentas`, `src/services/shared/dineroYaRecibido.ts`); aquí nace su caso desde ese aviso, como el de la
 * tarjeta tardía. Sin tocar el registro de los cobros (la dirección «A», una marca en el disparador de `Payment`, quedó en la rama
 * `feat/d4-cobro-en-sucursal-sin-ventas`).
 *
 * Mejor esfuerzo (aceptado por el founder): si el servidor se cae entre guardar el cobro y escribir el aviso, o la bitácora falla,
 * no hay caso (queda el 🚨 [VentasApagadas] en el log).
 * Un caso por COBRO: la llave es el primero que traiga el aviso de su cobro, cargo, sesión de Stripe, pago de Mercado Pago o sesión de
 * la liga (si no trae ninguno, el aviso mismo). Monto = lo aplicado al cobro + propina cuando el aviso trae el cobro (en la máquina de
 * efectivo, el excedente que la máquina se quedó vive en su cierre); si no, «—» y su referencia del procesador para buscarlo.
 * Cubre los caminos que escriben ese aviso. El pedido en línea cuya tarjeta se cobró fuera ya abre su propio caso
 * (`ONLINE_ORDER_CARD_CAPTURED_OUTSIDE`); el paquete pagado en un Stripe abierto antes del apagado no escribe aviso (hueco
 * extremadamente raro, anotado en `docs/audit/deuda-encontrada.md` del workspace).
 */
export const ACCION_DEL_AVISO = 'CAPTURED_PAYMENT_IN_SALES_DISABLED_VENUE'
export const CATEGORIA_COBRO_EN_SUCURSAL_SIN_VENTAS = 'CAPTURED_PAYMENT_IN_SALES_DISABLED_VENUE'

/** Cuántos días atrás lee la bitácora (índice por fecha). Cubre un vigilante caído casi un mes. */
export const DIAS_DE_AVISOS_DE_SUCURSAL_SIN_VENTAS = 30

/** Tope por corrida: lo que no cabe entra en la siguiente (cada 6 h). */
export const AVISOS_POR_CORRIDA = 500

/** Tope de su consulta: corre en su propia transacción corta, aparte del paso de casos, como las tarjetas tardías. */
export const LIMITE_DE_COBROS_EN_SUCURSAL_SIN_VENTAS_MS = 20_000

const LLAVE = `'sucursal-sin-ventas:' || COALESCE(a.data->>'paymentId', a.data->>'chargeId', a.data->>'stripeSessionId',
                 a.data->>'mpPaymentId', a.data->>'sessionId', 'aviso:' || a.id)`

export async function abrirCasosDeCobrosEnSucursalSinVentas(): Promise<number> {
  return prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_DE_COBROS_EN_SUCURSAL_SIN_VENTAS_MS}`)
      return abrirCasosDeCobrosEnSucursalSinVentasEn(db)
    },
    { timeout: LIMITE_DE_COBROS_EN_SUCURSAL_SIN_VENTAS_MS + 5_000, maxWait: 10_000 },
  )
}

export async function abrirCasosDeCobrosEnSucursalSinVentasEn(db: Pick<Prisma.TransactionClient, '$queryRawUnsafe' | 'moneyAnomaly'>) {
  // Un aviso por llave (el más viejo): dos avisos del mismo cobro dan un caso. Los más viejos primero, para que ninguno se salga de
  // la ventana detrás del tope (Codex r5 #5).
  const avisos = await db.$queryRawUnsafe<
    Array<{ llave: string; venue_id: string | null; data: Record<string, unknown>; monto: Prisma.Decimal | null }>
  >(
    `SELECT llave, venue_id, data, (SELECT p.amount + p."tipAmount" FROM "Payment" p WHERE p.id = x.data->>'paymentId') AS monto
     FROM (
       SELECT DISTINCT ON (${LLAVE}) ${LLAVE} AS llave, a."venueId" AS venue_id, a.data, a."createdAt" AS creado
       FROM "ActivityLog" a
       WHERE a."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
         AND a.action = $2
         AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = ${LLAVE} AND m.category = $3)
       ORDER BY ${LLAVE}, a."createdAt", a.id
     ) x
     ORDER BY x.creado, x.llave
     LIMIT ${AVISOS_POR_CORRIDA}`,
    DIAS_DE_AVISOS_DE_SUCURSAL_SIN_VENTAS,
    ACCION_DEL_AVISO,
    CATEGORIA_COBRO_EN_SUCURSAL_SIN_VENTAS,
  )
  return abrirCasos(
    db,
    avisos.map(
      (a): CasoNuevo => ({
        category: CATEGORIA_COBRO_EN_SUCURSAL_SIN_VENTAS,
        key: a.llave,
        venueId: a.venue_id,
        amount: a.monto,
        expectedState: {
          venueId: a.venue_id,
          ...(typeof a.data?.paymentId === 'string' ? { paymentId: a.data.paymentId } : {}),
          ...(typeof a.data?.orderId === 'string' ? { orderId: a.data.orderId } : {}),
          motivo: 'Un procesador cobró en una sucursal con las ventas apagadas: revisar si se devuelve o se explica',
        },
        observedState: a.data as Prisma.InputJsonValue,
      }),
    ),
  )
}
