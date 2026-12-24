/**
 * D3 (hz:bfdfe409:D3, Codex r9): la ronda que llega por la cola sin red del POS (`ADD_ITEMS`).
 * #1 (cambiado en r10): el reenvío NO sincroniza el cargo automático por comensales; respeta lo que la tablet cobró sin red.
 * #2: la réplica de una ronda que YA está guardada entera se confirma sin recalcular ni pasar por la puerta.
 * Postgres real, base aislada elegida por quien corre la suite.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))

const fixture = `abonocola-${randomUUID()}`
let venueId: string
let staffId: string
let chicleId: string
let seq = 0
const device = `${fixture}-aparato`
const params = (intents: any[]) => ({ venueId, staffId, deviceId: device, intents, authorizeIntent: () => true })

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  const org = await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.test`, phone: '' } })
  // TRIAL = negocio de prueba: sin candados de plan (mesas).
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: fixture, slug: fixture, type: 'RESTAURANT', status: 'TRIAL' },
  })
  venueId = venue.id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  staffId = (await prisma.staff.create({ data: { email: `${fixture}@staff.test`, firstName: 'Cola', lastName: 'D3', active: true } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'OWNER' } })
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Dulces', slug: `dulces-${fixture}` } })
  chicleId = (await prisma.product.create({ data: { venueId, categoryId: cat.id, name: 'Chicle', sku: `${fixture}-C`, price: 2 } })).id
})
afterAll(async () => {
  await prisma.serviceCharge.updateMany({ where: { venueId }, data: { active: false } })
  await prisma.$disconnect()
}) // Se conservan las filas únicas de esta corrida como evidencia.

/** Una cuenta de mesa de $100 (2 × $50). */
async function cuenta() {
  const table = await prisma.table.create({ data: { venueId, number: randomUUID().slice(0, 6), capacity: 4, qrCode: randomUUID() } })
  const orden = await prisma.order.create({
    data: {
      venueId,
      tableId: table.id,
      orderNumber: `${fixture}-${randomUUID().slice(0, 8)}`,
      subtotal: new Prisma.Decimal(100),
      taxAmount: new Prisma.Decimal(0),
      total: new Prisma.Decimal(100),
      remainingBalance: new Prisma.Decimal(100),
    } as Prisma.OrderUncheckedCreateInput,
  })
  for (let i = 0; i < 2; i++)
    await prisma.orderItem.create({
      data: {
        orderId: orden.id,
        productName: `Platillo ${i + 1}`,
        quantity: 1,
        unitPrice: new Prisma.Decimal(50),
        taxAmount: new Prisma.Decimal(0),
        total: new Prisma.Decimal(50),
      } as Prisma.OrderItemUncheckedCreateInput,
    })
  return orden
}

async function terminalCobrando(orderId: string) {
  await prisma.terminalPaymentRequest.create({
    data: {
      requestId: randomUUID(),
      venueId,
      terminalId: `${fixture}-t-${randomUUID().slice(0, 8)}`,
      orderId,
      amountCents: 12000,
      status: 'PENDING',
      expiresAt: new Date(Date.now() + 60_000),
      deliveryProvenance: { deliveries: [] },
    },
  })
}

async function abonar(orderId: string, monto: number) {
  await prisma.payment.create({
    data: {
      venueId,
      orderId,
      amount: new Prisma.Decimal(monto),
      method: 'CASH',
      status: 'COMPLETED',
      feePercentage: new Prisma.Decimal(0),
      feeAmount: new Prisma.Decimal(0),
      netAmount: new Prisma.Decimal(monto),
    } as Prisma.PaymentUncheckedCreateInput,
  })
  await prisma.order.update({ where: { id: orderId }, data: { paymentStatus: 'PARTIAL', paidAmount: new Prisma.Decimal(monto) } })
}

async function foto(orderId: string) {
  const o = await prisma.order.findUniqueOrThrow({
    where: { id: orderId },
    include: { items: { orderBy: { id: 'asc' } }, serviceCharges: true },
  })
  return {
    total: Number(o.total),
    version: o.version,
    renglones: o.items.map(i => ({ id: i.id, cantidad: i.quantity, total: Number(i.total) })),
    cargos: o.serviceCharges.map(c => ({ id: c.id, amount: Number(c.amount) })),
  }
}

