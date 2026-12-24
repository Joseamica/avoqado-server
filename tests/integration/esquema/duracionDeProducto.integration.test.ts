/**
 * hz:8241b8ca:D12 · la duración de un servicio es UNA: `Product.duration`, y `durationMinutes` es su espejo. Catálogo de las apps
 * escribe `durationMinutes` y el panel `duration`; la agenda de la tablet sólo lee `duration`. Lo garantiza la base
 * (`Product_duracion_unica`), así que se prueba contra Postgres real.
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { Client } from 'pg'
import prisma from '@/utils/prismaClient'
import { createProduct, updateProduct } from '@/controllers/mobile/product.mobile.controller'

const SUF = `duracion-${randomUUID()}`
let organizationId = ''
let venueId = ''
let staffId = ''
let categoryId = ''

beforeAll(async () => {
  organizationId = (await prisma.organization.create({ data: { name: SUF, email: `${SUF}@example.test`, phone: '5500000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId, name: SUF, slug: SUF } })).id
  staffId = (await prisma.staff.create({ data: { email: `staff-${SUF}@example.test`, firstName: 'Prueba', lastName: 'Agenda' } })).id
  await prisma.staffVenue.create({ data: { staffId, venueId, role: 'MANAGER', active: true } })
  categoryId = (await prisma.menuCategory.create({ data: { venueId, name: SUF, slug: SUF } })).id
})

afterAll(async () => {
  if (!venueId) return
  await prisma.product.deleteMany({ where: { venueId } })
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.menuCategory.deleteMany({ where: { venueId } })
  await prisma.staffVenue.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: organizationId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
})

/** La petición de las apps, por el controlador de verdad. Devuelve el producto de la respuesta. */
async function desdeLaApp(handler: typeof createProduct, body: Record<string, unknown>, productId?: string): Promise<any> {
  let cuerpo: any
  let falla: unknown
  const req = {
    params: { venueId, productId },
    body,
    headers: {},
    authContext: { userId: staffId, venueId, orgId: organizationId, role: 'MANAGER' },
  }
  const res = {
    status() {
      return this
    },
    json(payload: unknown) {
      cuerpo = payload
      return this
    },
  }
  await handler(req as any, res as any, (e: unknown) => (falla = e))
  if (falla) throw falla
  return cuerpo.data
}

const delPanel = (data: { duration?: number | null; durationMinutes?: number | null }) =>
  prisma.product.create({
    data: { venueId, categoryId, name: SUF, sku: randomUUID(), price: 100, type: 'APPOINTMENTS_SERVICE', ...data },
  })

const guardado = (id: string) =>
  prisma.product.findUniqueOrThrow({ where: { id }, select: { duration: true, durationMinutes: true, name: true } })

const cambiar = (id: string, data: { duration?: number | null; durationMinutes?: number | null; name?: string }) =>
  prisma.product.update({ where: { id }, data })

describe('la duración de un servicio es una sola (hz:8241b8ca:D12)', () => {
  it('puesta en Catálogo de la app, la agenda la lee en `duration`', async () => {
    const creado = await desdeLaApp(createProduct, {
      name: `Masaje ${randomUUID()}`,
      price: 500,
      type: 'APPOINTMENTS_SERVICE',
      categoryId,
      durationMinutes: 90,
    })
    expect(creado).toMatchObject({ duration: 90, durationMinutes: 90 })

    const editado = await desdeLaApp(updateProduct, { durationMinutes: 45 }, creado.id)
    expect(editado).toMatchObject({ duration: 45, durationMinutes: 45 })

    // Vacío en Catálogo = quitarla (D7): se quita de los dos.
    const vaciado = await desdeLaApp(updateProduct, { durationMinutes: null }, creado.id)
    expect(vaciado).toMatchObject({ duration: null, durationMinutes: null })
  })

  it('puesta en el panel (o en el alta rápida), Catálogo la lee en `durationMinutes`', async () => {
    const { id } = await delPanel({ duration: 90 })
    expect(await guardado(id)).toMatchObject({ duration: 90, durationMinutes: 90 })

    await cambiar(id, { duration: 30 })
    expect(await guardado(id)).toMatchObject({ duration: 30, durationMinutes: 30 })

    await cambiar(id, { duration: null })
    expect(await guardado(id)).toMatchObject({ duration: null, durationMinutes: null })
  })

  it('con los dos distintos manda `duration`, y guardar otra cosa no la toca', async () => {
    const { id } = await delPanel({ duration: 90, durationMinutes: 30 })
    expect(await guardado(id)).toMatchObject({ duration: 90, durationMinutes: 90 })

    await cambiar(id, { name: 'otro nombre' })
    expect(await guardado(id)).toMatchObject({ duration: 90, durationMinutes: 90 })
  })

  it('un 0 o un negativo de una app vieja no borra la duración que servía', async () => {
    const { id } = await delPanel({ duration: 90 })
    await cambiar(id, { durationMinutes: 0 })
    expect(await guardado(id)).toMatchObject({ duration: 90, durationMinutes: 90 })
    await cambiar(id, { durationMinutes: -5 })
    expect(await guardado(id)).toMatchObject({ duration: 90, durationMinutes: 90 })

    const nuevo = await delPanel({ durationMinutes: 0 })
    expect(await guardado(nuevo.id)).toMatchObject({ duration: null, durationMinutes: null })
  })

  it('la migración empareja lo ya guardado sin cambiar lo que la agenda del servidor usa', async () => {
    const soloApp = (await delPanel({})).id
    const soloPanel = (await delPanel({})).id
    const distintos = (await delPanel({})).id
    const sql = readFileSync(
      join(__dirname, '../../../prisma/migrations/20261223060100_duracion_de_producto_una_sola/migration.sql'),
      'utf8',
    )

    // Todo en una transacción que se deshace: se quita el disparador para dejar las filas como estaban antes de la migración.
    const db = new Client({ connectionString: process.env.DATABASE_URL })
    await db.connect()
    try {
      await db.query('BEGIN')
      await db.query('DROP TRIGGER "Product_duracion_unica" ON "Product"')
      const antes = 'UPDATE "Product" SET "duration" = $2, "durationMinutes" = $3 WHERE "id" = $1'
      await db.query(antes, [soloApp, null, 90])
      await db.query(antes, [soloPanel, 60, null])
      await db.query(antes, [distintos, 45, 30])
      await db.query(sql)
      const { rows } = await db.query('SELECT "id", "duration", "durationMinutes" FROM "Product" WHERE "id" = ANY($1)', [
        [soloApp, soloPanel, distintos],
      ])
      const de = (id: string) => rows.find(r => r.id === id)
      expect(de(soloApp)).toMatchObject({ duration: 90, durationMinutes: 90 })
      expect(de(soloPanel)).toMatchObject({ duration: 60, durationMinutes: 60 })
      expect(de(distintos)).toMatchObject({ duration: 45, durationMinutes: 45 })
    } finally {
      await db.query('ROLLBACK')
      await db.end()
    }
  })
})
