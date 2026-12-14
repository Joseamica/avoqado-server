/**
 * Bandeja de casos de dinero · fuentes que antes sólo gritaban en el log (hz:cf0cb7d8:D1, D3), contra Postgres de verdad:
 *  - D1: la bitácora del aprobado tardío (rama ganadora del cobro POS → TPV) abre su caso con el monto del cobro + propina;
 *  - D3: un cobro de Blumon TPV que la alarma selló «sin aviso» y un aviso de Blumon huérfano abren su caso; el huérfano sin
 *    sucursal la toma del serial cuando la afiliación es de UNA sola sucursal; si no, queda sin negocio (no se adivina).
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
/** Otra organización, de UNA sola sucursal, con la afiliación sólo en su configuración de organización (Codex r1 #4). */
const otraOrganizacion = `${fixture}-org`
const sucursalUnica = `${fixture}-unica`
const todas = [venueId, ...otras, sucursalUnica]
const hace = (min: number) => new Date(Date.now() - min * 60_000)
const serialNuevo = () => `9${randomUUID().replace(/\D/g, '').padEnd(10, '7').slice(0, 10)}`
const serialDeUna = serialNuevo()
const serialDeVarias = serialNuevo()
const serialDeOrganizacion = serialNuevo()
const serialDeTerminal = serialNuevo()
/** La caja del motor propio: serie virtual puesta sólo en `assignedMerchantIds` de una terminal (hz:4583764e:D1). */
const serialDeCaja = serialNuevo()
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
  await prisma.organization.create({
    data: { id: otraOrganizacion, name: otraOrganizacion, email: `${otraOrganizacion}@example.test`, phone: '5500000000' },
  })
  await prisma.venue.create({
    data: {
      id: sucursalUnica,
      organizationId: otraOrganizacion,
      name: sucursalUnica,
      slug: sucursalUnica,
      timezone: 'America/Mexico_City',
      currency: 'MXN',
    },
  })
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
  const deOrganizacion = await comercio(serialDeOrganizacion)
  const caja = await comercio(serialDeCaja)
  ids.comercios = [deUna.id, deVarias.id, deOrganizacion.id, caja.id].join(',')
  await prisma.organizationPaymentConfig.create({ data: { organizationId: otraOrganizacion, primaryAccountId: deOrganizacion.id } })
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
      // Más vieja que los 14 días de antes: prueba la ventana de 30.
      createdAt: hace(60 * 24 * 20),
      data: {
        requestId: `${fixture}-req`,
        paymentId: tarde.id,
        orderId: tarde.orderId,
        previousFailureCode: 'NO_EVIDENCE_AFTER_WINDOW',
        otherCardPaymentsOnOrderAfterRelease: 0,
      },
    },
  })

  // La ventana de 30 días también vale para la tarjeta tardía de Pago rápido (hz:cf0cb7d8:D2).
  const tarjetaTardia = await cobro('tarjetaTardia', { processorData: { blumonWebhookReceived: true } })
  await prisma.activityLog.create({
    data: {
      action: 'LATE_CARD_RECORDED',
      entity: 'Payment',
      entityId: tarjetaTardia.id,
      venueId,
      createdAt: hace(60 * 24 * 20),
      data: {
        paymentId: tarjetaTardia.id,
        orderId: tarjetaTardia.orderId,
        terminalId: null,
        amount: 50,
        tipAmount: 5,
        attemptStartedAt: hace(60 * 24 * 20 + 3).toISOString(),
        recordedAt: hace(60 * 24 * 20).toISOString(),
        minutesLate: 3,
      },
    },
  })

  // hz:7bebcbb5:D1 · señales de cobro sobre ventas ya liberadas que no quedaron registradas (re-retención).
  const solicitud = (nombre: string) =>
    prisma.terminalPaymentRequest
      .create({
        data: {
          requestId: `${fixture}-${nombre}`,
          venueId,
          terminalId: `${fixture}-terminal`,
          amountCents: 10000,
          tipCents: 1500,
          status: 'TIMED_OUT',
          failureCode: 'BANK_APPROVED_AWAITING_PAYMENT',
          expiresAt: hace(60 * 24),
        } as Prisma.TerminalPaymentRequestUncheckedCreateInput,
      })
      .then(r => (ids[nombre] = r.id))
  const bitacora = (accion: string, solicitudId: string, data: Record<string, unknown> = {}) =>
    prisma.activityLog.create({
      data: {
        action: accion,
        entity: 'TerminalPaymentRequest',
        entityId: solicitudId,
        venueId,
        createdAt: hace(60 * 24 * 2),
        data: { requestId: `${fixture}-req`, orderId: null, amountCents: 10000, ...data },
      },
    })
  // Dos señales de la MISMA venta: un solo caso.
  await solicitud('retenida')
  await bitacora('TERMINAL_PAYMENT_WINDOW_BANK_APPROVED_AWAITING_PAYMENT', ids.retenida, { eventLogId: 'ev-1' })
  await bitacora('TERMINAL_PAYMENT_TERMINAL_CLAIM_AFTER_RELEASE', ids.retenida)
  // Retenida y después registrada (aprobado tardío de la misma solicitud): sólo el caso del aprobado tardío.
  await solicitud('retenidaLuegoRegistrada')
  await bitacora('TERMINAL_PAYMENT_UNBOUND_PAYMENT_AFTER_RELEASE', ids.retenidaLuegoRegistrada)
  const registrado = await cobro('registradoTrasRetener', { processorData: { blumonWebhookReceived: true } })
  await bitacora('TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW', ids.retenidaLuegoRegistrada, { paymentId: registrado.id })
  // Retenida cuyo cobro se registra DESPUÉS de abrir su caso: lo agrega la segunda prueba.
  await solicitud('retenidaPrimero')
  await bitacora('TERMINAL_PAYMENT_REFERENCE_COLLISION_AFTER_RELEASE', ids.retenidaPrimero)

  // D3 · cobros de Blumon TPV.
  // La alarma de 10 min es la autoridad: sólo lo que ELLA selló es caso.
  const sello = { webhookAuditAlertedAt: hace(90).toISOString() }
  await cobro('sinAviso', {
    merchantAccountId: deUna.id,
    amount: new Prisma.Decimal(200),
    tipAmount: new Prisma.Decimal(30),
    processorData: sello,
  })
  // Sin sello (aunque no tenga aviso): la alarma no lo denunció, no es caso.
  await cobro('sinSello', { merchantAccountId: deUna.id })
  // Sellado y después llegó el aviso de Blumon: el cargo quedó confirmado, no es caso.
  await cobro('selladoYLuegoAviso', { merchantAccountId: deUna.id, processorData: { ...sello, blumonWebhookReceived: true } })
  // Fuera de la ventana de 48 h de la alarma pero sellado: sí es caso.
  await cobro('selladoViejo', {
    merchantAccountId: deUna.id,
    createdAt: hace(60 * 24 * 5),
    processorData: { webhookAuditAlertedAt: hace(60 * 24 * 5).toISOString() },
  })
  // Sellado y después le borraron el serial a la afiliación (sigue siendo de Blumon): sí es caso (Codex r2 #3).
  const sinSerial = await prisma.merchantAccount.create({
    data: { providerId: provider.id, externalMerchantId: `${fixture}-sin-serial`, credentialsEncrypted: {} },
  })
  ids.comercios += `,${sinSerial.id}`
  await cobro('selladoSinSerial', { merchantAccountId: sinSerial.id, processorData: sello })

  // Terminales físicas: una de la sucursal A con el serial de la afiliación COMPARTIDA (A no la configura, B1 y B2 sí), y una de la
  // sucursal única sin afiliación con su serial.
  await prisma.terminal.create({ data: { venueId, name: 'PAX A', serialNumber: `AVQD-${serialDeVarias}`, type: 'TPV_ANDROID' } })
  await prisma.terminal.create({
    data: {
      venueId: sucursalUnica,
      name: 'PAX única',
      serialNumber: `AVQD-${serialDeTerminal}`,
      type: 'TPV_ANDROID',
      assignedMerchantIds: [caja.id],
    },
  })

  // D3 · avisos huérfanos.
  await aviso('huerfanoDeUna', {
    status: 'ERROR',
    errorReason: 'ORPHANED',
    payload: { amount: '29150.00', serialNumber: serialDeUna, lastFour: '4242', authorizationCode: 'AUT1' },
  })
  // El receptor estampó A (la terminal física), pero la afiliación es de B1 y B2: no se adivina (Codex r3 #1).
  await aviso('huerfanoDeVarias', {
    status: 'ERROR',
    errorReason: 'ORPHANED',
    venueId,
    payload: { amount: '80.50', serialNumber: serialDeVarias },
  })
  // Serial con un tabulador al final: se recorta como lo hace el receptor (Codex r4).
  await aviso('huerfanoConTabulador', {
    status: 'ERROR',
    errorReason: 'ORPHANED',
    payload: { amount: '20.00', serialNumber: `${serialDeUna}\t` },
  })
  // La terminal se movió a otra sucursal después del cargo: vale la sucursal que el receptor estampó al llegar (Codex r4).
  await aviso('huerfanoTerminalMovida', {
    status: 'ERROR',
    errorReason: 'ORPHANED',
    venueId,
    payload: { amount: '25.00', serialNumber: serialDeTerminal },
  })
  // Sólo la terminal física (con el prefijo en el aviso): su sucursal.
  await aviso('huerfanoDeTerminal', {
    status: 'ERROR',
    errorReason: 'ORPHANED',
    payload: { amount: '15.00', serialNumber: `AVQD-${serialDeTerminal}` },
  })
  // La caja sólo está puesta en la terminal de la sucursal única (no en sus cuentas de cobro): su sucursal (hz:4583764e:D1).
  await aviso('huerfanoDeCaja', {
    status: 'ERROR',
    errorReason: 'ORPHANED',
    payload: { amount: '1.00', serialNumber: serialDeCaja },
  })
  await aviso('huerfanoDeOrganizacion', {
    status: 'ERROR',
    errorReason: 'ORPHANED',
    payload: { amount: '12.00', serialNumber: serialDeOrganizacion },
  })
  // Un importe que no cabe en la columna no tumba a los demás del lote (Codex r1 #5).
  await aviso('huerfanoMontoRaro', {
    status: 'ERROR',
    errorReason: 'ORPHANED',
    payload: { amount: '99999999999999.00', serialNumber: serialDeUna },
  })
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
      OR: [{ venueId: { in: todas } }, { stripeEventId: { in: Object.values(ids).map(id => `blumon-huerfano:${id}`) } }],
    },
  })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.providerEventLog.deleteMany({ where: { eventId: { startsWith: `blumon-tpv-${fixture}` } } })
  await prisma.terminalPaymentRequest.deleteMany({ where: { venueId } })
  await prisma.payment.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.venuePaymentConfig.deleteMany({ where: { venueId: { in: todas } } })
  await prisma.terminal.deleteMany({ where: { venueId: { in: todas } } })
  await prisma.organizationPaymentConfig.deleteMany({ where: { organizationId: otraOrganizacion } })
  await prisma.merchantAccount.deleteMany({ where: { id: { in: (ids.comercios ?? '').split(',') } } })
  await prisma.venue.deleteMany({ where: { id: { in: todas } } })
  await prisma.organization.deleteMany({ where: { id: { in: [fixture, otraOrganizacion] } } })
  await prisma.$disconnect()
})

