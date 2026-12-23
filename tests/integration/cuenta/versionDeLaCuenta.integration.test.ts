/**
 * Integration (REAL DB) — hz:e313e873:D1, Tarea 1: el ayudante que sube la versión de la cuenta y la marca con la que una operación
 * declara «esta cuenta la manejo yo» (plan docs/superpowers/plans/2026-12-09-d1-version-de-la-cuenta.md del workspace).
 * La marca vive sólo dentro de su transacción: ni el COMMIT ni el ROLLBACK la dejan pegada a la conexión del pool, y un reintento
 * por bloqueo mutuo la vuelve a declarar una sola vez.
 */
import { PrismaClient } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { NotFoundError } from '@/errors/AppError'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { MARCA_VERSION_DE_LA_CUENTA, declararVersionPropia, subirVersionDeLaCuenta } from '@/services/shared/versionDeLaCuenta'

/** Un cliente con UNA sola conexión: la transacción siguiente usa por fuerza la misma conexión que la anterior. */
function clienteDeUnaConexion(): PrismaClient {
  const url = new URL(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || '')
  url.searchParams.set('connection_limit', '1')
  return new PrismaClient({ datasources: { db: { url: url.toString() } } })
}

async function marcaActual(db: PrismaClient | Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]): Promise<string> {
  const filas = await (db as PrismaClient).$queryRaw<
    Array<{ m: string | null }>
  >`SELECT current_setting(${MARCA_VERSION_DE_LA_CUENTA}, true) AS m`
  return filas[0]?.m ?? ''
}

describe('versionDeLaCuenta (hz:e313e873:D1, Tarea 1)', () => {
  let orgId: string, venueId: string, otroVenueId: string
  let unaConexion: PrismaClient

  const nuevaCuenta = () => prisma.order.create({ data: { venueId, subtotal: 100, taxAmount: 0, total: 100, remainingBalance: 100 } })

  beforeAll(async () => {
    const sello = Date.now()
    const org = await prisma.organization.create({ data: { name: `Org D1 ${sello}`, email: `d1-${sello}@t.mx`, phone: '5555555555' } })
    orgId = org.id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V D1 ${sello}`, slug: `v-d1-${sello}` } })).id
    otroVenueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V D1 otro ${sello}`, slug: `v-d1-otro-${sello}` } }))
      .id
    unaConexion = clienteDeUnaConexion()
  })

  afterAll(async () => {
    await unaConexion?.$disconnect()
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!venueId || !otroVenueId || !orgId) return
    await prisma.order.deleteMany({ where: { venueId: { in: [venueId, otroVenueId] } } })
    await prisma.venue.deleteMany({ where: { id: { in: [venueId, otroVenueId] } } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('sube la versión una vez y devuelve la nueva', async () => {
    const cuenta = await nuevaCuenta()
    const nueva = await prisma.$transaction(tx => subirVersionDeLaCuenta(tx, { venueId, orderId: cuenta.id }))
    expect(nueva).toBe(cuenta.version + 1)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: cuenta.id } })).version).toBe(cuenta.version + 1)
  })

  it('con un negocio ajeno no escribe y lanza NotFoundError', async () => {
    const cuenta = await nuevaCuenta()
    await expect(
      prisma.$transaction(tx => subirVersionDeLaCuenta(tx, { venueId: otroVenueId, orderId: cuenta.id })),
    ).rejects.toBeInstanceOf(NotFoundError)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: cuenta.id } })).version).toBe(cuenta.version)
  })

  it('la marca vive sólo dentro de la operación, aun en la misma conexión (después de COMMIT y de ROLLBACK)', async () => {
    const cuenta = await nuevaCuenta()

    const dentro = await unaConexion.$transaction(async tx => {
      await declararVersionPropia(tx, cuenta.id)
      return marcaActual(tx)
    })
    expect(dentro).toContain(`,${cuenta.id}`)
    expect(await marcaActual(unaConexion)).not.toContain(cuenta.id)

    await expect(
      unaConexion.$transaction(async tx => {
        await declararVersionPropia(tx, cuenta.id)
        throw new Error('se revierte a propósito')
      }),
    ).rejects.toThrow('se revierte a propósito')
    expect(await marcaActual(unaConexion)).not.toContain(cuenta.id)
  })

  it('un reintento por bloqueo mutuo vuelve a declarar la marca una sola vez', async () => {
    const cuenta = await nuevaCuenta()
    let intentos = 0
    const marcaDelUltimo = await withDeadlockRetry(
      async tx => {
        intentos += 1
        await declararVersionPropia(tx, cuenta.id)
        if (intentos === 1) throw Object.assign(new Error('deadlock detected'), { code: '40P01' })
        return marcaActual(tx)
      },
      { etiqueta: 'prueba D1 marca', cliente: unaConexion },
    )
    expect(intentos).toBe(2)
    expect(marcaDelUltimo.split(',').filter(id => id === cuenta.id)).toHaveLength(1)
  })
})
