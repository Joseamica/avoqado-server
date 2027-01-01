import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import { crearEncargo } from '@/services/workOrders/borrador.service'
import prisma from '@/utils/prismaClient'
import { alta, cuentaDeEncargo, escenarioDeEncargos } from '../../__helpers__/encargos'

/** Encargos, bloque 1a-3: lo que la BASE garantiza sola del dinero de un encargo. */
describe('Encargos: el dinero en las tablas', () => {
  const { sucursal, persona, cliente, limpiar } = escenarioDeEncargos()
  const HACE_UN_MES = new Date(Date.now() - 30 * 24 * 60 * 60_000)
  const EN_ESPERA = { terminalRequestedAt: new Date(Date.now() - 60_000) }
  let venueId = ''
  let staffId = ''

  const encargo = async () => {
    const { id } = await crearEncargo(venueId, alta(await cliente(venueId)), { staffId, verCostos: false, verLiga: false })
    return prisma.workOrder.findUniqueOrThrow({ where: { id } })
  }
  const cambiar = (id: string, data: Prisma.OrderUncheckedUpdateInput) => prisma.order.update({ where: { id }, data })
  /** De $100 con $40 abonados hace un mes, esperando en la terminal. */
  const esperando = async () => {
    const { id } = await cuentaDeEncargo(await encargo(), { total: 100, abonos: [{ importe: 40, cuando: HACE_UN_MES }] })
    expect(await cambiar(id, EN_ESPERA)).toMatchObject(EN_ESPERA)
    return id
  }

  beforeAll(async () => {
    staffId = await persona()
    venueId = await sucursal()
  })
  afterAll(limpiar)

  describe('«esperando en la terminal»', () => {
    it.each<[como: string, data: Prisma.OrderUncheckedUpdateInput]>([
      ['por cualquier camino', { paymentStatus: 'PAID' }],
      ['aunque esa misma escritura la ponga', { paymentStatus: 'PAID', ...EN_ESPERA }],
    ])('al quedar pagada, la base la quita y pone la fecha de la venta: %s', async (_como, data) => {
      const id = await esperando()
      const antes = Date.now()
      const venta = await cambiar(id, data)
      expect(venta).toMatchObject({ paymentStatus: 'PAID', terminalRequestedAt: null })
      expect(venta.createdAt.getTime()).toBeGreaterThanOrEqual(antes)
    })

    it('mientras debe, un abono no la quita', async () => {
      const cuenta = await cambiar(await esperando(), { paymentStatus: 'PARTIAL', paidAmount: 60, remainingBalance: 40 })
      expect(cuenta).toMatchObject({ ...EN_ESPERA, createdAt: HACE_UN_MES })
    })

    it('en una venta sin encargo no corre: conserva la señal y su fecha', async () => {
      const { id } = await prisma.order.create({
        data: {
          venueId,
          orderNumber: randomUUID(),
          contratoDePrecio: 'IVA_INCLUIDO',
          subtotal: 100,
          taxAmount: 0,
          total: 100,
          remainingBalance: 100,
          createdAt: HACE_UN_MES,
          ...EN_ESPERA,
        },
      })
      expect(await cambiar(id, { paymentStatus: 'PAID' })).toMatchObject({ ...EN_ESPERA, createdAt: HACE_UN_MES })
    })
  })

  describe('lo recibido antes de usar Avoqado', () => {
    const recibido = async (receivedBefore: number | null) =>
      prisma.workOrder.update({ where: { id: (await encargo()).id }, data: { receivedBefore } })

    it('negativo: se rechaza', async () => {
      await expect(recibido(-0.01)).rejects.toThrow('WorkOrder_receivedBefore_check')
    })

    it.each([null, 0, 300.5])('%s: se guarda', async importe => {
      const { receivedBefore } = await recibido(importe)
      expect(receivedBefore && Number(receivedBefore)).toBe(importe)
    })
  })

  it('un encargo nace sin entregar, sin plazo y sin nada recibido antes', async () => {
    expect(await encargo()).toMatchObject({ receivedBefore: null, deliveredAt: null, deliveredByStaffId: null, creditDueOn: null })
  })

  it('si se borra a quien lo entregó, el encargo sigue entregado', async () => {
    const quien = await persona()
    const { id } = await encargo()
    const deliveredAt = new Date()
    await prisma.workOrder.update({ where: { id }, data: { deliveredAt, deliveredByStaffId: quien } })
    await prisma.staff.delete({ where: { id: quien } })
    expect(await prisma.workOrder.findUniqueOrThrow({ where: { id } })).toMatchObject({ deliveredAt, deliveredByStaffId: null })
  })
})
