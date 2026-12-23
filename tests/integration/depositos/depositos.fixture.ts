/**
 * Planes libres C2: lo que comparten las pruebas del registro de depósitos contra Postgres. Dos sucursales (A y B) de una
 * organización propia, dos SUPERADMIN y pedidos de terminal. La marca del estreno es UNA fila global: cada prueba la pone o la quita.
 * Lo que la base protege con triggers (depósitos, salidas) se borra en una transacción con `session_replication_role = replica`.
 */
import { Prisma, StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { env } from '@/config/env'
import { normalizarDeposito, type DepositoNormalizado } from '@/services/depositos/depositos.service'

export const BANCO_DE_AVOQADO = '40012'

export async function crearFixtureDeDepositos(prefijo: string) {
  const sufijo = `${prefijo}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.toUpperCase()
  const org = await prisma.organization.create({
    data: { name: `Org ${sufijo}`, email: `org-${sufijo.toLowerCase()}@test.mx`, phone: '5555555555' },
  })
  const venueA = await prisma.venue.create({
    data: { organizationId: org.id, name: `Sucursal A ${sufijo}`, slug: `dep-a-${sufijo.toLowerCase()}`, timezone: 'America/Mexico_City' },
  })
  const venueB = await prisma.venue.create({
    data: { organizationId: org.id, name: `Sucursal B ${sufijo}`, slug: `dep-b-${sufijo.toLowerCase()}`, timezone: 'America/Mexico_City' },
  })
  const persona = (n: string, firstName: string) =>
    prisma.staff.create({
      data: { email: `${n}-${sufijo.toLowerCase()}@test.mx`, firstName, lastName: 'Súper', emailVerified: true },
    })
  const [ana, beto, duena] = await Promise.all([persona('ana', 'Ana'), persona('beto', 'Beto'), persona('duena', 'Dueña')])
  for (const [s, role] of [
    [ana, StaffRole.SUPERADMIN],
    [beto, StaffRole.SUPERADMIN],
    [duena, StaffRole.OWNER],
  ] as const)
    await prisma.staffVenue.create({ data: { staffId: s.id, venueId: venueA.id, role, active: true } })

  let n = 0
  /** Una clave de rastreo nueva y única en toda la base. */
  const clave = () => `C${sufijo}${++n}`.slice(0, 30)
  /** El SPEI normalizado, con banco y día de prueba. */
  const spei = (montoCents: number, extra: Partial<{ clave: string; bancoEmisor: string; fechaOperacion: string }> = {}) =>
    normalizarDeposito({ bancoEmisor: '40012', fechaOperacion: '2026-12-14', clave: extra.clave ?? clave(), montoCents, ...extra })

  let pedidos = 0
  /** Un pedido de terminal de `totalCents` (SPEI y en espera de comprobante, salvo que se pida otra cosa). */
  const pedido = (totalCents: number, extra: Partial<Prisma.TerminalOrderUncheckedCreateInput> = {}) =>
    prisma.terminalOrder.create({
      data: {
        orderNumber: `T-${sufijo}-${++pedidos}`,
        venueId: venueA.id,
        createdById: duena.id,
        contactName: 'Dueña',
        contactEmail: `duena-${sufijo.toLowerCase()}@test.mx`,
        contactPhone: '5555555555',
        shippingAddress: 'Calle 1',
        shippingCity: 'CDMX',
        shippingState: 'CDMX',
        shippingZip: '01000',
        paymentMethod: 'SPEI',
        paymentStatus: 'AWAITING_PROOF',
        subtotalCents: Math.round(totalCents / 1.16),
        taxCents: totalCents - Math.round(totalCents / 1.16),
        totalCents,
        ...extra,
      },
      omit: { aprobacionSpei: false },
    })

  const venues = [venueA.id, venueB.id]
  const staff = [ana.id, beto.id, duena.id]

  async function limpiar() {
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.moneyAnomaly.deleteMany({ where: { venueId: { in: venues } } })
      await tx.salidaBancaria.deleteMany({ where: { deposito: { venueId: { in: venues } } } })
      await tx.depositoRecibido.deleteMany({ where: { venueId: { in: venues } } })
      await tx.terminalOrderItem.deleteMany({ where: { order: { venueId: { in: venues } } } })
      await tx.terminalOrder.deleteMany({ where: { venueId: { in: venues } } })
      // Codex C r5 #5: la subida CON_DEPOSITO deja su asiento sin actor en estas pruebas; también se va.
      await tx.activityLog.deleteMany({ where: { OR: [{ staffId: { in: staff } }, { venueId: { in: venues } }] } })
    })
  }
  async function destruir() {
    await limpiar()
    await prisma.staffVenue.deleteMany({ where: { staffId: { in: staff } } })
    await prisma.staff.deleteMany({ where: { id: { in: staff } } })
    await prisma.venue.deleteMany({ where: { id: { in: venues } } })
    await prisma.organization.deleteMany({ where: { id: org.id } })
  }

  return {
    sufijo,
    orgId: org.id,
    venueA: venueA.id,
    venueB: venueB.id,
    nombreA: venueA.name,
    nombreB: venueB.name,
    ana: ana.id,
    beto: beto.id,
    duena: duena.id,
    clave,
    spei,
    pedido,
    limpiar,
    destruir,
  }
}
export type FixtureDeDepositos = Awaited<ReturnType<typeof crearFixtureDeDepositos>>

/** ¿La base ya traía la marca? (para dejarla como estaba al terminar). */
export const habiaEstreno = async () => (await prisma.estrenoDelRegistroSpei.count()) > 0

/** La marca del estreno: ponerla o quitarla (fila global; sin triggers). */
export async function estreno(puesta: boolean): Promise<void> {
  if (puesta)
    await prisma.$executeRaw`INSERT INTO "EstrenoDelRegistroSpei" ("id", "estrenadoEn") VALUES (1, (now() AT TIME ZONE 'utc')) ON CONFLICT ("id") DO NOTHING`
  else await prisma.$executeRaw`DELETE FROM "EstrenoDelRegistroSpei"`
}

/** La cuenta de Avoqado de donde salen las devoluciones (se lee en cada llamada). */
export function bancoDeAvoqadoConfigurado(valor: string | undefined): void {
  ;(env as { SPEI_BANCO_DE_AVOQADO?: string }).SPEI_BANCO_DE_AVOQADO = valor
}

export const casosDe = (category: string, venueId: string) =>
  prisma.moneyAnomaly.findMany({ where: { category, venueId }, orderBy: [{ detectedAt: 'asc' }, { id: 'asc' }], take: 50 })

/** El SPEI en el formato del cuerpo de una petición. */
export const cuerpo = (d: DepositoNormalizado) => ({
  bancoEmisor: d.bancoEmisor,
  fechaOperacion: d.fechaOperacion.toISOString().slice(0, 10),
  clave: d.clave,
  montoCents: d.montoCents,
})
