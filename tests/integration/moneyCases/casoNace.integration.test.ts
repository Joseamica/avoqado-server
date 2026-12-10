/**
 * Bandeja de casos de dinero (hz:38974bf4:D2) contra Postgres de verdad: todo caso nace con negocio, responsable y plazo SIN que
 * su escritor lo mande. Lo ponen el disparador `money_anomaly_fill_venue` y los defaults de la migración `casos_de_dinero`, así
 * que los 11 escritores de hoy (y los de mañana) quedan cubiertos sin tocarlos.
 */
import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import prisma from '@/utils/prismaClient'
import { exigirBaseDesechable } from '../payments/webhookCheckpoint.fixture'

const fixture = `casonace-${randomUUID()}`
const venueId = fixture
const otraSucursal = `${fixture}-otra`
let reservationId = ''
const TRES_DIAS = 3 * 24 * 3_600_000
const llave = (n: string) => `${fixture}:${n}`

beforeAll(async () => {
  exigirBaseDesechable()
  await prisma.organization.create({ data: { id: fixture, name: fixture, email: `${fixture}@example.test`, phone: '5500000000' } })
  for (const id of [venueId, otraSucursal]) {
    await prisma.venue.create({
      data: { id, organizationId: fixture, name: id, slug: id, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
  }
  const inicio = new Date(Date.now() + 86_400_000)
  const fin = new Date(inicio.getTime() + 3_600_000)
  const r = await prisma.reservation.create({
    data: { venueId, confirmationCode: fixture.slice(-10), startsAt: inicio, endsAt: fin, duration: 60, blockedEndsAt: fin },
  })
  reservationId = r.id
})

afterAll(async () => {
  if (!venueId) return
  await prisma.moneyAnomaly.deleteMany({ where: { stripeEventId: { startsWith: fixture } } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueId, otraSucursal] } } })
  await prisma.organization.deleteMany({ where: { id: fixture } })
  await prisma.$disconnect()
})

const nace = (n: string, data: Record<string, unknown>) =>
  prisma.moneyAnomaly.create({
    data: { category: 'PRUEBA_CASO_NACE', stripeEventId: llave(n), expectedState: {}, observedState: {}, ...data },
  })

describe('Un caso de dinero nace con negocio, responsable y plazo', () => {
  it('toma el negocio del estado esperado', async () => {
    const c = await nace('esperado', { expectedState: { venueId } })
    expect(c.venueId).toBe(venueId)
  })

  it('toma el negocio del estado observado si el esperado no lo trae', async () => {
    const c = await nace('observado', { observedState: { venueId } })
    expect(c.venueId).toBe(venueId)
  })

  it('toma el negocio de la reserva si ningún estado lo trae', async () => {
    const c = await nace('reserva', { reservationId })
    expect(c.venueId).toBe(venueId)
  })

  it('el negocio que manda el escritor gana', async () => {
    const c = await nace('explicito', { venueId: otraSucursal, expectedState: { venueId } })
    expect(c.venueId).toBe(otraSucursal)
  })

  it('sin negocio en ningún lado queda vacío, sin fallar', async () => {
    const c = await nace('sin-negocio', { reservationId: 'no-existe' })
    expect(c.venueId).toBeNull()
  })

  it('el responsable es Avoqado y vence en 3 días (UTC), con la sesión en UTC y en Ciudad de México', async () => {
    for (const zona of ['UTC', 'America/Mexico_City']) {
      const [c] = await prisma.$transaction(async tx => {
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zona}'`)
        const creado = await tx.moneyAnomaly.create({
          data: { category: 'PRUEBA_CASO_NACE', stripeEventId: llave(`zona-${zona}`), expectedState: {}, observedState: {} },
        })
        return [creado]
      })
      expect(c.owner).toBe('Avoqado')
      expect(c.dueAt).not.toBeNull()
      expect(Math.abs(c.dueAt!.getTime() - (Date.now() + TRES_DIAS))).toBeLessThan(5 * 60_000)
    }
  })

  it('un upsert sobre una llave que ya existe conserva la fila (negocio y plazo no cambian)', async () => {
    const primero = await nace('upsert', { expectedState: { venueId } })
    const segundo = await prisma.moneyAnomaly.upsert({
      where: { stripeEventId_category: { stripeEventId: llave('upsert'), category: 'PRUEBA_CASO_NACE' } },
      create: { category: 'PRUEBA_CASO_NACE', stripeEventId: llave('upsert'), expectedState: { venueId: otraSucursal }, observedState: {} },
      update: {},
    })
    expect(segundo.id).toBe(primero.id)
    expect(segundo.venueId).toBe(venueId)
    expect(segundo.dueAt?.getTime()).toBe(primero.dueAt?.getTime())
  })

  it('createMany con skipDuplicates también llena el negocio (el camino de casi todos los escritores)', async () => {
    const { count } = await prisma.moneyAnomaly.createMany({
      data: [{ category: 'PRUEBA_CASO_NACE', stripeEventId: llave('createMany'), expectedState: {}, observedState: { venueId } }],
      skipDuplicates: true,
    })
    expect(count).toBe(1)
    const fila = await prisma.moneyAnomaly.findUnique({
      where: { stripeEventId_category: { stripeEventId: llave('createMany'), category: 'PRUEBA_CASO_NACE' } },
    })
    expect(fila?.venueId).toBe(venueId)
    expect(fila?.owner).toBe('Avoqado')
  })
})

