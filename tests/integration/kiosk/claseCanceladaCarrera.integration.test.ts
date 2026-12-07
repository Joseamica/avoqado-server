/**
 * hz:d46b99a0:D1 — contra Postgres de verdad (los candados cruzados no se prueban con dobles).
 *
 * El kiosco toma los candados en el MISMO orden que la cancelación de la clase (clase → reserva). Así, una cancelación y una
 * llegada a la vez nunca se bloquean cruzadas: gana una completa y la otra la ve. Si la reserva se mueve de clase mientras el
 * kiosco espera, el kiosco vuelve a empezar con la clase nueva.
 *
 * Para cruzarlas de verdad, un «bloqueador» (otro cliente) retiene la fila de una reserva: las operaciones se lanzan, se quedan
 * esperando en cadena (se ve en `pg_blocking_pids`) y sólo entonces se suelta.
 */
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/reservation/noShowNotices.service', () => ({
  __esModule: true,
  afterNoShowCorrection: jest.fn(async () => undefined),
  notifyNoShowNeedsReview: jest.fn(async () => undefined),
}))

import { Prisma, PrismaClient } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { CLASE_CANCELADA_MSG, checkInReservation } from '@/services/reservation/checkIn.service'
import { checkInByIdentifier, kioskCheckInReservation } from '@/services/reservation/kioskCheckIn.service'
import { consumeKioskQr, issueKioskQrKey, kioskQrSecret, signKioskQr } from '@/services/reservation/kioskQr.service'
import { cancelClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { getReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { NO_SHOW_REFUND_REASON_PREFIX } from '@/services/dashboard/reservation.dashboard.service'

const KEY = `d1-carrera-${process.pid}-${Date.now()}`
const TEL = '+525511113333'
let orgId: string | undefined
let venueId: string | undefined
let productId: string
let n = 0

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: KEY, slug: KEY, email: `${KEY}@example.test`, phone: '5500000000' } })
  orgId = org.id
  const v = await prisma.venue.create({ data: { organizationId: org.id, name: KEY, slug: KEY, timezone: 'America/Mexico_City' } })
  venueId = v.id
  const cat = await prisma.menuCategory.create({ data: { venueId: v.id, name: 'Clases', slug: `${KEY}-c`, availableDays: [] } })
  productId = (
    await prisma.product.create({
      data: {
        venueId: v.id,
        categoryId: cat.id,
        sku: `${KEY}-p`,
        name: 'Clase',
        type: 'CLASS',
        price: new Prisma.Decimal(200),
        duration: 50,
        maxParticipants: 10,
        tags: [],
        allergens: [],
      },
    })
  ).id
})

afterAll(async () => {
  if (!venueId || !orgId) return
  await prisma.activityLog.deleteMany({ where: { organizationId: orgId } })
  await prisma.kioskCheckInOp.deleteMany({ where: { venueId } })
  await prisma.kioskCheckInAttempt.deleteMany({ where: { venueId } })
  await prisma.kioskQrKey.deleteMany({ where: { venueId } })
  await prisma.reservationNoShowCorrection.deleteMany({ where: { venueId } })
  await prisma.creditTransaction.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.classSession.deleteMany({ where: { venueId } })
  await prisma.creditPackPurchase.deleteMany({ where: { venueId } })
  await prisma.creditPack.deleteMany({ where: { venueId } })
  await prisma.customer.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.delete({ where: { id: orgId } })
})

const clase = async () => {
  const startsAt = new Date(Date.now() + 5 * 60_000)
  return (
    await prisma.classSession.create({
      data: { venueId: venueId!, productId, startsAt, endsAt: new Date(startsAt.getTime() + 50 * 60_000), duration: 50, capacity: 10 },
      select: { id: true },
    })
  ).id
}

const reservaEn = async (classSessionId: string, extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) => {
  const startsAt = new Date(Date.now() + 5 * 60_000)
  const endsAt = new Date(startsAt.getTime() + 50 * 60_000)
  return (
    await prisma.reservation.create({
      data: {
        venueId: venueId!,
        classSessionId,
        productId,
        confirmationCode: `${KEY}-${++n}`,
        status: 'CONFIRMED',
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 50,
        guestName: 'Alumna Prueba',
        confirmedAt: new Date(),
        statusLog: [{ status: 'CONFIRMED', at: new Date().toISOString(), by: null }],
        ...extra,
      },
      select: { id: true },
    })
  ).id
}

