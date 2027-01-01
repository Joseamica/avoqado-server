/**
 * hz:d8f737a3:D6 (visto en la SAMSUNG, 9-dic): tras «Cambiar cliente» de Ana a Beto, el panel «Cliente» de Mesas seguía diciendo
 * «Ana» porque ANDROID pintaba la ETIQUETA de la cuenta (`Order.customerName`, que se llena sola sólo si estaba vacía) y no a la
 * clienta LIGADA (`Order.customerId`). El arreglo NO toca la etiqueta: el detalle de la cuenta manda aparte el nombre de la clienta
 * ligada (`customerDisplayName`, aditivo). Transacciones no cambia (Codex r3: se queda con la etiqueta; ver deuda-encontrada).
 */
import prisma from '@/utils/prismaClient'
import { getOrder } from '@/services/mobile/order.mobile.service'

const prismaMock = prisma as any
const BETO = { firstName: 'Beto', lastName: 'Ruiz' }

const cuenta = (o: Record<string, unknown>) => ({
  id: 'o1',
  orderNumber: '42',
  status: 'CONFIRMED',
  paymentStatus: 'PENDING',
  type: 'DINE_IN',
  source: 'AVOQADO_ANDROID',
  subtotal: 100,
  discountAmount: 0,
  tipAmount: 0,
  total: 100,
  servedBy: null,
  servedById: null,
  tableId: null,
  items: [],
  payments: [],
  ...o,
})

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.digitalReceipt.findFirst.mockResolvedValue(null)
  prismaMock.payment.findUnique.mockResolvedValue(null)
  prismaMock.orderItem.findMany.mockResolvedValue([])
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.$queryRaw.mockResolvedValue([])
})

describe('D6 · detalle de la cuenta del POS: la clienta LIGADA va aparte de la etiqueta', () => {
  it('cambiada de Ana a Beto: la etiqueta sigue «Ana D1QA» y customerDisplayName dice Beto', async () => {
    prismaMock.order.findUnique.mockResolvedValue(cuenta({ customerName: 'Ana D1QA', customerId: 'beto', customer: BETO }))
    const d = await getOrder('v1', 'o1')
    expect(d.customerName).toBe('Ana D1QA')
    expect(d.customerId).toBe('beto')
    expect(d.customerDisplayName).toBe('Beto Ruiz')
  })

  it('pide a la clienta ligada en la MISMA consulta (sin otra ida a la base): sólo su nombre y su grupo vigente', async () => {
    prismaMock.order.findUnique.mockResolvedValue(cuenta({ customerId: 'beto', customer: BETO }))
    await getOrder('v1', 'o1')
    expect(prismaMock.order.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          customer: {
            select: { firstName: true, lastName: true, customerGroup: { where: { active: true }, select: { id: true, name: true } } },
          },
        }),
      }),
    )
  })

  it('quitada (POS o DASHBOARD): sin clienta ligada ⇒ null aunque la etiqueta siga diciendo «Ana»', async () => {
    prismaMock.order.findUnique.mockResolvedValue(cuenta({ customerName: 'Ana D1QA', customerId: null, customer: null }))
    const d = await getOrder('v1', 'o1')
    expect(d.customerName).toBe('Ana D1QA')
    expect(d.customerDisplayName).toBeNull()
  })

  // Codex r1 #1: el detalle lo lee quien tiene `orders:read`, no necesariamente `customers:read`: sólo viaja el NOMBRE, nunca el
  // teléfono ni el correo. Sin nombre: null, y el POS sabe que SÍ hay clienta por `customerId` («Cliente sin nombre» + «Quitar»).
  it('clienta con sólo teléfono o sólo correo: null (el contacto no viaja), con customerId presente', async () => {
    prismaMock.order.findUnique.mockResolvedValue(cuenta({ customerId: 'tel', customer: { firstName: null, lastName: null } }))
    const d = await getOrder('v1', 'o1')
    expect([d.customerId, d.customerDisplayName]).toEqual(['tel', null])
    prismaMock.order.findUnique.mockResolvedValue(cuenta({ customerId: 'nada', customer: { firstName: ' ', lastName: '' } }))
    expect((await getOrder('v1', 'o1')).customerDisplayName).toBeNull()
  })

  it('etiqueta escrita a mano («Cumpleaños») con Ana ligada: la etiqueta no se toca y la clienta va aparte', async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      cuenta({ customerName: 'Cumpleaños', customerId: 'ana', customer: { firstName: 'Ana', lastName: 'López' } }),
    )
    const d = await getOrder('v1', 'o1')
    expect([d.customerName, d.customerDisplayName]).toEqual(['Cumpleaños', 'Ana López'])
  })
})

// hz:2eb4740a:D14: la tablet pone sola la rebaja de un grupo si la cuenta le dice de cuál es su clienta.
describe('D14 · detalle de la cuenta del POS: de qué grupo es la clienta ligada', () => {
  const VIP = { id: 'g1', name: 'VIP' }

  it('con grupo: viaja su id y su nombre', async () => {
    prismaMock.order.findUnique.mockResolvedValue(cuenta({ customerId: 'beto', customer: { ...BETO, customerGroup: VIP } }))
    expect((await getOrder('v1', 'o1')).customerGroup).toEqual(VIP)
  })

  it('sin grupo (o eliminado: la consulta no lo trae) y sin clienta: null, no ausente', async () => {
    prismaMock.order.findUnique.mockResolvedValue(cuenta({ customerId: 'beto', customer: { ...BETO, customerGroup: null } }))
    expect((await getOrder('v1', 'o1')).customerGroup).toBeNull()
    prismaMock.order.findUnique.mockResolvedValue(cuenta({ customerId: null, customer: null }))
    expect((await getOrder('v1', 'o1')).customerGroup).toBeNull()
  })
})