/** La ronda que la cola del POS reenvía: chicles de $2 con la llave de la ronda. */
const ronda = (orderId: string, id: string, chicles: number, extra: any[] = []) => ({
  id,
  seq: ++seq,
  type: 'ADD_ITEMS' as const,
  payload: { orderId, items: [{ productId: chicleId, quantity: chicles, externalId: `sync:${id}:0` }, ...extra] },
})

describe('D3 (Codex r10): la ronda de la cola NO sincroniza el cargo automático (respeta lo que la tablet cobró sin red)', () => {
  it('mesa de 4 abierta sin red: la ronda de la cola no le agrega el cargo por comensales (los $100 cobrados la saldan)', async () => {
    const o = await cuenta()
    const regla = await prisma.serviceCharge.create({
      data: {
        venueId,
        name: 'Servicio 4+ sin red',
        type: 'FIXED_AMOUNT',
        value: new Prisma.Decimal(20),
        autoApplyMinCovers: 4,
        updatedAt: new Date(0),
      },
    })
    try {
      await prisma.order.update({ where: { id: o.id }, data: { covers: 4 } })
      const [ack] = await processIntents(params([ronda(o.id, randomUUID(), 2)]))
      expect(ack.status).toBe('ACKED')
      const despues = await foto(o.id)
      expect(despues.cargos).toEqual([])
      expect(despues.total).toBe(104)
    } finally {
      await prisma.serviceCharge.update({ where: { id: regla.id }, data: { active: false } })
    }
  })

  /** $100 + un cargo automático de $20 que ya no corresponde (3 comensales, mínimo 4) = $120, con la terminal cobrando $120. */
  async function mesaConCargoViejo() {
    const o = await cuenta()
    const regla = await prisma.serviceCharge.create({
      data: {
        venueId,
        name: 'Servicio 4+',
        type: 'FIXED_AMOUNT',
        value: new Prisma.Decimal(20),
        autoApplyMinCovers: 4,
        updatedAt: new Date(0),
      },
    })
    const cargo = await prisma.orderServiceCharge.create({
      data: {
        orderId: o.id,
        serviceChargeId: regla.id,
        name: regla.name,
        type: 'FIXED_AMOUNT',
        value: new Prisma.Decimal(20),
        amount: new Prisma.Decimal(20),
        isAutomatic: true,
      },
    })
    await prisma.order.update({
      where: { id: o.id },
      data: { covers: 3, serviceChargeAmount: new Prisma.Decimal(20), total: new Prisma.Decimal(120) },
    })
    await terminalCobrando(o.id)
    return { o, regla, cargo }
  }

  // Deuda conocida, igual que en develop (docs/audit/deuda-encontrada.md del workspace, D3 r9 #1): con un cargo viejo y la
  // terminal cobrando, la ronda de la cola sube la cuenta y conserva el cargo. Si algún día la cola lo
  // sincroniza, esta prueba debe cambiar a propósito (y la tablet sin red tendría que contar el cargo, Codex r10 #2).
  it('con un cargo viejo y la terminal cobrando, la ronda de la cola entra ($124) y el cargo viejo se queda', async () => {
    const { o, regla, cargo } = await mesaConCargoViejo()
    try {
      const [ack] = await processIntents(params([ronda(o.id, randomUUID(), 2)]))
      expect(ack.status).toBe('ACKED')
      expect(await prisma.orderServiceCharge.count({ where: { id: cargo.id } })).toBe(1)
      expect((await foto(o.id)).total).toBe(124)
    } finally {
      await prisma.serviceCharge.update({ where: { id: regla.id }, data: { active: false } })
    }
  })
})

