/**
 * Versión de regreso (31-dic): el código de `739196a460` sobre la base ya migrada, con filas que sólo escribe la versión nueva.
 * Lo fiscal por sucursal lo prueban `fiscal/comercioHeredaFactura` y `fiscal/comercioFiscalPorSucursal.migracion`.
 */
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, DE_LA_VERSION_NUEVA, ungrantablePermissions } from '@/lib/permissions'
import { abrirComodines } from '@/lib/permisosDelRol'
import { devolverONo, sigueParaDevolver } from '@/services/reservation/decisionDelDeposito'
import * as permissionSets from '@/services/dashboard/permissionSet.service'
import { assignPermissionSet } from '@/services/dashboard/team.dashboard.service'
import { detectMissingSettlements } from '@/services/dashboard/settlementIncident.service'
import { getMappings } from '@/services/fiscal/accountMapping.service'
import prisma from '@/utils/prismaClient'

const V = 'cregreso31venue00000000001'
const RFC = 'AAA010101AAA'
// Lo que las migraciones y la versión nueva dejan guardado y este código no conoce como casilla.
const NUEVOS = ['cash-drawer:open-no-sale', 'reservations:configure', 'work-orders:read', 'work-orders:manage']
const deFabrica = DEFAULT_PERMISSIONS[StaffRole.CASHIER].filter(p => !p.includes('*'))
let organizationId: string
let staffVenueId: string
let staffId: string