const estado = async (id: string) => (await prisma.reservation.findUniqueOrThrow({ where: { id }, select: { status: true } })).status
const estadoDeLaClase = async (id: string) =>
  (await prisma.classSession.findUniqueOrThrow({ where: { id }, select: { status: true } })).status

const resultado = (p: Promise<unknown>) =>
  p.then(
    valor => ({ valor, error: null as any }),
    (error: any) => ({ valor: null, error }),
  )

/** Postgres deshizo algo por candados cruzados o por serialización. */
const esAbortoDePostgres = (e: any) => /deadlock|40P01|40001|P2034|could not serialize/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`)

/**
 * Otro cliente abre una transacción, corre `antes`, y se queda quieto con sus candados hasta `soltar()`; entonces corre
 * `despues` y confirma. `esperando(n)` espera a ver `n` sesiones detenidas, directa o en cadena, por él.
 */
async function aMedias(
  antes: (tx: Prisma.TransactionClient) => Promise<unknown>,
  despues?: (tx: Prisma.TransactionClient) => Promise<unknown>,
) {
  const otro = new PrismaClient({ datasources: { db: { url: process.env.DATABASE_URL } } })
  let soltar!: () => void
  const suelta = new Promise<void>(r => (soltar = r))
  let tomado!: (pid: number) => void
  const listo = new Promise<number>(r => (tomado = r))
  const fin = otro
    .$transaction(
      async tx => {
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
        await antes(tx)
        tomado(pid)
        await suelta
        return despues?.(tx)
      },
      { maxWait: 10_000, timeout: 60_000 },
    )
    .finally(() => otro.$disconnect())
  const pid = await Promise.race([listo, fin.then(() => -1)])
  if (pid < 0) throw new Error('El bloqueador no pudo tomar su candado')
  return {
    soltar,
    fin,
    async esperando(cuantas: number) {
      const limite = Date.now() + 15_000
      for (;;) {
        const [{ total }] = await prisma.$queryRaw<{ total: number }[]>`
          WITH RECURSIVE espera(pid) AS (
            SELECT a.pid FROM pg_stat_activity a WHERE ${pid}::int = ANY(pg_blocking_pids(a.pid))
            UNION
            SELECT a.pid FROM pg_stat_activity a JOIN espera e ON e.pid = ANY(pg_blocking_pids(a.pid))
          )
          SELECT COUNT(*)::int AS total FROM espera`
        if (total >= cuantas) return
        if (Date.now() > limite) throw new Error(`Esperaba ${cuantas} sesiones detenidas y vi ${total}`)
        await new Promise(r => setTimeout(r, 20))
      }
    },
  }
}

const retenerReserva = (id: string) => aMedias(tx => tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id} FOR UPDATE`)

const porTelefono = (opId: string) =>
  checkInByIdentifier({
    venueId: venueId!,
    terminalId: null,
    stationKey: 'B',
    identifier: TEL,
    now: new Date(),
    occurredAt: new Date(Date.now() - 1000),
    opId,
  })

/** El toque de la lista guardado sin red, con el cierre que hoy calcula el SERVIDOR (el candado (a) de D4 pasa). */
const tocadoSinRed = async (reservationId: string) => {
  const r = await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId }, select: { startsAt: true } })
  const grace = (await getReservationSettings(venueId!)).scheduling.noShowGraceMin
  const closesAt = new Date(r.startsAt.getTime() + grace * 60_000)
  return kioskCheckInReservation({
    venueId: venueId!,
    reservationId,
    now: new Date(),
    tapped: { closesAt, msBeforeClose: closesAt.getTime() - (Date.now() - 1000) },
  })
}