describe('D3 (Codex r9 #2): la réplica de una ronda ya guardada entera se confirma sin recalcular', () => {
  /** La ronda la guardó la ruta con red (misma llave) y su respuesta se perdió; luego cambia la cuenta y llega un abono. */
  async function rondaGuardadaYCuentaCambiada() {
    const o = await cuenta()
    const id = randomUUID()
    await addItemsToOrder(venueId, o.id, [{ productId: chicleId, quantity: 5, externalId: `sync:${id}:0` }], o.version, true)
    // Un 50 % guardado en $0 que un recálculo subiría a $55: la cuenta bajaría de $110 a $55, debajo de los $60 del abono.
    await prisma.orderDiscount.create({
      data: { orderId: o.id, type: 'PERCENTAGE', name: 'Cincuenta', value: new Prisma.Decimal(50), amount: new Prisma.Decimal(0) },
    })
    await abonar(o.id, 60)
    return { o, id }
  }

  it('la réplica entera se confirma (ACKED) y la cuenta no cambia', async () => {
    const { o, id } = await rondaGuardadaYCuentaCambiada()
    const antes = await foto(o.id)
    const [ack] = await processIntents(params([ronda(o.id, id, 5)]))
    expect(ack.status).toBe('ACKED')
    expect(await foto(o.id)).toEqual(antes)
  })

  it('regresión: una réplica que trae algo que NO está guardado sigue el camino normal (con la puerta)', async () => {
    const { o, id } = await rondaGuardadaYCuentaCambiada()
    const antes = await foto(o.id)
    const [ack] = await processIntents(
      params([ronda(o.id, id, 5, [{ productId: chicleId, quantity: 1, notes: 'aparte', externalId: `sync:${id}:1` }])]),
    )
    // El recálculo dejaría la cuenta debajo de lo cobrado: la puerta la rechaza y nada se escribe.
    expect(ack).toMatchObject({ status: 'REJECTED', errorCode: 'CUENTA_CON_ABONO' })
    expect(await foto(o.id)).toEqual(antes)
  })
})

describe('D3 (Codex r16): la réplica sin nada nuevo', () => {
  it('#3 · a una cuenta CERRADA sin cobrar y con abono: la reabre sin recalcular (no queda fuera del plano)', async () => {
    const o = await cuenta()
    const id = randomUUID()
    await addItemsToOrder(venueId, o.id, [{ productId: chicleId, quantity: 5, externalId: `sync:${id}:0` }], o.version, true)
    // Un 50 % en $0 que un recálculo subiría: la cuenta bajaría debajo de los $60 cobrados.
    await prisma.orderDiscount.create({
      data: { orderId: o.id, type: 'PERCENTAGE', name: 'Cincuenta', value: new Prisma.Decimal(50), amount: new Prisma.Decimal(0) },
    })
    await abonar(o.id, 60)
    await prisma.order.update({ where: { id: o.id }, data: { status: 'COMPLETED', completedAt: new Date() } })
    const antes = await foto(o.id)
    const [ack] = await processIntents(params([ronda(o.id, id, 5)]))
    expect(ack.status).toBe('ACKED')
    const despues = await prisma.order.findUniqueOrThrow({ where: { id: o.id } })
    expect(despues.status).toBe('PENDING')
    expect(Number(despues.total)).toBe(antes.total)
    expect(await prisma.activityLog.count({ where: { entityId: o.id, action: 'ORDER_REOPENED_BY_LATE_ROUND' } })).toBe(1)
  })

  // Codex r17: revisar el cargo en la réplica chocaba con la terminal cobrando y podía borrar un descuento del resumen. Como la cola
  // (dirección A), la réplica con red NO revisa el cargo: el viejo se queda (deuda conocida de la ruta de comensales de la TPV).
  it('#1 · la ronda CON RED reenviada con un cargo automático viejo: no lo toca (igual que la cola)', async () => {
    const o = await cuenta()
    const id = randomUUID()
    const renglones = [{ productId: chicleId, quantity: 2, externalId: `sync:${id}:0` }]
    await addItemsToOrder(venueId, o.id, renglones, o.version, true)
    const regla = await prisma.serviceCharge.create({
      data: {
        venueId,
        name: 'Servicio 4+ con red',
        type: 'FIXED_AMOUNT',
        value: new Prisma.Decimal(20),
        autoApplyMinCovers: 4,
        updatedAt: new Date(0),
      },
    })
    try {
      // Un cargo de $20 que ya no corresponde: el GERENTE bajó los comensales a 3 por la ruta de la TPV, que no lo revisa.
      await prisma.orderServiceCharge.create({
        data: {
          orderId: o.id,
          serviceChargeId: regla.id,
          name: regla.name,
          type: 'FIXED_AMOUNT',
          value: new Prisma.Decimal(20),
          amount: new Prisma.Decimal(20),
          isAutomatic: true,
        },
      })
      await prisma.order.update({
        where: { id: o.id },
        data: { covers: 3, serviceChargeAmount: new Prisma.Decimal(20), total: new Prisma.Decimal(124) },
      })
      const { version } = await foto(o.id)
      await addItemsToOrder(venueId, o.id, renglones, version, true, undefined, undefined, { sincronizarCargosAutomaticos: true })
      const despues = await foto(o.id)
      expect(despues.cargos).toHaveLength(1)
      expect(despues.total).toBe(124)
      expect(despues.version).toBe(version)
    } finally {
      await prisma.serviceCharge.update({ where: { id: regla.id }, data: { active: false } })
    }
  })
})

