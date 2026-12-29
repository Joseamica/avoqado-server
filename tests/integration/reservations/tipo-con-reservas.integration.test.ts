/**
 * hz:3b3000c9:D4: la agenda cuenta por el tipo del producto. Si a un servicio con citas próximas se le cambia el tipo, sus citas dejan de
 * ocupar la hora y entra otra encima. Ninguna puerta deja hacerlo: el panel (y la IA y el MCP, que usan la misma función), la app del POS y
 * el catálogo maestro. Importar el menú nunca le cambia el tipo a lo que se reserva.
 */
import type { Request, Response } from 'express'
import { type Prisma, ProductType } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'
import { updateProduct as updateProductMovil } from '@/controllers/mobile/product.mobile.controller'
import { importMenu } from '@/services/dashboard/menu.dashboard.service'
import { persistCatalogPublicationTx } from '@/services/master-catalog/catalogPublicationPersistence.service'
import { createClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { countAppointmentOccupancy } from '@/services/dashboard/reservationAvailability.service'
import { lockAppointmentVenue } from '@/services/dashboard/appointmentStaffAssignment.service'
import { createReservation } from '@/services/dashboard/reservation.dashboard.service'
import { exigirTipoSinReservas } from '@/services/reservation/tipoConReservas'
import { crearNegocio, type NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: {
    getBroadcastingService: () => ({
      broadcastMenuUpdated: jest.fn(),
      broadcastMenuItemUpdated: jest.fn(),
      broadcastProductPriceChanged: jest.fn(),
    }),
  },
}))
jest.setTimeout(60_000)

const HORA = 3_600_000
const enHoras = (h: number) => new Date(Date.now() + h * HORA)
let n: NegocioDePrueba
let seq = 0

beforeAll(async () => {
  n = await crearNegocio('tipo-con-reservas')
  await prisma.staffVenue.create({ data: { staffId: n.staffId, venueId: n.venueId, role: 'ADMIN', active: true } })
})
afterEach(async () => {
  if (!n) return
  const venueId = n.venueId
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.classSession.deleteMany({ where: { venueId } })
})
afterAll(async () => {
  if (!n) return
  await prisma.staffVenue.deleteMany({ where: { venueId: n.venueId } })
  await prisma.menuCategoryAssignment.deleteMany({ where: { menu: { venueId: n.venueId } } })
  await prisma.menu.deleteMany({ where: { venueId: n.venueId } })
  await n.limpiar()
})

const producto = (type: ProductType) =>
  prisma.product.create({
    data: {
      venueId: n.venueId,
      categoryId: n.categoryId,
      name: `Corte ${++seq}`,
      sku: `T-${seq}-${Date.now()}`,
      price: 100,
      type,
      duration: 60,
    },
  })
const cita = (productId: string, mas: Record<string, unknown> = {}) =>
  prisma.reservation.create({
    data: {
      venueId: n.venueId,
      productId,
      confirmationCode: `T-${++seq}-${Date.now()}`,
      cancelSecret: `s-${seq}-${Date.now()}`,
      status: 'CONFIRMED',
      startsAt: enHoras(24),
      endsAt: enHoras(25),
      blockedEndsAt: enHoras(25),
      duration: 60,
      guestName: 'Ana',
      ...mas,
    } as any,
  })
const sesion = (productId: string, mas: Record<string, unknown> = {}) =>
  prisma.classSession.create({
    data: { venueId: n.venueId, productId, startsAt: enHoras(24), endsAt: enHoras(25), duration: 60, capacity: 5, ...mas } as any,
  })
const apartado = (productId: string, minutos: number, mas: Record<string, unknown> = {}) =>
  prisma.slotHold.create({
    data: {
      venueId: n.venueId,
      productIds: [productId],
      startsAt: enHoras(24),
      endsAt: enHoras(25),
      expiresAt: enHoras(minutos / 60),
      ...mas,
    } as any,
  })
const claseManana = (productId: string, mas = 0) => ({
  ...{ productId, capacity: 5, assignedStaffId: n.staffId },
  ...{ startsAt: enHoras(24 + mas).toISOString(), endsAt: enHoras(25 + mas).toISOString() },
})
const agendar = (productIds: string[]) =>
  createReservation(
    n.venueId,
    { startsAt: enHoras(24), endsAt: enHoras(26), duration: 120, productIds, guestName: 'Ana' },
    { writeOrigin: 'DASHBOARD' },
    n.staffId,
  )