describe('D1 · clase cancelada contra el kiosco, con dos transacciones reales', () => {
  it('cancelar la clase (clase tomada) a la vez que la cola por teléfono reproduce una llegada ⇒ ninguna aborta por candados cruzados; la llegada sale 409', async () => {
    const cs = await clase()
    const res = await reservaEn(cs, { guestPhone: TEL })
    const b = await retenerReserva(res)
    // La cancelación toma la clase y se detiene en la reserva; la llegada se detiene en la clase.
    const cancelar = resultado(cancelClassSession(venueId!, cs))
    await b.esperando(1)
    const llegada = resultado(porTelefono(`${KEY}-op-1`))
    await b.esperando(2)
    b.soltar()
    await b.fin
    const [c, l] = await Promise.all([cancelar, llegada])
    expect(c.error).toBeNull()
    expect(esAbortoDePostgres(l.error)).toBe(false)
    expect(l.error).toMatchObject({ statusCode: 409, message: CLASE_CANCELADA_MSG })
    expect(await estado(res)).toBe('CANCELLED')
  })

  it('al revés: la cola por teléfono toma primero la clase ⇒ la cancelación espera y termina; la llegada queda CHECKED_IN y sin error de Postgres', async () => {
    const cs = await clase()
    const res = await reservaEn(cs, { guestPhone: TEL })
    const b = await retenerReserva(res)
    // La llegada toma la clase (FOR SHARE) y se detiene en la reserva; la cancelación se detiene en la clase.
    const llegada = resultado(porTelefono(`${KEY}-op-2`))
    await b.esperando(1)
    const cancelar = resultado(cancelClassSession(venueId!, cs))
    await b.esperando(2)
    b.soltar()
    await b.fin
    const [l, c] = await Promise.all([llegada, cancelar])
    expect(l.error).toBeNull()
    expect(l.valor).toMatchObject({ outcome: 'CHECKED_IN', reservationId: res })
    expect(c.error).toBeNull()
    expect(await estado(res)).toBe('CHECKED_IN')
    expect(await estadoDeLaClase(cs)).toBe('CANCELLED')
  })

  it('el kiosco tiene la clase A; recepción mueve la reserva a B y cancela B a la vez ⇒ sin abortos de Postgres; el kiosco reintenta, ve B cancelada y sale 409', async () => {
    const a = await clase()
    const bClase = await clase()
    const res = await reservaEn(a)
    // Recepción: mueve la reserva (y se queda con su fila); después cancela B.
    const recepcion = await aMedias(
      tx => tx.$executeRaw`UPDATE "Reservation" SET "classSessionId" = ${bClase} WHERE id = ${res}`,
      tx => tx.$executeRaw`UPDATE "ClassSession" SET status = 'CANCELLED' WHERE id = ${bClase}`,
    )
    const llegada = resultado(kioskCheckInReservation({ venueId: venueId!, reservationId: res, now: new Date() }))
    await recepcion.esperando(1)
    recepcion.soltar()
    await recepcion.fin
    const l = await llegada
    expect(esAbortoDePostgres(l.error)).toBe(false)
    expect(l.error).toMatchObject({ statusCode: 409, message: CLASE_CANCELADA_MSG })
    expect(await estado(res)).toBe('CONFIRMED')
  })

  it('cancelar la clase a la vez que se corrige «No asistió» desde el kiosco ⇒ la corrección sale 409, la reserva sigue NO_SHOW y el saldo no se mueve', async () => {
    const cs = await clase()
    const clienta = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Alumna' }, select: { id: true } })
    const pack = await prisma.creditPack.create({
      data: { venueId: venueId!, name: 'Paquete', price: new Prisma.Decimal(1000), items: { create: [{ productId, quantity: 5 }] } },
      select: { id: true },
    })
    const compra = await prisma.creditPackPurchase.create({
      data: {
        venueId: venueId!,
        customerId: clienta.id,
        creditPackId: pack.id,
        amountPaid: new Prisma.Decimal(1000),
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
        itemBalances: { create: [{ productId, originalQuantity: 5, remainingQuantity: 4 }] },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })
    const balanceId = compra.itemBalances[0].id
    const noAsistio = await reservaEn(cs, { status: 'NO_SHOW', customerId: clienta.id, noShowAt: new Date() })
    // El «No asistió» le devolvió su clase: la corrección la volvería a descontar (4 → 3).
    await prisma.creditTransaction.create({
      data: {
        venueId: venueId!,
        customerId: clienta.id,
        creditPackPurchaseId: compra.id,
        creditItemBalanceId: balanceId,
        type: 'REFUND',
        quantity: 1,
        reservationId: noAsistio,
        reason: `${NO_SHOW_REFUND_REASON_PREFIX} test`,
      },
    })
    // Otra alumna de la clase, retenida: la cancelación toma la clase y se detiene en ella.
    const otra = await reservaEn(cs)
    const b = await retenerReserva(otra)
    const cancelar = resultado(cancelClassSession(venueId!, cs))
    await b.esperando(1)
    const correccion = resultado(tocadoSinRed(noAsistio))
    await b.esperando(2)
    b.soltar()
    await b.fin
    const [c, k] = await Promise.all([cancelar, correccion])
    expect(c.error).toBeNull()
    expect(esAbortoDePostgres(k.error)).toBe(false)
    expect(k.error).toMatchObject({ statusCode: 409, message: CLASE_CANCELADA_MSG })
    expect(await estado(noAsistio)).toBe('NO_SHOW')
    const saldo = await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: balanceId }, select: { remainingQuantity: true } })
    expect(saldo.remainingQuantity).toBe(4)
    expect(await prisma.reservationNoShowCorrection.count({ where: { reservationId: noAsistio } })).toBe(0)
  })

  it('la cola por nombre (tapped) y el QR sobre una clase ya cancelada ⇒ 409', async () => {
    const cs = await clase()
    const clienta = await prisma.customer.create({ data: { venueId: venueId!, firstName: 'Alumna', phone: TEL }, select: { id: true } })
    const deLaLista = await reservaEn(cs)
    const delQr = await reservaEn(cs, { customerId: clienta.id })
    await prisma.classSession.update({ where: { id: cs }, data: { status: 'CANCELLED' } })

    await expect(tocadoSinRed(deLaLista)).rejects.toMatchObject({ statusCode: 409, message: CLASE_CANCELADA_MSG })
    expect(await estado(deLaLista)).toBe('CONFIRMED')

    const now = new Date()
    const { keyId } = await issueKioskQrKey({ venueId: venueId!, deviceKey: `${KEY}-d3`, staffId: null, now })
    const ts = Math.floor(now.getTime() / 1000)
    await expect(
      consumeKioskQr({
        venueId: venueId!,
        keyId,
        ts,
        sig: signKioskQr(kioskQrSecret(keyId), venueId!, keyId, ts),
        customerId: clienta.id,
        sesion: { tipo: 'SESION', contactos: [{ tipo: 'PHONE', valor: TEL, metodo: 'WHATSAPP', probadoEn: Date.now() }] },
        now,
      }),
    ).rejects.toMatchObject({ statusCode: 409, message: CLASE_CANCELADA_MSG })
    expect(await estado(delQr)).toBe('CONFIRMED')
  })
})

