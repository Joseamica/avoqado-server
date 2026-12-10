/**
 * Bandeja de casos de dinero · fuentes que antes sólo gritaban en el log (hz:cf0cb7d8:D1, D3), contra Postgres de verdad:
 *  - D1: la bitácora del aprobado tardío (rama ganadora del cobro POS → TPV) abre su caso con el monto del cobro + propina;
 *  - D3: un cobro de Blumon TPV sin aviso (de un comercio que sí manda avisos) y un aviso de Blumon huérfano abren su caso;
 *    el huérfano sin sucursal la toma del serial cuando la afiliación es de UNA sola, y si es de varias queda sin negocio.
 * Una segunda corrida no duplica nada. Lo de otras suites en la misma base no cuenta: se mira sólo por las llaves de aquí.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { abrirCasosPorDetectores } from '@/services/moneyCases/casosDelVigilante'
import { exigirBaseDesechable } from '../payments/webhookCheckpoint.fixture'

const fixture = `fuentes-${randomUUID()}`
const venueId = fixture
const otras = [`${fixture}-b1`, `${fixture}-b2`]
const hace = (min: number) => new Date(Date.now() - min * 60_000)
const serialNuevo = () => `9${randomUUID().replace(/\D/g, '').padEnd(10, '7').slice(0, 10)}`
const serialDeUna = serialNuevo()
const serialDeVarias = serialNuevo()
const serialSinAvisos = serialNuevo()
const ids: Record<string, string> = {}

async function cobro(nombre: string, datos: Partial<Prisma.PaymentUncheckedCreateInput>) {
  const orden = await prisma.order.create({
    data: { venueId, subtotal: new Prisma.Decimal(100), taxAmount: new Prisma.Decimal(0), total: new Prisma.Decimal(100) },
  })
  const pago = await prisma.payment.create({
    data: {
      venueId,
      orderId: orden.id,
      amount: new Prisma.Decimal(100),
      tipAmount: new Prisma.Decimal(0),
      method: 'CREDIT_CARD',
      status: 'COMPLETED',
      source: 'TPV',
      feePercentage: new Prisma.Decimal(0),
      feeAmount: new Prisma.Decimal(0),
      netAmount: new Prisma.Decimal(100),
      createdAt: hace(120),
      ...datos,
    } as Prisma.PaymentUncheckedCreateInput,
  })
  ids[nombre] = pago.id
  return pago
}

const aviso = (nombre: string, datos: Partial<Prisma.ProviderEventLogUncheckedCreateInput>) =>
  prisma.providerEventLog
    .create({
      data: {
        provider: 'PAYMENT_PROCESSOR',
        eventId: `blumon-tpv-${fixture}-${nombre}`,
        payload: {},
        createdAt: hace(60 * 30),
        ...datos,
      } as Prisma.ProviderEventLogUncheckedCreateInput,
    })
    .then(e => (ids[nombre] = e.id))

const caso = (llave: string, categoria: string) =>
  prisma.moneyAnomaly.findUnique({ where: { stripeEventId_category: { stripeEventId: llave, category: categoria } } })
const cuantos = (llave: string) => prisma.moneyAnomaly.count({ where: { stripeEventId: llave } })

beforeAll(async () => {
  exigirBaseDesechable()
  await prisma.organization.create({ data: { id: fixture, name: fixture, email: `${fixture}@example.test`, phone: '5500000000' } })
  for (const id of [venueId, ...otras]) {
    await prisma.venue.create({
      data: { id, organizationId: fixture, name: id, slug: id, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
  }
  const provider = await prisma.paymentProvider.upsert({
    where: { code: 'BLUMON' },
    update: {},
    create: { code: 'BLUMON', name: 'Blumon', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
  })
  const comercio = (serial: string) =>
    prisma.merchantAccount.create({
      data: { providerId: provider.id, externalMerchantId: `${fixture}-${serial}`, credentialsEncrypted: {}, blumonSerialNumber: serial },
    })
  const deUna = await comercio(serialDeUna)
  const deVarias = await comercio(serialDeVarias)
  const sinAvisos = await comercio(serialSinAvisos)
  ids.comercios = [deUna.id, deVarias.id, sinAvisos.id].join(',')
  // Serial virtual: sin fila en Terminal; la afiliación de UNA sucursal y la de DOS.
  await prisma.venuePaymentConfig.create({ data: { venueId, primaryAccountId: deUna.id } })
  for (const id of otras) await prisma.venuePaymentConfig.create({ data: { venueId: id, primaryAccountId: deVarias.id } })

  // Los comercios de Blumon que sí mandan avisos (uno en los últimos 30 días).
  await aviso('procesado-una', { status: 'PROCESSED', payload: { serialNumber: serialDeUna } })

  // D1: el cobro que el banco aprobó tarde y su bitácora de la rama ganadora.
  const tarde = await cobro('tarde', {
    amount: new Prisma.Decimal(140),
    tipAmount: new Prisma.Decimal(14),
    processorData: { blumonWebhookReceived: true },
  })
  await prisma.activityLog.create({
    data: {
      action: 'TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW',
      entity: 'TerminalPaymentRequest',
      entityId: `${fixture}-solicitud`,
      venueId,
      createdAt: hace(60 * 24 * 13),
      data: {
        requestId: `${fixture}-req`,
        paymentId: tarde.id,
        orderId: tarde.orderId,
        previousFailureCode: 'NO_EVIDENCE_AFTER_WINDOW',
        otherCardPaymentsOnOrderAfterRelease: 0,
      },
    },
  })

  // D3 · cobros de Blumon TPV.
  await cobro('sinAviso', { merchantAccountId: deUna.id, amount: new Prisma.Decimal(200), tipAmount: new Prisma.Decimal(30) })
  await cobro('conAviso', { merchantAccountId: deUna.id, processorData: { blumonWebhookReceived: true } })
  await cobro('reciente', { merchantAccountId: deUna.id, createdAt: hace(5) })
  await cobro('comercioSinAvisos', { merchantAccountId: sinAvisos.id })
  await cobro('selladoViejo', {
    merchantAccountId: deUna.id,
    createdAt: hace(60 * 24 * 5),
    processorData: { webhookAuditAlertedAt: hace(60 * 24 * 5).toISOString() },
  })

  // D3 · avisos huérfanos.
  await aviso('huerfanoDeUna', {
    status: 'ERROR',
    errorReason: 'ORPHANED',
    payload: { amount: '29150.00', serialNumber: serialDeUna, lastFour: '4242', authorizationCode: 'AUT1' },
  })
  await aviso('huerfanoDeVarias', { status: 'ERROR', errorReason: 'ORPHANED', payload: { amount: '80.50', serialNumber: serialDeVarias } })
  await aviso('huerfanoYaConCobro', {
    status: 'PROCESSED',
    errorReason: 'ORPHANED',
    payload: { amount: '10.00', serialNumber: serialDeUna },
  })
})

afterAll(async () => {
  if (!venueId) return
  // El huérfano de varias sucursales queda sin negocio: se borra por su llave.
  await prisma.moneyAnomaly.deleteMany({
    where: {
      OR: [{ venueId: { in: [venueId, ...otras] } }, { stripeEventId: { in: Object.values(ids).map(id => `blumon-huerfano:${id}`) } }],
    },
  })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.providerEventLog.deleteMany({ where: { eventId: { startsWith: `blumon-tpv-${fixture}` } } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.venuePaymentConfig.deleteMany({ where: { venueId: { in: [venueId, ...otras] } } })
  await prisma.merchantAccount.deleteMany({ where: { id: { in: (ids.comercios ?? '').split(',') } } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueId, ...otras] } } })
  await prisma.organization.deleteMany({ where: { id: fixture } })
  await prisma.$disconnect()
})

describe('Fuentes de casos de dinero: aprobado tardío y Blumon', () => {
  it('cada fuente abre UNA vez su caso, con negocio, monto (con propina), responsable y plazo; otra corrida no duplica', async () => {
    await abrirCasosPorDetectores([])

    const tarde = await caso(`aprobado-tardio:${ids.tarde}`, 'CARD_APPROVED_LATE')
    expect(tarde).toEqual(expect.objectContaining({ venueId, owner: 'Avoqado', resolvedAt: null }))
    expect(tarde?.amount?.toFixed(2)).toBe('154.00')
    expect(tarde?.dueAt).not.toBeNull()
    expect(tarde?.observedState).toEqual(expect.objectContaining({ requestId: `${fixture}-req`, paymentId: ids.tarde }))

    const sinAviso = await caso(`blumon-sin-aviso:${ids.sinAviso}`, 'BLUMON_PAYMENT_WITHOUT_WEBHOOK')
    expect(sinAviso).toEqual(expect.objectContaining({ venueId, owner: 'Avoqado' }))
    expect(sinAviso?.amount?.toFixed(2)).toBe('230.00')
    // Lo que salió de la ventana de 48 h de la alarma (ya sellado) también entra.
    expect(await caso(`blumon-sin-aviso:${ids.selladoViejo}`, 'BLUMON_PAYMENT_WITHOUT_WEBHOOK')).not.toBeNull()
    // Con aviso, demasiado reciente, o de un comercio que nunca manda avisos: no es caso.
    for (const n of ['conAviso', 'reciente', 'comercioSinAvisos', 'tarde']) expect(await cuantos(`blumon-sin-aviso:${ids[n]}`)).toBe(0)

    const deUna = await caso(`blumon-huerfano:${ids.huerfanoDeUna}`, 'BLUMON_CHARGE_WITHOUT_PAYMENT')
    expect(deUna).toEqual(expect.objectContaining({ venueId, owner: 'Avoqado' }))
    expect(deUna?.amount?.toFixed(2)).toBe('29150.00')
    expect(JSON.stringify(deUna?.observedState)).not.toContain('4242')
    const deVarias = await caso(`blumon-huerfano:${ids.huerfanoDeVarias}`, 'BLUMON_CHARGE_WITHOUT_PAYMENT')
    expect(deVarias).toEqual(expect.objectContaining({ venueId: null }))
    expect(deVarias?.amount?.toFixed(2)).toBe('80.50')
    expect(await cuantos(`blumon-huerfano:${ids.huerfanoYaConCobro}`)).toBe(0)

    await abrirCasosPorDetectores([])
    for (const llave of [
      `aprobado-tardio:${ids.tarde}`,
      `blumon-sin-aviso:${ids.sinAviso}`,
      `blumon-sin-aviso:${ids.selladoViejo}`,
      `blumon-huerfano:${ids.huerfanoDeUna}`,
      `blumon-huerfano:${ids.huerfanoDeVarias}`,
    ])
      expect(await cuantos(llave)).toBe(1)
  })

  it('un caso ya cerrado no se reabre en la siguiente corrida (la llave es la misma)', async () => {
    await prisma.moneyAnomaly.updateMany({
      where: { stripeEventId: `aprobado-tardio:${ids.tarde}` },
      data: {
        resolvedAt: new Date(),
        resolution: 'Explicado: el cliente no pagó otra vez',
        resolutionKind: 'EXPLICADO',
        resolvedBy: 'prueba',
      },
    })
    await abrirCasosPorDetectores([])
    expect(await cuantos(`aprobado-tardio:${ids.tarde}`)).toBe(1)
    expect((await caso(`aprobado-tardio:${ids.tarde}`, 'CARD_APPROVED_LATE'))?.resolvedAt).not.toBeNull()
  })
})