const tipo = async (id: string) => (await prisma.product.findUniqueOrThrow({ where: { id } })).type
const ocupadas = async () =>
  (await countAppointmentOccupancy(prisma, { venueId: n.venueId, startsAt: enHoras(24), endsAt: enHoras(25) })).reservations

const panel = (id: string, type: ProductType) => updateProduct(n.venueId, id, { type }, n.actor)
/** La app: el controlador contesta por `next(error)` lo que no guardó. */
const movil = async (id: string, type: ProductType) => {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() } as unknown as Response
  let error: unknown
  await updateProductMovil(
    {
      params: { venueId: n.venueId, productId: id },
      body: { type },
      headers: { 'x-device-platform': 'IOS' },
      authContext: { userId: n.staffId, venueId: n.venueId, orgId: n.organizationId, role: 'ADMIN' },
    } as unknown as Request,
    res,
    e => (error = e),
  )
  if (error) throw error
}
const maestro = async (id: string, type: ProductType) => {
  const before = await tipo(id)
  await prisma.$transaction(tx =>
    persistCatalogPublicationTx(tx, {
      organizationId: n.organizationId,
      staffId: n.staffId,
      lines: [
        {
          ...{ lineId: 'l', organizationId: n.organizationId, catalogItemId: 'i', venueId: n.venueId, productId: id, bindingId: 'b' },
          ...{ sourceCatalogRevision: 1, bindingRevision: 1, fieldMask: ['type'] },
          decisions: [
            { field: 'type', decision: 'PUBLISH_CORPORATE', before, proposed: type, after: type, overrideId: null, reason: null },
          ],
        } as any,
      ],
    }),
  )
}
const NO_SE_PUEDE = { statusCode: 409, code: 'SERVICIO_CON_RESERVAS' }

describe.each([
  ['el panel', panel],
  ['la app del POS', movil],
  ['el catálogo maestro', maestro],
])('🔴 desde %s', (_puerta, cambiar) => {
  it('un servicio con cita mañana no cambia de tipo y su cita sigue ocupando la hora', async () => {
    const { id } = await producto('APPOINTMENTS_SERVICE')
    await cita(id)
    await expect(cambiar(id, 'REGULAR')).rejects.toMatchObject(NO_SE_PUEDE)
    expect(await tipo(id)).toBe('APPOINTMENTS_SERVICE')
    expect(await ocupadas()).toBe(1)
  })

  it('una clase con una sesión próxima, tampoco', async () => {
    const { id } = await producto('CLASS')
    await sesion(id)
    await expect(cambiar(id, 'EVENT')).rejects.toMatchObject(NO_SE_PUEDE)
    expect(await tipo(id)).toBe('CLASS')
  })
})

describe('🔴 qué cuenta como próximo', () => {
  it('la cita que lo trae como segundo servicio', async () => {
    const [uno, dos] = [await producto('APPOINTMENTS_SERVICE'), await producto('APPOINTMENTS_SERVICE')]
    await cita(uno.id, { productIds: [uno.id, dos.id] })
    await expect(panel(dos.id, 'REGULAR')).rejects.toMatchObject(NO_SE_PUEDE)
  })
  it('la que está pasando ahora, con su preparación', async () => {
    const { id } = await producto('APPOINTMENTS_SERVICE')
    await cita(id, { status: 'CHECKED_IN', startsAt: enHoras(-2), endsAt: enHoras(-0.1), blockedEndsAt: enHoras(0.2) })
    await expect(panel(id, 'REGULAR')).rejects.toMatchObject(NO_SE_PUEDE)
  })
  it('el lugar que alguien está apartando en este momento', async () => {
    const { id } = await producto('APPOINTMENTS_SERVICE')
    await apartado(id, 10)
    await expect(panel(id, 'EVENT')).rejects.toMatchObject(NO_SE_PUEDE)
  })
  it('🔴 dice cuántos lugares se están apartando, también junto a las citas', async () => {
    const { id, name } = await producto('APPOINTMENTS_SERVICE')
    await apartado(id, 10)
    await expect(panel(id, 'REGULAR')).rejects.toThrow(
      `«${name}» tiene 1 horario que alguien está apartando en este momento, así que no se le puede cambiar el tipo. Intenta de nuevo en unos minutos, o crea otro producto con el tipo nuevo.`,
    )
    await apartado(id, 10)
    await cita(id)
    await expect(panel(id, 'REGULAR')).rejects.toThrow(
      `«${name}» tiene 1 cita próxima y 2 horarios que alguien está apartando en este momento, así que no se le puede cambiar el tipo. Atiéndela o cancélala primero, o crea`,
    )
  })
  it('🔴 el servicio de tipo viejo que el POS todavía agenda', async () => {
    const { id } = await producto('SERVICE')
    await cita(id)
    await expect(panel(id, 'REGULAR')).rejects.toMatchObject(NO_SE_PUEDE)
  })
  it('un evento con reservas', async () => {
    const { id } = await producto('EVENT')
    await cita(id)
    await expect(panel(id, 'APPOINTMENTS_SERVICE')).rejects.toMatchObject(NO_SE_PUEDE)
  })
  it('dice cuántas tiene y qué hacer', async () => {
    const { id, name } = await producto('APPOINTMENTS_SERVICE')
    await cita(id)
    await cita(id, { startsAt: enHoras(48), endsAt: enHoras(49), blockedEndsAt: enHoras(49) })
    await expect(panel(id, 'REGULAR')).rejects.toThrow(
      `«${name}» tiene 2 citas próximas, así que no se le puede cambiar el tipo. Atiéndelas o cancélalas primero, o crea otro producto con el tipo nuevo.`,
    )
  })
})