// Tarjeta de sellos, fase 3 (hz:ca384958:D4, S4, r4 #2 y r5 #2): el panel también toma la clase antes que la reserva; el pase no.
describe('S4 · check-in del panel y del pase contra «Cancelar clase», con dos transacciones reales', () => {
  it('el panel registra la llegada a la vez que se cancela la clase (la cancelación la tomó primero) ⇒ sin abortos de Postgres; la llegada sale 409', async () => {
    const cs = await clase()
    const res = await reservaEn(cs)
    const b = await retenerReserva(res)
    const cancelar = resultado(cancelClassSession(venueId!, cs))
    await b.esperando(1)
    const llegada = resultado(
      prisma.$transaction(tx =>
        checkInReservation(tx, {
          reservationId: res,
          venueId: venueId!,
          actor: { type: 'SERVICE', servicePrincipalId: 'panel-de-prueba' },
          source: 'DASHBOARD',
          now: new Date(),
        }),
      ),
    )
    await b.esperando(2)
    b.soltar()
    await b.fin
    const [c, l] = await Promise.all([cancelar, llegada])
    expect(c.error).toBeNull()
    expect(esAbortoDePostgres(l.error)).toBe(false)
    expect(l.error).toMatchObject({ statusCode: 409, message: CLASE_CANCELADA_MSG })
    expect(await estado(res)).toBe('CANCELLED')
  })

  it('un pase automático (reserva FOR UPDATE y luego el check-in PASS) y «Cancelar clase» a la vez ⇒ terminan los dos, sin bloqueo cruzado', async () => {
    const cs = await clase()
    const res = await reservaEn(cs)
    // El pase, como `checkInIfAdmits`: la reserva primero y, ya con «Cancelar clase» esperando en ella, el check-in PASS.
    const pase = await aMedias(
      tx => tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${res} FOR UPDATE`,
      tx =>
        checkInReservation(tx, {
          reservationId: res,
          venueId: venueId!,
          actor: { type: 'SERVICE', servicePrincipalId: 'aggregator:prueba' },
          source: 'PASS',
          now: new Date(),
        }),
    )
    const cancelar = resultado(cancelClassSession(venueId!, cs))
    await pase.esperando(1)
    pase.soltar()
    const [p, c] = await Promise.all([resultado(pase.fin), cancelar])
    expect(esAbortoDePostgres(p.error)).toBe(false)
    expect(p.error).toBeNull()
    expect(p.valor).toMatchObject({ outcome: 'CHECKED_IN' })
    expect(c.error).toBeNull()
    expect(await estadoDeLaClase(cs)).toBe('CANCELLED')
    expect(await estado(res)).toBe('CHECKED_IN')
  })
})
