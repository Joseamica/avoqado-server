/**
 * Quitar del mapa un lugar que alguien ya reservó (hz:3558a552:D6), contra Postgres de verdad: no se guarda sin decir de quién es.
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import { Prisma, type ReservationStatus } from '@prisma/client'
import { resolveLegacyCatalogActor } from '@/services/master-catalog/catalogGovernance.service'
import { logAction } from '@/services/dashboard/activity-log.service'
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
/** La huella del aviso, como la regresa el panel al tocar «Guardar de todas formas». */
const aviso = (datos: Record<string, unknown>) =>
  guardar(datos).then(
    () => Promise.reject(new Error('no preguntó')),
    e => e.details as { total: number; huella: string; reservas: any[] },
  )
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
    data: {
      venueId,
      productId,
      startsAt,
      endsAt,
      duration: 60,
      capacity: 10,
      assignedStaffId: staffId,
      status: extra.clase ?? 'SCHEDULED',
    },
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
      details: {
        total: 1,
        reservas: [{ id: r.id, nombre: 'Ana López', lugares: ['4'], startsAt: r.startsAt.toISOString(), instructora: 'Mar D' }],
      },
    })
    // Todo o nada: tampoco entra lo demás de ese guardado.
    expect(await prisma.product.findUniqueOrThrow({ where: { id: productId } })).toMatchObject({ name: 'Spinning' })
    expect((await guardado()).spots).toHaveLength(4)
  })

  it('con «Guardar de todas formas» sí se guarda, la reserva sigue viva y va a la bitácora', async () => {
    const r = await reserva(['r0c3'])
    const { huella } = await aviso({ layoutConfig: mapa(3) })
    await guardar({ layoutConfig: mapa(3), lugaresReservadosVistos: huella })
    expect((await guardado()).spots).toHaveLength(3)
    expect(await prisma.reservation.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ status: 'CONFIRMED', spotIds: ['r0c3'] })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PRODUCT_UPDATED',
        data: expect.objectContaining({ reservasSinLugar: 1, changes: ['layoutConfig'] }),
      }),
    )
    // Ya sin ese lugar, seguir editando el mapa no vuelve a preguntar por la misma reserva.
    await guardar({ layoutConfig: { ...mapa(3), iconType: 'mat' } })
    expect((await guardado()).iconType).toBe('mat')
  })

  it('quitar el mapa entero, ya aceptado, deja el servicio sin mapa', async () => {
    await reserva(['r0c3'])
    const { huella } = await aviso({ layoutConfig: null })
    await guardar({ layoutConfig: null, lugaresReservadosVistos: huella })
    expect(await guardado()).toBeNull()
  })

  it('el «sí» vale para esas reservas: si una se fue y entró otra, vuelve a preguntar aunque sean las mismas', async () => {
    const ana = await reserva(['r0c3'])
    const { huella } = await aviso({ layoutConfig: mapa(3) })
    await prisma.reservation.update({ where: { id: ana.id }, data: { status: 'CANCELLED' } })
    await reserva(['r0c3'], { datos: { guestName: 'Bea Ruiz' } })
    await expect(guardar({ layoutConfig: mapa(3), lugaresReservadosVistos: huella })).rejects.toMatchObject({
      details: { total: 1, reservas: [{ nombre: 'Bea Ruiz' }] },
    })
    expect((await guardado()).spots).toHaveLength(4)
  })

  it('🔴 y para esos lugares: si recepción le cambió el lugar a la misma persona mientras lo leía, vuelve a preguntar (hz:02940462:D1)', async () => {
    const ana = await reserva(['r0c3'])
    const { huella } = await aviso({ layoutConfig: mapa(2) })
    await prisma.reservation.update({ where: { id: ana.id }, data: { spotIds: ['r0c2'] } })
    await expect(guardar({ layoutConfig: mapa(2), lugaresReservadosVistos: huella })).rejects.toMatchObject({
      details: { total: 1, reservas: [{ id: ana.id, lugares: ['3'] }] },
    })
  })

  describe('la clienta reserva mientras la dueña guarda', () => {
    /** Lo que hace el alta pública: su foto, el candado de la clase, el mapa y la reserva, en una transacción serializable. */
    const alta = (sesionId: string, foto: () => Promise<unknown>, conCandado: () => Promise<unknown>) =>
      prisma.$transaction(
        async tx => {
          await tx.venue.findUnique({ where: { id: venueId } })
          await foto()
          await tx.$queryRaw`SELECT id FROM "ClassSession" WHERE id = ${sesionId} FOR UPDATE`
          const { layoutConfig } = await tx.product.findUniqueOrThrow({ where: { id: productId } })
          if (!(layoutConfig as any).spots.some((x: any) => x.id === 'r0c3')) return 'no hay lugar'
          const sesion = await tx.classSession.findUniqueOrThrow({ where: { id: sesionId } })
          await tx.reservation.create({
            data: {
              venueId,
              classSessionId: sesionId,
              productId,
              startsAt: sesion.startsAt,
              endsAt: sesion.endsAt,
              blockedEndsAt: sesion.endsAt,
              duration: 60,
              partySize: 1,
              status: 'CONFIRMED',
              spotIds: ['r0c3'],
              guestName: 'Ana López',
              confirmationCode: randomUUID().slice(0, 12),
            },
          })
          await conCandado()
          return 'reservó'
        },
        { isolationLevel: 'Serializable', timeout: 20_000 },
      )
    const nada = async () => {}
    const clase = async () => (await reserva([], {})).classSessionId!

    it('si la clienta va a medias, la dueña la espera y la ve en el aviso', async () => {
      const sesionId = await clase()
      let guardando: Promise<unknown> = Promise.resolve()
      const quedo = await alta(sesionId, nada, async () => {
        guardando = guardar({ layoutConfig: mapa(3) }).catch(e => e)
        await new Promise(ok => setTimeout(ok, 500))
      })
      expect(quedo).toBe('reservó')
      expect(await guardando).toMatchObject({ code: 'LUGARES_RESERVADOS', details: { total: 1 } })
      expect((await guardado()).spots).toHaveLength(4)
    })

    it('si la dueña ya guardó, la clienta con la foto vieja truena, se repite y ya no hay lugar', async () => {
      const sesionId = await clase()
      await expect(alta(sesionId, () => guardar({ layoutConfig: mapa(3) }), nada)).rejects.toThrow(/serializ|write conflict|40001/i)
      expect(await alta(sesionId, nada, nada)).toBe('no hay lugar')
    })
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

  it('con muchas reservas dice el total y nombra a las primeras 100, por fecha', async () => {
    const { classSessionId } = await reserva([], { en: 24 * 40 })
    const base = await prisma.classSession.findUniqueOrThrow({ where: { id: classSessionId! } })
    await prisma.reservation.createMany({
      data: Array.from({ length: 102 }, (_, i) => ({
        venueId,
        classSessionId,
        productId,
        startsAt: new Date(base.startsAt.getTime() - i * 60_000),
        endsAt: base.endsAt,
        blockedEndsAt: base.endsAt,
        duration: 60,
        partySize: 2,
        status: 'CONFIRMED' as const,
        spotIds: ['r0c2', 'r0c3'],
        guestName: `Persona ${i}`,
        confirmationCode: randomUUID().slice(0, 12),
      })),
    })
    const error = await guardar({ layoutConfig: mapa(3) }).catch(e => e)
    expect(error.details.total).toBe(102)
    expect(error.details.reservas).toHaveLength(100)
    expect(error.details.reservas[0]).toMatchObject({ nombre: 'Persona 101', lugares: ['4'] })
  })
})