describe('Fuentes de casos de dinero: aprobado tardío y Blumon', () => {
  it('cada fuente abre UNA vez su caso, con negocio, monto (con propina), responsable y plazo; otra corrida no duplica', async () => {
    await abrirCasosPorDetectores([])

    const tarde = await caso(`cobro-tras-liberar:${fixture}-solicitud`, 'CARD_APPROVED_LATE')
    expect(tarde).toEqual(expect.objectContaining({ venueId, owner: 'Avoqado', resolvedAt: null }))
    expect(tarde?.amount?.toFixed(2)).toBe('154.00')
    expect(tarde?.dueAt).not.toBeNull()
    expect(tarde?.observedState).toEqual(expect.objectContaining({ requestId: `${fixture}-req`, paymentId: ids.tarde }))

    const sinAviso = await caso(`blumon-sin-aviso:${ids.sinAviso}`, 'BLUMON_PAYMENT_WITHOUT_WEBHOOK')
    expect(sinAviso).toEqual(expect.objectContaining({ venueId, owner: 'Avoqado' }))
    expect(sinAviso?.amount?.toFixed(2)).toBe('230.00')
    // Lo que salió de la ventana de 48 h de la alarma (ya sellado) también entra.
    expect(await caso(`blumon-sin-aviso:${ids.selladoViejo}`, 'BLUMON_PAYMENT_WITHOUT_WEBHOOK')).not.toBeNull()
    expect(await caso(`blumon-sin-aviso:${ids.selladoSinSerial}`, 'BLUMON_PAYMENT_WITHOUT_WEBHOOK')).not.toBeNull()
    // Sin sello de la alarma, o con el aviso ya llegado: no es caso.
    for (const n of ['sinSello', 'selladoYLuegoAviso', 'tarde']) expect(await cuantos(`blumon-sin-aviso:${ids[n]}`)).toBe(0)

    const tarjeta = await caso(`tarjeta-tardia:${ids.tarjetaTardia}`, 'LATE_CARD_RECORDED')
    expect(tarjeta?.amount?.toFixed(2)).toBe('55.00')

    const deUna = await caso(`blumon-huerfano:${ids.huerfanoDeUna}`, 'BLUMON_CHARGE_WITHOUT_PAYMENT')
    expect(deUna).toEqual(expect.objectContaining({ venueId, owner: 'Avoqado' }))
    expect(deUna?.amount?.toFixed(2)).toBe('29150.00')
    expect(JSON.stringify(deUna?.observedState)).not.toContain('4242')
    const deVarias = await caso(`blumon-huerfano:${ids.huerfanoDeVarias}`, 'BLUMON_CHARGE_WITHOUT_PAYMENT')
    expect(deVarias).toEqual(expect.objectContaining({ venueId: null }))
    expect(deVarias?.amount?.toFixed(2)).toBe('80.50')
    // La afiliación sólo está en la configuración de la organización: no se adivina la sucursal (Codex r2 #4).
    expect(await caso(`blumon-huerfano:${ids.huerfanoDeOrganizacion}`, 'BLUMON_CHARGE_WITHOUT_PAYMENT')).toEqual(
      expect.objectContaining({ venueId: null }),
    )
    const raro = await caso(`blumon-huerfano:${ids.huerfanoMontoRaro}`, 'BLUMON_CHARGE_WITHOUT_PAYMENT')
    expect(raro).toEqual(expect.objectContaining({ venueId, amount: null }))
    expect(await caso(`blumon-huerfano:${ids.huerfanoDeTerminal}`, 'BLUMON_CHARGE_WITHOUT_PAYMENT')).toEqual(
      expect.objectContaining({ venueId: sucursalUnica }),
    )
    expect(await caso(`blumon-huerfano:${ids.huerfanoDeCaja}`, 'BLUMON_CHARGE_WITHOUT_PAYMENT')).toEqual(
      expect.objectContaining({ venueId: sucursalUnica }),
    )
    expect(await caso(`blumon-huerfano:${ids.huerfanoConTabulador}`, 'BLUMON_CHARGE_WITHOUT_PAYMENT')).toEqual(
      expect.objectContaining({ venueId }),
    )
    expect(await caso(`blumon-huerfano:${ids.huerfanoTerminalMovida}`, 'BLUMON_CHARGE_WITHOUT_PAYMENT')).toEqual(
      expect.objectContaining({ venueId }),
    )
    expect(await cuantos(`blumon-huerfano:${ids.huerfanoYaConCobro}`)).toBe(0)

    const retenida = await caso(`cobro-tras-liberar:${ids.retenida}`, 'CARD_APPROVED_LATE')
    expect(retenida).toEqual(expect.objectContaining({ venueId, owner: 'Avoqado' }))
    expect(retenida?.amount?.toFixed(2)).toBe('115.00')
    expect(retenida?.observedState).toEqual(
      expect.objectContaining({
        solicitud: ids.retenida,
        registrado: false,
        accion: 'TERMINAL_PAYMENT_WINDOW_BANK_APPROVED_AWAITING_PAYMENT',
        senales: ['TERMINAL_PAYMENT_WINDOW_BANK_APPROVED_AWAITING_PAYMENT', 'TERMINAL_PAYMENT_TERMINAL_CLAIM_AFTER_RELEASE'],
      }),
    )
    // Retenida y después registrada: un solo caso, el del aprobado tardío.
    expect(await cuantos(`cobro-tras-liberar:${ids.retenidaLuegoRegistrada}`)).toBe(1)
    const registrada = await caso(`cobro-tras-liberar:${ids.retenidaLuegoRegistrada}`, 'CARD_APPROVED_LATE')
    expect(registrada?.observedState).toEqual(
      expect.objectContaining({
        registrado: true,
        paymentId: ids.registradoTrasRetener,
        // El mismo caso enseña que antes llegó una señal sin registrar (Codex r2 #2).
        senales: ['TERMINAL_PAYMENT_UNBOUND_PAYMENT_AFTER_RELEASE', 'TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW'],
      }),
    )

    await abrirCasosPorDetectores([])
    expect(await cuantos(`cobro-tras-liberar:${ids.retenida}`)).toBe(1)
    for (const llave of [
      `cobro-tras-liberar:${fixture}-solicitud`,
      `blumon-sin-aviso:${ids.sinAviso}`,
      `blumon-sin-aviso:${ids.selladoViejo}`,
      `blumon-sin-aviso:${ids.selladoSinSerial}`,
      `blumon-huerfano:${ids.huerfanoDeUna}`,
      `blumon-huerfano:${ids.huerfanoDeVarias}`,
    ])
      expect(await cuantos(llave)).toBe(1)
  })

  it('un caso ya cerrado no se reabre en la siguiente corrida (la llave es la misma)', async () => {
    await prisma.moneyAnomaly.updateMany({
      where: { stripeEventId: `cobro-tras-liberar:${fixture}-solicitud` },
      data: {
        resolvedAt: new Date(),
        resolution: 'Explicado: el cliente no pagó otra vez',
        resolutionKind: 'EXPLICADO',
        resolvedBy: 'prueba',
      },
    })
    await abrirCasosPorDetectores([])
    expect(await cuantos(`cobro-tras-liberar:${fixture}-solicitud`)).toBe(1)
    expect((await caso(`cobro-tras-liberar:${fixture}-solicitud`, 'CARD_APPROVED_LATE'))?.resolvedAt).not.toBeNull()
  })

  it('hz:7bebcbb5:D1 · si el cobro de una venta re-retenida se registra DESPUÉS de abrir su caso, no nace otro (misma llave)', async () => {
    await abrirCasosPorDetectores([])
    expect(await cuantos(`cobro-tras-liberar:${ids.retenidaPrimero}`)).toBe(1)
    const tarde = await cobro('registradoDespues', { processorData: { blumonWebhookReceived: true } })
    await prisma.activityLog.create({
      data: {
        action: 'TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW',
        entity: 'TerminalPaymentRequest',
        entityId: ids.retenidaPrimero,
        venueId,
        createdAt: hace(60),
        data: { requestId: `${fixture}-req`, paymentId: tarde.id, orderId: tarde.orderId },
      },
    })
    await abrirCasosPorDetectores([])
    // La misma llave (la solicitud): la base no deja un segundo caso por el mismo dinero.
    expect(await cuantos(`cobro-tras-liberar:${ids.retenidaPrimero}`)).toBe(1)
    expect(await prisma.moneyAnomaly.count({ where: { observedState: { path: ['paymentId'], equals: tarde.id } } })).toBe(0)
  })
})