/**
 * Codex r3 #9: dos escritores de hoy ya guardan el monto exacto en pesos (texto con 2 decimales) y la bandeja mostraba «—». El
 * disparador lo copia a `amount` (sólo si viene vacío y el texto es un monto válido), y la migración hace lo mismo con lo viejo.
 */
describe('El monto de los escritores que ya lo guardan', () => {
  const nace = (n: string, category: string, estados: { expectedState?: object; observedState?: object; amount?: string }) =>
    prisma.moneyAnomaly.create({
      data: { category, stripeEventId: llave(`monto-${n}`), expectedState: {}, observedState: {}, ...estados },
    })

  it.each([
    [
      'tarjeta capturada fuera: lo recibido',
      'ONLINE_ORDER_CARD_CAPTURED_OUTSIDE',
      { observedState: { amountReceived: '250.50' } },
      '250.50',
    ],
    [
      'tarjeta capturada fuera: lo recibido gana a lo esperado',
      'ONLINE_ORDER_CARD_CAPTURED_OUTSIDE',
      { expectedState: { amount: '300.00' }, observedState: { amountReceived: '250.00' } },
      '250.00',
    ],
    [
      'tarjeta capturada fuera: sin lo recibido, lo esperado',
      'ONLINE_ORDER_CARD_CAPTURED_OUTSIDE',
      { expectedState: { amount: '300' }, observedState: { amountReceived: 'n/a' } },
      '300.00',
    ],
    ['cita por pagar atorada: el depósito', 'RESERVATION_CHECKOUT_STUCK', { observedState: { depositAmount: '99.9' } }, '99.90'],
    // Codex r4 R4-2: la devolución de un pedido en línea que Stripe revirtió, y la hecha fuera de Avoqado.
    ['devolución revertida: su monto', 'ONLINE_ORDER_CARD_REFUND_REVERSED', { observedState: { amount: '120.00' } }, '120.00'],
    ['devolución fuera de Avoqado: su monto', 'ONLINE_ORDER_REFUND_OUTSIDE_AVOQADO', { observedState: { amount: '35.5' } }, '35.50'],
    ['un número JSON también vale', 'ONLINE_ORDER_REFUND_OUTSIDE_AVOQADO', { observedState: { amount: 42.5 } }, '42.50'],
    // Codex r5 #4: el reembolso de una venta con tarjetas de regalo sin cancelación (Decimal.toString, sin decimales fijos).
    ['tarjetas de regalo sin cancelar: sin decimales', 'GIFT_CARD_REFUND_WITHOUT_CANCEL', { observedState: { monto: '150' } }, '150.00'],
    ['tarjetas de regalo sin cancelar: un decimal', 'GIFT_CARD_REFUND_WITHOUT_CANCEL', { observedState: { monto: '150.5' } }, '150.50'],
  ])('%s', async (n, category, estados, esperado) => {
    const c = await nace(n, category, estados)
    expect(c.amount?.toFixed(2)).toBe(esperado)
  })

  it.each([
    ['texto que no es monto', 'RESERVATION_CHECKOUT_STUCK', { observedState: { depositAmount: '1,500.00' } }],
    ['negativo', 'RESERVATION_CHECKOUT_STUCK', { observedState: { depositAmount: '-5.00' } }],
    ['tres decimales', 'ONLINE_ORDER_CARD_CAPTURED_OUTSIDE', { observedState: { amountReceived: '1.005' } }],
    ['más de 10 enteros', 'ONLINE_ORDER_CARD_CAPTURED_OUTSIDE', { observedState: { amountReceived: '12345678901.00' } }],
    ['otra categoría con un campo parecido', 'PRUEBA_CASO_NACE', { observedState: { amountReceived: '10.00', depositAmount: '10.00' } }],
    ['devolución fuera de Avoqado sin monto de Stripe', 'ONLINE_ORDER_REFUND_OUTSIDE_AVOQADO', { observedState: { amount: null } }],
    ['tarjetas de regalo sin cancelar con tres decimales', 'GIFT_CARD_REFUND_WITHOUT_CANCEL', { observedState: { monto: '150.005' } }],
  ])('se queda vacío: %s', async (n, category, estados) => {
    const c = await nace(`vacio-${n}`, category, estados)
    expect(c.amount).toBeNull()
  })

  it('el monto que manda el escritor gana', async () => {
    const c = await nace('explicito', 'RESERVATION_CHECKOUT_STUCK', { observedState: { depositAmount: '99.00' }, amount: '12.00' })
    expect(c.amount?.toFixed(2)).toBe('12.00')
  })

  it('la migración llena lo que ya existía (su relleno, leído del archivo de la migración)', async () => {
    const vieja = await nace('relleno', 'RESERVATION_CHECKOUT_STUCK', { observedState: { depositAmount: '45.50' } })
    const invalida = await nace('relleno-invalido', 'RESERVATION_CHECKOUT_STUCK', { observedState: { depositAmount: 'x' } })
    // Antes de la migración no había disparador: se vacía a mano para quedar como una fila vieja.
    await prisma.moneyAnomaly.updateMany({ where: { id: { in: [vieja.id, invalida.id] } }, data: { amount: null } })

    const sql = readFileSync(join(__dirname, '../../../prisma/migrations/20261209210000_casos_de_dinero/migration.sql'), 'utf8')
    // El UPDATE del paso 2b, tal cual (las funciones que usa ya existen: las creó la migración).
    const paso = sql.slice(sql.indexOf('-- 2b.'), sql.indexOf('-- 2c.'))
    const relleno = paso.slice(paso.indexOf('UPDATE "MoneyAnomaly"'), paso.indexOf(';', paso.indexOf('UPDATE "MoneyAnomaly"')))
    expect(relleno).toContain('SET amount = money_anomaly_amount')
    await prisma.$executeRawUnsafe(relleno)

    expect((await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: vieja.id } })).amount?.toFixed(2)).toBe('45.50')
    expect((await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: invalida.id } })).amount).toBeNull()
  })
})