describe('lo que sigue igual', () => {
  it('sin nada próximo sí cambia: citas pasadas, canceladas, apartados vencidos y sesiones canceladas no frenan', async () => {
    const servicio = await producto('APPOINTMENTS_SERVICE')
    await cita(servicio.id, { startsAt: enHoras(-25), endsAt: enHoras(-24), blockedEndsAt: enHoras(-24) })
    await cita(servicio.id, { status: 'CANCELLED' })
    await apartado(servicio.id, -1)
    await panel(servicio.id, 'REGULAR')
    expect(await tipo(servicio.id)).toBe('REGULAR')

    const clase = await producto('CLASS')
    await sesion(clase.id, { status: 'CANCELLED' })
    await sesion(clase.id, { startsAt: enHoras(-25), endsAt: enHoras(-24) })
    await movil(clase.id, 'REGULAR')
    expect(await tipo(clase.id)).toBe('REGULAR')
  })
  it('con citas próximas se edita lo demás, también si el formulario manda su mismo tipo', async () => {
    const { id } = await producto('APPOINTMENTS_SERVICE')
    await cita(id)
    await updateProduct(n.venueId, id, { type: 'APPOINTMENTS_SERVICE', price: 150 }, n.actor)
    expect(Number((await prisma.product.findUniqueOrThrow({ where: { id } })).price)).toBe(150)
  })
  it('el servicio de tipo viejo sí pasa a cita, aunque tenga reservas: desde ahí ya ocupan su hora', async () => {
    const { id } = await producto('SERVICE')
    await cita(id)
    await panel(id, 'APPOINTMENTS_SERVICE')
    expect(await ocupadas()).toBe(1)
  })
  it('🔴 una clase sin sesiones que trae una cita se puede volver cita: así se corrige un cambio que se cruzó', async () => {
    const { id } = await producto('CLASS')
    await cita(id)
    await panel(id, 'APPOINTMENTS_SERVICE')
    expect([await tipo(id), await ocupadas()]).toEqual(['APPOINTMENTS_SERVICE', 1])
  })
  it('🔴 la hora que apartó quien reagendaba una cita que ya se canceló no frena', async () => {
    const { id } = await producto('APPOINTMENTS_SERVICE')
    const { id: cancelada } = await cita(id, { status: 'CANCELLED' })
    await apartado(id, 10, { heldForReservationId: cancelada })
    await panel(id, 'REGULAR')
    expect(await tipo(id)).toBe('REGULAR')
  })
  it('un producto normal se convierte en servicio aunque alguna reserva ya lo traiga', async () => {
    const { id } = await producto('REGULAR')
    await cita(id)
    await panel(id, 'APPOINTMENTS_SERVICE')
    expect(await tipo(id)).toBe('APPOINTMENTS_SERVICE')
  })
})

