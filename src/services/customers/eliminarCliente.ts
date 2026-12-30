/**
 * «Eliminar cliente» (hz:575c6f3a:D1, 18-dic-2026; promesa y mercado en docs/audit/2026-12-18-eliminar-cliente/ del workspace).
 *
 * La fila se queda (`active=false`) para que ventas, recibos y facturas no cambien, pero para el negocio desaparece: suelta su
 * identidad (teléfono, correo, cuenta, código de referido, sesiones) y lo que es del portador. Como Toast, Lightspeed y Fudo, NO
 * deja eliminar si trae algo suyo pendiente (saldo a favor, paquete vigente, cuenta abierta, reserva por venir, encargo sin
 * terminar); como Square, avisa los puntos y sellos que pierde.
 *
 * Candados, en el orden de los escritores de la clienta: (negocio, cliente) → fila `Customer` → «saldo-a-favor:<negocio>:<cliente>».
 * Así una venta que le suma un sello o una devolución a su saldo termina antes o ve la ficha ya eliminada.
 */
import { Prisma } from '@prisma/client'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { esSobreDeSaldoAFavorSql } from '@/services/giftCards/giftCardLedger'
import { SQL_NO_ES_COBRO_DEL_MOMENTO } from '@/services/shared/porCobrar'
import { SQL_NO_ES_CITA_YA_PAGADA } from '@/services/reservation/loYaPagadoDeLaReserva'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { escribirConsentimientoEnTx } from '@/services/customer/consent.service'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { utcTs } from '@/utils/sqlDates'
import prisma from '@/utils/prismaClient'

type Db = Prisma.TransactionClient

export type FrenoDeEliminacion = {
  tipo: 'SALDO' | 'PAQUETE' | 'CUENTA' | 'RESERVA' | 'LISTA_DE_ESPERA' | 'ENCARGO'
  texto: string
  monto?: number
}
export type RevisionDeEliminacion = { puntos: number; sellos: number; premios: number; frenos: FrenoDeEliminacion[] }

