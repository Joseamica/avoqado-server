/**
 * «Ventas por hora laboral» como Toast (hz:117e7d39:D5), contra Postgres REAL: lo cobrado (la regla de «Total ventas») y las horas
 * del checador en la MISMA ventana, el día de negocio de 4:00 a. m. a 4:00 a. m. Cada número esperado está hecho a mano en su
 * comentario. Diseño: docs/audit/2026-12-02-graficas-home-en-ceros/d5-ventas-por-hora/diseno.md (workspace), paso 1.
 *
 *   npx jest --selectProjects integration --testPathPattern ventasPorHoraLaboral   (por avq-verify: corre en la nube)
 */
import type { Server } from 'http'
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import { DateTime } from 'luxon'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import * as servicio from '@/services/dashboard/ventasPorHoraLaboral.service'

const { getVentasPorHoraLaboral, sqlHorasRegistradas } = servicio

jest.setTimeout(180000)

const TZ = 'America/Mexico_City'
/** Hora local de la Ciudad de México → instante real. */
const L = (local: string) => DateTime.fromISO(local, { zone: TZ }).toJSDate()
const s = `vphl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`

let orgId: string
const venues: string[] = []
const staffs: string[] = []
let seq = 0

async function negocio(o: { checadorApagado?: boolean } = {}) {
  seq += 1
  const v = await prisma.venue.create({
    data: { organizationId: orgId, name: `VPHL ${seq} ${s}`, slug: `vphl-${seq}-${s}`, timezone: TZ, seatCapExempt: true },
  })
  venues.push(v.id)
  if (o.checadorApagado) await prisma.venueSettings.create({ data: { venueId: v.id, attendanceEnabled: false } })
  return v.id
}

async function persona(venueId?: string, role?: 'OWNER' | 'VIEWER') {
  seq += 1
  const p = await prisma.staff.create({
    data: {
      email: `vphl-${seq}-${s}@example.test`,
      firstName: `P${seq}`,
      lastName: 'Checador',
      ...(venueId && role
        ? {
            organizations: {
              create: { organizationId: orgId, role: role === 'OWNER' ? 'OWNER' : 'VIEWER', isPrimary: true, isActive: true },
            },
            venues: { create: { venueId, role, active: true } },
          }
        : {}),
    },
  })
  staffs.push(p.id)
  return p.id
}

async function checada(
  venueId: string,
  staffId: string,
  entrada: Date,
  salida: Date | null,
  o: { descansos?: Array<[Date, Date | null]>; validationStatus?: 'PENDING' | 'APPROVED' | 'REJECTED'; salidaOlvidada?: boolean } = {},
) {
  const t = await prisma.timeEntry.create({
    data: {
      venueId,
      staffId,
      clockInTime: entrada,
      clockOutTime: salida,
      status: salida ? 'CLOCKED_OUT' : 'CLOCKED_IN',
      validationStatus: o.validationStatus ?? 'PENDING',
      salidaOlvidada: o.salidaOlvidada ?? false,
    },
  })
  for (const [ini, fin] of o.descansos ?? []) {
    await prisma.timeEntryBreak.create({ data: { timeEntryId: t.id, startTime: ini, endTime: fin } })
  }
  return t.id
}

async function cobro(
  venueId: string,
  at: Date,
  amount: number,
  o: { tip?: number; type?: 'REGULAR' | 'REFUND'; ordenAbierta?: Date } = {},
) {
  seq += 1
  const order = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `VPHL-${seq}-${s}`,
      createdAt: o.ordenAbierta ?? at,
      subtotal: amount,
      taxAmount: 0,
      total: amount,
      status: 'COMPLETED',
      paymentStatus: 'PAID',
    },
  })
  await prisma.payment.create({
    data: {
      venueId,
      orderId: order.id,
      amount,
      tipAmount: o.tip ?? 0,
      method: 'CASH',
      status: 'COMPLETED',
      type: o.type ?? 'REGULAR',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: amount,
      createdAt: at,
    },
  })
  return order.id
}

