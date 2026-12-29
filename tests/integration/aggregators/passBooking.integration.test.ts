/**
 * Integration (REAL DB) — conector de pases, reserva de un socio.
 *
 * Lo que los mocks no pueden probar: el candado de la clase (FOR UPDATE) y SERIALIZABLE contra Postgres de verdad,
 * el JOIN real de `sumOccupiedSeats`/`sumPassSeats`, y el SQL del reclamo de la bandeja de salida (FOR UPDATE SKIP LOCKED).
 *  1. Dos socios por el último lugar al mismo tiempo ⇒ exactamente un ACCEPTED (Review Focus 1).
 *  2. El MISMO externalBookingId dos veces a la vez ⇒ ACCEPTED + DUPLICATE, una sola reserva (nota de la Tarea 8).
 *  3. La bandeja de salida se reclama una vez: el segundo reclamo no devuelve las filas con lease vigente (nota de la Tarea 12).
 *  4. Clases que Avoqado no publicó (hz:a9278bba:D13), con el lector verdadero de TotalPass y la forma real de sus avisos.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import {
  cancelPassBookingsOfReplacedOccurrence,
  ingestBookingCancelled,
  ingestBookingRequested,
} from '@/services/aggregators/core/bookingIngestion.service'
import { processInboundEvent } from '@/services/aggregators/core/eventProcessor.service'
import { claimPassOutbox } from '@/services/aggregators/core/outbox.service'
import { expireVisits, ingestCheckin, requeueCheckedInVisits } from '@/services/aggregators/core/visit.service'
import { listPassVisits } from '@/services/aggregators/passVisits.service'
import { cancelClassSession, updateClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { buildSessionPublication } from '@/services/aggregators/core/sessionSync.service'
import { totalPassAdapter } from '@/services/aggregators/providers/totalpass/totalpass.adapter'

const RUN = Date.now()

describe('Conector de pases — reserva de un socio (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let connId: string
  let lastSeatSessionId: string
  let roomySessionId: string

  const conn = () => ({ id: connId, venueId: venueId!, provider: 'TOTALPASS' as const })
  const booking = (externalBookingId: string, externalOccurrenceId: string, n: number) => ({
    kind: 'BOOKING_REQUESTED' as const,
    externalBookingId,
    externalOccurrenceId,
    externalUserId: `U${RUN}-${n}`,
    externalPlanCode: null,
    placeId: null,
    user: { name: `Socio ${n}`, email: null, phone: null },
    seatRef: null,
  })

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Pases Org', email: `itest-pases-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST Pases Venue',
        slug: `itest-pases-${RUN}`,
        organizationId: org.id,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
    })
    venueId = venue.id
    const category = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Clases', slug: `clases-pases-${RUN}` } })
    const product = await prisma.product.create({
      data: {
        venueId: venue.id,
        sku: `PASES-${RUN}`,
        name: 'Yoga',
        type: 'CLASS',
        categoryId: category.id,
        price: new Prisma.Decimal(200),
      },
    })
    const startsAt = new Date(Date.now() + 24 * 3600_000)
    const endsAt = new Date(startsAt.getTime() + 3600_000)
    const mkSession = (capacity: number) =>
      prisma.classSession.create({ data: { venueId: venue.id, productId: product.id, startsAt, endsAt, duration: 60, capacity } })
    lastSeatSessionId = (await mkSession(1)).id
    roomySessionId = (await mkSession(5)).id
    const c = await prisma.aggregatorConnection.create({
      data: { venueId: venue.id, provider: 'TOTALPASS', externalPlaceId: `place-${RUN}`, webhookToken: `tok-${RUN}`, status: 'ACTIVE' },
    })
    connId = c.id
    // La clase tiene que estar ligada a un plan: una reserva de una clase desligada se rechaza.
    await prisma.aggregatorProductLink.create({
      data: { connectionId: c.id, venueId: venue.id, productId: product.id, externalPlanId: '1' },
    })
    await prisma.aggregatorSessionLink.createMany({
      data: [
        { connectionId: c.id, venueId: venue.id, classSessionId: lastSeatSessionId, externalOccurrenceId: `occ-last-${RUN}` },
        { connectionId: c.id, venueId: venue.id, classSessionId: roomySessionId, externalOccurrenceId: `occ-roomy-${RUN}` },
      ],
    })
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      await step(() => prisma.aggregatorOutbox.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorVisit.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorBooking.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorSessionLink.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorProductLink.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorInboundEvent.deleteMany({ where: { venueId } }))
      await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.customerExternalIdentity.deleteMany({ where: { venueId } }))
      await step(() => prisma.customer.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorConnection.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.product.deleteMany({ where: { venueId } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  // nuevo
  it('dos socios por el último lugar al mismo tiempo ⇒ exactamente un ACCEPTED', async () => {
    const occ = `occ-last-${RUN}`
    const r = await Promise.all([
      ingestBookingRequested(conn(), booking(`slot-last-1-${RUN}`, occ, 1), new Date()),
      ingestBookingRequested(conn(), booking(`slot-last-2-${RUN}`, occ, 2), new Date()),
    ])
    expect(r.map(x => x.decision).sort()).toEqual(['ACCEPTED', 'DENIED'])
    expect(r.find(x => x.decision === 'DENIED')?.reason).toBe('CLASS_FULL')
    expect(await prisma.reservation.count({ where: { classSessionId: lastSeatSessionId, status: 'CONFIRMED' } })).toBe(1)
    const reservation = await prisma.reservation.findFirstOrThrow({ where: { classSessionId: lastSeatSessionId } })
    expect(reservation).toMatchObject({ channel: 'THIRD_PARTY', partySize: 1 })
    expect(reservation.confirmedAt).not.toBeNull()
  })

  it('🔴 el estudio volvió «Boleto de evento» una clase ligada ⇒ no entra nadie más por el pase (hz:bea1acdf:D4)', async () => {
    const enLaClase = () => prisma.reservation.count({ where: { classSessionId: roomySessionId } })
    const antes = await enLaClase()
    const { productId } = await prisma.classSession.findUniqueOrThrow({ where: { id: roomySessionId } })
    await prisma.product.update({ where: { id: productId }, data: { type: 'EVENT' } })
    try {
      const r = await ingestBookingRequested(conn(), booking(`evento-${RUN}`, `occ-roomy-${RUN}`, 77), new Date())
      expect(r).toMatchObject({ decision: 'DENIED', reason: 'CLASS_CANCELLED' })
      expect(await enLaClase()).toBe(antes)
    } finally {
      await prisma.product.update({ where: { id: productId }, data: { type: 'CLASS' } })
    }
  })

  // nuevo
  it('el mismo externalBookingId dos veces a la vez ⇒ ACCEPTED + DUPLICATE y una sola reserva', async () => {
    const ev = booking(`slot-dup-${RUN}`, `occ-roomy-${RUN}`, 3)
    const r = await Promise.all([ingestBookingRequested(conn(), ev, new Date()), ingestBookingRequested(conn(), ev, new Date())])
    expect(r.map(x => x.decision).sort()).toEqual(['ACCEPTED', 'DUPLICATE'])
    expect(r[0].reservationId).toBe(r[1].reservationId)
    expect(await prisma.reservation.count({ where: { classSessionId: roomySessionId } })).toBe(1)
    expect(await prisma.aggregatorBooking.count({ where: { externalBookingId: ev.externalBookingId } })).toBe(1)
  })

  // nuevo
  it('la bandeja de salida se reclama una sola vez: con el lease vigente nadie más toma esas filas', async () => {
    const ours = await prisma.aggregatorOutbox.findMany({ where: { venueId }, select: { id: true }, take: 50 })
    expect(ours.length).toBeGreaterThan(0) // RESPOND_BOOKING + SYNC_SESSION de las reservas de arriba
    const now = new Date(Date.now() + 60_000) // por si alguna fila nació con un pequeño debounce
    const [first, second] = await Promise.all([claimPassOutbox(50, now), claimPassOutbox(50, now)])
    const ids = new Set(ours.map(o => o.id))
    const firstOurs = first.filter(r => ids.has(r.id))
    const secondOurs = second.filter(r => ids.has(r.id))
    // Entre los dos reclamos simultáneos, cada fila sale exactamente una vez.
    expect(firstOurs.length + secondOurs.length).toBe(ids.size)
    expect(new Set([...firstOurs, ...secondOurs].map(r => r.id)).size).toBe(ids.size)
    // Un tercer reclamo con el lease vigente no devuelve ninguna.
    const third = await claimPassOutbox(50, now)
    expect(third.filter(r => ids.has(r.id))).toEqual([])
    const claimed = await prisma.aggregatorOutbox.findMany({ where: { venueId }, select: { status: true, claimToken: true }, take: 50 })
    expect(claimed.every(o => o.status === 'IN_PROGRESS' && o.claimToken)).toBe(true)
  })

  // nuevo — revisión final I1: TotalPass da 5 min para contestar una reserva; no puede hacer fila detrás del horizonte.
  it('una respuesta de reserva recién creada sale antes que publicaciones de clase más viejas', async () => {
    // Las filas de las pruebas anteriores se dan por terminadas: aquí sólo compiten las de esta prueba.
    await prisma.aggregatorOutbox.updateMany({ where: { venueId }, data: { status: 'DONE', claimToken: null, leaseUntil: null } })
    const now = new Date()
    const old = new Date(now.getTime() - 10 * 60_000)
    const base = { venueId: venueId!, connectionId: connId, status: 'PENDING' as const }
    await prisma.aggregatorOutbox.createMany({
      data: [1, 2, 3].map(n => ({ ...base, operation: 'SYNC_SESSION' as const, coalesceKey: `prio-sync-${RUN}-${n}`, scheduledAt: old })),
    })
    const respond = await prisma.aggregatorOutbox.create({
      data: { ...base, operation: 'RESPOND_BOOKING', coalesceKey: `prio-respond-${RUN}`, scheduledAt: now },
    })
    const [first] = await claimPassOutbox(1, now)
    expect(first?.id).toBe(respond.id)
  })

  // nuevo — revisión final M7: el SQL crudo del barrido de visitas sólo se había probado con $queryRaw simulado
  it('el barrido de visitas y el vencimiento corren contra Postgres real', async () => {
    await expect(requeueCheckedInVisits(new Date())).resolves.toEqual(expect.any(Number))
    await expect(expireVisits(new Date())).resolves.toEqual(expect.any(Number))
  })

  // nuevo — Codex F1: en AUTO, una validación que el worker saltó (SKIPPED) mientras la conexión reconectaba quedaba sin
  // nadie que la volviera a encolar, y la visita vencía sin cobrarse.
  it('el barrido re-encola una visita AUTO cuya validación quedó SKIPPED; una con trabajo vivo no se repite', async () => {
    const now = new Date()
    const mkVisit = (n: number) =>
      prisma.aggregatorVisit.create({
        data: {
          connectionId: connId,
          venueId: venueId!,
          provider: 'TOTALPASS',
          externalUserId: `UV${RUN}-${n}`,
          externalCheckinId: `chk-${RUN}-${n}`,
          validationRef: `https://admin.totalpass.com/api/v1/webhook_confirmations/${RUN}-${n}`,
          startedAt: now,
          deadlineAt: new Date(now.getTime() + 60 * 60_000),
        },
      })
    const skipped = await mkVisit(1) // la conexión (AUTO por default) no tiene reserva ligada: gimnasio libre
    const live = await mkVisit(2)
    const key = (visitId: string) => `VALIDATE_VISIT:${connId}:${visitId}`
    const row = (visitId: string, status: 'SKIPPED' | 'PENDING') => ({
      venueId: venueId!,
      connectionId: connId,
      operation: 'VALIDATE_VISIT' as const,
      aggregatorVisitId: visitId,
      coalesceKey: key(visitId),
      status,
    })
    await prisma.aggregatorOutbox.createMany({ data: [row(skipped.id, 'SKIPPED'), row(live.id, 'PENDING')] })

    await requeueCheckedInVisits(now)

    const rows = await prisma.aggregatorOutbox.findMany({
      where: { coalesceKey: { in: [key(skipped.id), key(live.id)] } },
      select: { coalesceKey: true, status: true },
      take: 10,
    })
    expect(
      rows
        .filter(r => r.coalesceKey === key(skipped.id))
        .map(r => r.status)
        .sort(),
    ).toEqual(['PENDING', 'SKIPPED'])
    expect(rows.filter(r => r.coalesceKey === key(live.id))).toHaveLength(1)
  })

  // C6 (P1-6) — el estado de la validación sale de la ÚLTIMA fila VALIDATE_VISIT de cada visita (SQL real, DISTINCT ON)
  it('la lista de visitas dice el estado real de cada validación', async () => {
    const now = new Date()
    const mk = (tag: string) =>
      prisma.aggregatorVisit.create({
        data: {
          connectionId: connId,
          venueId: venueId!,
          provider: 'TOTALPASS',
          externalUserId: `UVAL${RUN}-${tag}`,
          externalCheckinId: `chk-val-${RUN}-${tag}`,
          validationRef: `https://admin.totalpass.com/api/v1/webhook_confirmations/val-${RUN}-${tag}`,
          startedAt: new Date(now.getTime() + 1000), // las más recientes: primera página
          deadlineAt: new Date(now.getTime() + 60 * 60_000),
        },
      })
    const retried = await mk('retried') // murió y se volvió a confirmar: manda la fila nueva
    const dead = await mk('dead')
    const none = await mk('none')
    const base = (visitId: string) => ({
      venueId: venueId!,
      connectionId: connId,
      operation: 'VALIDATE_VISIT' as const,
      aggregatorVisitId: visitId,
      coalesceKey: `VALIDATE_VISIT:${connId}:${visitId}`,
    })
    await prisma.aggregatorOutbox.create({
      data: { ...base(retried.id), status: 'DEAD_LETTER', createdAt: new Date(now.getTime() - 60_000) },
    })
    await prisma.aggregatorOutbox.create({ data: { ...base(retried.id), status: 'FAILED', createdAt: now } })
    await prisma.aggregatorOutbox.create({ data: { ...base(dead.id), status: 'DEAD_LETTER' } })
    const { items } = await listPassVisits(venueId!, { status: 'PENDING', limit: 100 }, now)
    const byId = new Map(items.map(i => [i.id, i]))
    expect(byId.get(retried.id)).toMatchObject({ validation: 'RETRYING', canConfirm: true })
    expect(byId.get(dead.id)).toMatchObject({ validation: 'FAILED', canConfirm: true })
    expect(byId.get(none.id)).toMatchObject({ validation: 'NONE' })
  })

  // C8 (P2-9) — primer check-in de un socio sin reserva ni identidad previa: aparece con su nombre, no como «sin nombre»
  it('un socio sin reserva aparece con el nombre que trae su check-in', async () => {
    const now = new Date()
    const r = await ingestCheckin(
      { id: connId, venueId: venueId!, provider: 'TOTALPASS', confirmMode: 'ON_VENUE_CHECKIN' },
      {
        kind: 'CHECKIN_CREATED',
        externalCheckinId: `chk-name-${RUN}`,
        validationRef: `https://admin.totalpass.com/api/v1/webhook_confirmations/name-${RUN}`,
        externalUserId: `UNAME${RUN}`,
        placeId: null,
        startedAt: now,
        deadlineAt: new Date(now.getTime() + 90 * 60_000),
        user: { name: 'Lucía Prueba Walkin', email: null, phone: null },
      },
      now,
    )
    const { items } = await listPassVisits(venueId!, { status: 'PENDING', limit: 100 }, now)
    expect(items.find(i => i.id === r.visitId)).toMatchObject({ memberName: 'Lucía Prueba Walkin', reservation: null })
  })

  // nuevo — decisión del founder (3-oct, opción A): la clase cambió de hora y TotalPass canceló a sus socios
  it('reemplazo de la ocurrencia: las reservas de la vieja quedan canceladas; las de la nueva no', async () => {
    const replacedAt = new Date()
    // Como la cola: la liga pasa a la ocurrencia nueva, y la reserva de después ya entra en ésa.
    const liga = { connectionId: connId, classSessionId: roomySessionId }
    await prisma.aggregatorSessionLink.updateMany({ where: liga, data: { externalOccurrenceId: `occ-roomy-nueva-${RUN}` } })
    const after = await ingestBookingRequested(conn(), booking(`slot-after-${RUN}`, `occ-roomy-nueva-${RUN}`, 9), new Date())
    expect(after.decision).toBe('ACCEPTED')
    const n = await cancelPassBookingsOfReplacedOccurrence(conn(), roomySessionId, `occ-roomy-${RUN}`, replacedAt, new Date())
    expect(n).toBe(1) // la del socio 3 (prueba del duplicado), aceptada antes del corte
    const rows = await prisma.reservation.findMany({
      where: { classSessionId: roomySessionId },
      select: { id: true, status: true, cancelledBy: true },
      take: 10,
    })
    expect(rows.find(r => r.id === after.reservationId)?.status).toBe('CONFIRMED')
    const cancelled = rows.filter(r => r.status === 'CANCELLED')
    expect(cancelled).toHaveLength(1)
    expect(cancelled[0].cancelledBy).toBe('SYSTEM')
    // Volver a correrlo no cancela nada más (idempotente).
    await expect(cancelPassBookingsOfReplacedOccurrence(conn(), roomySessionId, `occ-roomy-${RUN}`, replacedAt, new Date())).resolves.toBe(
      0,
    )
    await prisma.aggregatorSessionLink.updateMany({ where: liga, data: { externalOccurrenceId: `occ-roomy-${RUN}` } }) // la usan las demás pruebas
  })

  describe('clase que Avoqado no publicó (sin liga de ocurrencia)', () => {
    const TZ = 'America/Mexico_City'
    // Dentro de 3 días, a horas en punto del estudio: así llegan las clases de verdad.
    const dia = formatInTimeZone(new Date(Date.now() + 3 * 24 * 3600_000), TZ, 'yyyy-MM-dd')
    const TITULO = `Hatha ${RUN}`
    let productId: string
    let otroProductId: string // sin ligar

    /** El aviso con la forma real, leído por el lector verdadero. La «Z» es falsa: es la hora del estudio. */
    const aviso = (n: number, hora: string, title = TITULO, occ = `occ-ajena-${RUN}`) => {
      const parsed = totalPassAdapter.parseWebhook('BOOKING', {
        user: { name: `Socia ${n}`, email: null, phone: null, code: `UAJ${RUN}-${n}` },
        slot: { id: `slot-aj-${RUN}-${n}`, date: `${dia}T${hora}:00.000Z`, seat: null, status: 'active', confirmation_url: 'https://x' },
        event: { id: occ, title, plan_code: 'ABCD1234' },
        place: { name: 'Estudio', place: 'llave' },
      })
      if (parsed.kind !== 'BOOKING_REQUESTED') throw new Error(`aviso mal leído: ${parsed.kind}`)
      return parsed
    }
    const clase = (hora: string, capacity: number, status: 'SCHEDULED' | 'CANCELLED' = 'SCHEDULED', pid = productId) => {
      const startsAt = fromZonedTime(`${dia}T${hora}:00`, TZ)
      const endsAt = new Date(startsAt.getTime() + 3600_000)
      return prisma.classSession.create({ data: { venueId: venueId!, productId: pid, startsAt, endsAt, duration: 60, capacity, status } })
    }
    const fila = (n: number) => prisma.aggregatorBooking.findMany({ where: { externalBookingId: `slot-aj-${RUN}-${n}` }, take: 5 })
    const salidas = (aggregatorBookingId: string) => prisma.aggregatorOutbox.findMany({ where: { aggregatorBookingId }, take: 5 })

    beforeAll(async () => {
      const category = await prisma.menuCategory.findFirstOrThrow({ where: { venueId } })
      const mkProduct = (sku: string, name: string) =>
        prisma.product.create({
          data: { venueId: venueId!, sku, name, type: 'CLASS', categoryId: category.id, price: new Prisma.Decimal(200) },
        })
      productId = (await mkProduct(`AJENA-${RUN}`, TITULO)).id
      otroProductId = (await mkProduct(`SUELTA-${RUN}`, 'HATHA YOGA')).id
      await prisma.aggregatorProductLink.create({ data: { connectionId: connId, venueId: venueId!, productId, externalPlanId: '1' } })
    })

    it('🔴 ajena: dos copias del aviso a la vez ⇒ una sola fila ACCEPTED sin clase y una sola respuesta', async () => {
      const ev = aviso(1, '07:00', 'Clase del portal')
      const r = await Promise.all([ingestBookingRequested(conn(), ev, new Date()), ingestBookingRequested(conn(), ev, new Date())])
      expect(r.map(x => x.decision).sort()).toEqual(['ACCEPTED', 'DUPLICATE'])
      // Y una tercera, más tarde.
      await expect(ingestBookingRequested(conn(), ev, new Date())).resolves.toMatchObject({ decision: 'DUPLICATE' })
      const rows = await fila(1)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ decision: 'ACCEPTED', reservationId: null, classSessionId: null })
      expect((await salidas(rows[0].id)).map(o => o.operation)).toEqual(['RESPOND_BOOKING'])
    })

    it('🔴 título y hora de una clase ligada ⇒ entra a ESA clase, con su lugar', async () => {
      const s = await clase('08:00', 5)
      const r = await ingestBookingRequested(conn(), aviso(2, '08:00', ` ${TITULO.toUpperCase()} `), new Date())
      expect(r.decision).toBe('ACCEPTED')
      expect(r.reservationId).toBeTruthy()
      await expect(prisma.reservation.findUniqueOrThrow({ where: { id: r.reservationId } })).resolves.toMatchObject({
        classSessionId: s.id,
        status: 'CONFIRMED',
      })
    })

    /** Una clase con un socio en la ocurrencia que publicó Avoqado y otro en la copia que el estudio tiene en su portal. */
    const conLigadaYCopia = async (hora: string, n: number) => {
      const s = await clase(hora, 5)
      const occ = `occ-ligada-${n}-${RUN}`
      await prisma.aggregatorSessionLink.create({
        data: { connectionId: connId, venueId: venueId!, classSessionId: s.id, externalOccurrenceId: occ, publishedStartsAt: s.startsAt },
      })
      const ligada = await ingestBookingRequested(conn(), aviso(n, hora, TITULO, occ), new Date())
      const copia = await ingestBookingRequested(conn(), aviso(n + 1, hora), new Date())
      expect([ligada.decision, copia.decision]).toEqual(['ACCEPTED', 'ACCEPTED'])
      return { s, ligada: ligada.reservationId!, copia: copia.reservationId! }
    }
    const bajasSueltas = async (n: number) => (await salidas((await fila(n))[0].id)).filter(o => o.operation === 'CANCEL_BOOKING').length

    it('🔴 los lugares que ofrece la ligada ya descuentan a quien entró por la copia', async () => {
      const { s } = await conLigadaYCopia('19:00', 30)
      const pub = await buildSessionPublication(s.id, connId)
      expect(pub.providerActive).toBe(1) // allá sólo cuentan al suyo; el de la copia ya ocupó lugar aquí
    })

    it('🔴 el estudio cancela la clase ⇒ al de la copia se le da de baja allá; al de la ligada le avisa el proveedor al quitar la clase', async () => {
      const { s, ligada, copia } = await conLigadaYCopia('20:00', 32)
      await cancelClassSession(venueId!, s.id)
      const estados = await prisma.reservation.findMany({ where: { id: { in: [ligada, copia] } }, select: { status: true }, take: 2 })
      expect(estados.map(r => r.status)).toEqual(['CANCELLED', 'CANCELLED'])
      expect(await bajasSueltas(32)).toBe(0)
      expect(await bajasSueltas(33)).toBe(1)
      expect((await fila(33))[0].decision).toBe('CANCELLED')
    })

    it('🔴 el estudio cambia la hora ⇒ el de la copia se cancela aquí y allá; el de la ligada pasa a la hora nueva', async () => {
      const { s, ligada, copia } = await conLigadaYCopia('05:00', 34)
      const nueva = new Date(s.startsAt.getTime() + 30 * 60_000)
      await updateClassSession(venueId!, s.id, {
        startsAt: nueva.toISOString(),
        endsAt: new Date(nueva.getTime() + 3600_000).toISOString(),
      } as any)
      await expect(prisma.reservation.findUniqueOrThrow({ where: { id: copia } })).resolves.toMatchObject({
        status: 'CANCELLED',
        startsAt: s.startsAt,
      })
      await expect(prisma.reservation.findUniqueOrThrow({ where: { id: ligada } })).resolves.toMatchObject({
        status: 'CONFIRMED',
        startsAt: nueva,
      })
      expect(await bajasSueltas(34)).toBe(0)
      expect(await bajasSueltas(35)).toBe(1)
    })

    it('🔴 cancelada la de ese título, con otra programada a la misma hora ⇒ DENIED CLASS_CANCELLED', async () => {
      await clase('21:00', 5, 'CANCELLED')
      await clase('21:00', 5, 'SCHEDULED', otroProductId)
      const r = await ingestBookingRequested(conn(), aviso(21, '21:00'), new Date())
      expect(r).toEqual({ decision: 'DENIED', reason: 'CLASS_CANCELLED' })
    })

    it('🔴 último lugar: una por la ocurrencia ligada y otra por la que no conocemos, a la vez ⇒ exactamente una entra', async () => {
      const s = await clase('09:00', 1)
      const occ = `occ-propia-${RUN}`
      await prisma.aggregatorSessionLink.create({
        data: { connectionId: connId, venueId: venueId!, classSessionId: s.id, externalOccurrenceId: occ },
      })
      const r = await Promise.all([
        ingestBookingRequested(conn(), aviso(3, '09:00', TITULO, occ), new Date()),
        ingestBookingRequested(conn(), aviso(4, '09:00'), new Date()),
      ])
      expect(r.map(x => x.decision).sort()).toEqual(['ACCEPTED', 'DENIED'])
      expect(r.find(x => x.decision === 'DENIED')?.reason).toBe('CLASS_FULL')
      expect(await prisma.reservation.count({ where: { classSessionId: s.id } })).toBe(1)
    })

    it('🔴 el mismo título a otra hora ⇒ ajena: no ocupa lugar en ninguna clase', async () => {
      await clase('10:00', 5)
      const r = await ingestBookingRequested(conn(), aviso(5, '11:00'), new Date())
      expect(r).toEqual({ decision: 'ACCEPTED' })
      expect((await fila(5))[0]).toMatchObject({ decision: 'ACCEPTED', reservationId: null, classSessionId: null })
    })

    // Vacaciones: el estudio canceló sus clases, de productos sin ligar y con otro nombre que el de la app del proveedor.
    it('🔴 a esa hora sólo hay canceladas, sin ligar y con otro nombre ⇒ DENIED CLASS_CANCELLED', async () => {
      await clase('12:00', 5, 'CANCELLED', otroProductId)
      const r = await ingestBookingRequested(conn(), aviso(6, '12:00', 'HATHA'), new Date())
      expect(r).toEqual({ decision: 'DENIED', reason: 'CLASS_CANCELLED' })
      const [row] = await fila(6)
      expect(row).toMatchObject({ decision: 'DENIED', denyReason: 'CLASS_CANCELLED', reservationId: null })
      expect((await salidas(row.id)).map(o => o.operation)).toEqual(['RESPOND_BOOKING'])
    })

    it('🔴 cancelada y otra programada a la misma hora ⇒ se acepta sin clase', async () => {
      await clase('15:00', 5, 'CANCELLED', otroProductId)
      await clase('15:00', 5)
      await expect(ingestBookingRequested(conn(), aviso(9, '15:00', 'HATHA'), new Date())).resolves.toEqual({ decision: 'ACCEPTED' })
    })

    it('🔴 la cancelada es de otra hora o de otro negocio ⇒ se acepta sin clase', async () => {
      await clase('16:00', 5, 'CANCELLED', otroProductId)
      const startsAt = fromZonedTime(`${dia}T17:00:00`, TZ)
      const endsAt = new Date(startsAt.getTime() + 3600_000)
      // La clase es de otro negocio; el producto da igual para lo que se prueba.
      const otro = await prisma.venue.create({
        data: { name: 'ITEST Pases Otro', slug: `itest-pases-otro-${RUN}`, organizationId: orgId!, timezone: TZ },
      })
      try {
        await prisma.classSession.create({
          data: { venueId: otro.id, productId: otroProductId, startsAt, endsAt, duration: 60, capacity: 5, status: 'CANCELLED' },
        })
        await expect(ingestBookingRequested(conn(), aviso(10, '17:00', 'HATHA'), new Date())).resolves.toEqual({ decision: 'ACCEPTED' })
      } finally {
        await prisma.classSession.deleteMany({ where: { venueId: otro.id } })
        await prisma.venue.deleteMany({ where: { id: otro.id } })
      }
    })

    it('🔴 cancelar una ajena: dos copias a la vez ⇒ una CANCELLED y la otra ALREADY', async () => {
      await ingestBookingRequested(conn(), aviso(7, '13:00'), new Date())
      const cancel = { kind: 'BOOKING_CANCELLED' as const, externalBookingId: `slot-aj-${RUN}-7`, late: false, placeId: null }
      const r = await Promise.all([ingestBookingCancelled(conn(), cancel, new Date()), ingestBookingCancelled(conn(), cancel, new Date())])
      expect([...r].sort()).toEqual(['ALREADY', 'CANCELLED'])
      expect((await fila(7))[0].decision).toBe('CANCELLED')
    })

    it('🔴 llega quien tiene una reserva ajena ⇒ visita sin reserva, con nombre, y se valida sola', async () => {
      const now = new Date()
      const accepted = await ingestBookingRequested(conn(), aviso(8, '14:00'), now)
      expect(accepted.decision).toBe('ACCEPTED')
      const r = await ingestCheckin(
        { ...conn(), confirmMode: 'AUTO' },
        {
          kind: 'CHECKIN_CREATED',
          externalCheckinId: `chk-ajena-${RUN}`,
          validationRef: `https://admin.totalpass.com/api/v1/webhook_confirmations/ajena-${RUN}`,
          externalUserId: `UAJ${RUN}-8`,
          placeId: null,
          startedAt: now,
          deadlineAt: new Date(now.getTime() + 90 * 60_000),
          user: { name: 'Socia 8', email: null, phone: null },
        },
        now,
      )
      expect(r.queuedValidation).toBe(true)
      const visit = await prisma.aggregatorVisit.findUniqueOrThrow({ where: { id: r.visitId } })
      expect(visit.reservationId).toBeNull()
      const { items } = await listPassVisits(venueId!, { status: 'PENDING', limit: 100 }, now)
      expect(items.find(i => i.id === r.visitId)).toMatchObject({ memberName: 'Socia 8', reservation: null })
    })
  })

  // hz:a9278bba:D13 — el estudio cambió su llave: contestar da 401, la conexión queda REVOKED y TotalPass niega la reserva sola.
  it('reserva aceptada → llave rechazada → llega el `denied` ⇒ el lugar se libera', async () => {
    const slot = `slot-401-${RUN}`
    const aviso = async (status: string) => {
      const ev = await prisma.aggregatorInboundEvent.create({
        data: {
          provider: 'TOTALPASS',
          connectionId: connId,
          venueId: venueId!,
          kind: 'BOOKING',
          dedupKey: `${slot}-${status}`,
          payload: {
            user: { name: 'Socia', email: null, phone: null, code: `U401${RUN}` },
            slot: { id: slot, date: '2030-01-01T10:00:00.000Z', seat: null, status },
            event: { id: `occ-roomy-${RUN}`, title: 'Yoga' },
            place: { name: 'Estudio', place: 'llave-nueva-que-no-conocemos' },
          },
        },
      })
      await processInboundEvent(ev.id)
      return prisma.aggregatorInboundEvent.findUniqueOrThrow({ where: { id: ev.id } })
    }
    expect((await aviso('active')).status).toBe('PROCESSED')
    const booking = await prisma.aggregatorBooking.findFirstOrThrow({ where: { externalBookingId: slot }, include: { reservation: true } })
    expect(booking.reservation?.status).toBe('CONFIRMED')
    await prisma.aggregatorConnection.update({
      where: { id: connId },
      data: { status: 'REVOKED', credentialCiphertext: Buffer.from('llave-vieja') },
    })
    try {
      expect((await aviso('denied')).status).toBe('PROCESSED')
      const r = await prisma.reservation.findUniqueOrThrow({ where: { id: booking.reservationId! } })
      expect(r.status).toBe('CANCELLED')
    } finally {
      await prisma.aggregatorConnection.update({ where: { id: connId }, data: { status: 'ACTIVE', credentialCiphertext: null } })
    }
  })
})
