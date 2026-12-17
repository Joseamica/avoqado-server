/**
 * Auto-provisión del tipo de pago de un canal de delivery (spec paso 6).
 *
 * POR QUÉ: sin `tenderTypeId`, el `Payment` de un pedido de delivery nace con
 * `method: OTHER` y se pierden las cuatro semánticas de dinero que viven en
 * `VenueTenderType`: comisión del canal, forma de pago SAT, si cuenta para el
 * arqueo de caja, y si admite propina. Además el reporte por método de pago
 * muestra "OTHER" en vez de "Uber Eats".
 *
 * Regla del repo (`feature-gating.md`): un feature cuyo único switch es un
 * UPDATE en Postgres está incompleto. Obligar al dueño a crear el tipo de pago
 * a mano ANTES de su primer pedido es justo ese defecto — por eso se crea solo
 * al activar el canal.
 *
 * IDEMPOTENTE por diseño: si el dueño ya lo creó a mano (con su comisión y su
 * forma SAT), se REUSA el suyo y no se pisa ni un campo. La carrera entre dos
 * activaciones concurrentes la resuelve el unique de la base, no un chequeo previo.
 */
import { DeliveryProvider, PaymentMethod, Prisma, VenueTenderType } from '@prisma/client'
import prisma from '../../../utils/prismaClient'
import { normalizeTenderName } from '../../dashboard/tenderType.dashboard.service'

/** Etiqueta visible por proveedor. Es lo que el dueño verá en reportes y en el POS. */
const PROVIDER_LABEL: Record<DeliveryProvider, string> = {
  [DeliveryProvider.UBER_EATS]: 'Uber Eats',
  [DeliveryProvider.RAPPI]: 'Rappi',
  [DeliveryProvider.DIDI_FOOD]: 'DiDi Food',
  [DeliveryProvider.DELIVERECT]: 'Deliverect',
}

/**
 * hz:e1c9f36f:D4 (founder, 16-dic-2026): lo pagado dentro de la app se factura con la 31 «Intermediario pagos» (RMF 2.7.1.37), como lo piden
 * los demás sistemas mexicanos. Uber no dice cómo pagó el cliente. Rappi manda `payment_method`, pero su API no explica `cc` ni `dc`; sólo el
 * simulador llama «Tarjeta de crédito» a `cc`, y no tiene débito. En producción llega `cc` y nunca `dc`: traducirlo a 04 sería adivinar crédito.
 * El dueño la puede cambiar en «Formas de pago», y la factura sale con la que diga ahí: por eso el cobro del pedido no la copia (`formaDeclarada`).
 * Deliverect no la lleva: todavía no revierte la venta de un pedido cancelado afuera, y con la 31 se podría facturar un pedido cancelado.
 */
const FORMA_SAT_DEL_CANAL: Record<DeliveryProvider, string | null> = {
  [DeliveryProvider.UBER_EATS]: '31',
  [DeliveryProvider.RAPPI]: '31',
  [DeliveryProvider.DIDI_FOOD]: '31',
  [DeliveryProvider.DELIVERECT]: null,
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002'
}

export function deliveryTenderLabel(provider: DeliveryProvider): string {
  return PROVIDER_LABEL[provider]
}

/**
 * El tipo de pago que ya existe. Si NUNCA tuvo forma del SAT (hecho a mano antes de conectar la app) recibe la del canal, para que el panel diga
 * lo mismo que la factura. Se llena también su revisión vigente en vez de abrir otra, que rechazaría el cobro de una caja abierta; así, si el
 * dueño la quita después, ya consta que tuvo y se respeta. Lo que entra al cajón tampoco se toca.
 */
async function buscarExistente(venueId: string, normalizedName: string, satDelCanal: string | null): Promise<VenueTenderType | null> {
  const tipo = await prisma.venueTenderType.findFirst({ where: { venueId, normalizedName } })
  if (!tipo || tipo.satFormaPago || tipo.countsAsPhysicalCash || !satDelCanal) return tipo
  const conForma = await prisma.venueTenderTypeRevision.count({ where: { venueId, tenderTypeId: tipo.id, satFormaPago: { not: null } } })
  if (conForma > 0) return tipo
  // Condicionado a como se leyó: si el dueño la editó mientras tanto, gana la suya y el siguiente pedido la lee.
  const sinForma = { venueId, revision: tipo.revision, satFormaPago: null }
  const data = { satFormaPago: satDelCanal }
  return prisma.$transaction(async tx => {
    const { count } = await tx.venueTenderType.updateMany({ where: { id: tipo.id, ...sinForma }, data })
    if (count === 0) return tipo
    await tx.venueTenderTypeRevision.updateMany({ where: { tenderTypeId: tipo.id, ...sinForma }, data })
    return { ...tipo, ...data }
  })
}

export async function ensureDeliveryTenderType(venueId: string, provider: DeliveryProvider): Promise<VenueTenderType> {
  const name = deliveryTenderLabel(provider)
  const normalizedName = normalizeTenderName(name)
  const satFormaPago = FORMA_SAT_DEL_CANAL[provider]

  const existente = await buscarExistente(venueId, normalizedName, satFormaPago)
  if (existente) return existente // el del dueño manda: jamás se sobrescribe

  try {
    return await prisma.$transaction(async tx => {
      const creado = await tx.venueTenderType.create({
        data: {
          venueId,
          name,
          normalizedName,
          // El schema exige OTHER para filas custom (las de sistema son CASH/CREDIT_CARD/…)
          baseMethod: PaymentMethod.OTHER,
          isSystem: false,
          // Defaults conservadores: este dinero NO entra al cajón y la propina la
          // liquida la plataforma, no el mesero.
          countsAsPhysicalCash: false,
          captureTip: false,
          // 🔴 La comisión queda VACÍA a propósito: es decisión comercial del venue
          // e inventarla es peor que dejarla en blanco — el panel la pide con aviso.
          commissionPercent: null,
          satFormaPago,
          showOnPos: false, // no es un tender que el cajero elija: lo estampa la ingesta
          revision: 1,
        },
      })
      // Snapshot inicial: es lo que congela comisión y forma SAT en cada cobro.
      await tx.venueTenderTypeRevision.create({
        data: {
          venueId,
          tenderTypeId: creado.id,
          revision: 1,
          name,
          countsAsPhysicalCash: false,
          captureTip: false,
          commissionPercent: null,
          satFormaPago,
          createdBy: null,
        },
      })
      return creado
    })
  } catch (error) {
    // Otra activación concurrente ganó la carrera: mismo resultado, se reusa el suyo.
    if (isUniqueViolation(error)) {
      const ganador = await buscarExistente(venueId, normalizedName, satFormaPago)
      if (ganador) return ganador
    }
    throw error
  }
}
