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
import { redeemItemManually, refundPurchase } from '@/services/dashboard/creditPack.dashboard.service'
import { refundCreditsForReservation } from '@/services/dashboard/creditPack.public.service'
import { sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { venueStartOfDay } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { enFila } from './enFila'

const RUN = `${Date.now()}-${process.pid}`
let server: Server
let orgId: string
let venueId: string
let cocinaId: string
let gerenteId: string
let gerenteSv: string
let clientaId: string
let categoriaId: string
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
  categoriaId = (await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-canje-${RUN}` } })).id
  yogaId = (
    await prisma.product.create({
      data: { venueId, sku: `CJ-yoga-${RUN}`, name: 'Yoga', type: 'CLASS', categoryId: categoriaId, price: new Prisma.Decimal(200) },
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
  await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
  await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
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
async function pin(permission = 'creditPacks:redeem') {
  const token = randomUUID()
  await prisma.permissionOverride.create({
    data: { venueId, token, permission, authorizedById: gerenteSv, expiresAt: new Date(Date.now() + 60_000) },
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

/** Esa hora de HOY en la zona de la sucursal. */
const hoyA = (hora: number, zona = 'America/Mexico_City') => new Date(venueStartOfDay(zona).getTime() + hora * 3_600_000)
/** Una reserva y, aparte, su canje por el camino real: para dejarlo a medias o pagarla con otro saldo. */
const apartar = async (
  saldo: string,
  { startsAt = hoyA(10), lugares = 1, classSessionId }: { startsAt?: Date; lugares?: number; classSessionId?: string } = {},
) => {
  const { customerId } = (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: saldo }, select: { creditPackPurchase: true } }))
    .creditPackPurchase
  const endsAt = new Date(startsAt.getTime() + 3_600_000)
  const confirmationCode = `D4${randomUUID().slice(0, 12)}`
  const reserva = await prisma.reservation.create({
    data: {
      venueId,
      customerId,
      confirmationCode,
      startsAt,
      endsAt,
      blockedEndsAt: endsAt,
      duration: 60,
      status: 'CONFIRMED',
      partySize: lugares,
      classSessionId,
    },
  })
  const descontar = (tx: Prisma.TransactionClient, conEl: string | string[] = saldo) =>
    redeemCreditsForReservation(tx, {
      venueId,
      reservationId: reserva.id,
      confirmationCode,
      balanceIds: [conEl].flat(),
      creditsPerBalance: lugares,
      customerId,
    })
  return { id: reserva.id, startsAt, descontar }
}
/** Reservada y descontada hace 3 días (fuera de las 12 h de lo hecho a mano). */
const reservar = async (...args: Parameters<typeof apartar>) => {
  const reserva = await apartar(...args)
  await prisma.$transaction(tx => reserva.descontar(tx))
  const fila = await prisma.creditTransaction.findFirstOrThrow({ where: { reservationId: reserva.id } })
  await prisma.creditTransaction.update({ where: { id: fila.id }, data: { createdAt: new Date(Date.now() - 3 * 86_400_000) } })
  return { ...reserva, movimiento: fila.id }
}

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
  ['«Canjear» del POS', (id: string) => enElPos(id), {}, -1, 'creditPacks:redeem'],
  ['«Redimir» del panel', (id: string) => enElPanel(id, 'redeem'), { quantity: 1 }, -1, 'creditPacks:redeem'],
  ['«Ajustar» del panel, sumando', (id: string) => enElPanel(id, 'adjust'), { quantity: 2, reason: 'Cortesía' }, 2, 'creditPacks:update'],
  [
    '«Ajustar» del panel, restando',
    (id: string) => enElPanel(id, 'adjust'),
    { quantity: -1, reason: 'Corrección' },
    -1,
    'creditPacks:update',
  ],
])('%s con llave', (_nombre, ruta, cuerpo, cambio, permiso) => {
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

  // Codex código r9 #2 y #3: el permiso se miraba antes que la llave, así que el 403 al repetir no decía si el primero había quedado, y la ventana
  // lo tomaba como un «no». Como en «Crear cliente», lo que uno ya hizo se contesta sin pedir otro PIN.
  it('con el PIN gastado, o si ya le quitaron el permiso, repetir lo SUYO contesta lo que ya se hizo; lo demás sí pide permiso', async () => {
    const [id, otro] = [await saldoNuevo(5), await saldoNuevo(5)]
    const llave = randomUUID()
    const quien = 'KITCHEN' as const
    const primera = await mandar(ruta(id), cuerpo, { llave, quien, token: await pin(permiso) })
    expect(primera.status).toBe(200)
    const repetida = await mandar(ruta(id), cuerpo, { llave, quien })
    expect({ status: repetida.status, body: repetida.body }).toEqual({ status: 200, body: primera.body })

    expect((await mandar(ruta(id), cuerpo, { llave: randomUUID(), quien })).status).toBe(403)
    expect((await mandar(ruta(otro), cuerpo, { llave, quien })).status).toBe(403)
    expect((await mandar(ruta(id), { ...cuerpo, quantity: 3 }, { llave, quien })).status).toBe(403)
    const [accion, otroCuerpo] = ruta(id).endsWith('adjust')
      ? (['redeem', { quantity: -cambio }] as const)
      : (['adjust', { quantity: cambio, reason: 'X' }] as const)
    expect((await mandar(enElPanel(id, accion), otroCuerpo, { llave, quien })).status).toBe(403)
    expect([await quedan(id), await movimientos(id), await quedan(otro)]).toEqual([5 + cambio, 1, 5])
  })

  it('la llave de OTRA persona no enseña nada a quien no tiene el permiso', async () => {
    const id = await saldoNuevo(5)
    const llave = randomUUID()
    expect((await mandar(ruta(id), cuerpo, { llave })).status).toBe(200)
    const ajena = await mandar(ruta(id), cuerpo, { llave, quien: 'KITCHEN' })
    expect(ajena.status).toBe(403)
    expect(JSON.stringify(ajena.body)).not.toContain(id)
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
    expect(tarde.body.message).toBe('No hay créditos disponibles para canjear')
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
 * hz:16b4e757:D3 · «¿Es otro?» (la misma regla que compras y producción; founder, 7 y 8-dic). Quien repite desde OTRO lado no trae la llave:
 * otra pestaña, otra computadora, otra persona, la app que se cerró. Si a esa clienta ya se le movió ese servicio a mano hace menos de 12 h, no
 * se mueve nada y se contesta quién y a qué hora. `lastSeenTransactionId` = el último que la ventana ya enseñó (`null`: ninguno).
 */
describe('«¿Es otro?»', () => {
  type Tocar = (id: string, visto?: string | null, llave?: string) => ReturnType<typeof mandar>
  const cuerpo = (extra: object, visto?: string | null) => (visto === undefined ? extra : { ...extra, lastSeenTransactionId: visto })
  const canjear: Tocar = (id, visto, llave = randomUUID()) => mandar(enElPos(id), cuerpo({}, visto), { llave })
  const redimir: Tocar = (id, visto, llave = randomUUID()) => mandar(enElPanel(id, 'redeem'), cuerpo({ quantity: 1 }, visto), { llave })
  const ajustar =
    (quantity: number): Tocar =>
    (id, visto, llave = randomUUID()) =>
      mandar(enElPanel(id, 'adjust'), cuerpo({ quantity, reason: 'Corrección' }, visto), { llave })
  const otraClienta = async () => (await prisma.customer.create({ data: { venueId, firstName: 'Lola' } })).id
  /** La hora de pared de la sucursal (UTC−6 todo el año), a mano. */
  const horaLocal = (iso: string) => {
    const d = new Date(new Date(iso).getTime() - 6 * 3_600_000)
    const h = d.getUTCHours()
    return new RegExp(`^${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, '0')}\\s${h < 12 ? 'a' : 'p'}\\.\\s?m\\.$`)
  }
  const moverHora = (id: string, haceMs: number) =>
    prisma.creditTransaction.update({ where: { id }, data: { createdAt: new Date(Date.now() - haceMs) } })

  it.each<[string, Tocar, string, number]>([
    ['«Canjear» del POS', canjear, 'descontó 1', 4],
    ['«Redimir»', redimir, 'descontó 1', 4],
    ['«Ajustar» restando', ajustar(-3), 'descontó 3', 2],
    ['«Ajustar» sumando', ajustar(2), 'agregó 2', 7],
  ])(
    '%s otra vez desde otro lado: no mueve nada y dice quién y a qué hora; con su llave contesta lo hecho',
    async (_n, tocar, hizo, deja) => {
      const id = await saldoNuevo(5, await otraClienta())
      const llave = randomUUID()
      const primera = await tocar(id, null, llave)
      expect(primera.status).toBe(200)

      const otroLado = await tocar(id, null)
      expect(otroLado.status).toBe(409)
      expect(otroLado.body.code).toBe('CREDIT_LOOKS_REPEATED')
      const [fila] = await prisma.creditTransaction.findMany({ where: { creditItemBalanceId: id } })
      expect(otroLado.body.details).toEqual({
        lastTransactionId: fila.id,
        quantity: fila.quantity,
        createdAt: fila.createdAt.toISOString(),
        createdByName: 'MANAGER D3',
        remaining: deja,
        otherPack: false,
      })
      const [, hora] = otroLado.body.message.match(new RegExp(`^MANAGER D3 ya ${hizo} de Yoga a las (.+) Quedan ${deja}\\.$`)) ?? []
      expect(hora).toMatch(horaLocal(fila.createdAt.toISOString()))

      const repetida = await tocar(id, null, llave)
      expect(repetida.status).toBe(200)
      expect(repetida.body).toEqual(primera.body)
      expect(await quedan(id)).toBe(deja)
      expect(await movimientos(id)).toBe(1)
    },
  )

  it('«Sí, es otro» vale para el que se enseñó: si entretanto hubo uno más, vuelve a preguntar', async () => {
    const id = await saldoNuevo(5, await otraClienta())
    await canjear(id, null)
    const [enUna, enOtra] = [await redimir(id, null), await canjear(id, null)]
    const visto = enUna.body.details.lastTransactionId
    expect(enOtra.body.details.lastTransactionId).toBe(visto)

    const llave = randomUUID()
    expect((await redimir(id, visto, llave)).status).toBe(200) // la hija
    const tambien = await canjear(id, visto) // la otra caja contesta «Sí» sobre la misma pregunta, por la misma hija
    expect(tambien.status).toBe(409)
    expect(tambien.body.details).toMatchObject({ remaining: 3 })
    expect(tambien.body.details.lastTransactionId).not.toBe(visto)
    expect((await redimir(id, visto, llave)).status).toBe(200) // y repetir ese «Sí» tras perder la respuesta no hace otro
    expect(await movimientos(id)).toBe(2)
  })

  // Codex D4 r1 #4: decía sólo la última, y a quien repite la primera le parecía otra.
  it('con varias a mano dice la última y cuántas más hubo antes, al descontar y al sumar', async () => {
    const id = await saldoNuevo(9, await otraClienta())
    const otraMas = async (tocar: Tocar) => {
      const { body } = await tocar(id, null)
      expect((await tocar(id, body.details.lastTransactionId)).status).toBe(200)
      return body
    }
    expect((await canjear(id, null)).status).toBe(200)
    expect((await otraMas(canjear)).details).not.toHaveProperty('earlierQuantity')
    const tercera = await otraMas(ajustar(-3))
    expect(tercera.message).toMatch(
      /^MANAGER D3 ya descontó 1 de Yoga a las \S+\s[ap]\.\s?m\. Antes ya se había descontado 1 más\. Quedan 7\.$/,
    )
    expect(tercera.details).toMatchObject({ quantity: -1, earlierQuantity: -1 })
    expect((await otraMas(redimir)).message).toMatch(/ ya descontó 3 de Yoga .+ Antes ya se habían descontado 2 más\. Quedan 4\.$/)
    await reservar(id)
    expect((await redimir(id, null)).body.message).toMatch(
      / ya descontó 1 de Yoga .+ Antes ya se habían descontado 5 más\. Su reserva de Yoga .+ ya descontó 1\. Quedan 2\.$/,
    )

    expect((await ajustar(2)(id, null)).status).toBe(200)
    await otraMas(ajustar(1))
    expect((await ajustar(1)(id, null)).body.message).toMatch(/ ya agregó 1 de Yoga .+ Antes ya se habían agregado 2 más\. Quedan 5\.$/)
  })

  it('«Redimir» y «Ajustar −1» son lo mismo para la clienta; regresar uno después de canjear, no', async () => {
    const id = await saldoNuevo(5, await otraClienta())
    expect((await redimir(id, null)).status).toBe(200)
    expect((await ajustar(-1)(id, null)).status).toBe(409)
    expect((await ajustar(1)(id, null)).status).toBe(200)
    expect((await ajustar(1)(id, null)).status).toBe(409)
    expect(await quedan(id)).toBe(5)
  })

  it('cuenta en cualquiera de sus paquetes, pero no a otra clienta ni otro servicio', async () => {
    const [suya, ajena] = [await otraClienta(), await otraClienta()]
    const [uno, dos] = [await saldoNuevo(5, suya), await saldoNuevo(3, suya)]
    expect((await redimir(uno, null)).status).toBe(200)
    const enElOtro = await redimir(dos, null)
    expect(enElOtro.status).toBe(409)
    // Codex código r8 #5: «Quedan 3» son los de éste, y el que bajó fue el otro: no explicaba nada.
    expect(enElOtro.body.message).toMatch(/^MANAGER D3 ya descontó 1 de Yoga a las .+ Fue en otro de sus paquetes\.$/)
    expect(enElOtro.body.details).toMatchObject({ remaining: null, otherPack: true })
    expect((await redimir(await saldoNuevo(5, ajena), null)).status).toBe(200)
    const { id: jugoId } = await prisma.product.create({
      data: {
        venueId,
        sku: `CJ-jugo-${RUN}`,
        name: 'Jugo',
        categoryId: (await prisma.product.findUniqueOrThrow({ where: { id: yogaId } })).categoryId,
        price: 50,
      },
    })
    const jugos = await saldoNuevo(5, suya)
    await prisma.creditItemBalance.update({ where: { id: jugos }, data: { productId: jugoId } })
    expect((await redimir(jugos, null)).status).toBe(200)
  })

  it('hace menos de 12 horas pregunta; después ya es otra visita', async () => {
    const id = await saldoNuevo(5, await otraClienta())
    const { id: primera } = (await redimir(id, null)).body
    await moverHora(primera, 12 * 3_600_000 - 60_000)
    expect((await redimir(id, null)).status).toBe(409)
    await moverHora(primera, 12 * 3_600_000 + 60_000)
    expect((await redimir(id, null)).status).toBe(200)
  })

  it('las apps que no saben preguntar (iOS y las viejas) siguen como siempre', async () => {
    const id = await saldoNuevo(5, await otraClienta())
    for (const tocar of [canjear, redimir, ajustar(-1)]) expect((await tocar(id)).status).toBe(200)
    expect(await quedan(id)).toBe(2)
    // Y lo que ellas mueven sí cuenta para quien pregunta.
    expect((await canjear(id, null)).status).toBe(409)
  })

  /** hz:b32ef103:D4: el crédito se descuenta al RESERVAR; quien canjea desde la ficha de la clienta no lo ve. */
  describe('la reserva de HOY que ya descontó', () => {
    const pasarA = (id: string, status: 'CANCELLED' | 'NO_SHOW' | 'CHECKED_IN' | 'COMPLETED') =>
      prisma.reservation.update({ where: { id }, data: { status } })
    const devolver = ({ id, startsAt }: { id: string; startsAt: Date }, porciento: number) =>
      refundCreditsForReservation({
        venueId,
        reservationId: id,
        startsAt,
        policy: { creditRefundMode: 'TIME_BASED', creditFreeRefundHoursBefore: 10_000, creditLateRefundPercent: porciento },
      })

    it.each<[string, Tocar, number]>([
      ['«Canjear» del POS', canjear, 3],
      ['«Redimir»', redimir, 3],
      ['«Ajustar» restando', ajustar(-1), 3],
    ])('%s: no mueve nada y dice la hora de la clase, cuántos y cuántos quedan; «Sí» descuenta una vez', async (_n, tocar, deja) => {
      const id = await saldoNuevo(5, await otraClienta())
      const { startsAt, movimiento } = await reservar(id)
      const pregunta = await tocar(id, null)
      expect(pregunta.status).toBe(409)
      expect(pregunta.body.code).toBe('CREDIT_LOOKS_REPEATED')
      expect(pregunta.body.message).toMatch(/^Su reserva de Yoga de hoy a las 10:00\sa\.\s?m\. ya descontó 1\. Quedan 4\.$/)
      expect(pregunta.body.details).toMatchObject({
        lastTransactionId: movimiento,
        quantity: -1,
        createdByName: null,
        remaining: 4,
        otherPack: false,
        reservations: { count: 1, quantity: -1, startsAt: startsAt.toISOString(), only: true },
      })
      expect(await quedan(id)).toBe(4)
      expect((await tocar(id, movimiento)).status).toBe(200)
      expect(await quedan(id)).toBe(deja)
    })

    it('sumar créditos no pregunta por ella, y las apps que no saben preguntar siguen igual', async () => {
      const id = await saldoNuevo(5, await otraClienta())
      await reservar(id)
      expect((await ajustar(1)(id, null)).status).toBe(200)
      for (const tocar of [canjear, redimir, ajustar(-1)]) expect((await tocar(id)).status).toBe(200)
    })

    it('hoy es el día del negocio, de medianoche a medianoche, por la hora de la clase', async () => {
      // +14 h: ni la zona de esta máquina ni UTC tienen el mismo día.
      const zona = 'Pacific/Kiritimati'
      await prisma.venue.update({ where: { id: venueId }, data: { timezone: zona } })
      try {
        for (const [hora, status] of [
          [-0.1, 200],
          [0, 409],
          [23.9, 409],
          [24, 200],
        ]) {
          const id = await saldoNuevo(5, await otraClienta())
          await reservar(id, { startsAt: hoyA(hora, zona) })
          const r = await redimir(id, null)
          expect([hora, r.status]).toEqual([hora, status])
          if (hora === 0) expect(r.body.message).toMatch(/de hoy a las 12:00\sa\.\s?m\. ya/)
        }
      } finally {
        await prisma.venue.update({ where: { id: venueId }, data: { timezone: 'America/Mexico_City' } })
      }
    })

    // Codex D4 r2 #1: mover la clase no mueve la hora de sus «No llegó», y corregirlos con «Sí llegó» tampoco.
    it('cuenta la hora de la clase, no la que guardó la reserva', async () => {
      for (const [guardada, deLaClase, status] of [
        [-14, 10, 409], // era de ayer y el estudio la pasó a hoy
        [10, 34, 200],
      ]) {
        const id = await saldoNuevo(5, await otraClienta())
        const clase = await prisma.classSession.create({
          data: { venueId, productId: yogaId, startsAt: hoyA(deLaClase), endsAt: hoyA(deLaClase + 1), duration: 60, capacity: 10 },
        })
        await reservar(id, { startsAt: hoyA(guardada), classSessionId: clase.id })
        const r = await redimir(id, null)
        expect([guardada, r.status]).toEqual([guardada, status])
        if (status === 200) continue
        expect(r.body.message).toMatch(/^Su reserva de Yoga de hoy a las 10:00\sa\.\s?m\. ya descontó 1\. Quedan 4\.$/)
        expect(r.body.details.reservations.startsAt).toBe(clase.startsAt.toISOString())
      }
    })

    // Codex D4 r2 #3: iban en una sola lista con tope, y lo hecho a mano la sacaba.
    it('por más que haya a mano, la reserva no se calla', async () => {
      const customerId = await otraClienta()
      const id = await saldoNuevo(5, customerId)
      await reservar(id)
      const { creditPackPurchaseId } = await prisma.creditItemBalance.findUniqueOrThrow({ where: { id } })
      const uno = { venueId, customerId, creditPackPurchaseId, creditItemBalanceId: id, type: 'REDEEM' as const, quantity: -1 }
      await prisma.creditTransaction.createMany({ data: Array.from({ length: 200 }, () => uno) })
      expect((await redimir(id, null)).body.message).toMatch(
        / Su reserva de Yoga de hoy a las 10:00\sa\.\s?m\. ya descontó 1\. Quedan 4\.$/,
      )
    })

    it('cancelada no cuenta aunque su crédito se haya perdido; llegó, completada y «No llegó» cobrada, sí', async () => {
      for (const [status, contesta] of [
        ['CANCELLED', 200],
        ['CHECKED_IN', 409],
        ['COMPLETED', 409],
        ['NO_SHOW', 409],
      ] as const) {
        const id = await saldoNuevo(5, await otraClienta())
        await pasarA((await reservar(id)).id, status)
        expect([status, (await redimir(id, null)).status]).toEqual([status, contesta])
      }
    })

    it('«No llegó» con su crédito devuelto no cuenta; si se quitó un lugar, dice los que siguen descontados', async () => {
      const devuelta = await saldoNuevo(5, await otraClienta())
      const reserva = await reservar(devuelta)
      await pasarA(reserva.id, 'NO_SHOW')
      await devolver(reserva, 100)
      expect(await quedan(devuelta)).toBe(5)
      expect((await redimir(devuelta, null)).status).toBe(200)

      const deTres = await saldoNuevo(5, await otraClienta())
      await devolver(await reservar(deTres, { lugares: 3 }), 34) // regresa 1 de 3
      const r = await redimir(deTres, null)
      expect(r.body.message).toMatch(/ya descontó 2\. Quedan 3\.$/)
      expect(r.body.details.quantity).toBe(-2)
    })

    it('de otro de sus paquetes o en un Ilimitado no enseña cuántos quedan; de otra clienta u otro servicio no cuenta', async () => {
      const customerId = await otraClienta()
      const [uno, dos] = [await saldoNuevo(5, customerId), await saldoNuevo(3, customerId)]
      await reservar(uno)
      const enElOtro = await redimir(dos, null)
      expect(enElOtro.body.message).toMatch(/ ya descontó 1\. Fue en otro de sus paquetes\.$/)
      expect(enElOtro.body.details).toMatchObject({ remaining: null, otherPack: true })
      // Si además algo salió de éste, sí dice cuántos le quedan.
      expect((await redimir(dos, enElOtro.body.details.lastTransactionId)).status).toBe(200)
      const enLosDos = await redimir(dos, null)
      expect(enLosDos.body.message).toMatch(/ ya descontó 1 de Yoga .+ Su reserva de Yoga .+ ya descontó 1\. Quedan 2\.$/)
      expect(enLosDos.body.details).toMatchObject({ remaining: 2, otherPack: false })
      expect((await redimir(await saldoNuevo(5, await otraClienta()), null)).status).toBe(200)
      const barre = await prisma.product.create({
        data: { venueId, sku: `CJ-barre-${RUN}`, name: 'Barre', type: 'CLASS', categoryId: categoriaId, price: 200 },
      })
      const deBarre = await saldoNuevo(5, customerId)
      await prisma.creditItemBalance.update({ where: { id: deBarre }, data: { productId: barre.id } })
      expect((await redimir(deBarre, null)).status).toBe(200)

      const pase = await saldoNuevo(99_999, await otraClienta())
      await prisma.creditItemBalance.update({ where: { id: pase }, data: { unlimited: true, originalQuantity: 99_999 } })
      await reservar(pase)
      const enElPase = await canjear(pase, null)
      expect(enElPase.body.message).toMatch(/ ya descontó 1\.$/)
      expect(enElPase.body.details.remaining).toBeNull()
    })

    it('con dos clases reservadas hoy las dice juntas: nombrar una haría pensar que la otra no se descontó', async () => {
      const id = await saldoNuevo(5, await otraClienta())
      await reservar(id, { startsAt: hoyA(10) })
      await reservar(id, { startsAt: hoyA(18), lugares: 2 })
      const pregunta = await canjear(id, null)
      expect(pregunta.body.message).toBe('Sus 2 reservas de Yoga de hoy ya descontaron 3. Quedan 2.')
      expect(pregunta.body.details).toMatchObject({ quantity: -3, reservations: { count: 2, quantity: -3, only: true } })
      expect((await canjear(id, pregunta.body.details.lastTransactionId)).status).toBe(200)
    })

    it('una reserva pagada con cada paquete: no dice que fue en otro, y sí cuántos le quedan a éste', async () => {
      for (const primero of [0, 1]) {
        const customerId = await otraClienta()
        const suyos = [await saldoNuevo(5, customerId), await saldoNuevo(5, customerId)]
        await reservar(suyos[primero], { startsAt: hoyA(7) })
        await reservar(suyos[1 - primero], { startsAt: hoyA(18) })
        const r = await redimir(suyos[0], null)
        expect(r.body.message).toBe('Sus 2 reservas de Yoga de hoy ya descontaron 2. Quedan 4.')
        expect(r.body.details).toMatchObject({ remaining: 4, otherPack: false })
        expect((await redimir(await saldoNuevo(2, customerId), null)).body.message).toBe(
          'Sus 2 reservas de Yoga de hoy ya descontaron 2. Fue en otro de sus paquetes.',
        )
      }
      // Se devolvió y se pagó con el otro: cuenta donde se quedó descontada.
      const customerId = await otraClienta()
      const [antes, ahora] = [await saldoNuevo(5, customerId), await saldoNuevo(5, customerId)]
      const cambiada = await reservar(antes)
      await devolver(cambiada, 100)
      await prisma.$transaction(tx => cambiada.descontar(tx, ahora))
      expect((await redimir(antes, null)).body.message).toMatch(/ ya descontó 1\. Fue en otro de sus paquetes\.$/)
      expect((await redimir(ahora, null)).body.message).toMatch(/ ya descontó 1\. Quedan 4\.$/)
    })

    // Codex D4 r1 #1: sin esperarla, las dos descontaban y nadie preguntaba.
    it.each(['el mismo paquete', 'otro de sus paquetes'])(
      'la reserva que está descontando en ese instante de %s también cuenta: la espera y pregunta',
      async cual => {
        const customerId = await otraClienta()
        const suyo = await saldoNuevo(5, customerId)
        const { descontar } = await apartar(cual === 'el mismo paquete' ? suyo : await saldoNuevo(5, customerId))
        const [r] = await enFila(descontar, [async () => await redimir(suyo, null)])
        expect(r.status).toBe(409)
        expect(r.body.details.reservations).toMatchObject({ count: 1, quantity: -1 })
      },
    )

    it('el nombre es el de la clase reservada', async () => {
      const id = await saldoNuevo(5, await otraClienta())
      const { id: productId } = await prisma.product.create({
        data: { venueId, sku: `CJ-nidra-${RUN}`, name: 'Yoga nidra', type: 'CLASS', categoryId: categoriaId, price: 200 },
      })
      const clase = await prisma.classSession.create({
        data: { venueId, productId, startsAt: hoyA(10), endsAt: hoyA(11), duration: 60, capacity: 10 },
      })
      await reservar(id, { classSessionId: clase.id })
      expect((await redimir(id, null)).body.message).toMatch(/^Su reserva de Yoga nidra de hoy /)
    })

    describe('«Sí» vale para lo que enseñó la pregunta, y sólo para eso', () => {
      it.each([
        ['el canje a mano es lo último', 60_000],
        ['la reserva es lo último', 11 * 3_600_000],
      ])('con las dos cosas (%s) dice las dos y pregunta una vez', async (_n, hace) => {
        const id = await saldoNuevo(5, await otraClienta())
        const { id: aMano } = (await redimir(id, null)).body
        const reserva = await reservar(id, { lugares: 2 })
        await moverHora(aMano, hace)
        await moverHora(reserva.movimiento, 3_600_000)
        const pregunta = await redimir(id, null)
        expect(pregunta.body.message).toMatch(
          /^MANAGER D3 ya descontó 1 de Yoga a las \S+\s[ap]\.\s?m\. Su reserva de Yoga de hoy a las 10:00\sa\.\s?m\. ya descontó 2\. Quedan 2\.$/,
        )
        expect(pregunta.body.details).toMatchObject({
          quantity: -1,
          createdByName: 'MANAGER D3',
          reservations: { count: 1, quantity: -2, only: false },
        })
        for (const visto of [aMano, reserva.movimiento]) expect((await redimir(id, visto)).status).toBe(409) // enseñó las dos
        expect((await redimir(id, pregunta.body.details.lastTransactionId)).status).toBe(200)
      })

      // Codex D4 r1 #2: el «Sí» cubría todo lo anterior a una hora, aunque la pregunta no lo hubiera dicho.
      it('lo que empezó a contar después no lo enseñó, aunque sea más viejo: vuelve a preguntar', async () => {
        // Otra caja lo canjeó antes que la reserva, y quedó guardado después.
        const una = await saldoNuevo(5, await otraClienta())
        await moverHora((await reservar(una)).movimiento, 3_600_000)
        const visto = (await redimir(una, null)).body.details.lastTransactionId
        await moverHora((await redimir(una, visto)).body.id, 2 * 3_600_000)
        const r = await redimir(una, visto)
        expect(r.status).toBe(409)
        expect(r.body.message).toMatch(/^MANAGER D3 ya descontó 1 de Yoga a las /)

        // El estudio pasó a hoy la clase de mañana.
        const otra = await saldoNuevo(5, await otraClienta())
        const deManana = await reservar(otra, { startsAt: hoyA(34) })
        expect((await redimir(otra, null)).status).toBe(200)
        const { details } = (await redimir(otra, null)).body
        expect(details).not.toHaveProperty('reservations')
        await prisma.reservation.update({ where: { id: deManana.id }, data: { startsAt: hoyA(10) } })
        expect((await redimir(otra, details.lastTransactionId)).body.message).toMatch(/ Su reserva de Yoga de hoy a las 10:00/)
      })

      it('no se vuelve a preguntar si lo que enseñó deja de contar mientras la pregunta sigue abierta', async () => {
        // La reserva se cancela, y queda un canje a mano de antes.
        const una = await saldoNuevo(5, await otraClienta())
        const { id: aMano } = (await redimir(una, null)).body
        const reserva = await reservar(una)
        await moverHora(aMano, 11 * 3_600_000)
        await moverHora(reserva.movimiento, 3_600_000)
        const visto = (await redimir(una, null)).body.details.lastTransactionId
        await pasarA(reserva.id, 'CANCELLED')
        // …pero si entretanto reservó otra, por ésa sí.
        const nueva = await reservar(una, { startsAt: hoyA(18) })
        await moverHora(nueva.movimiento, 60_000)
        const porLaNueva = await redimir(una, visto)
        expect(porLaNueva.body.details).toMatchObject({ quantity: -1, reservations: { count: 1, quantity: -1, only: false } })
        await pasarA(nueva.id, 'CANCELLED')
        expect((await redimir(una, visto)).status).toBe(200)

        // El canje a mano cumple 12 h, y queda la reserva, descontada hace 3 días.
        const otra = await saldoNuevo(5, await otraClienta())
        const { id: deAyer } = (await redimir(otra, null)).body
        await reservar(otra)
        const { lastTransactionId } = (await redimir(otra, null)).body.details
        await moverHora(deAyer, 13 * 3_600_000)
        expect((await redimir(otra, lastTransactionId)).status).toBe(200)

        // Se quita un lugar: su devolución no es algo que se le haya descontado.
        const deTres = await saldoNuevo(5, await otraClienta())
        const conTres = await reservar(deTres, { lugares: 3 })
        const { details } = (await redimir(deTres, null)).body
        await devolver(conTres, 34)
        expect((await redimir(deTres, details.lastTransactionId)).status).toBe(200)
      })

      it('un id que no es de esa clienta no apaga la pregunta', async () => {
        const [suyo, ajeno] = [await saldoNuevo(5, await otraClienta()), await saldoNuevo(5, await otraClienta())]
        await reservar(suyo)
        const { id: deOtra } = (await redimir(ajeno, null)).body
        expect((await redimir(suyo, deOtra)).status).toBe(409)
        expect((await redimir(suyo, 'no-existe')).status).toBe(409)
      })
    })
  })

  it('venderle un paquete no es ajustar, y retirárselo no es canjear', async () => {
    const customerId = await otraClienta()
    const compra = await sellPackInPerson(venueId, packId, customerId, gerenteSv)
    const { id } = await prisma.creditItemBalance.findFirstOrThrow({ where: { creditPackPurchaseId: compra.id } })
    expect((await ajustar(2)(id, null)).status).toBe(200) // la venta puso 10
    const otro = await saldoNuevo(4, customerId)
    await refundPurchase(venueId, compra.id, gerenteSv, 'Se retiró')
    expect((await redimir(otro, null)).status).toBe(200) // el retiro quitó 12
  })

  it('con el último ya usado pregunta antes de decir que no hay', async () => {
    const id = await saldoNuevo(2, await otraClienta())
    expect((await canjear(id, null)).status).toBe(200)
    const quedaUno = await canjear(id, null)
    expect(quedaUno.body.message).toMatch(/ Queda 1\.$/)
    expect((await canjear(id, quedaUno.body.details.lastTransactionId)).status).toBe(200)
    const otroLado = await canjear(id, null)
    expect(otroLado.status).toBe(409)
    expect(otroLado.body.message).toMatch(/^MANAGER D3 ya descontó 1 de Yoga a las .+ Ya no queda ninguno\.$/)
    const siEsOtro = await canjear(id, otroLado.body.details.lastTransactionId)
    expect(siEsOtro.status).toBe(400)
    expect(siEsOtro.body.message).toBe('No hay créditos disponibles para canjear')
  })

  it('en un Ilimitado también pregunta, y nunca enseña su 99,999', async () => {
    const id = await saldoNuevo(99_999, await otraClienta())
    await prisma.creditItemBalance.update({ where: { id }, data: { unlimited: true, originalQuantity: 99_999 } })
    expect((await redimir(id, null)).status).toBe(200)
    const otroLado = await canjear(id, null)
    expect(otroLado.status).toBe(409)
    expect(otroLado.body.message).toMatch(/^MANAGER D3 ya descontó 1 de Yoga a las \d{1,2}:\d{2}\s[ap]\.\s?m\.$/)
    expect(otroLado.body.details.remaining).toBeNull()
  })

  it('la repetición sola llega con el primero todavía en camino (misma llave): todos contestan lo mismo y se mueve una vez', async () => {
    const id = await saldoNuevo(5, await otraClienta())
    const llave = randomUUID()
    const respuestas = await Promise.all(Array.from({ length: 5 }, () => redimir(id, null, llave)))
    expect(respuestas.map(r => r.status)).toEqual([200, 200, 200, 200, 200])
    for (const r of respuestas) expect(r.body).toEqual(respuestas[0].body)
    expect(await movimientos(id)).toBe(1)
  })

  it('dos cajas a la vez, cada una con OTRO paquete de la misma clienta: entra una, la otra pregunta', async () => {
    const customerId = await otraClienta()
    const [uno, dos] = [await saldoNuevo(5, customerId), await saldoNuevo(3, customerId)]
    // Los dos paquetes ocupados: sin un candado de la clienta, las dos pasarían la pregunta antes de que la otra escribiera.
    const respuestas = await enFila(
      tx => tx.$queryRaw`SELECT id FROM "CreditItemBalance" WHERE id IN (${uno}, ${dos}) FOR UPDATE`,
      [async () => await redimir(uno, null), async () => await canjear(dos, null)],
    )
    expect(respuestas.map(r => r.status).sort()).toEqual([200, 409])
    expect((await movimientos(uno)) + (await movimientos(dos))).toBe(1)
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
      message: 'Este canje ya estaba hecho: no se descontó otra vez. El paquete ya se acabó.',
    })
    expect(await quedan(id)).toBe(0)
    expect(await movimientos(id)).toBe(1)
  })

  it('cinco a la vez de la misma: un movimiento, y las cinco dicen lo mismo', async () => {
    const id = await saldoNuevo(5, await clienta('Marta'))
    const previa = await llamar('Marta', { quantity: 2 })
    const respuestas = await Promise.all(Array.from({ length: 5 }, () => confirmar('Marta', previa)))
    expect(respuestas.map(r => r.ok)).toEqual([true, true, true, true, true])
    for (const r of respuestas) expect(r.redeemed).toMatchObject({ quantity: 2, remaining: 3 })
    expect(new Set(respuestas.map(r => r.redeemed.transactionId)).size).toBe(1)
    expect(await movimientos(id)).toBe(1)
  })

  // Codex r7 #3: la gemela termina mientras ésta busca a la clienta. Contestaba «quedan 1» o, con el último crédito, que ya no había.
  it.each([
    [5, 3],
    [2, 0],
  ])('la gemela termina a media búsqueda (había %i, pide 2): dice que ya estaba hecho y cuántos quedan', async (hay, deja) => {
    const nombre = `Rosa${hay}`
    const customerId = await clienta(nombre)
    const id = await saldoNuevo(hay, customerId)
    const previa = await llamar(nombre, { quantity: 2 })
    const { creditPackPurchaseId } = await prisma.creditItemBalance.findUniqueOrThrow({ where: { id } })
    const [r] = await enFila(
      async tx => {
        await tx.$executeRaw`LOCK TABLE "Customer" IN ACCESS EXCLUSIVE MODE`
        await tx.creditItemBalance.update({ where: { id }, data: { remainingQuantity: deja } })
        await tx.creditTransaction.create({
          data: {
            venueId,
            customerId,
            creditPackPurchaseId,
            creditItemBalanceId: id,
            type: 'REDEEM',
            quantity: -2,
            createdById: gerenteSv,
            idempotencyKey: previa.idempotencyKey,
          },
        })
      },
      [() => confirmar(nombre, previa)],
    )
    expect(r).toMatchObject({ ok: true, redeemed: { quantity: 2, remaining: deja } })
    expect(await movimientos(id)).toBe(1)
  })

  it('si ya se canjeó hace rato lo dice desde la vista previa, y confirmarla es decir que es otro', async () => {
    const id = await saldoNuevo(5, await clienta('Olga'))
    expect((await llamar('Olga', {})).message).not.toContain('¿Es otro?')
    expect((await confirmar('Olga', await llamar('Olga', {}))).ok).toBe(true)
    const previa = await llamar('Olga', {})
    // Cuántos quedan lo dice una sola vez, el propio canje: leído dos veces podía decir «Quedan 4» y «5 → 4» (Codex código r8 #6).
    expect(previa.message).toMatch(/^MANAGER D3 ya descontó 1 de Yoga a las .+ ¿Es otro\? .+ de Olga: hoy tiene 4 y quedarían 3\./)
    expect(previa.message).not.toContain('Quedan')
    expect((await confirmar('Olga', previa)).redeemed).toMatchObject({ remaining: 3 })
    expect(await movimientos(id)).toBe(2)
  })

  it('una vista previa que no lo enseñó no descuenta otro: pregunta', async () => {
    const id = await saldoNuevo(5, await clienta('Nadia'))
    const [una, otra] = [await llamar('Nadia', {}), await llamar('Nadia', {})]
    expect((await confirmar('Nadia', una)).ok).toBe(true)
    const r = await confirmar('Nadia', otra)
    expect(r).toMatchObject({ ok: false, needsInput: true })
    expect(r.question).toMatch(/^MANAGER D3 ya descontó 1 de Yoga a las .+ Quedan 4\. ¿Es otro\? /)
    expect(await movimientos(id)).toBe(1)
  })

  // Codex código r8 #4: contestaba «ya no tiene créditos disponibles» sin decir que Lupita lo acababa de usar.
  it.each([
    [1, 1, 'Ya no queda ninguno'],
    [3, 3, 'Quedan 2'],
  ])(
    'había %i y se iban a canjear %i, pero la CAJERA usó uno antes: pregunta en vez de decir que no alcanza',
    async (hay, quantity, deja) => {
      const nombre = `Irma${hay}`
      const id = await saldoNuevo(hay, await clienta(nombre))
      const previa = await llamar(nombre, { quantity })
      expect((await mandar(enElPos(id), { lastSeenTransactionId: null }, { llave: randomUUID() })).status).toBe(200)
      const r = await confirmar(nombre, previa)
      expect(r).toMatchObject({ ok: false, needsInput: true })
      expect(r.question).toMatch(new RegExp(`^MANAGER D3 ya descontó 1 de Yoga a las .+ ${deja}\\. ¿Es otro\\? `))
      expect(await movimientos(id)).toBe(1)
    },
  )

  // Codex código r9 #4: la vista previa nueva contestaba sólo «no tiene créditos», y el último lo acababa de usar la CAJERA (que perdió la respuesta).
  it.each([
    [1, 'Nora1 no tiene créditos activos disponibles para canjear.'],
    [2, 'Al paquete "10 clases" de Nora2 sólo le queda 1 de "Yoga": no alcanza para canjear 2.'],
  ])('pide %i y la CAJERA ya usó uno: la vista previa dice quién y a qué hora antes de que no alcanza', async (quantity, motivo) => {
    const nombre = `Nora${quantity}`
    const customerId = await clienta(nombre)
    const id = await saldoNuevo(quantity, customerId)
    expect((await mandar(enElPos(id), { lastSeenTransactionId: null }, { llave: randomUUID() })).status).toBe(200)
    // Lo último que se movió es la devolución de su paquete de Pilates: eso no lo usó nadie.
    const pilates = await prisma.product.create({
      data: {
        venueId,
        sku: `CJ-pilates-${quantity}-${RUN}`,
        name: 'Pilates',
        type: 'CLASS',
        categoryId: categoriaId,
        price: new Prisma.Decimal(200),
      },
    })
    const deVuelta = await prisma.creditPackPurchase.create({
      data: {
        venueId,
        customerId,
        creditPackId: packId,
        amountPaid: new Prisma.Decimal(2000),
        itemBalances: { create: [{ productId: pilates.id, originalQuantity: 10, remainingQuantity: 10 }] },
      },
    })
    await refundPurchase(venueId, deVuelta.id, gerenteSv, 'Se retiró')
    const r = await llamar(nombre, { quantity })
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/^MANAGER D3 ya descontó 1 de Yoga a las \d{1,2}:\d{2}\s[ap]\.\s?m\. /)
    expect(r.error.endsWith(motivo)).toBe(true)
    expect((await llamar(nombre, { product: 'Pilates' })).error).toBe(`${nombre} no tiene créditos disponibles de "Pilates".`)
    expect(await movimientos(id)).toBe(1)
  })

  it('sin decir de qué servicio y ya sin créditos, cuenta el que se usó al final', async () => {
    const customerId = await clienta('Sara')
    const remo = await prisma.product.create({
      data: { venueId, sku: `CJ-remo-${RUN}`, name: 'Remo', type: 'CLASS', categoryId: categoriaId, price: new Prisma.Decimal(200) },
    })
    const [deYoga, deRemo] = [await saldoNuevo(1, customerId), await saldoNuevo(1, customerId)]
    await prisma.creditItemBalance.update({ where: { id: deRemo }, data: { productId: remo.id } })
    for (const id of [deYoga, deRemo]) {
      expect((await mandar(enElPos(id), { lastSeenTransactionId: null }, { llave: randomUUID() })).status).toBe(200)
    }
    expect((await llamar('Sara', {})).error).toMatch(
      / ya descontó 1 de Remo a las .+ Sara no tiene créditos activos disponibles para canjear\.$/,
    )

    // Codex D4 r2 #4: una cita de los dos, con sólo Remo devuelto (y gastado en otra cosa). Lo último es esa devolución, y Remo ya no explica nada.
    const deGreta = await clienta('Greta')
    const [suYoga, suRemo] = [await saldoNuevo(2, deGreta), await saldoNuevo(1, deGreta)]
    await prisma.creditItemBalance.update({ where: { id: suRemo }, data: { productId: remo.id } })
    const cita = await apartar(suYoga)
    await prisma.$transaction(tx => cita.descontar(tx, [suYoga, suRemo]))
    expect((await mandar(enElPos(suYoga), {})).status).toBe(200)
    const { creditPackPurchaseId } = await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: suRemo } })
    const deRemo1 = { creditPackPurchaseId, creditItemBalanceId: suRemo, reservationId: cita.id }
    await prisma.creditTransaction.create({ data: { venueId, customerId: deGreta, ...deRemo1, type: 'REFUND', quantity: 1 } })
    expect((await llamar('Greta', {})).error).toMatch(
      / ya descontó 1 de Yoga a las .+ Su reserva de Yoga de hoy .+ Greta no tiene créditos/,
    )
  })

  // Codex código r10 #5 y r11 #1: «Yoga» también encuentra «Yoga prenatal». Si la clienta tiene o tuvo uno que se llama justo así, es ése.
  it('con dos servicios parecidos, va el que se pide: ni ofrece el otro ni cuenta quién usó el otro', async () => {
    const customerId = await clienta('Ximena')
    const prenatal = await prisma.product.create({
      data: {
        venueId,
        sku: `CJ-prenatal-${RUN}`,
        name: 'Yoga prenatal',
        type: 'CLASS',
        categoryId: categoriaId,
        price: new Prisma.Decimal(200),
      },
    })
    const suyo = await prisma.creditPackPurchase.create({
      data: {
        venueId,
        customerId,
        creditPackId: packId,
        amountPaid: new Prisma.Decimal(200),
        expiresAt: new Date(Date.now() + 5 * 86_400_000), // vence antes que el de Yoga: sin la regla, sería el elegido
        itemBalances: { create: [{ productId: prenatal.id, originalQuantity: 1, remainingQuantity: 1 }] },
      },
      include: { itemBalances: true },
    })
    const elPrenatal = suyo.itemBalances[0].id
    const usar = async (id: string) =>
      expect((await mandar(enElPos(id), { lastSeenTransactionId: null }, { llave: randomUUID() })).status).toBe(200)

    expect((await llamar('Ximena', { product: 'yoga' })).resolvedBalanceId).toBe(elPrenatal) // sólo tiene ése
    const deYoga = await saldoNuevo(1, customerId)
    expect((await llamar('Ximena', { product: 'yoga' })).resolvedBalanceId).toBe(deYoga)
    await usar(deYoga)
    const yaNoTiene = /ya descontó 1 de Yoga a las .* Ximena no tiene créditos disponibles de "yoga"\.$/
    expect((await llamar('Ximena', { product: 'yoga' })).error).toMatch(yaNoTiene) // le queda el prenatal: no se lo ofrece
    await usar(elPrenatal)
    expect((await llamar('Ximena', { product: 'yoga' })).error).toMatch(yaNoTiene)
    expect((await llamar('Ximena', { product: 'prenatal' })).error).toMatch(/ya descontó 1 de Yoga prenatal a las /)
  })

  it('el asistente lo dice en la vista previa, al confirmar y cuando ya no le quedan', async () => {
    const [de, enCamino, ultimo] = [await clienta('Berta'), await clienta('Carla'), await clienta('Dora')]
    const id = await saldoNuevo(5, de)
    await reservar(id)
    const previa = await llamar('Berta', {})
    expect(previa.message).toMatch(
      /^Su reserva de Yoga de hoy a las 10:00\sa\.\s?m\. ya descontó 1\. ¿Es otro\? .+ de Berta: hoy tiene 4 y quedarían 3\./,
    )
    expect((await confirmar('Berta', previa)).redeemed).toMatchObject({ remaining: 3 })

    const deCarla = await saldoNuevo(5, enCamino)
    const antes = await llamar('Carla', {})
    await reservar(deCarla)
    const r = await confirmar('Carla', antes)
    expect(r).toMatchObject({ ok: false, needsInput: true })
    expect(r.question).toMatch(/^Su reserva de Yoga de hoy .+ ya descontó 1\. Quedan 4\. ¿Es otro\? /)

    // Codex D4 r1 #5: la reserva quedó entre que leyó el saldo y buscó lo descontado. Decía «5 → 4», y ya iban 4.
    const { descontar } = await apartar(await saldoNuevo(5, await clienta('Emma')))
    const [aMedias] = await enFila(
      async tx => {
        await descontar(tx)
        await tx.$executeRaw`LOCK TABLE "CreditTransaction" IN ACCESS EXCLUSIVE MODE`
      },
      [() => llamar('Emma', {})],
    )
    expect(aMedias).toMatchObject({ requiresConfirmation: true, preview: { remaining: 4, after: 3 } })
    expect(aMedias.message).toMatch(/^Su reserva de Yoga .+ ya descontó 1\. ¿Es otro\? .+ de Emma: hoy tiene 4 y quedarían 3\./)

    await reservar(await saldoNuevo(1, ultimo))
    expect((await llamar('Dora', {})).error).toMatch(
      /^Su reserva de Yoga de hoy a las 10:00\sa\.\s?m\. ya descontó 1\. Dora no tiene créditos activos disponibles para canjear\.$/,
    )
  })

  // Codex D4 r2 #2: vuelve a pedir la vista previa con los argumentos de la anterior, y el catálogo conservaba lo que aquélla enseñó.
  it('una vista previa nueva no hereda lo que enseñó la anterior', async () => {
    const id = await saldoNuevo(5, await clienta('Fanny'))
    const reserva = await reservar(id)
    const pasarA = (startsAt: Date) => prisma.reservation.update({ where: { id: reserva.id }, data: { startsAt } })
    const una = await llamar('Fanny', {})
    expect(una.message).toMatch(/^Su reserva de Yoga de hoy /)
    await pasarA(hoyA(34))
    const otra = await llamar('Fanny', una.confirmationArguments)
    expect(otra.message).toMatch(/^Se usa 1 crédito /)
    await pasarA(hoyA(10))
    expect((await confirmar('Fanny', otra)).question).toMatch(/^Su reserva de Yoga de hoy .+ ¿Es otro\? /)
    expect(await quedan(id)).toBe(4)
  })

  it('si no lo usó nadie (hace más de 12 h, o se agotó por otro lado), dice que ya no alcanza y no toca otro paquete', async () => {
    const customerId = await clienta('Pilar')
    const [id, otro] = [await saldoNuevo(1, customerId), await saldoNuevo(5, customerId)]
    await prisma.creditPackPurchase.updateMany({
      where: { itemBalances: { some: { id: otro } } },
      data: { expiresAt: new Date('2099-01-01') },
    })
    const previa = await llamar('Pilar', {})
    expect(previa.resolvedBalanceId).toBe(id)
    await prisma.creditItemBalance.update({ where: { id }, data: { remainingQuantity: 0 } })
    expect(await confirmar('Pilar', previa)).toEqual({ ok: false, error: 'No hay créditos disponibles para canjear' })
    expect(await quedan(otro)).toBe(5)
  })
})
