/**
 * Asistencia a clases (hz:99e19f75:D4) contra Postgres de verdad: «inscrito» no es «llegó». Cuenta personas, separa a quien nadie le marcó nada,
 * deja fuera lo cancelado y lo que todavía no empieza, y sus totales no dependen de la página.
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import { Prisma, ReservationStatus } from '@prisma/client'
import { leerAsistenciaAClases, type FiltrosDeAsistencia } from '@/services/dashboard/asistenciaAClases.service'
import prisma from '@/utils/prismaClient'

const RUN = `asistencia-${Date.now()}-${process.pid}`
const TZ = 'America/Mexico_City'
/** Hora del negocio, sin horario de verano. */
const a = (dia: string, hora: string) => new Date(`${dia}T${hora}:00-06:00`)
const DICIEMBRE = { from: '2026-12-01', to: '2026-12-07', diaDeNegocio: true }

let orgId: string
let venueId: string
let vacio: string
let yoga: string
let yin: string
let luz: string
let mar: string

const negocio = async (nombre: string) =>
  (
    await prisma.venue.create({
      data: {
        name: nombre,
        slug: `${nombre}-${RUN}`,
        organizationId: orgId,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: TZ,
      },
    })
  ).id
const instructora = async (firstName: string, lastName: string) =>
  (await prisma.staff.create({ data: { firstName, lastName, email: `${firstName}-${RUN}@example.test` } })).id