describe('🔴 a la vez: nunca quedan los dos', () => {
  /** Corre el cambio mientras `guardar` sigue a medias, y contesta en qué acabó. */
  const mientrasSeGuarda = async (id: string, guardar: (tx: Prisma.TransactionClient) => Promise<unknown>, esperaMs = 500) => {
    let cambio: Promise<unknown> | undefined
    await prisma.$transaction(async tx => {
      await guardar(tx)
      cambio = panel(id, 'REGULAR').catch(e => e)
      await new Promise(r => setTimeout(r, esperaMs))
    })
    return cambio
  }
  const horas = () => ({ startsAt: enHoras(24), endsAt: enHoras(25) })

  it.each(['CLASS', 'EVENT', 'SERVICE'] as const)(
    'la primera sesión o reserva de un %s, que no pasa por el candado de la agenda',
    async type => {
      const { id } = await producto(type)
      const deEse = { venueId: n.venueId, productId: id, ...horas(), duration: 60 }
      const codigos = { confirmationCode: `C-${Date.now()}`, cancelSecret: `c-${Date.now()}`, status: 'CONFIRMED' as const }
      const guardar = (tx: Prisma.TransactionClient) =>
        type === 'CLASS'
          ? tx.classSession.create({ data: { ...deEse, capacity: 5 } })
          : tx.reservation.create({ data: { ...deEse, ...codigos, blockedEndsAt: deEse.endsAt, guestName: 'Ana' } })
      expect(await mientrasSeGuarda(id, guardar)).toMatchObject(NO_SE_PUEDE)
      expect(await tipo(id)).toBe(type)
    },
  )

  it('🔴 una cita de ayer que se mueve a mañana', async () => {
    const { id } = await producto('APPOINTMENTS_SERVICE')
    const { id: citaId } = await cita(id, { startsAt: enHoras(-25), endsAt: enHoras(-24), blockedEndsAt: enHoras(-24) })
    const mover = async (tx: Prisma.TransactionClient) => {
      await lockAppointmentVenue(tx, n.venueId)
      await tx.reservation.update({ where: { id: citaId }, data: { ...horas(), blockedEndsAt: enHoras(25) } })
    }
    expect(await mientrasSeGuarda(id, mover)).toMatchObject(NO_SE_PUEDE)
    expect([await tipo(id), await ocupadas()]).toEqual(['APPOINTMENTS_SERVICE', 1])
  })

  it('🔴 un apartado nuevo, y el que se alarga para pagar cuando ya se le acababa el tiempo', async () => {
    const { id } = await producto('APPOINTMENTS_SERVICE')
    const apartar = async (tx: Prisma.TransactionClient) => {
      await lockAppointmentVenue(tx, n.venueId)
      return tx.slotHold.create({ data: { venueId: n.venueId, productIds: [id], ...horas(), expiresAt: enHoras(1) } })
    }
    expect(await mientrasSeGuarda(id, apartar)).toMatchObject(NO_SE_PUEDE)
    await prisma.slotHold.deleteMany({ where: { venueId: n.venueId } })
    const { id: apartadoId } = await apartado(id, 0.2 / 60)
    const alargar = async (tx: Prisma.TransactionClient) => {
      await lockAppointmentVenue(tx, n.venueId)
      await tx.slotHold.update({ where: { id: apartadoId }, data: { expiresAt: enHoras(1) } })
      await new Promise(r => setTimeout(r, 400))
    }
    expect(await mientrasSeGuarda(id, alargar)).toMatchObject(NO_SE_PUEDE)
    expect(await tipo(id)).toBe('APPOINTMENTS_SERVICE')
  })

  it.each(['APPOINTMENTS_SERVICE', 'CLASS'] as const)('si un %s sigue ocupado, no espera más de 1.5 s y lo dice', async type => {
    const { id, name } = await producto(type)
    const usarlo = (tx: Prisma.TransactionClient) =>
      type === 'CLASS' ? tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${id} FOR KEY SHARE` : lockAppointmentVenue(tx, n.venueId)
    const inicio = Date.now()
    let tardo = 0
    const cambio = await prisma.$transaction(async tx => {
      await usarlo(tx)
      const e = await panel(id, 'REGULAR').catch(e => e)
      tardo = Date.now() - inicio
      return e
    })
    expect(cambio).toMatchObject({
      statusCode: 409,
      message: `«${name}» se está usando en este momento. Intenta de nuevo en unos segundos.`,
    })
    expect(tardo).toBeLessThan(3_000)
    expect(await tipo(id)).toBe(type)
  })

  it.each([
    ['el panel', panel],
    ['la app del POS', movil],
  ])('con las funciones de verdad, varias veces desde %s: gana uno', async (_puerta, cambiar) => {
    for (let i = 0; i < 6; i++) {
      const clase = (await producto('CLASS')).id
      await Promise.allSettled([createClassSession(n.venueId, claseManana(clase, i * 2) as any, n.staffId), cambiar(clase, 'REGULAR')])
      const sesiones = await prisma.classSession.count({ where: { productId: clase } })
      expect([sesiones, await tipo(clase)]).toEqual(sesiones ? [1, 'CLASS'] : [0, 'REGULAR'])
      // Una cita sí se puede guardar DESPUÉS del cambio (el personal agenda cualquier producto), pero nunca quedar escondida del control.
      const servicio = (await producto('APPOINTMENTS_SERVICE')).id
      const [cita_, cambio] = await Promise.allSettled([agendar([servicio]), cambiar(servicio, 'REGULAR')])
      if (cambio.status === 'rejected') expect(cambio.reason).toMatchObject(NO_SE_PUEDE)
      expect(await tipo(servicio)).toBe(cambio.status === 'rejected' ? 'APPOINTMENTS_SERVICE' : 'REGULAR')
      if (cita_.status === 'rejected') expect(cambio.status).toBe('fulfilled')
      await prisma.reservation.deleteMany({ where: { productId: servicio } })
    }
  })

  it('el apartado que se alarga para pagar cuenta, aunque la publicación del catálogo todavía lea su hora vieja', async () => {
    const { id, name } = await producto('APPOINTMENTS_SERVICE')
    const { id: apartadoId } = await apartado(id, 1 / 60)
    const publicar = prisma.$transaction(
      async tx => {
        await tx.slotHold.count({ where: { venueId: n.venueId } })
        await prisma.slotHold.update({ where: { id: apartadoId }, data: { expiresAt: enHoras(1) } })
        await new Promise(r => setTimeout(r, 1_500))
        await exigirTipoSinReservas(tx, n.venueId, { id, name, type: 'APPOINTMENTS_SERVICE' }, 'REGULAR', { transaccionLarga: true })
      },
      { isolationLevel: 'Serializable' },
    )
    await expect(publicar).rejects.toMatchObject(NO_SE_PUEDE)
  })
})

describe('importar el menú', () => {
  const importar = async (sku: string, extra: object = {}) => {
    const cat = await prisma.menuCategory.findUniqueOrThrow({ where: { id: n.categoryId } })
    const fila = { name: 'Corte', sku, price: 180, ...extra }
    return importMenu(n.venueId, { mode: 'merge', categories: [{ name: cat.name, slug: cat.slug, products: [fila] }] } as any, n.actor)
  }
  it.each(['APPOINTMENTS_SERVICE', 'CLASS', 'EVENT'] as const)(
    '🔴 un %s que vuelve en el archivo como comida conserva su tipo y sí cambia de precio',
    async type => {
      const { id, sku } = await producto(type)
      await importar(sku, { type: 'FOOD' })
      const quedo = await prisma.product.findUniqueOrThrow({ where: { id } })
      expect([quedo.type, Number(quedo.price)]).toEqual([type, 180])
    },
  )
  it('🔴 un servicio que el archivo quiere contar por piezas se rechaza entero, como al darlo de alta', async () => {
    const { id, sku } = await producto('APPOINTMENTS_SERVICE')
    await expect(importar(sku, { type: 'FOOD', trackInventory: true, currentStock: 5 })).rejects.toMatchObject({ statusCode: 400 })
    expect(await prisma.inventory.count({ where: { productId: id } })).toBe(0)
  })
  it('🔴 el servicio de tipo viejo que vuelve sin tipo (o como comida) lo conserva; con otro tipo escrito, lo toma', async () => {
    const { id, sku } = await producto('SERVICE')
    await importar(sku)
    expect(await tipo(id)).toBe('SERVICE')
    await importar(sku, { type: 'RETAIL' })
    expect(await tipo(id)).toBe('RETAIL')
  })
  it('🔴 y con una cita próxima, el archivo tampoco lo vuelve mercancía', async () => {
    const { id, sku } = await producto('SERVICE')
    await cita(id)
    await expect(importar(sku, { type: 'RETAIL' })).rejects.toMatchObject(NO_SE_PUEDE)
    expect(await tipo(id)).toBe('SERVICE')
  })
  it('lo que no se reserva toma el tipo del archivo, como siempre', async () => {
    const { id, sku } = await producto('REGULAR')
    await importar(sku, { type: 'BEVERAGE' })
    expect(await tipo(id)).toBe('BEVERAGE')
  })
})