const pesos = (n: number) => `$${n.toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const plural = (n: number, uno: string, varios: string) => `${n} ${n === 1 ? uno : varios}`

/**
 * Lo que pierde y lo que frena. Sólo lectura; dentro de la transacción de la baja se vuelve a correr ya con los candados.
 * Los números son de ESTA ficha en ESTE negocio (todas las consultas van por `venueId`).
 */
export async function revisarEliminacion(db: Db, venueId: string, customerId: string): Promise<RevisionDeEliminacion> {
  const ahora = new Date()
  const [ficha, sellos, premios, cuentas, paquetes, reservas, reclamos, espera, encargos, saldo] = await Promise.all([
    db.customer.findFirst({ where: { id: customerId, venueId }, select: { loyaltyPoints: true } }),
    db.stampCard.aggregate({ where: { venueId, customerId, completedAt: null }, _sum: { stampsEarned: true } }),
    db.stampReward.count({ where: { venueId, customerId, status: 'PENDING' } }),
    // Las dos ligas de una cuenta con la clienta: la de la cuenta y la de `OrderCustomer` (Codex r1 #3). Fuera, el cobro del momento
    // que nunca se terminó (lo cierra su propio flujo): eso no es una deuda de la clienta.
    db.$queryRaw<Array<{ cuentas: number; saldo: Prisma.Decimal | null }>>`
      SELECT COUNT(*)::int AS cuentas, SUM(o."remainingBalance") AS saldo FROM "Order" o
      WHERE o."venueId" = ${venueId} AND o."paymentStatus" IN ('PENDING', 'PARTIAL') AND o."status" NOT IN ('CANCELLED', 'DELETED')
        AND ${SQL_NO_ES_COBRO_DEL_MOMENTO} AND ${SQL_NO_ES_CITA_YA_PAGADA}
        AND (o."customerId" = ${customerId} OR EXISTS (SELECT 1 FROM "OrderCustomer" oc WHERE oc."orderId" = o.id AND oc."customerId" = ${customerId}))`,
    db.creditPackPurchase.count({
      where: {
        venueId,
        customerId,
        status: 'ACTIVE',
        OR: [{ expiresAt: null }, { expiresAt: { gt: ahora } }],
        itemBalances: { some: { OR: [{ remainingQuantity: { gt: 0 } }, { unlimited: true }] } },
      },
    }),
    db.reservation.count({
      where: {
        venueId,
        customerId,
        OR: [
          { status: { in: ['PENDING', 'CONFIRMED', 'CHECKED_IN'] }, endsAt: { gte: ahora } },
          // Ya llegó y el servicio se alargó más allá de su hora (Codex código r2 #5): sigue atendiéndose. Tope de 12 h para que una
          // llegada vieja que nadie cerró no frene la baja para siempre.
          { status: 'CHECKED_IN', endsAt: { gte: new Date(ahora.getTime() - 12 * 3600_000) } },
        ],
      },
    }),
    db.reservation.count({ where: { venueId, customerId, depositStatus: 'DISPUTED' } }),
    db.reservationWaitlistEntry.count({ where: { venueId, customerId, status: { in: ['WAITING', 'NOTIFIED'] } } }),
    db.workOrder.count({ where: { venueId, customerId, status: { in: ['QUOTED', 'ACCEPTED'] } } }),
    // El saldo a favor CONGELADO también es dinero de la clienta (Codex r1 #2): se suma el `balance`, no lo que hoy se puede gastar.
    db.$queryRaw<Array<{ saldo: Prisma.Decimal | null }>>`
      SELECT SUM(g.balance) AS saldo FROM "GiftCard" g
      WHERE g."venueId" = ${venueId} AND g."customerId" = ${customerId} AND g.status IN ('ACTIVE', 'BLOCKED') AND g.balance > 0
        AND ${esSobreDeSaldoAFavorSql('g')}
        AND (g."expiresAt" IS NULL OR g."expiresAt" > ${utcTs(ahora)})`,
  ])
  if (!ficha) throw new NotFoundError('El cliente no existe')

  const frenos: FrenoDeEliminacion[] = []
  const saldoAFavor = Number(saldo[0]?.saldo ?? 0)
  if (saldoAFavor > 0)
    frenos.push({ tipo: 'SALDO', monto: saldoAFavor, texto: `Tiene ${pesos(saldoAFavor)} de saldo a favor. Úsalo o devuélveselo antes.` })
  if (paquetes > 0)
    frenos.push({
      tipo: 'PAQUETE',
      texto: `Tiene ${plural(paquetes, 'paquete', 'paquetes')} con clases o servicios por usar. Que los use o devuélveselos antes.`,
    })
  const { cuentas: nCuentas, saldo: debe } = cuentas[0] ?? { cuentas: 0, saldo: null }
  if (nCuentas > 0) {
    const monto = Number(debe ?? 0)
    frenos.push({
      tipo: 'CUENTA',
      monto,
      texto: `Tiene ${plural(nCuentas, 'cuenta abierta o por cobrar', 'cuentas abiertas o por cobrar')}${monto > 0 ? ` (${pesos(monto)})` : ''}. Cóbrala o cancélala antes.`,
    })
  }
  if (reservas > 0)
    frenos.push({
      tipo: 'RESERVA',
      texto: `Tiene ${plural(reservas, 'reserva o cita por venir', 'reservas o citas por venir')}. Cancélala o termínala antes.`,
    })
  // hz:0e9fdf20:D5: aparte de sus citas por venir, porque ésta no se quita cancelando nada: la resuelve el banco.
  if (reclamos > 0)
    frenos.push({ tipo: 'RESERVA', texto: 'Reclamó un pago a su banco y todavía no se resuelve. Espera a que el banco conteste.' })
  if (espera > 0) frenos.push({ tipo: 'LISTA_DE_ESPERA', texto: 'Está en la lista de espera. Quítala de la lista antes.' })
  if (encargos > 0) frenos.push({ tipo: 'ENCARGO', texto: `Tiene ${plural(encargos, 'encargo', 'encargos')} sin terminar.` })

  return { puntos: ficha.loyaltyPoints, sellos: sellos._sum.stampsEarned ?? 0, premios, frenos }
}

/**
 * La ficha deja de ser de alguien: suelta teléfono, correo, cuenta y código de referido, cierra sus sesiones (`versionDeSesion`),
 * borra sus enlaces con TotalPass y Wellhub y desliga las tarjetas de regalo AL PORTADOR (siguen sirviendo con su código; el saldo a
 * favor no se toca: ése frena la baja). Compartida con «juntar fichas» (D13), que la llama ya con sus candados tomados.
 * 🔴 Quien llama tiene el candado (negocio, cliente) y la fila de la ficha.
 */
export async function soltarIdentidadDeFicha(tx: TxConReintento, venueId: string, customerId: string): Promise<void> {
  await tx.customer.update({
    where: { id: customerId },
    data: {
      active: false,
      phone: null,
      email: null,
      consumerId: null,
      password: null,
      provider: 'EMAIL',
      providerId: null,
      accountActivatedAt: null,
      referralCode: null,
      versionDeSesion: { increment: 1 },
    },
  })
  await tx.customerExternalIdentity.deleteMany({ where: { venueId, customerId } })
  await tx.$executeRaw`
    UPDATE "GiftCard" g SET "customerId" = NULL, "updatedAt" = NOW() AT TIME ZONE 'UTC'
    WHERE g."venueId" = ${venueId} AND g."customerId" = ${customerId} AND NOT ${esSobreDeSaldoAFavorSql('g')}`
}

/** La baja con sus candados, su freno y su bitácora, todo en una transacción. Repetirla contesta «ya estaba». */
export async function eliminarClienteEnTx(
  tx: TxConReintento,
  venueId: string,
  customerId: string,
  staffId: string | null,
): Promise<{ success: true; yaEstaba: boolean }> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${venueId}), hashtext(${customerId}))`
  const [fila] = await tx.$queryRaw<Array<{ active: boolean; phone: string | null; email: string | null; aceptoCorreos: boolean }>>`
    SELECT "active", "phone", "email", "marketingConsent" AS "aceptoCorreos" FROM "Customer" WHERE "id" = ${customerId} AND "venueId" = ${venueId} FOR NO KEY UPDATE`
  if (!fila) throw new NotFoundError('El cliente no existe')
  if (!fila.active) return { success: true, yaEstaba: true }
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${'saldo-a-favor:' + venueId + ':' + customerId}))::text`

  const revision = await revisarEliminacion(tx, venueId, customerId)
  if (revision.frenos.length > 0) {
    throw new ConflictError('No se puede eliminar a este cliente todavía.', 'CUSTOMER_HAS_PENDING', { frenos: revision.frenos })
  }
  // Si aceptó correos, la baja los revoca con su evento (evidencia LFPDPPP), por el único escritor del consentimiento.
  if (fila.aceptoCorreos) {
    await escribirConsentimientoEnTx(tx, { venueId, customerId, channel: 'FORM_STAFF', actorStaffId: staffId ?? undefined }, 'REVOKED')
  }
  await soltarIdentidadDeFicha(tx, venueId, customerId)
  await writeLegacyActivityAuditTx(tx, {
    staffId,
    venueId,
    action: 'CUSTOMER_DELETED',
    entity: 'Customer',
    entityId: customerId,
    data: { telefono: fila.phone, correo: fila.email, puntos: revision.puntos, sellos: revision.sellos, premios: revision.premios },
  })
  return { success: true, yaEstaba: false }
}

export function eliminarCliente(venueId: string, customerId: string, staffId: string | null) {
  return withDeadlockRetry(tx => eliminarClienteEnTx(tx, venueId, customerId, staffId), { etiqueta: 'eliminarCliente' })
}

/** El diálogo del panel: lo que pierde y lo que frena. Una ficha ya eliminada no existe para el negocio. */
export async function previewEliminacion(venueId: string, customerId: string): Promise<RevisionDeEliminacion> {
  const viva = await prisma.customer.findFirst({ where: { id: customerId, venueId, active: true }, select: { id: true } })
  if (!viva) throw new NotFoundError('El cliente no existe')
  return revisarEliminacion(prisma, venueId, customerId)
}
