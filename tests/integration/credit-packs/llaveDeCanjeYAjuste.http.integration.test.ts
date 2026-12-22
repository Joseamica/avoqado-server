/**
 * hz:16b4e757:D3, contra Postgres REAL y por las RUTAS reales (app + token firmado).
 *
 * Si se pierde la respuesta de «Canjear» (POS y panel) o de «Ajustar» (panel), la app repite con la MISMA `Idempotency-Key` y el
 * SERVIDOR contesta el movimiento que ya hizo: uno solo. La llave vive en la fila del movimiento, así que vale sin importar quién
 * repite, cuánto después ni que el primero haya agotado el paquete. Otra llave es otro canje, y sin llave va como siempre (apps viejas).
 */
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'

jest.setTimeout(60000)

import app from '@/app'
import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerCreditPackTools } from '@/mcp/tools/creditPacks'
import { unaSolaVez } from '@/services/credits/llaveDelMovimiento'
import { redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
import prisma from '@/utils/prismaClient'
import { esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

const RUN = `${Date.now()}-${process.pid}`
let server: Server
let orgId: string
let venueId: string
let cocinaId: string
let gerenteId: string
let gerenteSv: string
let clientaId: string
let yogaId: string
let packId: string

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  orgId = (
    await prisma.organization.create({ data: { name: `D3 canje ${RUN}`, email: `d3-canje-${RUN}@example.test`, phone: '5550000000' } })
  ).id
  venueId = (
    await prisma.venue.create({
      data: {
        name: `D3 canje ${RUN}`,
        slug: `d3-canje-${RUN}`,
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
  await prisma.venueSettings.create({ data: { venueId, managerPinOverrideEnabled: true } })
  const persona = async (role: 'KITCHEN' | 'MANAGER') => {
    const s = await prisma.staff.create({
      data: {
        email: `${role.toLowerCase()}-canje-${RUN}@example.test`,
        firstName: role,
        lastName: 'D3',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role, active: true } },
      },
      include: { venues: true },
    })
    return { id: s.id, sv: s.venues[0].id }
  }
  cocinaId = (await persona('KITCHEN')).id
  const gerente = await persona('MANAGER')
  gerenteId = gerente.id
  gerenteSv = gerente.sv
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-canje-${RUN}` } })
  yogaId = (
    await prisma.product.create({
      data: { venueId, sku: `CJ-yoga-${RUN}`, name: 'Yoga', type: 'CLASS', categoryId: categoria.id, price: new Prisma.Decimal(200) },
    })
  ).id
  packId = (
    await prisma.creditPack.create({
      data: {
        venueId,
        name: '10 clases',
        price: new Prisma.Decimal(2000),
        validityDays: 30,
        items: { create: [{ productId: yogaId, quantity: 10 }] },
      },
    })
  ).id
  clientaId = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' } })).id
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (!venueId || !orgId) return
  const step = (fn: () => Promise<unknown>) => fn().catch(() => undefined)
  await step(() => prisma.permissionOverride.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: { venueId } } }))
  await step(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
  await step(() => prisma.creditPackItem.deleteMany({ where: { creditPack: { venueId } } }))
  await step(() => prisma.creditPack.deleteMany({ where: { venueId } }))
  await step(() => prisma.product.deleteMany({ where: { venueId } }))
  await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
  await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
  await step(() => prisma.customer.deleteMany({ where: { venueId } }))
  await step(() => prisma.venueSettings.deleteMany({ where: { venueId } }))
  await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
  await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  await step(() => prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } }))
  await step(() => prisma.staff.deleteMany({ where: { email: { endsWith: `-canje-${RUN}@example.test` } } }))
  await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
})

/** El PIN del gerente, ya tecleado: un token de un uso. */
async function pin() {
  const token = randomUUID()
  await prisma.permissionOverride.create({
    data: { venueId, token, permission: 'creditPacks:redeem', authorizedById: gerenteSv, expiresAt: new Date(Date.now() + 60_000) },
  })
  return token
}

const saldoNuevo = async (quedan: number, customerId = clientaId) =>
  (
    await prisma.creditPackPurchase.create({
      data: {
        venueId,
        customerId,
        creditPackId: packId,
        amountPaid: new Prisma.Decimal(2000),
        expiresAt: new Date(Date.now() + 30 * 86_400_000),
        itemBalances: { create: [{ productId: yogaId, originalQuantity: 10, remainingQuantity: quedan }] },
      },
      select: { itemBalances: { select: { id: true } } },
    })
  ).itemBalances[0].id

const quedan = async (id: string) => (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id } })).remainingQuantity
const movimientos = (id: string) => prisma.creditTransaction.count({ where: { creditItemBalanceId: id } })

type Opciones = { llave?: string; token?: string; quien?: 'KITCHEN' | 'MANAGER' }

function mandar(ruta: string, cuerpo: object, { llave, token, quien = 'MANAGER' }: Opciones = {}) {
  const sesion = jwt.sign(
    { sub: quien === 'MANAGER' ? gerenteId : cocinaId, orgId, venueId, role: quien, origen: 'POS' },
    process.env.ACCESS_TOKEN_SECRET as string,
    { expiresIn: '15m' },
  )
  let r = request(server).post(`/api/v1${ruta}`).set('Authorization', `Bearer ${sesion}`)
  if (llave !== undefined) r = r.set('Idempotency-Key', llave)
  if (token) r = r.set('X-Permission-Override', token)
  return r.send(cuerpo)
}

const enElPos = (id: string) => `/mobile/venues/${venueId}/credit-balances/${id}/redeem`
const enElPanel = (id: string, accion: 'redeem' | 'adjust') => `/dashboard/venues/${venueId}/credit-packs/balances/${id}/${accion}`

describe.each([
  ['«Canjear» del POS', (id: string) => enElPos(id), {}, -1],
  ['«Redimir» del panel', (id: string) => enElPanel(id, 'redeem'), { quantity: 1 }, -1],
  ['«Ajustar» del panel, sumando', (id: string) => enElPanel(id, 'adjust'), { quantity: 2, reason: 'Cortesía' }, 2],
  ['«Ajustar» del panel, restando', (id: string) => enElPanel(id, 'adjust'), { quantity: -1, reason: 'Corrección' }, -1],
])('%s con llave', (_nombre, ruta, cuerpo, cambio) => {
  it('repetir tras perder la respuesta contesta lo mismo y no lo aplica otra vez', async () => {
    const id = await saldoNuevo(5)
    const llave = randomUUID()
    const primera = await mandar(ruta(id), cuerpo, { llave })
    expect(primera.status).toBe(200)

    const repetida = await mandar(ruta(id), cuerpo, { llave })
    expect(repetida.status).toBe(200)
    expect(repetida.body).toEqual(primera.body)
    expect(await quedan(id)).toBe(5 + cambio)
    expect(await movimientos(id)).toBe(1)
  })

  it('cinco a la vez con la misma llave, sobre el último crédito: un movimiento y las cinco dicen que sí', async () => {
    const id = await saldoNuevo(1)
    const llave = randomUUID()
    const respuestas = await Promise.all(Array.from({ length: 5 }, () => mandar(ruta(id), cuerpo, { llave })))
    expect(respuestas.map(r => r.status)).toEqual([200, 200, 200, 200, 200])
    for (const r of respuestas) expect(r.body).toEqual(respuestas[0].body)
    expect(await quedan(id)).toBe(1 + cambio)
    expect(await movimientos(id)).toBe(1)
  })

  it('otra llave es otro movimiento, y sin llave va como siempre', async () => {
    const id = await saldoNuevo(5)
    for (const llave of [randomUUID(), randomUUID(), undefined]) {
      expect((await mandar(ruta(id), cuerpo, { llave })).status).toBe(200)
    }
    expect(await movimientos(id)).toBe(3)
    expect(await quedan(id)).toBe(5 + 3 * cambio)
  })

  it('dos toques de verdad a la vez (dos cajas), cada uno con su llave: dos movimientos', async () => {
    const id = await saldoNuevo(5)
    const respuestas = await Promise.all([randomUUID(), randomUUID()].map(llave => mandar(ruta(id), cuerpo, { llave })))
    expect(respuestas.map(r => r.status)).toEqual([200, 200])
    expect(respuestas[0].body).not.toEqual(respuestas[1].body)
    expect(await movimientos(id)).toBe(2)
    expect(await quedan(id)).toBe(5 + 2 * cambio)
  })

  it('un «no» no gasta la llave: cuando ya se puede, la misma llave sí lo aplica', async () => {
    const id = await saldoNuevo(5)
    const compra = { itemBalances: { some: { id } } }
    await prisma.creditPackPurchase.updateMany({ where: compra, data: { status: 'REFUNDED' } })
    const llave = randomUUID()
    expect([400, 409]).toContain((await mandar(ruta(id), cuerpo, { llave })).status)
    expect(await movimientos(id)).toBe(0)
    await prisma.creditPackPurchase.updateMany({ where: compra, data: { status: 'ACTIVE' } })
    expect((await mandar(ruta(id), cuerpo, { llave })).status).toBe(200)
    expect(await movimientos(id)).toBe(1)
  })

  it('la misma llave sobre OTRO saldo no contesta lo ajeno: 409 y nada se mueve', async () => {
    const [uno, otro] = [await saldoNuevo(5), await saldoNuevo(5)]
    const llave = randomUUID()
    expect((await mandar(ruta(uno), cuerpo, { llave })).status).toBe(200)
    expect((await mandar(ruta(otro), cuerpo, { llave })).status).toBe(409)
    expect(await quedan(otro)).toBe(5)
  })

  it('una llave vacía o larguísima se rechaza sin mover nada', async () => {
    const id = await saldoNuevo(5)
    for (const llave of ['', '   ', 'x'.repeat(65)]) {
      expect((await mandar(ruta(id), cuerpo, { llave })).status).toBe(400)
    }
    expect(await movimientos(id)).toBe(0)
  })
})

describe('Lo que la llave en la fila cierra', () => {
  it('quien repite puede ser otra persona (cambió la sesión a media petición): contesta el mismo movimiento', async () => {
    const id = await saldoNuevo(5)
    const llave = randomUUID()
    const deCocina = await mandar(enElPos(id), {}, { llave, quien: 'KITCHEN', token: await pin() })
    expect(deCocina.status).toBe(200)
    const deGerente = await mandar(enElPos(id), {}, { llave })
    expect(deGerente.status).toBe(200)
    expect(deGerente.body).toEqual(deCocina.body)
    expect(await quedan(id)).toBe(4)
  })

  it('con el PIN ya gastado, repetir pide otro PIN y aun así no descuenta otra vez', async () => {
    const id = await saldoNuevo(5)
    const llave = randomUUID()
    expect((await mandar(enElPos(id), {}, { llave, quien: 'KITCHEN', token: await pin() })).status).toBe(200)
    expect((await mandar(enElPos(id), {}, { llave, quien: 'KITCHEN' })).status).toBe(403)
    expect((await mandar(enElPos(id), {}, { llave, quien: 'KITCHEN', token: await pin() })).status).toBe(200)
    expect(await quedan(id)).toBe(4)
    expect(await movimientos(id)).toBe(1)
  })

  it('la base guardó pero su confirmación se perdió: se contesta lo guardado, no un error', async () => {
    const id = await saldoNuevo(5)
    const llave = randomUUID()
    const pedido = { venueId, creditItemBalanceId: id, type: 'REDEEM' as const, quantity: -1 }
    const hecho = await unaSolaVez(pedido, llave, async () => {
      await redeemItemManually(venueId, id, gerenteSv, undefined, llave)
      throw new Error('Connection terminated unexpectedly')
    })
    expect(hecho.idempotencyKey).toBe(llave)
    expect(await quedan(id)).toBe(4)
    expect(await movimientos(id)).toBe(1)
  })
})

/** hz:b32ef103:D1: el panel pedía 3, el SERVIDOR descontaba 1 y contestaba que sí. */
describe('«Cantidad a redimir» del panel', () => {
  const redimir = (id: string, cuerpo: object, llave?: string) => mandar(enElPanel(id, 'redeem'), cuerpo, { llave })
  const estadoDeSuCompra = async (id: string) =>
    (
      await prisma.creditItemBalance.findUniqueOrThrow({
        where: { id },
        select: { creditPackPurchase: { select: { status: true } } },
      })
    ).creditPackPurchase.status

  it('pide 3 de 5: un solo movimiento de −3 y quedan 2; repetirlo con su llave no descuenta otra vez', async () => {
    const id = await saldoNuevo(5)
    const llave = randomUUID()
    const primera = await redimir(id, { quantity: 3 }, llave)
    expect(primera.status).toBe(200)
    expect(primera.body).toMatchObject({ type: 'REDEEM', quantity: -3 })
    const repetida = await redimir(id, { quantity: 3 }, llave)
    expect(repetida.status).toBe(200)
    expect(repetida.body).toEqual(primera.body)
    expect(await quedan(id)).toBe(2)
    expect(await movimientos(id)).toBe(1)
  })

  it('la misma llave con otra cantidad es otro canje: 409 y nada se mueve', async () => {
    const id = await saldoNuevo(5)
    const llave = randomUUID()
    expect((await redimir(id, { quantity: 3 }, llave)).status).toBe(200)
    expect((await redimir(id, { quantity: 1 }, llave)).status).toBe(409)
    expect(await quedan(id)).toBe(2)
  })

  it.each([
    [2, 'Sólo quedan 2 créditos: no alcanzan para canjear 3'],
    [1, 'Sólo queda 1 crédito: no alcanza para canjear 3'],
  ])('pide 3 y quedan %i: lo dice y no descuenta nada', async (habia, texto) => {
    const id = await saldoNuevo(habia)
    const r = await redimir(id, { quantity: 3 })
    expect(r.status).toBe(400)
    expect(r.body.message).toBe(texto)
    expect(await quedan(id)).toBe(habia)
    expect(await movimientos(id)).toBe(0)
  })

  it('dos personas piden 3 de 5 a la vez: una sí y la otra lee cuántos quedan', async () => {
    const id = await saldoNuevo(5)
    const respuestas = await Promise.all([redimir(id, { quantity: 3 }, randomUUID()), redimir(id, { quantity: 3 }, randomUUID())])
    expect(respuestas.map(r => r.status).sort()).toEqual([200, 400])
    expect(respuestas.find(r => r.status === 400)?.body.message).toBe('Sólo quedan 2 créditos: no alcanzan para canjear 3')
    expect(await quedan(id)).toBe(2)
    expect(await movimientos(id)).toBe(1)
  })

  // Codex r1 #3: la de arriba también pasa si una petición termina antes de que la otra lea. Aquí el saldo cambia DESPUÉS de esa lectura:
  // otra transacción lo tiene tomado, se comprueba en Postgres que el canje la espera, y entonces lo baja de 5 a 1 (r2 #4: con 2, un aviso
  // calculado como «lo pedido menos uno», sin releer, también pasaba).
  it('el saldo cambia entre la lectura y el descuento: se relee y dice cuántos quedan', async () => {
    const id = await saldoNuevo(5)
    let canje: ReturnType<typeof redimir> | undefined
    await prisma.$transaction(
      async tx => {
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
        await tx.creditItemBalance.update({ where: { id }, data: { remainingQuantity: 1 } })
        canje = redimir(id, { quantity: 3 })
        void Promise.resolve(canje).catch(() => undefined)
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /UPDATE.*"CreditItemBalance"/ })).not.toBeNull()
      },
      { timeout: 20_000 },
    )
    const r = await canje!
    expect(r.status).toBe(400)
    expect(r.body.message).toBe('Sólo queda 1 crédito: no alcanza para canjear 3')
    expect(await quedan(id)).toBe(1)
    expect(await movimientos(id)).toBe(0)
  })

  it('pide todo lo que queda: la compra pasa a «Agotado», y quien pide después lee que ya no hay', async () => {
    const id = await saldoNuevo(3)
    expect((await redimir(id, { quantity: 3 })).status).toBe(200)
    expect(await quedan(id)).toBe(0)
    expect(await estadoDeSuCompra(id)).toBe('EXHAUSTED')
    const tarde = await redimir(id, { quantity: 3 })
    expect(tarde.status).toBe(400)
    expect(tarde.body.message).toBe('No hay creditos disponibles para canjear')
    expect(await movimientos(id)).toBe(1)
  })

  it('sin cantidad descuenta 1, como siempre', async () => {
    const id = await saldoNuevo(5)
    expect((await redimir(id, {})).status).toBe(200)
    expect(await quedan(id)).toBe(4)
  })

  it.each([0, -2, 1.5, '3', null, 100_000, 7506195178195])('una cantidad que no sirve (%p) se rechaza sin mover nada', async quantity => {
    const id = await saldoNuevo(200_000) // de sobra: lo que rechaza es la cantidad, no el saldo (Codex r1 #3)
    expect((await redimir(id, { quantity })).status).toBe(400)
    expect(await quedan(id)).toBe(200_000)
    expect(await movimientos(id)).toBe(0)
  })

  it('un Ilimitado se canjea de uno en uno: 3 se rechaza y 1 pasa', async () => {
    const id = await saldoNuevo(99_999)
    await prisma.creditItemBalance.update({ where: { id }, data: { unlimited: true, originalQuantity: 99_999 } })
    const varios = await redimir(id, { quantity: 3 })
    expect(varios.status).toBe(400)
    expect(varios.body.code).toBe('CREDIT_UNLIMITED_ONE_AT_A_TIME')
    expect((await redimir(id, { quantity: 1 })).status).toBe(200)
    expect(await quedan(id)).toBe(99_998)
    expect(await movimientos(id)).toBe(1)
  })
})

/**
 * hz:16b4e757:D3 (Codex r5 y r6): el panel y el POS mandan cuántos enseñaba su pantalla. Otra pestaña, otra computadora u otra caja pudieron
 * mover el saldo sin que ésta se enterara: con el número viejo no se mueve nada, y se contesta cuántos quedan. La llave se mira ANTES: repetir
 * no es tocar otra vez.
 */
describe('Lo que enseñaba la pantalla (`expectedRemaining`)', () => {
  const enCaja = (id: string, visto: number, llave = randomUUID()) => mandar(enElPos(id), { expectedRemaining: visto }, { llave })
  const redimir = (id: string, visto: number, llave = randomUUID()) =>
    mandar(enElPanel(id, 'redeem'), { quantity: 1, expectedRemaining: visto }, { llave })
  const ajustar = (id: string, visto: number, quantity: number, llave = randomUUID()) =>
    mandar(enElPanel(id, 'adjust'), { quantity, reason: 'Corrección', expectedRemaining: visto }, { llave })

  it.each([
    ['«Canjear» del POS', enCaja, 4, 'ahora quedan 4'],
    ['«Redimir»', redimir, 4, 'ahora quedan 4'],
    ['«Ajustar» sumando', (id: string, visto: number, llave?: string) => ajustar(id, visto, 2, llave), 7, 'ahora quedan 7'],
    ['«Ajustar» restando', (id: string, visto: number, llave?: string) => ajustar(id, visto, -4, llave), 1, 'ahora queda 1'],
  ])(
    '%s desde una pantalla con el número viejo no mueve nada; repetir con su llave sí contesta lo hecho',
    async (_n, tocar, deja, dice) => {
      const id = await saldoNuevo(5)
      const llave = randomUUID()
      const primera = await tocar(id, 5, llave)
      expect(primera.status).toBe(200)

      const pantallaVieja = await tocar(id, 5)
      expect(pantallaVieja.status).toBe(409)
      expect(pantallaVieja.body.code).toBe('CREDIT_BALANCE_CHANGED')
      expect(pantallaVieja.body.message).toBe(
        `Este saldo cambió mientras lo veías: ${dice}. No se movió nada; revísalo antes de volver a intentarlo.`,
      )
      // Suelto también: la ventana lo enseña y lo manda en el siguiente toque, aunque la lista ya no traiga esa compra (Codex r6 #3).
      expect(pantallaVieja.body.details).toEqual({ remaining: deja })
      const repetida = await tocar(id, 5, llave)
      expect(repetida.status).toBe(200)
      expect(repetida.body).toEqual(primera.body)
      expect(await quedan(id)).toBe(deja)
      expect(await movimientos(id)).toBe(1)
    },
  )

  // El «no alcanza» se contesta antes de comparar lo que se vio (la compra pudo quedar agotada): su ventana también se pone al día.
  it.each([
    [2, 3, 'Sólo quedan 2 créditos: no alcanzan para canjear 3'],
    [0, 1, 'No hay creditos disponibles para canjear'],
  ])('ya no alcanza (quedan %i y pide %i): el «no» también trae cuántos quedan', async (hay, pide, texto) => {
    const id = await saldoNuevo(5)
    expect((await mandar(enElPanel(id, 'redeem'), { quantity: 5 - hay })).status).toBe(200)
    const r = await mandar(enElPanel(id, 'redeem'), { quantity: pide, expectedRemaining: 5 }, { llave: randomUUID() })
    expect(r.status).toBe(400)
    expect(r.body).toMatchObject({ message: texto, details: { remaining: hay } })
    expect(await quedan(id)).toBe(hay)
  })

  it('con el número de hoy el siguiente sí pasa, también desde 0', async () => {
    const id = await saldoNuevo(2)
    expect((await redimir(id, 2)).status).toBe(200)
    expect((await redimir(id, 1)).status).toBe(200)
    expect((await ajustar(id, 0, 3)).status).toBe(200)
    expect(await quedan(id)).toBe(3)
    expect(await movimientos(id)).toBe(3)
  })

  it('el saldo cambia mientras éste espera su turno: se relee ya con el candado', async () => {
    const id = await saldoNuevo(5)
    let canje: ReturnType<typeof redimir> | undefined
    await prisma.$transaction(
      async tx => {
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
        await tx.creditItemBalance.update({ where: { id }, data: { remainingQuantity: 4 } })
        canje = redimir(id, 5)
        void Promise.resolve(canje).catch(() => undefined)
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"CreditItemBalance"/ })).not.toBeNull()
      },
      { timeout: 20_000 },
    )
    expect((await canje!).status).toBe(409)
    expect(await quedan(id)).toBe(4)
    expect(await movimientos(id)).toBe(0)
  })

  it('la repetición sola llega con el primero todavía en camino (misma llave): todos contestan lo mismo y se mueve una vez', async () => {
    const id = await saldoNuevo(5)
    const llave = randomUUID()
    const respuestas = await Promise.all(Array.from({ length: 5 }, () => redimir(id, 5, llave)))
    expect(respuestas.map(r => r.status)).toEqual([200, 200, 200, 200, 200])
    for (const r of respuestas) expect(r.body).toEqual(respuestas[0].body)
    expect(await quedan(id)).toBe(4)
    expect(await movimientos(id)).toBe(1)
  })

  it('«Redimir» y «Ajustar» a la vez sobre el mismo número: entra uno solo', async () => {
    const id = await saldoNuevo(5)
    const respuestas = await Promise.all([redimir(id, 5), ajustar(id, 5, -1)])
    expect(respuestas.map(r => r.status).sort()).toEqual([200, 409])
    expect(await quedan(id)).toBe(4)
    expect(await movimientos(id)).toBe(1)
  })

  it('en un Ilimitado tampoco se repite: dice cuántos usos lleva y nunca enseña su 99,999', async () => {
    const id = await saldoNuevo(99_999)
    await prisma.creditItemBalance.update({ where: { id }, data: { unlimited: true, originalQuantity: 99_999 } })
    for (const [visto, usos] of [
      [99_999, '1 uso'],
      [99_998, '2 usos'],
    ] as const) {
      expect((await redimir(id, visto)).status).toBe(200)
      const pantallaVieja = await enCaja(id, visto)
      expect(pantallaVieja.status).toBe(409)
      expect(pantallaVieja.body.message).toBe(
        `Este paquete cambió mientras lo veías: ahora lleva ${usos}. No se movió nada; revísalo antes de volver a intentarlo.`,
      )
    }
    expect(await movimientos(id)).toBe(2)
  })

  it.each([1.5, '5', null])('un número que no sirve (%p) se rechaza sin mover nada', async expectedRemaining => {
    const id = await saldoNuevo(5)
    expect((await mandar(enElPos(id), { expectedRemaining })).status).toBe(400)
    expect((await mandar(enElPanel(id, 'redeem'), { quantity: 1, expectedRemaining })).status).toBe(400)
    expect((await mandar(enElPanel(id, 'adjust'), { quantity: 1, reason: 'x', expectedRemaining })).status).toBe(400)
    expect(await movimientos(id)).toBe(0)
  })
})

/** hz:16b4e757:D3 (Codex r6 #5): el asistente repite una confirmación cuya respuesta se perdió. Contestaba «No se movió nada», y sí se había hecho. */
describe('El asistente (`redeem_credit`, con el catálogo real)', () => {
  let conector: McpServer
  let asistente: Client
  const llamar = async (nombre: string, args: object) => {
    const r = await asistente.callTool({ name: 'redeem_credit', arguments: { venueId, search: nombre, ...args } })
    return JSON.parse((r.content as Array<{ text: string }>)[0].text)
  }
  const confirmar = (nombre: string, previa: { confirmationArguments: object; confirmationToken: string }) =>
    llamar(nombre, { ...previa.confirmationArguments, confirm: true, confirmationToken: previa.confirmationToken })
  const clienta = async (firstName: string) => (await prisma.customer.create({ data: { venueId, firstName } })).id

  beforeAll(async () => {
    const scope = {
      staffId: gerenteId,
      activeOrg: orgId,
      scopes: ['mcp:read', 'mcp:write'],
      allowedVenueIds: [venueId],
      perVenueAccess: new Map([[venueId, { corePermissions: ['creditPacks:read', 'creditPacks:redeem'] }]]),
    } as unknown as McpScope
    conector = new McpServer({ name: 'creditos', version: '1' })
    configureToolCatalog(conector, scope)
    registerCreditPackTools(conector, scope)
    asistente = new Client({ name: 'repite', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([conector.connect(a), asistente.connect(b)])
  })
  afterAll(async () => {
    await asistente?.close()
    await conector?.close()
  })

  it('repetir la MISMA confirmación contesta el canje que ya se hizo, aunque haya sido el último crédito', async () => {
    const id = await saldoNuevo(1, await clienta('Lucía'))
    const previa = await llamar('Lucía', {})
    const primera = await confirmar('Lucía', previa)
    expect(primera).toMatchObject({
      ok: true,
      redeemed: { customer: 'Lucía', product: 'Yoga', pack: '10 clases', quantity: 1, remaining: 0 },
    })
    const repetida = await confirmar('Lucía', previa)
    expect(repetida).toEqual({
      ok: true,
      alreadyRedeemed: true,
      redeemed: primera.redeemed,
      message: 'Este canje ya estaba hecho: no se descontó otra vez.',
    })
    expect(await quedan(id)).toBe(0)
    expect(await movimientos(id)).toBe(1)
  })

  it('cinco a la vez de la misma: un movimiento, y las cinco dicen que sí con el mismo', async () => {
    const id = await saldoNuevo(5, await clienta('Marta'))
    const previa = await llamar('Marta', { quantity: 2 })
    const respuestas = await Promise.all(Array.from({ length: 5 }, () => confirmar('Marta', previa)))
    expect(respuestas.map(r => r.ok)).toEqual([true, true, true, true, true])
    expect(new Set(respuestas.map(r => r.redeemed.transactionId)).size).toBe(1)
    expect(await quedan(id)).toBe(3)
    expect(await movimientos(id)).toBe(1)
  })

  it('otra vista previa es otro canje: con la de antes de que cambiara el saldo no se mueve nada; con una nueva, sí', async () => {
    const id = await saldoNuevo(5, await clienta('Nadia'))
    const [una, otra] = [await llamar('Nadia', {}), await llamar('Nadia', {})]
    expect((await confirmar('Nadia', una)).ok).toBe(true)
    expect(await confirmar('Nadia', otra)).toEqual({
      ok: false,
      error: 'Este saldo cambió mientras lo veías: ahora quedan 4. No se movió nada; revísalo antes de volver a intentarlo.',
    })
    expect(await movimientos(id)).toBe(1)
    expect((await confirmar('Nadia', await llamar('Nadia', {}))).ok).toBe(true)
    expect(await quedan(id)).toBe(3)
  })
})