describe('versión de regreso del 31-dic sobre la base nueva', () => {
  beforeAll(async () => {
    ;({ id: organizationId } = await prisma.organization.create({
      data: { name: 'Regreso 31', email: `regreso31-${Date.now()}@x.test`, phone: '5500000000' },
    }))
    await prisma.venue.create({ data: { id: V, organizationId, name: 'Regreso 31', slug: `regreso31-${Date.now()}`, rfc: RFC } })
    ;({ id: staffId } = await prisma.staff.create({ data: { firstName: 'R', lastName: 'R', email: `r31-${Date.now()}@x.test` } }))
    ;({ id: staffVenueId } = await prisma.staffVenue.create({ data: { venueId: V, staffId, role: StaffRole.CASHIER } }))
  })
  afterAll(async () => {
    await prisma.accountMapping.deleteMany({ where: { organizationId } })
    await prisma.settlementIncident.deleteMany({ where: { venueId: V } })
    await prisma.venueTransaction.deleteMany({ where: { venueId: V } })
    await prisma.payment.deleteMany({ where: { venueId: V } })
    await prisma.order.deleteMany({ where: { venueId: V } })
    await prisma.reservation.deleteMany({ where: { venueId: V } })
    await prisma.staffVenue.deleteMany({ where: { venueId: V } })
    await prisma.permissionSet.deleteMany({ where: { venueId: V } })
    await prisma.activityLog.deleteMany({ where: { venueId: V } })
    await prisma.staff.delete({ where: { id: staffId } })
    await prisma.venue.delete({ where: { id: V } })
    await prisma.organization.delete({ where: { id: organizationId } })
  })

  describe('un conjunto de permisos que ya trae los nombres nuevos', () => {
    const conjunto = () =>
      prisma.permissionSet.create({ data: { venueId: V, name: `Caja ${Math.random()}`, permissions: [...deFabrica, ...NUEVOS] } })

    it.each([StaffRole.ADMIN, StaffRole.OWNER, StaffRole.MANAGER])(
      '%s le cambia una casilla y los nombres nuevos se conservan',
      async rol => {
        const { id, permissions } = await conjunto()
        const sinUna = permissions.filter(p => p !== 'reviews:read')
        const otra = sinUna.length < permissions.length ? sinUna : [...permissions, 'reviews:read']
        const guardado = await permissionSets.update(V, id, { permissions: otra, basePermissions: permissions }, rol)
        expect(guardado.permissions).toEqual(expect.arrayContaining(NUEVOS))
        expect(guardado.permissions.includes('reviews:read')).toBe(otra.includes('reviews:read'))
      },
    )
    it('se duplica y se le asigna a una persona', async () => {
      const { id } = await conjunto()
      const copia = await permissionSets.duplicate(V, id, `Copia ${id}`, staffId, StaffRole.ADMIN)
      await assignPermissionSet(V, staffVenueId, copia.id, StaffRole.ADMIN, staffId)
      await expect(prisma.staffVenue.findUnique({ where: { id: staffVenueId } })).resolves.toMatchObject({ permissionSetId: copia.id })
    })
    it('abrir un comodín para quitarle una pieza a un puesto no se los lleva', () => {
      expect(abrirComodines(['cash-drawer:*', 'reservations:*', 'work-orders:*'])).toEqual(expect.arrayContaining([...DE_LA_VERSION_NUEVA]))
    })

    it('regresión: un nombre inventado sigue siendo 400 y nadie da lo que su puesto no tiene', async () => {
      const { id, permissions } = await conjunto()
      const con = (p: string) =>
        permissionSets.update(V, id, { permissions: [...permissions, p], basePermissions: permissions }, StaffRole.MANAGER)
      await expect(con('cajon:inventado')).rejects.toMatchObject({ statusCode: 400 })
      const [ajeno] = ungrantablePermissions(StaffRole.MANAGER, [...DEFAULT_PERMISSIONS[StaffRole.ADMIN]]).filter(p => !p.includes('*'))
      await expect(con(ajeno)).rejects.toMatchObject({ statusCode: 403 })
    })
  })

  it('la configuración contable se lee aunque la versión nueva haya sembrado la cuenta de la retención local', async () => {
    await prisma.$executeRaw`INSERT INTO "AccountMapping" ("id","organizationId","rfc","movementType","updatedAt")
      VALUES ('cregreso31mapeo00000000001', ${organizationId}, ${RFC}, 'LOCAL_TAX_WITHHELD', now())`
    const { mappings } = await getMappings(V)
    expect(mappings.length).toBeGreaterThan(0)
  })

  it('una devolución que la versión nueva dejó «por descontar» no se reporta como un depósito que no llegó', async () => {
    const ayer = new Date(Date.now() - 24 * 3_600_000)
    const { id: orderId } = await prisma.order.create({
      data: { venueId: V, orderNumber: 'R31-1', subtotal: 100, taxAmount: 0, total: 100 },
    })
    for (const type of ['PAYMENT', 'REFUND'] as const) {
      const monto = type === 'REFUND' ? -100 : 100
      const { id: paymentId } = await prisma.payment.create({
        data: {
          ...{ venueId: V, orderId, amount: monto, tipAmount: 0, method: 'CREDIT_CARD', status: 'COMPLETED', splitType: 'FULLPAYMENT' },
          ...{ type: type === 'REFUND' ? 'REFUND' : 'REGULAR', feePercentage: 0, feeAmount: 0, netAmount: monto },
        },
      })
      await prisma.venueTransaction.create({
        data: {
          ...{ venueId: V, paymentId, type, grossAmount: monto, feeAmount: 0, netAmount: monto },
          ...{ status: 'PENDING', estimatedSettlementDate: ayer },
        },
      })
    }
    await detectMissingSettlements()
    const avisos = await prisma.settlementIncident.findMany({ where: { venueId: V }, include: { transaction: true } })
    expect(avisos.map(a => a.transaction?.type)).toEqual(['PAYMENT'])
  })

  it('un anticipo dejado en la caja nunca se intenta devolver por Stripe', async () => {
    const startsAt = new Date(Date.now() + 86_400_000)
    const endsAt = new Date(startsAt.getTime() + 3_600_000)
    const { id } = await prisma.reservation.create({
      data: {
        venueId: V,
        confirmationCode: 'REG31',
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        status: 'CONFIRMED',
        depositAmount: 200,
        depositStatus: 'PAID',
      },
    })
    await prisma.$executeRaw`UPDATE "Reservation" SET "depositPaidWith" = 'CASH' WHERE id = ${id}` // columna que este código no conoce
    const cita = await prisma.reservation.findUniqueOrThrow({ where: { id } })
    expect(devolverONo(cita)).toEqual(['KEEP'])
    expect(sigueParaDevolver(cita)).toBe(false)
  })
})