describe('D3 (Codex r10 #1 / r11 #1): la réplica se reconoce aunque después separaran o anularan uno de sus productos', () => {
  /** Ronda de dos renglones guardada por la ruta con red; respuesta perdida; un 50 % en $0 y un abono de $60 (como r9 #2). */
  async function rondaDeDosGuardada() {
    const o = await cuenta()
    const id = randomUUID()
    await addItemsToOrder(
      venueId,
      o.id,
      [
        { productId: chicleId, quantity: 5, externalId: `sync:${id}:0` },
        { productId: chicleId, quantity: 1, notes: 'aparte', externalId: `sync:${id}:1` },
      ],
      o.version,
      true,
    )
    await prisma.orderDiscount.create({
      data: { orderId: o.id, type: 'PERCENTAGE', name: 'Cincuenta', value: new Prisma.Decimal(50), amount: new Prisma.Decimal(0) },
    })
    await abonar(o.id, 60)
    const replica = ronda(o.id, id, 5, [{ productId: chicleId, quantity: 1, notes: 'aparte', externalId: `sync:${id}:1` }])
    return { o, id, replica }
  }

  it('otra caja SEPARÓ uno de sus productos a otra cuenta: la réplica se confirma (ACKED) y ninguna cuenta cambia', async () => {
    const { o, id, replica } = await rondaDeDosGuardada()
    const otra = await cuenta()
    await prisma.orderItem.updateMany({ where: { orderId: o.id, externalId: `sync:${id}:1` }, data: { orderId: otra.id } })
    const [antes, antesOtra] = [await foto(o.id), await foto(otra.id)]
    const [ack] = await processIntents(params([replica]))
    expect(ack.status).toBe('ACKED')
    expect(await foto(o.id)).toEqual(antes)
    expect(await foto(otra.id)).toEqual(antesOtra)
  })

  it('el GERENTE ANULÓ uno de sus productos: la réplica se confirma (ACKED), no lo revive y la cuenta no cambia', async () => {
    const { o, id, replica } = await rondaDeDosGuardada()
    const llave = `sync:${id}:1`
    await prisma.orderItem.deleteMany({ where: { orderId: o.id, externalId: llave } })
    await prisma.orderAction.create({
      data: { orderId: o.id, actionType: 'VOID', performedById: staffId, reason: 'prueba D3', metadata: { externalIds: [llave] } },
    })
    const antes = await foto(o.id)
    const [ack] = await processIntents(params([replica]))
    expect(ack.status).toBe('ACKED')
    expect(await foto(o.id)).toEqual(antes)
  })

  it('Codex r12 #2: el GERENTE anuló TODOS sus productos: la réplica se confirma (ACKED) y la cuenta no cambia', async () => {
    const { o, id, replica } = await rondaDeDosGuardada()
    const llaves = [`sync:${id}:0`, `sync:${id}:1`]
    await prisma.orderItem.deleteMany({ where: { orderId: o.id, externalId: { in: llaves } } })
    await prisma.orderAction.create({
      data: { orderId: o.id, actionType: 'VOID', performedById: staffId, reason: 'prueba D3', metadata: { externalIds: llaves } },
    })
    const antes = await foto(o.id)
    const [ack] = await processIntents(params([replica]))
    expect(ack.status).toBe('ACKED')
    expect(await foto(o.id)).toEqual(antes)
  })
})
