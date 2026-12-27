/**
 * Integración (base REAL desechable) — hz:c222f6db:D1: importar clientas por la RUTA real del panel y por el conector de IA.
 *
 * Lo que fija: con qué permisos entra un paquete (los dos: venderlo y editarlo), que un negocio ajeno no pasa, el tope por petición y que por el
 * conector nada se escribe sin vista previa confirmada. Lo que queda guardado está en `importarClientas.integration.test.ts`.
 */
import type { Server } from 'http'
import jwt from 'jsonwebtoken'
import request from 'supertest'

jest.setTimeout(60000)

import app from '@/app'
import { resolveScope } from '@/mcp/scope'
import { registerImportCustomersTool } from '@/mcp/tools/importCustomers'
import prisma from '@/utils/prismaClient'
import { conectarPorElCatalogo } from '../../__helpers__/mcp-por-el-catalogo'

const RUN = `${Date.now()}-${process.pid}`
const AJENO = 'ck000000000000000000000000'.slice(0, 25)
let server: Server
let orgId: string
let venueId: string
let duena: string
let recepcion: string

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({ data: { name: `Importar http ${RUN}`, email: `imp-${RUN}@example.test`, phone: '5550000000' } })
  ).id
  venueId = (
    await prisma.venue.create({
      data: {
        name: `Importar http ${RUN}`,
        slug: `imp-http-${RUN}`,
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
  duena = (
    await prisma.staff.create({
      data: {
        email: `imp-duena-${RUN}@example.test`,
        firstName: 'Dueña',
        lastName: 'Prueba',
        organizations: { create: { organizationId: orgId, role: 'OWNER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role: 'OWNER', active: true } },
      },
    })
  ).id
  // Da de alta clientas y edita paquetes, pero no los vende.
  const puesto = await prisma.permissionSet.create({
    data: { venueId, name: `Recepción ${RUN}`, permissions: ['customers:create', 'creditPacks:update'] } as any,
  })
  recepcion = (
    await prisma.staff.create({
      data: {
        email: `imp-recepcion-${RUN}@example.test`,
        firstName: 'Recepción',
        lastName: 'Prueba',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role: 'CASHIER', active: true, permissionSetId: puesto.id } },
      },
    })
  ).id
  const category = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${RUN}` } })
  await prisma.creditPack.create({
    data: {
      venueId,
      name: '8 CLASES',
      price: 1500,
      validityDays: 30,
      items: {
        create: [
          {
            quantity: 8,
            product: {
              create: {
                venueId,
                sku: `IH-${RUN}`,
                name: 'Yoga',
                type: 'CLASS',
                categoryId: category.id,
                price: 200,
                allowCreditRedemption: true,
              },
            },
          },
        ],
      },
    } as any,
  })
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (!venueId || !orgId) return
  const step = (fn: () => Promise<unknown>) => fn().catch(() => undefined)
  await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
  await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
  await step(() => prisma.product.deleteMany({ where: { venueId } }))
  await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
  await step(() => prisma.customer.deleteMany({ where: { venueId } }))
  await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
  await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
  await step(() => prisma.permissionSet.deleteMany({ where: { venueId } }))
  await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  await step(() => prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } }))
  await step(() => prisma.staff.deleteMany({ where: { email: { endsWith: `-${RUN}@example.test` } } }))
  await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
})

const post = (ruta: 'import' | 'import/preview', rows: unknown[], quien = duena, negocio = venueId) =>
  request(server)
    .post(`/api/v1/dashboard/venues/${negocio}/customers/${ruta}`)
    .set(
      'Authorization',
      `Bearer ${jwt.sign({ sub: quien, orgId, venueId, role: quien === duena ? 'OWNER' : 'CASHIER' }, process.env.ACCESS_TOKEN_SECRET as string, { expiresIn: '15m' })}`,
    )
    .send({ rows })

const hoy = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' })
let n = 0
const telefono = () => `55${String(20_000_000 + ++n)}`
const sola = (extra = {}) => ({ fila: 2, nombre: 'Ana', apellidos: `López ${n}`, telefono: telefono(), ...extra })
const conPaquete = (extra = {}) => sola({ paquete: '8 CLASES', fechaDeCompra: hoy, quedan: '5', ...extra })
const clientas = () => prisma.customer.count({ where: { venueId } })

describe('por el panel', () => {
  it('vista previa y luego guardar', async () => {
    const renglon = conPaquete()
    const vista = await post('import/preview', [renglon])
    expect(vista.status).toBe(200)
    expect(vista.body.rows).toEqual([expect.objectContaining({ fila: 2, estado: 'LISTA', clienta: 'NUEVA', huella: expect.any(String) })])
    expect(vista.body.rows[0]).not.toHaveProperty('customerId')

    const guardado = await post('import', [{ ...renglon, huella: vista.body.rows[0].huella, aceptados: [] }])
    expect([guardado.status, guardado.body]).toEqual([200, { rows: [{ fila: 2, resultado: 'IMPORTADA' }] }])
  })

  it.each(['import', 'import/preview'] as const)('%s · sin poder vender paquetes: 403 si trae uno, 200 si no', async ruta => {
    const pedido = (r: object) => (ruta === 'import' ? { ...r, huella: 'x', aceptados: [] } : r)
    const antes = await clientas()
    const r = await post(ruta, [pedido(conPaquete())], recepcion)
    expect(r.status).toBe(403)
    expect(r.body.message).toMatch(/paquetes/)
    expect((await post(ruta, [pedido(sola())], recepcion)).status).toBe(200)
    expect(await clientas()).toBe(antes)
  })

  it('otro negocio: 403', async () => {
    expect((await post('import/preview', [sola()], duena, AJENO)).status).toBe(403)
  })

  it('más renglones de la cuenta, `fila` repetida o ninguno: 400', async () => {
    const muchos = (cuantos: number) => Array.from({ length: cuantos }, (_, i) => ({ ...sola(), fila: i + 2, huella: 'x', aceptados: [] }))
    expect((await post('import/preview', muchos(1001))).status).toBe(400)
    expect((await post('import', muchos(51))).status).toBe(400)
    expect((await post('import/preview', [sola(), sola()])).status).toBe(400)
    expect((await post('import/preview', [])).status).toBe(400)
  })
})

describe('por el conector de IA', () => {
  const conectar = async () => {
    const scope = { ...(await resolveScope(duena, orgId)), scopes: ['mcp:read', 'mcp:write'] }
    return conectarPorElCatalogo(s => registerImportCustomersTool(s, scope), scope)
  }
  const row = (extra = {}) => ({
    firstName: 'Eva',
    lastName: `Ruiz ${n}`,
    phone: telefono(),
    pack: '8 CLASES',
    purchaseDate: hoy,
    classesLeft: '5',
    ...extra,
  })
  const confirmar = (c: Awaited<ReturnType<typeof conectar>>, vista: any) =>
    c.call('import_customers', { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })

  it('sin confirmar no escribe; lo que tiene aviso sólo entra al volver a pedir la vista previa aceptándolo', async () => {
    const c = await conectar()
    const rows = [row(), row({ note: 'es de 10' }), row({ classesLeft: '99' })]
    const antes = await clientas()

    const primera = await c.call('import_customers', { venueId, rows })
    expect(primera).toMatchObject({ requiresConfirmation: true, summary: { ready: 1, needsReview: 1, withError: 1 } })
    expect(await clientas()).toBe(antes)

    const segunda = await c.call('import_customers', { venueId, rows, acceptWarningsForRows: [2] })
    expect(segunda.summary).toMatchObject({ ready: 2, needsReview: 0, withError: 1 })
    const final = await confirmar(c, segunda)
    expect(final).toMatchObject({ ok: true, imported: 2 })
    expect(await clientas()).toBe(antes + 2)

    // Repetir la misma confirmación no duplica: contesta lo de la primera vez (hz:39ee10e9:D4).
    expect(await confirmar(c, segunda)).toMatchObject({ alreadyConfirmed: true, primeraRespuesta: { imported: 2 } })
    expect(await clientas()).toBe(antes + 2)
    await c.close()
  })

  it('ya tiene ficha y su paquete venció: lo dice, no lo esconde en «ya estaban»', async () => {
    const c = await conectar()
    const eva = row({ pack: undefined, purchaseDate: undefined, classesLeft: undefined })
    await confirmar(c, await c.call('import_customers', { venueId, rows: [eva] }))
    const vencido = { ...eva, pack: '8 CLASES', purchaseDate: '01/01/2026', classesLeft: '5', note: 'le dimos un mes más' }
    expect(await c.call('import_customers', { venueId, rows: [vencido] })).toMatchObject({
      imported: 0,
      message: expect.stringContaining('su paquete no se agrega'),
      packNotAdded: [{ row: 1, reason: 'ya venció', notes: ['le dimos un mes más'] }],
    })
    await c.close()
  })

  it('si aparece un aviso nuevo antes de confirmar, no se da por leído', async () => {
    const c = await conectar()
    const ana = row({ note: 'es de 10' })
    const vista = await c.call('import_customers', { venueId, rows: [ana], acceptWarningsForRows: [1] })
    await prisma.customer.create({ data: { venueId, firstName: ana.firstName, lastName: ana.lastName, phone: telefono() } })
    const antes = await clientas()
    expect(await confirmar(c, vista)).toMatchObject({ ok: false })
    expect(await clientas()).toBe(antes)
    await c.close()
  })

  it('si algo cambió desde la vista previa, no guarda nada', async () => {
    const c = await conectar()
    const vista = await c.call('import_customers', { venueId, rows: [row()] })
    const antes = await clientas()
    await prisma.creditPack.updateMany({ where: { venueId }, data: { validityDays: 60 } })
    expect(await confirmar(c, vista)).toMatchObject({ ok: false })
    expect(await clientas()).toBe(antes)
    await c.close()
  })
})
