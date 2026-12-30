import { deleteVenue } from '@/services/dashboard/venue.dashboard.service'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import prisma from '@/utils/prismaClient'
import { alta, cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'

/** Encargos, bloque 1a-2: lo que la BASE garantiza sola de la cuenta de un encargo, y la fábrica con que la preparan las pruebas. */
describe('Encargos: la cuenta en las tablas', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  let venueId = ''
  let staffId = ''

  const encargo = async (donde = venueId) => {
    const { id } = await crearEncargo(donde, alta(await cliente(donde)), { staffId, verCostos: false, verLiga: false })
    return prisma.workOrder.findUniqueOrThrow({ where: { id } })
  }
  const pesos = (o: Record<string, unknown>, ...campos: string[]) => campos.map(c => Number(o[c]))

  beforeAll(async () => {
    staffId = await persona()
    venueId = await sucursal()
  })
  afterAll(limpiar)

  describe('una sola cuenta sin cerrar', () => {
    it('dos cuentas sin cerrar del mismo encargo: la segunda se rechaza por el índice único', async () => {
      const e = await encargo()
      await cuentaDeEncargo(e, { total: 100 })
      await expect(cuentaDeEncargo(e, { total: 50 })).rejects.toMatchObject({ code: 'P2002' })
      expect(await prisma.order.count({ where: { workOrderId: e.id } })).toBe(1)

      // La de otro encargo no estorba.
      await cuentaDeEncargo(await encargo(), { total: 50 })
    })

    it('entregada debiendo sigue sin cerrar', async () => {
      const e = await encargo()
      await cuentaDeEncargo(e, { total: 100, fiada: true })
      await expect(cuentaDeEncargo(e, { total: 50 })).rejects.toMatchObject({ code: 'P2002' })
    })

    it('con la primera pagada, la segunda entra', async () => {
      const e = await encargo()
      await cuentaDeEncargo(e, { total: 100, abonos: [{ importe: 100, cuando: new Date() }], pagadaEn: new Date() })
      await cuentaDeEncargo(e, { total: 50 })
      expect(await prisma.order.count({ where: { workOrderId: e.id } })).toBe(2)
    })

    it('con la primera devuelta (REFUNDED), la segunda entra', async () => {
      const e = await encargo()
      const { id } = await cuentaDeEncargo(e, { total: 0 })
      await prisma.order.update({ where: { id }, data: { paymentStatus: 'REFUNDED' } })
      await cuentaDeEncargo(e, { total: 50 })
      expect(await prisma.order.count({ where: { workOrderId: e.id } })).toBe(2)
    })

    it('con la primera cancelada a mano y sin cobrar, la segunda entra', async () => {
      const e = await encargo()
      const { id } = await cuentaDeEncargo(e, { total: 100 })
      await prisma.$transaction([
        prisma.$executeRaw`SELECT set_config('avoqado.encargo', 'on', true)`,
        prisma.order.update({ where: { id }, data: { status: 'CANCELLED' } }),
      ])
      await cuentaDeEncargo(e, { total: 50 })
      expect(await prisma.order.count({ where: { workOrderId: e.id } })).toBe(2)
    })
  })

  describe('borrar', () => {
    it('un encargo con cuenta no se puede borrar', async () => {
      const e = await encargo()
      const { id } = await cuentaDeEncargo(e, { total: 100 })
      await expect(prisma.workOrder.delete({ where: { id: e.id } })).rejects.toMatchObject({ code: 'P2003' })
      expect(await prisma.order.findUniqueOrThrow({ where: { id } })).toMatchObject({ workOrderId: e.id })
    })

    it('un negocio de prueba se puede borrar con un encargo y su cuenta', async () => {
      const dePrueba = await sucursal()
      const { organizationId } = await prisma.venue.update({ where: { id: dePrueba }, data: { status: 'TRIAL' } })
      await cuentaDeEncargo(await encargo(dePrueba), { total: 100, abonos: [{ importe: 30, cuando: new Date() }] })

      await deleteVenue(organizationId, dePrueba)
      const deEsa = { where: { venueId: dePrueba } }
      expect([await prisma.order.count(deEsa), await prisma.workOrder.count(deEsa)]).toEqual([0, 0])
      expect(await prisma.venue.count({ where: { id: dePrueba } })).toBe(0)
    })
  })

  describe('la fábrica', () => {
    const lunes = new Date('2026-11-02T18:00:00.000Z')
    const viernes = new Date('2026-11-06T20:30:00.000Z')

    it('con un abono: nace ese día, debe el resto y no es fiada', async () => {
      const e = await encargo()
      const cuenta = await cuentaDeEncargo(e, { total: 1000, abonos: [{ importe: 300, cuando: lunes, metodo: 'BANK_TRANSFER' }] })
      expect(cuenta).toMatchObject({
        workOrderId: e.id,
        venueId,
        customerId: e.customerId,
        orderNumber: `E-${String(e.number).padStart(4, '0')}`,
        source: 'DASHBOARD_MANUAL',
        type: 'MANUAL_ENTRY',
        status: 'CONFIRMED',
        contratoDePrecio: 'IVA_INCLUIDO',
        paymentStatus: 'PARTIAL',
        payLater: false,
        createdAt: lunes,
        completedAt: null,
      })
      expect(pesos(cuenta, 'subtotal', 'total', 'paidAmount', 'remainingBalance')).toEqual([1000, 1000, 300, 700])

      const { payments, items, orderCustomers } = await prisma.order.findUniqueOrThrow({
        where: { id: cuenta.id },
        include: { payments: true, items: true, orderCustomers: true },
      })
      expect(payments).toHaveLength(1)
      expect(payments[0]).toMatchObject({ venueId, method: 'BANK_TRANSFER', status: 'COMPLETED', createdAt: lunes })
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({ categoryName: 'Encargos', productId: null, quantity: 1, ivaTratamiento: e.ivaTratamiento })
      expect(orderCustomers).toMatchObject([{ customerId: e.customerId, isPrimary: true }])
    })

    it('pagada: la venta es del día en que se liquidó y cada abono, del suyo', async () => {
      const e = await encargo()
      const cuenta = await cuentaDeEncargo(e, {
        total: 1000,
        abonos: [
          { importe: 300, cuando: lunes },
          { importe: 700, cuando: viernes, propina: 50 },
        ],
        pagadaEn: viernes,
      })
      expect(cuenta).toMatchObject({ paymentStatus: 'PAID', status: 'COMPLETED', createdAt: viernes, completedAt: viernes })
      expect(pesos(cuenta, 'subtotal', 'tipAmount', 'total', 'paidAmount', 'remainingBalance')).toEqual([1000, 50, 1050, 1050, 0])
      expect(cuenta).toEqual(await prisma.order.findUniqueOrThrow({ where: { id: cuenta.id } }))

      const abonos = await prisma.payment.findMany({ where: { orderId: cuenta.id }, orderBy: { createdAt: 'asc' } })
      expect(abonos.map(a => a.createdAt)).toEqual([lunes, viernes])
      expect(pesos(abonos[1], 'amount', 'tipAmount', 'netAmount')).toEqual([700, 50, 750])
    })

    it('sin abonos queda pendiente; fiada, con payLater', async () => {
      expect(await cuentaDeEncargo(await encargo(), { total: 100 })).toMatchObject({ paymentStatus: 'PENDING', payLater: false })
      expect(await cuentaDeEncargo(await encargo(), { total: 100, fiada: true })).toMatchObject({
        paymentStatus: 'PENDING',
        payLater: true,
      })
    })

    it('no deja preparar una cuenta que no cuadra', async () => {
      const e = await encargo()
      const de = (importe: number) => [{ importe, cuando: lunes, propina: 10 }]
      await expect(cuentaDeEncargo(e, { total: 100, pagadaEn: viernes })).rejects.toThrow('faltan 100')
      await expect(cuentaDeEncargo(e, { total: 100, abonos: de(100) })).rejects.toThrow('falta decir pagadaEn')
      await expect(cuentaDeEncargo(e, { total: 100, abonos: de(120), pagadaEn: viernes })).rejects.toThrow('pasan del total por 20')
      expect(await prisma.order.count({ where: { workOrderId: e.id } })).toBe(0)
    })
  })
})
