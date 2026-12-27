import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { getProvider } from '@/services/payments/provider-registry'
import { aplicarReclamosDeCitas } from '@/services/payments/reclamoDeCita'
import { aplicarReclamosDeVentas } from '@/services/payments/reclamoDeVenta'
import { recorrerCuentasDeStripe } from '@/services/payments/recorrerCuentasDeStripe'
import prisma from '@/utils/prismaClient'

/**
 * Los reclamos al banco (disputes) de lo que un negocio cobró en línea con SU cuenta de Stripe: ventas (hz:0e9fdf20:D7), y citas y clases
 * (hz:0e9fdf20:D5). Se releen todos cada hora en vez de esperar el aviso de Stripe: uno perdido no lo recuperaba nadie, y contestarle al
 * banco tiene de 7 a 21 días.
 */
export const CATEGORIA_SIN_REVISAR = 'DISPUTES_NOT_CHECKED'
const llaveSinRevisar = (merchantId: string) => `reclamos-sin-revisar:${merchantId}`

/** 120 días para reclamar, contados desde el servicio, más los meses que tarda el banco en decidir. */
const VENTANA_MS = 540 * 24 * 60 * 60 * 1000
const LIMITES = { timeoutMs: 10_000, maxNetworkRetries: 0 }

/** Las cuentas de negocios que cobraron algo en línea desde esa fecha: a las demás no hay qué reclamarles. */
export const cuentasConCobros = (desde: Date): Prisma.EcommerceMerchantWhereInput => ({
  OR: [
    { payments: { some: { processor: 'stripe', createdAt: { gte: desde } } } },
    { venue: { creditPackPurchases: { some: { stripePaymentIntentId: { not: null }, purchasedAt: { gte: desde } } } } },
    { venue: { reservations: { some: { depositProcessorRef: { not: null }, depositPaidAt: { gte: desde } } } } },
  ],
})

/**
 * La revisión de cada hora. Una cuenta que no se pudo leer deja UN caso para Avoqado y no frena a las demás; al volver a leerla se
 * borra, también si alguien ya lo cerró, para que una falla nueva vuelva a avisar.
 */
export async function revisarReclamos(ahora = new Date()): Promise<void> {
  const desde = new Date(ahora.getTime() - VENTANA_MS)
  const { leidas, fallidas } = await recorrerCuentasDeStripe({
    // Una cita en disputa se sigue mirando aunque su pago ya salga de la ventana: si no, nadie la sacaría de ahí.
    where: { OR: [cuentasConCobros(desde), { venue: { reservations: { some: { depositStatus: 'DISPUTED' } } } }] },
    porCuenta: async cuenta => {
      const empezo = new Date()
      const reclamos = await getProvider(cuenta).listDisputes(cuenta, { createdSince: desde }, LIMITES)
      const lectura = { empezo, termino: new Date() }
      const deCitas = reclamos.filter(r => r.metadata.reservationId)
      const deVentas = reclamos.filter(r => !r.metadata.reservationId)
      // Una falla de un lado no frena al otro; después sale, y la cuenta queda «sin revisar».
      const partes = await Promise.allSettled([
        aplicarReclamosDeVentas(cuenta, deVentas, ahora, lectura),
        aplicarReclamosDeCitas(cuenta, deCitas, ahora, lectura),
      ])
      const falla = partes.find(p => p.status === 'rejected')
      if (falla) throw falla.reason
    },
  })
  for (const { comercio, error } of fallidas)
    logger.error('❌ [RECLAMOS] No se pudieron revisar los reclamos de una cuenta', {
      merchantId: comercio.id,
      venueId: comercio.venueId,
      error,
    })
  await abrirCasos(
    prisma,
    fallidas.map(({ comercio, error }) => ({
      category: CATEGORIA_SIN_REVISAR,
      key: llaveSinRevisar(comercio.id),
      venueId: comercio.venueId,
      amount: null,
      expectedState: { motivo: 'Revisar los reclamos al banco de esta cuenta de Stripe', merchantId: comercio.id },
      observedState: { motivo: error instanceof Error ? error.message : String(error) },
    })),
  )
  if (leidas.length > 0)
    await prisma.moneyAnomaly.deleteMany({ where: { category: CATEGORIA_SIN_REVISAR, stripeEventId: { in: leidas.map(llaveSinRevisar) } } })
}
