/**
 * hz:9d7aece9:D1 — la terminal repite un cobro porque no le llegó la respuesta: la segunda respuesta dice lo mismo que la primera,
 * también si la venta se puede facturar. Ese dato elige la leyenda del QR en el papel («…ticket y factura» o «…ticket digital»).
 * PostgreSQL real, por las dos rutas de la terminal: cobrar una cuenta y Pago rápido.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { recordFastPayment, recordOrderPayment } from '@/services/tpv/payment.tpv.service'

jest.mock('@/communication/rabbitmq/publisher', () => ({ publishCommand: jest.fn() }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const manager = { broadcastToVenue: jest.fn(), getServer: jest.fn() }
  return { __esModule: true, default: manager, socketManager: manager }
})

const fixture = 'repetido-' + randomUUID()
let venueId: string
let staffId: string
let providerId: string
let merchantAccountId: string

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  await prisma.organization.create({ data: { id: fixture, name: fixture, email: fixture + '@example.test', phone: '5500000000' } })
  venueId = (await prisma.venue.create({ data: { organizationId: fixture, name: fixture, slug: fixture } })).id
  staffId = (await prisma.staff.create({ data: { email: fixture + '@example.test', firstName: 'Caja', lastName: 'Prueba' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'CASHIER' } })
  providerId = (
    await prisma.paymentProvider.create({ data: { code: fixture, name: fixture, type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] } })
  ).id
  merchantAccountId = (await prisma.merchantAccount.create({ data: { providerId, externalMerchantId: fixture, credentialsEncrypted: {} } }))
    .id
  const emisor = await prisma.fiscalEmisor.create({
    data: {
      venueId,
      rfc: 'AAA010101AAA',
      legalName: 'Negocio de prueba',
      regimenFiscal: '601',
      lugarExpedicion: '01000',
      csdStatus: 'ACTIVE',
      invoiceCashSales: true,
    },
  })
  await prisma.merchantFiscalConfig.create({
    data: { venueId, merchantAccountId, fiscalEmisorId: emisor.id, facturacionEnabled: true, autofacturaEnabled: true },
  })
})

afterAll(async () => {
  if (venueId) {
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.merchantFiscalConfig.deleteMany({ where: { merchantAccountId } })
    await prisma.fiscalEmisor.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (merchantAccountId) await prisma.merchantAccount.deleteMany({ where: { id: merchantAccountId } })
  if (providerId) await prisma.paymentProvider.deleteMany({ where: { id: providerId } })
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.organization.deleteMany({ where: { id: fixture } })
})

const cuenta = async () =>
  (
    await prisma.order.create({
      data: {
        venueId,
        orderNumber: randomUUID(),
        source: 'TPV',
        createdById: staffId,
        subtotal: 116,
        taxAmount: 0,
        total: 116,
        remainingBalance: 116,
        contratoDePrecio: 'IVA_INCLUIDO',
        items: { create: { productName: 'Corte de cabello', quantity: 1, unitPrice: 116, taxAmount: 0, total: 116 } },
      },
    })
  ).id

const cobro = (method: 'CASH' | 'CREDIT_CARD', extra: Record<string, unknown> = {}) => ({
  venueId,
  amount: 11600,
  tip: 0,
  status: 'COMPLETED' as const,
  method,
  source: 'TPV',
  splitType: 'FULLPAYMENT' as const,
  tpvId: fixture,
  staffId,
  paidProductsId: [],
  idempotencyKey: randomUUID(),
  currency: 'MXN',
  isInternational: false,
  ...(method === 'CREDIT_CARD'
    ? { merchantAccountId, authorizationNumber: 'PRUEBA', referenceNumber: randomUUID(), typeOfCard: 'CREDIT' as const }
    : {}),
  ...extra,
})

const factura = (r: { digitalReceipt: unknown }) => (r.digitalReceipt as { autofacturaAvailable: boolean } | null)?.autofacturaAvailable

describe.each([
  ['el negocio deja facturar desde el QR', true],
  ['el negocio lo tiene apagado', false],
])('%s', (_caso, autofacturaEnabled) => {
  beforeAll(() => prisma.merchantFiscalConfig.updateMany({ where: { merchantAccountId }, data: { autofacturaEnabled } }))

  it('cuenta con tarjeta: la repetición con la misma llave contesta lo mismo que la primera', async () => {
    const orderId = await cuenta()
    const datos = cobro('CREDIT_CARD')
    const primera = await recordOrderPayment(venueId, orderId, datos, staffId)
    const repetida = await recordOrderPayment(venueId, orderId, datos, staffId)

    expect(repetida.id).toBe(primera.id)
    expect(factura(primera)).toBe(autofacturaEnabled)
    expect(factura(repetida)).toBe(autofacturaEnabled)
    expect(await prisma.payment.count({ where: { orderId } })).toBe(1)
  })

  it('cuenta con tarjeta de una terminal vieja (sin llave, sólo referencia): también', async () => {
    const orderId = await cuenta()
    const datos = cobro('CREDIT_CARD', { idempotencyKey: undefined })
    const primera = await recordOrderPayment(venueId, orderId, datos, staffId)
    const repetida = await recordOrderPayment(venueId, orderId, datos, staffId)

    expect(repetida.id).toBe(primera.id)
    expect(factura(repetida)).toBe(autofacturaEnabled)
  })

  it('cuenta con tarjeta mandada dos veces a la vez: las dos contestan lo mismo', async () => {
    const orderId = await cuenta()
    const datos = cobro('CREDIT_CARD')
    const respuestas = await Promise.all([
      recordOrderPayment(venueId, orderId, datos, staffId),
      recordOrderPayment(venueId, orderId, datos, staffId),
    ])

    expect(respuestas[0].id).toBe(respuestas[1].id)
    expect(respuestas.map(factura)).toEqual([autofacturaEnabled, autofacturaEnabled])
  })

  it('Pago rápido: la repetición contesta lo mismo que la primera', async () => {
    const datos = cobro('CREDIT_CARD')
    const primera = await recordFastPayment(venueId, datos, staffId)
    const repetida = await recordFastPayment(venueId, datos, staffId)

    expect(repetida.id).toBe(primera.id)
    expect(factura(primera)).toBe(autofacturaEnabled)
    expect(factura(repetida)).toBe(autofacturaEnabled)
  })
})