/**
 * Codex r4 #1: el código viejo CERRABA el «está tardando» cuando Stripe rechazaba la devolución («No se pudo devolver: …»), aunque
 * el depósito siguiera sin devolverse. La migración reabre esos casos si la reserva sigue con la devolución fallida y el depósito
 * pagado, con el motivo en lo observado; su plazo lo pone el paso siguiente de la misma migración (el de los abiertos).
 */
describe('La migración reabre los rechazos de Stripe que el código viejo cerraba', () => {
  let reservas = 0
  async function reserva(depositStatus: 'PAID' | 'REFUNDED', refundStatus: 'FAILED' | 'SUCCEEDED') {
    const inicio = new Date(Date.now() + 2 * 86_400_000)
    const fin = new Date(inicio.getTime() + 3_600_000)
    return prisma.reservation.create({
      data: {
        venueId,
        confirmationCode: `${fixture.slice(-6)}${depositStatus[0]}${refundStatus[0]}${++reservas}`,
        startsAt: inicio,
        endsAt: fin,
        duration: 60,
        blockedEndsAt: fin,
        depositStatus,
        refundStatus,
      },
    })
  }

  const cerradoPorElSistema = (n: string, rid: string) =>
    prisma.moneyAnomaly.create({
      data: {
        category: 'DEPOSIT_REFUND_TAKING_LONG',
        stripeEventId: llave(`reabrir-${n}`),
        reservationId: rid,
        expectedState: { venueId, refundStatus: 'SUCCEEDED' },
        observedState: { refundStatus: 'PENDING', intentos: 8 },
        resolvedAt: new Date(),
        resolvedBy: 'SYSTEM',
        resolution: 'No se pudo devolver: charge_disputed',
      },
    })

  const pasoDosC = () => {
    const sql = readFileSync(join(__dirname, '../../../prisma/migrations/20261209210000_casos_de_dinero/migration.sql'), 'utf8')
    const paso = sql.slice(sql.indexOf('-- 2c.'), sql.indexOf('-- 3.'))
    return paso.slice(paso.indexOf('UPDATE "MoneyAnomaly"'), paso.indexOf(';', paso.indexOf('UPDATE "MoneyAnomaly"')))
  }

  // Codex r5 #2: si la reserva ya tiene ABIERTO el caso «depósito cobrado sobre una reserva cancelada», ése ya lleva el dinero que
  // se debe: reabrir también el «tarda» presentaría la misma devolución dos veces.
  it('does not reopen it when the same reservation has an OPEN cancelled-reservation case', async () => {
    const rid = (await reserva('PAID', 'FAILED')).id
    const cancelada = await prisma.moneyAnomaly.create({
      data: {
        category: 'DEPOSIT_PAID_ON_CANCELLED_RESERVATION',
        stripeEventId: llave('reabrir-con-cancelada-abierta'),
        reservationId: rid,
        expectedState: { venueId },
        observedState: {},
      },
    })
    const tarda = await cerradoPorElSistema('con-cancelada', rid)

    await prisma.$executeRawUnsafe(pasoDosC())

    expect((await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: tarda.id } })).resolvedAt).not.toBeNull()
    expect((await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: cancelada.id } })).resolvedAt).toBeNull()
  })

  it('reopens it with the reason when the deposit is still owed; leaves alone one that was refunded after all', async () => {
    const debe = await cerradoPorElSistema('debe', (await reserva('PAID', 'FAILED')).id)
    const yaDevuelto = await cerradoPorElSistema('devuelto', (await reserva('REFUNDED', 'SUCCEEDED')).id)

    const sql = readFileSync(join(__dirname, '../../../prisma/migrations/20261209210000_casos_de_dinero/migration.sql'), 'utf8')
    // Va ANTES del paso que pone el plazo a lo abierto: así el caso reabierto también nace con su plazo.
    expect(sql.indexOf('-- 2c.')).toBeGreaterThan(-1)
    expect(sql.indexOf('-- 2c.')).toBeLessThan(sql.indexOf('-- 3.'))
    const paso = sql.slice(sql.indexOf('-- 2c.'), sql.indexOf('-- 3.'))
    await prisma.$executeRawUnsafe(
      paso.slice(paso.indexOf('UPDATE "MoneyAnomaly"'), paso.indexOf(';', paso.indexOf('UPDATE "MoneyAnomaly"'))),
    )

    const reabierto = await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: debe.id } })
    expect(reabierto).toMatchObject({ resolvedAt: null, resolvedBy: null, resolution: null, resolutionKind: null })
    expect(reabierto.observedState).toEqual({ refundStatus: 'FAILED', motivo: 'charge_disputed', intentos: 8 })
    const igual = await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id: yaDevuelto.id } })
    expect(igual.resolvedAt).not.toBeNull()
    expect(igual.resolution).toBe('No se pudo devolver: charge_disputed')
  })
})