/** El periodo que sí se leyó (no «no empieza»). */
const leido = (p: unknown) => p as { cobrado: number; segundos: number; checadas: number; porRevisar: number; enCurso: boolean }
const dia = (venueId: string, fecha: string, ahora: Date) => getVentasPorHoraLaboral(venueId, fecha, fecha, ahora)

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: `VPHL ${s}`, email: `vphl-${s}@example.com`, phone: '5555555555' } })).id
})

afterAll(async () => {
  for (const v of venues) {
    await prisma.timeEntry.deleteMany({ where: { venueId: v } }) // los descansos se van en cascada
    await prisma.payment.deleteMany({ where: { venueId: v } })
    await prisma.order.deleteMany({ where: { venueId: v } })
    await prisma.venueSettings.deleteMany({ where: { venueId: v } })
    await prisma.staffVenue.deleteMany({ where: { venueId: v } })
  }
  if (staffs.length) {
    await prisma.staffOrganization.deleteMany({ where: { staffId: { in: staffs } } })
    await prisma.staff.deleteMany({ where: { id: { in: staffs } } })
  }
  if (venues.length) await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('Ventas por hora laboral · horas del checador (hz:117e7d39:D5)', () => {
  it('1 · turno de 22:00 a 06:00: 6 h al lunes y 2 h al martes; el lunes da lo mismo antes y después de checar salida', async () => {
    const v = await negocio()
    const toño = await persona()
    const id = await checada(v, toño, L('2026-11-02T22:00'), null)

    // mar 5:00 a. m., todavía sin salida: lunes 22:00 → martes 4:00 = 6 h.
    const antes = await dia(v, '2026-11-02', L('2026-11-03T05:00'))
    expect(leido(antes.actual)).toMatchObject({ segundos: 21600, checadas: 1, porRevisar: 0, enCurso: false })

    await prisma.timeEntry.update({ where: { id }, data: { clockOutTime: L('2026-11-03T06:00'), status: 'CLOCKED_OUT' } })
    const despues = await dia(v, '2026-11-02', L('2026-11-03T10:00'))
    expect(leido(despues.actual).segundos).toBe(21600)
    // El martes se queda con 4:00 → 6:00 = 2 h.
    expect(leido((await dia(v, '2026-11-03', L('2026-11-03T10:00'))).actual).segundos).toBe(7200)
  })

  it('2 · checada de 1 minuto con $60 cobrados: 60 s exactos, $3,600/h', async () => {
    const v = await negocio()
    await checada(v, await persona(), L('2026-11-02T12:00:00'), L('2026-11-02T12:01:00'))
    await cobro(v, L('2026-11-02T12:00:30'), 60)
    const a = leido((await dia(v, '2026-11-02', L('2026-11-03T10:00'))).actual)
    expect(a).toMatchObject({ cobrado: 60, segundos: 60 })
    expect(a.cobrado / (a.segundos / 3600)).toBe(3600)
  })

  it('3 · entrada 9:00 y descanso abierto desde las 10:00, a las 10:30: 1 h (el descanso cuenta hasta «ahora»)', async () => {
    const v = await negocio()
    await checada(v, await persona(), L('2026-11-02T09:00'), null, { descansos: [[L('2026-11-02T10:00'), null]] })
    const r = await dia(v, '2026-11-02', L('2026-11-02T10:30'))
    // 9:00 → 10:30 = 5,400 s, menos 10:00 → 10:30 = 1,800 s.
    expect(leido(r.actual)).toMatchObject({ segundos: 3600, enCurso: true })
  })

  it('4 · descansos encimados se restan una vez; checadas encimadas de la misma persona cuentan una vez y se avisan', async () => {
    const v = await negocio()
    // P1: 9:00 → 13:00 (4 h) con descansos 10:00–10:30 y 10:15–10:45: la unión es 10:00–10:45 = 45 min ⇒ 3 h 15 min = 11,700 s.
    await checada(v, await persona(), L('2026-11-02T09:00'), L('2026-11-02T13:00'), {
      descansos: [
        [L('2026-11-02T10:00'), L('2026-11-02T10:30')],
        [L('2026-11-02T10:15'), L('2026-11-02T10:45')],
      ],
    })
    // P2: 9:00 → 12:00 y 11:00 → 14:00: la unión es 9:00 → 14:00 = 5 h = 18,000 s, y es 1 persona por revisar.
    const p2 = await persona()
    await checada(v, p2, L('2026-11-02T09:00'), L('2026-11-02T12:00'))
    await checada(v, p2, L('2026-11-02T11:00'), L('2026-11-02T14:00'))
    const a = leido((await dia(v, '2026-11-02', L('2026-11-03T10:00'))).actual)
    expect(a).toEqual(expect.objectContaining({ segundos: 11700 + 18000, checadas: 3, porRevisar: 1 }))
  })

  it('5 · una rechazada no suma; una pendiente y una aprobada sí', async () => {
    const v = await negocio()
    await checada(v, await persona(), L('2026-11-02T09:00'), L('2026-11-02T10:00'), { validationStatus: 'REJECTED' })
    await checada(v, await persona(), L('2026-11-02T09:00'), L('2026-11-02T11:00'), { validationStatus: 'PENDING' }) // 2 h
    await checada(v, await persona(), L('2026-11-02T12:00'), L('2026-11-02T13:00'), { validationStatus: 'APPROVED' }) // 1 h
    expect(leido((await dia(v, '2026-11-02', L('2026-11-03T10:00'))).actual)).toMatchObject({ segundos: 10800, checadas: 2 })
  })

  it('6a · salida olvidada cerrada en 0 h: 0 s y 1 por revisar', async () => {
    const v = await negocio()
    await checada(v, await persona(), L('2026-11-02T20:00'), L('2026-11-02T20:00'), { salidaOlvidada: true })
    expect(leido((await dia(v, '2026-11-02', L('2026-11-03T10:00'))).actual)).toMatchObject({ segundos: 0, checadas: 0, porRevisar: 1 })
  })

  it('6b · turno abierto de 3 días: como máximo 24 h, y por revisar aunque haya entrado antes de la ventana', async () => {
    const v = await negocio()
    await checada(v, await persona(), L('2026-11-01T20:00'), null)
    const ahora = L('2026-11-05T10:00')
    // Lunes 2: 4:00 → 20:00 (la entrada + 24 h) = 16 h = 57,600 s; entró el domingo, antes de la ventana.
    expect(leido((await dia(v, '2026-11-02', ahora)).actual)).toMatchObject({ segundos: 57600, porRevisar: 1 })
    // Del domingo 1 al martes 3: sólo sus primeras 24 h.
    expect(leido((await getVentasPorHoraLaboral(v, '2026-11-01', '2026-11-03', ahora)).actual)).toMatchObject({
      segundos: 86400,
      porRevisar: 1,
    })
  })

  it('9a · checadas y cobros de otro negocio no entran', async () => {
    const v = await negocio()
    const otro = await negocio()
    await checada(v, await persona(), L('2026-11-02T09:00'), L('2026-11-02T10:00'))
    await cobro(v, L('2026-11-02T09:30'), 100)
    await checada(otro, await persona(), L('2026-11-02T09:00'), L('2026-11-02T14:00'))
    await cobro(otro, L('2026-11-02T09:30'), 999)
    expect(leido((await dia(v, '2026-11-02', L('2026-11-03T10:00'))).actual)).toMatchObject({ cobrado: 100, segundos: 3600 })
  })

  it('9b · checador apagado: lo dice (la tarjeta pinta «—»)', async () => {
    const apagado = await negocio({ checadorApagado: true })
    const prendido = await negocio()
    for (const v of [apagado, prendido]) {
      await checada(v, await persona(), L('2026-11-02T09:00'), L('2026-11-02T10:00'))
      await cobro(v, L('2026-11-02T09:30'), 100)
    }
    const a = await dia(apagado, '2026-11-02', L('2026-11-03T10:00'))
    const p = await dia(prendido, '2026-11-02', L('2026-11-03T10:00'))
    expect(a.checadorApagado).toBe(true)
    expect(p.checadorApagado).toBe(false)
    // Con el checador apagado no hay cifra aunque haya horas viejas (Codex código r1 #1); prendido, $100 ÷ 1 h.
    expect(a.actual).toMatchObject({ cobrado: 100, segundos: 3600, ventasPorHora: null })
    expect(p.actual).toMatchObject({ cobrado: 100, segundos: 3600, ventasPorHora: 100 })
  })

  it('un día que no empieza no consulta nada y lo dice', async () => {
    const v = await negocio()
    const r = await dia(v, '2026-11-03', L('2026-11-03T02:00'))
    expect(r.actual).toEqual({ noEmpieza: true, inicio: L('2026-11-03T04:00') })
    expect(r.anterior).toBeNull()
  })
})

describe('Ventas por hora laboral · lo cobrado (hz:117e7d39:D5)', () => {
  it('7 · un cobro a las 4:00:00.000 cae sólo en el día que empieza; una cuenta abierta a las 3:50 y cobrada a las 4:30 va al día nuevo', async () => {
    const v = await negocio()
    await cobro(v, L('2026-11-02T15:00'), 100) // lunes
    await cobro(v, L('2026-11-03T03:59:59.999'), 5) // lunes, en su último milisegundo
    await cobro(v, L('2026-11-03T04:00:00.000'), 50) // martes
    await cobro(v, L('2026-11-03T04:30'), 70, { ordenAbierta: L('2026-11-03T03:50') }) // martes: cuenta el día del cobro
    const ahora = L('2026-11-04T10:00')
    expect(leido((await dia(v, '2026-11-02', ahora)).actual).cobrado).toBe(105)
    const martes = await dia(v, '2026-11-03', ahora)
    expect(leido(martes.actual).cobrado).toBe(120)
    // El anterior del martes es el lunes completo: la misma cifra.
    expect(leido(martes.anterior).cobrado).toBe(105)
  })

  it('8 · sin propina, y una devolución (también de sólo propina) no cambia lo cobrado', async () => {
    const v = await negocio()
    const orden = await cobro(v, L('2026-11-02T13:00'), 100, { tip: 20 })
    await prisma.payment.create({
      data: {
        venueId: v,
        orderId: orden,
        amount: 0,
        tipAmount: -20,
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REFUND',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 0,
        createdAt: L('2026-11-02T13:30'),
      },
    })
    expect(leido((await dia(v, '2026-11-02', L('2026-11-03T10:00'))).actual).cobrado).toBe(100)
  })
})

describe('Ventas por hora laboral · la ruta (hz:117e7d39:D5)', () => {
  let server: Server
  let v: string
  let dueño: string
  let viewer: string
  const token = (sub: string, role: 'OWNER' | 'VIEWER') =>
    jwt.sign({ sub, orgId, venueId: v, role }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })
  const ruta = () => `/api/v1/dashboard/venues/${v}/ventas-por-hora-laboral`

  beforeAll(async () => {
    v = await negocio()
    dueño = await persona(v, 'OWNER')
    viewer = await persona(v, 'VIEWER')
    // 1 h de checador y $250 cobrados el 2-nov-2026.
    await checada(v, await persona(), L('2026-11-02T09:00'), L('2026-11-02T10:00'))
    await cobro(v, L('2026-11-02T09:30'), 250)
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })
  afterAll(async () => {
    await new Promise<void>(listo => server.close(() => listo()))
  })

  it('el dueño la lee con fechas de negocio', async () => {
    const res = await request(server)
      .get(ruta())
      .query({ desde: '2026-11-02', hasta: '2026-11-02' })
      .set('Authorization', `Bearer ${token(dueño, 'OWNER')}`)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ checadorApagado: false, actual: { cobrado: 250, segundos: 3600, enCurso: false, ventasPorHora: 250 } })
    expect(res.body.actual.inicio).toBe('2026-11-02T10:00:00.000Z')
  })

  it('con el periodo de comparación que eligió el dueño en el Inicio (el lunes de la semana pasada)', async () => {
    const res = await request(server)
      .get(ruta())
      .query({
        desde: '2026-11-02',
        hasta: '2026-11-02',
        anteriorDesde: '2026-10-26',
        anteriorHasta: '2026-10-26',
        // El día ya terminó: el corte no aplica y la comparación va completa.
        anteriorCorte: '2026-10-26T18:00:00.000Z',
      })
      .set('Authorization', `Bearer ${token(dueño, 'OWNER')}`)
    expect(res.status).toBe(200)
    expect(res.body.actual).toMatchObject({ cobrado: 250, segundos: 3600, ventasPorHora: 250 })
    expect(res.body.anterior).toMatchObject({
      inicio: '2026-10-26T10:00:00.000Z',
      fin: '2026-10-27T10:00:00.000Z',
      cobrado: 0,
      segundos: 0,
      ventasPorHora: null,
    })
  })

  it('9c · sin `attendance:read` (VIEWER) contesta { sinPermiso } y no consulta nada', async () => {
    const espia = jest.spyOn(servicio, 'getVentasPorHoraLaboral')
    try {
      const res = await request(server)
        .get(ruta())
        .query({ desde: '2026-11-02', hasta: '2026-11-02' })
        .set('Authorization', `Bearer ${token(viewer, 'VIEWER')}`)
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ sinPermiso: 'attendance:read' })
      expect(espia).not.toHaveBeenCalled()
      // El espía sí ve la llamada de la ruta: con el dueño se llama una vez (si no, el «no se llamó» de arriba no probaría nada).
      await request(server)
        .get(ruta())
        .query({ desde: '2026-11-02', hasta: '2026-11-02' })
        .set('Authorization', `Bearer ${token(dueño, 'OWNER')}`)
      expect(espia).toHaveBeenCalledTimes(1)
    } finally {
      espia.mockRestore()
    }
  })

  it('400 con fechas que faltan, mal escritas, al revés o de más de 366 días', async () => {
    const auth = `Bearer ${token(dueño, 'OWNER')}`
    for (const q of [
      { desde: '2026-11-02' },
      { desde: '2-nov', hasta: '2026-11-02' },
      { desde: '2026-11-05', hasta: '2026-11-02' },
      { desde: '2025-01-01', hasta: '2026-01-02' },
      { desde: '2026-11-02', hasta: '2026-11-02', anteriorDesde: '2026-10-26' },
      { desde: '2026-11-02', hasta: '2026-11-02', anteriorDesde: '2026-11-02', anteriorHasta: '2026-11-02' },
      { desde: '2026-11-02', hasta: '2026-11-02', anteriorCorte: '2026-11-01T18:00:00.000Z' },
      { desde: '2026-11-02', hasta: '2026-11-02', anteriorDesde: '2026-10-26', anteriorHasta: '2026-10-26', anteriorCorte: 'ayer' },
    ]) {
      const res = await request(server).get(ruta()).query(q).set('Authorization', auth)
      expect([JSON.stringify(q), res.status]).toEqual([JSON.stringify(q), 400])
    }
  })
})

