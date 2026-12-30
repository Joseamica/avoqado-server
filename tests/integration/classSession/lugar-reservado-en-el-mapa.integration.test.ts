/**
 * Quitar del mapa un lugar que alguien ya reservó (hz:3558a552:D6), contra Postgres de verdad: no se guarda sin decir de quién es.
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import { Prisma, type ReservationStatus } from '@prisma/client'
import { resolveLegacyCatalogActor } from '@/services/master-catalog/catalogGovernance.service'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'
import prisma from '@/utils/prismaClient'

const RUN = `lugar-${Date.now()}-${process.pid}`
const HORA = 3_600_000

/** 1 fila × n columnas; `apagados` son ids. El número a la vista no es el id, como en un mapa ya editado. */
const mapa = (n: number, apagados: string[] = []) => ({
  iconType: 'bike' as const,
  rows: 1,
  cols: n,
  spots: Array.from({ length: n }, (_, c) => {
    const id = `r0c${c}`
    const enabled = !apagados.includes(id)
    return { id, row: 0, col: c, label: enabled ? String(c + 1) : '', enabled }
  }),
})

let orgId: string
let venueId: string
let categoryId: string
let staffId: string
let productId: string

const guardar = (datos: Record<string, unknown>) =>
  updateProduct(venueId, productId, datos as any, resolveLegacyCatalogActor(staffId, false))
const guardado = async () => (await prisma.product.findUniqueOrThrow({ where: { id: productId } })).layoutConfig as any

async function reserva(
  spotIds: string[],
  extra: {
    en?: number
    status?: ReservationStatus
    clase?: 'SCHEDULED' | 'CANCELLED'
    datos?: Partial<Prisma.ReservationUncheckedCreateInput>
  } = {},
) {
  const startsAt = new Date(Date.now() + (extra.en ?? 24) * HORA)
  const endsAt = new Date(startsAt.getTime() + HORA)
  const sesion = await prisma.classSession.create({
    data: { venueId, productId, startsAt, endsAt, duration: 60, capacity: 10, status: extra.clase ?? 'SCHEDULED' },
  })
  return prisma.reservation.create({
    data: {
      venueId,
      classSessionId: sesion.id,
      productId,
      startsAt,
      endsAt,
      blockedEndsAt: endsAt,
      duration: 60,
      partySize: spotIds.length || 1,
      status: extra.status ?? 'CONFIRMED',
      spotIds,
      guestName: 'Ana López',
      confirmationCode: randomUUID().slice(0, 12),
      ...extra.datos,
    },
  })
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: RUN, email: `${RUN}@example.test`, phone: '5550000000' } })).id
  venueId = (
    await prisma.venue.create({
      data: {
        name: 'estudio',
        slug: RUN,
        organizationId: orgId,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
    })
  ).id
  staffId = (await prisma.staff.create({ data: { firstName: 'Mar', lastName: 'D', email: `${RUN}@example.test` } })).id
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: RUN } })).id
})

beforeEach(async () => {
  productId = (
    await prisma.product.create({
      data: { venueId, sku: randomUUID(), name: 'Spinning', type: 'CLASS', price: 200, categoryId, layoutConfig: mapa(4) },
    })
  ).id
})

afterAll(async () => {
  if (venueId) {
    await prisma.reservation.deleteMany({ where: { venueId } })
    await prisma.classSession.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.venue.delete({ where: { id: venueId } })
  }
  if (staffId) await prisma.staff.delete({ where: { id: staffId } })
  if (orgId) await prisma.organization.delete({ where: { id: orgId } })
})

describe('quitar del mapa un lugar ya reservado', () => {
  it.each([
    ['quitar su columna', mapa(3)],
    ['apagarlo', mapa(4, ['r0c3'])],
    ['quitar el mapa entero', null],
  ])('%s no se guarda y dice de quién es', async (_caso, layoutConfig) => {
    const r = await reserva(['r0c3'])
    await expect(guardar({ layoutConfig, name: 'Otro nombre' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'LUGARES_RESERVADOS',
      details: { total: 1, reservas: [{ id: r.id, nombre: 'Ana López', lugares: ['4'], startsAt: r.startsAt.toISOString() }] },
    })
    // Todo o nada: tampoco entra lo demás de ese guardado.
    expect(await prisma.product.findUniqueOrThrow({ where: { id: productId } })).toMatchObject({ name: 'Spinning' })
    expect((await guardado()).spots).toHaveLength(4)
  })

  it('con «Guardar de todas formas» sí se guarda, la reserva sigue viva y queda en la bitácora', async () => {
    const r = await reserva(['r0c3'])
    await guardar({ layoutConfig: mapa(3), reservasSinLugar: 1 })
    expect((await guardado()).spots).toHaveLength(3)
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ status: 'CONFIRMED', spotIds: ['r0c3'] })
    // La bitácora se escribe sin esperarla.
    let nota
    for (let i = 0; i < 40 && !nota; i++) {
      nota = await prisma.activityLog.findFirst({ where: { venueId, entityId: productId, action: 'PRODUCT_UPDATED' } })
      if (!nota) await new Promise(ok => setTimeout(ok, 50))
    }
    expect(nota?.data).toMatchObject({ reservasSinLugar: 1, changes: ['layoutConfig'] })
    // Ya sin ese lugar, seguir editando el mapa no vuelve a preguntar por la misma reserva.
    await guardar({ layoutConfig: { ...mapa(3), iconType: 'mat' } })
    expect((await guardado()).iconType).toBe('mat')
  })

  it('quitar el mapa entero, ya aceptado, deja el servicio sin mapa', async () => {
    await reserva(['r0c3'])
    await guardar({ layoutConfig: null, reservasSinLugar: 1 })
    expect(await guardado()).toBeNull()
  })

  it('si entra otra reserva mientras lee el aviso, vuelve a preguntar', async () => {
    await reserva(['r0c3'])
    await reserva(['r0c3'], { en: 48 })
    await expect(guardar({ layoutConfig: mapa(3), reservasSinLugar: 1 })).rejects.toMatchObject({ details: { total: 2 } })
    expect((await guardado()).spots).toHaveLength(4)
  })

  it('no estorba cuando nadie pierde su lugar', async () => {
    await reserva(['r0c0']) // otro lugar
    await reserva([]) // sin lugar elegido
    await reserva(['r0c3'], { status: 'CANCELLED' })
    await reserva(['r0c3'], { status: 'NO_SHOW' })
    await reserva(['r0c3'], { en: -48 }) // ya pasó
    await reserva(['r0c3'], { clase: 'CANCELLED' })
    await guardar({ layoutConfig: mapa(3) })
    expect((await guardado()).spots).toHaveLength(3)
  })

  it('la clase que está pasando ahora también cuenta, y cambiar otra cosa no pregunta', async () => {
    await reserva(['r0c3'], { en: -0.5, status: 'CHECKED_IN' })
    await guardar({ name: 'Spinning 45' })
    await expect(guardar({ layoutConfig: mapa(3) })).rejects.toMatchObject({ code: 'LUGARES_RESERVADOS' })
  })

  it('con muchas reservas dice el total y nombra a las primeras 20, por fecha', async () => {
    for (let i = 22; i > 0; i--) await reserva(['r0c2', 'r0c3'], { en: i * 24, datos: { guestName: `Persona ${i}` } })
    const error = await guardar({ layoutConfig: mapa(3) }).catch(e => e)
    expect(error.details.total).toBe(22)
    expect(error.details.reservas).toHaveLength(20)
    expect(error.details.reservas[0]).toMatchObject({ nombre: 'Persona 1', lugares: ['4'] })
  })
})