async function clase(
  productId: string,
  startsAt: Date,
  personas: Array<[ReservationStatus, number, string?]>,
  extra: Partial<Prisma.ClassSessionUncheckedCreateInput> = {},
) {
  const endsAt = new Date(startsAt.getTime() + 3_600_000)
  const { id, venueId: suVenue } = await prisma.classSession.create({
    data: { venueId, productId, startsAt, endsAt, duration: 60, capacity: 10, ...extra },
  })
  for (const [status, partySize, by] of personas) {
    await prisma.reservation.create({
      data: {
        venueId: suVenue,
        classSessionId: id,
        productId,
        startsAt,
        endsAt,
        blockedEndsAt: endsAt,
        duration: 60,
        partySize,
        status,
        ...(by
          ? {
              statusLog: [
                { status: 'CONFIRMED', by: null },
                { status, by },
              ],
            }
          : {}),
        confirmationCode: randomUUID().slice(0, 12),
      },
    })
  }
  return id
}
const leer = (filtros: FiltrosDeAsistencia = {}) => leerAsistenciaAClases(venueId, { ...DICIEMBRE, ...filtros })

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: RUN, email: `${RUN}@example.test`, phone: '5550000000' } })).id
  venueId = await negocio('estudio')
  vacio = await negocio('tienda')
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${RUN}` } })
  const producto = async (name: string) =>
    (await prisma.product.create({ data: { venueId, sku: `${name}-${RUN}`, name, type: 'CLASS', price: 200, categoryId: categoria.id } }))
      .id
  yoga = await producto('Yoga')
  yin = await producto('Yin')
  luz = await instructora('Luz', 'Peña')
  mar = await instructora('Mar', 'Ríos')

  await clase(
    yoga,
    a('2026-12-02', '09:00'),
    [
      ['CHECKED_IN', 1],
      ['COMPLETED', 2],
      ['NO_SHOW', 1, 'staff-1'],
      ['CONFIRMED', 1],
      ['PENDING', 1],
      ['CANCELLED', 3],
    ],
    { assignedStaffId: luz },
  )
  await clase(yin, a('2026-12-03', '19:00'), [['CHECKED_IN', 4]], { assignedStaffId: mar, capacity: 8 })
  await clase(yoga, a('2026-12-04', '09:00'), [['CANCELLED', 2]], { assignedStaffId: luz, status: 'CANCELLED' })
  await clase(yoga, a('2026-12-05', '09:00'), []) // sin instructora y sin nadie
  await clase(yin, a('2026-12-08', '01:30'), [['NO_SHOW', 1, 'SYSTEM']]) // la madrugada del 8 es del día 7
  await clase(yin, a('2026-12-08', '09:00'), [['CHECKED_IN', 9]]) // fuera del periodo
})

afterAll(async () => {
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: { in: [luz, mar] } } })
  await prisma.organization.delete({ where: { id: orgId } })
  await prisma.$disconnect()
})

it('cada clase separa a quien llegó, a quien no y a quien nadie marcó, y lo cancelado no cuenta', async () => {
  const { rows, resumen, pagination, conClases } = await leer()
  expect(conClases).toBe(true)
  expect(rows.map(({ id: _id, ...r }) => r)).toEqual([
    {
      empieza: a('2026-12-08', '01:30'),
      clase: 'Yin',
      instructor: null,
      cancelada: false,
      cupo: 10,
      inscritos: 1,
      llegaron: 0,
      noLlegaron: 1,
      noLlegaronPorSistema: 1,
      sinMarcar: 0,
    },
    {
      empieza: a('2026-12-05', '09:00'),
      clase: 'Yoga',
      instructor: null,
      cancelada: false,
      cupo: 10,
      inscritos: 0,
      llegaron: 0,
      noLlegaron: 0,
      noLlegaronPorSistema: 0,
      sinMarcar: 0,
    },
    {
      empieza: a('2026-12-04', '09:00'),
      clase: 'Yoga',
      instructor: 'Luz Peña',
      cancelada: true,
      cupo: 10,
      inscritos: 0,
      llegaron: 0,
      noLlegaron: 0,
      noLlegaronPorSistema: 0,
      sinMarcar: 0,
    },
    {
      empieza: a('2026-12-03', '19:00'),
      clase: 'Yin',
      instructor: 'Mar Ríos',
      cancelada: false,
      cupo: 8,
      inscritos: 4,
      llegaron: 4,
      noLlegaron: 0,
      noLlegaronPorSistema: 0,
      sinMarcar: 0,
    },
    {
      empieza: a('2026-12-02', '09:00'),
      clase: 'Yoga',
      instructor: 'Luz Peña',
      cancelada: false,
      cupo: 10,
      inscritos: 6,
      llegaron: 3,
      noLlegaron: 1,
      noLlegaronPorSistema: 0,
      sinMarcar: 2,
    },
  ])
  expect(resumen).toEqual({
    clases: 4,
    canceladas: 1,
    cupo: 38,
    inscritos: 11,
    llegaron: 7,
    noLlegaron: 2,
    noLlegaronPorSistema: 1,
    sinMarcar: 2,
  })
  expect(pagination).toEqual({ page: 1, pageSize: 50, total: 5, totalPages: 1 })
})

it('los totales son del periodo completo, no de la página', async () => {
  const completo = await leer()
  const segunda = await leer({ page: 2, pageSize: 2 })
  expect(segunda.resumen).toEqual(completo.resumen)
  expect(segunda.rows).toEqual(completo.rows.slice(2, 4))
  expect(segunda.pagination).toEqual({ page: 2, pageSize: 2, total: 5, totalPages: 3 })
  expect((await leer({ pageSize: 5_000 })).pagination.pageSize).toBe(100)
})

it('filtra por clase y por instructora sin perder las opciones del periodo', async () => {
  const deLuz = await leer({ staffId: luz })
  expect(deLuz.resumen).toMatchObject({ clases: 1, canceladas: 1, llegaron: 3 })
  expect((await leer({ productId: yin })).resumen).toMatchObject({ clases: 2, llegaron: 4, noLlegaron: 1 })
  expect(deLuz.clases).toEqual([
    { id: yin, name: 'Yin' },
    { id: yoga, name: 'Yoga' },
  ])
  expect(deLuz.instructores).toEqual([
    { id: luz, name: 'Luz Peña' },
    { id: mar, name: 'Mar Ríos' },
  ])
})

it('una clase que se canceló ya empezada enseña a su gente, pero no suma en los totales', async () => {
  const antes = await leer()
  const id = await clase(
    yoga,
    a('2026-12-06', '09:00'),
    [
      ['CHECKED_IN', 2],
      ['NO_SHOW', 3, 'SYSTEM'],
      ['CONFIRMED', 1],
    ],
    { status: 'CANCELLED' },
  )
  const con = await leer()
  await prisma.classSession.delete({ where: { id } })
  expect(con.rows.find(r => r.id === id)).toMatchObject({ cancelada: true, inscritos: 6, llegaron: 2, noLlegaron: 3 })
  expect(con.resumen).toEqual({ ...antes.resumen, canceladas: antes.resumen.canceladas + 1 })
})

it('la que todavía no empieza no sale', async () => {
  const hace = await clase(yoga, new Date(Date.now() - 60_000), [['CONFIRMED', 1]])
  const falta = await clase(yoga, new Date(Date.now() + 60_000), [['CONFIRMED', 1]])
  const ids = (await leerAsistenciaAClases(venueId, { pageSize: 100 })).rows.map(r => r.id)
  expect(ids).toContain(hace)
  expect(ids).not.toContain(falta)
})

it('un negocio sin clases lo dice, y otro negocio no ve éstas', async () => {
  const r = await leerAsistenciaAClases(vacio, DICIEMBRE)
  expect(r).toMatchObject({ conClases: false, clases: [], instructores: [], rows: [] })
  expect(r.resumen).toEqual({
    clases: 0,
    canceladas: 0,
    cupo: 0,
    inscritos: 0,
    llegaron: 0,
    noLlegaron: 0,
    noLlegaronPorSistema: 0,
    sinMarcar: 0,
  })
})

it('un rango al revés o de más de un año se rechaza en español', async () => {
  await expect(leer({ from: '2026-12-08' })).rejects.toThrow('El rango termina antes de empezar')
  await expect(leer({ from: '2025-11-01' })).rejects.toThrow('El rango máximo es de 366 días')
})