describe('Ventas por hora laboral · costo (hz:117e7d39:D5, Codex r1 #10)', () => {
  // 20 personas × 732 días de negocio (1-ene-2024 al 1-ene-2026), 8 h con 30 min de descanso; 10 cobros de $100 por día. Así el
  // periodo de 366 días Y su anterior (todo 2024) están llenos (Codex código r1 #5).
  const PERSONAS = 20
  let v: string
  let dueño: string
  let server: Server

  beforeAll(async () => {
    v = await negocio()
    dueño = await persona(v, 'OWNER')
    const gente = await Promise.all(Array.from({ length: PERSONAS }, () => persona()))
    const dias = Array.from({ length: 732 }, (_, i) => DateTime.fromISO('2024-01-01', { zone: TZ }).plus({ days: i }))
    const entradas = await prisma.timeEntry.createManyAndReturn({
      data: dias.flatMap(d =>
        gente.map(staffId => ({
          venueId: v,
          staffId,
          clockInTime: d.set({ hour: 10 }).toJSDate(),
          clockOutTime: d.set({ hour: 18 }).toJSDate(),
          status: 'CLOCKED_OUT' as const,
        })),
      ),
      select: { id: true, clockInTime: true },
    })
    await prisma.timeEntryBreak.createMany({
      data: entradas.map(e => ({
        timeEntryId: e.id,
        startTime: new Date(e.clockInTime.getTime() + 4 * 3600_000),
        endTime: new Date(e.clockInTime.getTime() + 4.5 * 3600_000),
      })),
    })
    seq += 1
    const orden = await prisma.order.create({
      data: { venueId: v, orderNumber: `VPHL-COSTO-${s}`, subtotal: 0, taxAmount: 0, total: 0, status: 'COMPLETED', paymentStatus: 'PAID' },
    })
    await prisma.payment.createMany({
      data: dias.flatMap(d =>
        Array.from({ length: 10 }, (_, i) => ({
          venueId: v,
          orderId: orden.id,
          amount: 100,
          tipAmount: 0,
          method: 'CASH' as const,
          status: 'COMPLETED' as const,
          type: 'REGULAR' as const,
          feePercentage: 0,
          feeAmount: 0,
          netAmount: 100,
          createdAt: d.set({ hour: 12, minute: i }).toJSDate(),
        })),
      ),
    })
    await prisma.$executeRawUnsafe('ANALYZE "time_entries"')
    await prisma.$executeRawUnsafe('ANALYZE "time_entry_breaks"')
    server = app.listen(0, '127.0.0.1')
    await new Promise<void>(listo => server.once('listening', () => listo()))
  })
  afterAll(async () => {
    await new Promise<void>(listo => server.close(() => listo()))
  })

  it.each([
    // 30 días: 20 × 30 × 7.5 h = 16,200,000 s y 30 × $1,000.
    ['30 días', '2025-12-03', '2026-01-01', 16_200_000, 30_000],
    // 366 días: 20 × 366 × 7.5 h = 197,640,000 s y 366 × $1,000.
    ['366 días', '2025-01-01', '2026-01-01', 197_640_000, 366_000],
  ])('11 · la ruta completa con %s', async (_nombre, desde, hasta, segundos, cobrado) => {
    const auth = `Bearer ${jwt.sign({ sub: dueño, orgId, venueId: v, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string)}`
    const t0 = Date.now()
    const res = await request(server)
      .get(`/api/v1/dashboard/venues/${v}/ventas-por-hora-laboral`)
      .query({ desde, hasta })
      .set('Authorization', auth)
    const ms = Date.now() - t0
    expect(res.status).toBe(200)
    expect(res.body.actual).toMatchObject({ segundos, cobrado, checadas: (segundos / 27000) | 0, porRevisar: 0 })
    expect(res.body.anterior).toMatchObject({ segundos, cobrado, checadas: (segundos / 27000) | 0, porRevisar: 0 })

    console.log(`[D5 costo] ruta ${_nombre}: ${ms} ms (${(segundos / 27000) | 0} checadas en la ventana, más su periodo anterior)`)
    expect(ms).toBeLessThan(15000)
  })

  it('11 · EXPLAIN ANALYZE de la consulta de horas (366 días)', async () => {
    const inicio = DateTime.fromISO('2025-01-01T04:00', { zone: TZ }).toJSDate()
    const fin = DateTime.fromISO('2026-01-02T04:00', { zone: TZ }).toJSDate()
    const plan = await prisma.$queryRaw<Array<{ 'QUERY PLAN': string }>>(
      Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${sqlHorasRegistradas(v, inicio, fin, new Date('2026-06-01T00:00:00.000Z'))}`,
    )
    const texto = plan.map(r => r['QUERY PLAN']).join('\n')

    console.log(`[D5 costo] EXPLAIN ANALYZE horas, 366 días:\n${texto}`)
    expect(texto).toMatch(/Execution Time/)
  })
})
