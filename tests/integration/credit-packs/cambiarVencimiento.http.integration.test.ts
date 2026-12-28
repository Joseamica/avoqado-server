/**
 * hz:c222f6db:D2, contra Postgres REAL y por la RUTA real: un gerente corrige el día en que vence un paquete ya comprado.
 *
 * La fecha vale todo ese día en la zona del negocio, se queda fija (ya no la mueve la primera clase), no pisa en silencio lo que otra
 * persona cambió, y cada cambio deja su renglón en la bitácora con la fecha de antes y la de después.
 */
import type { Server } from 'http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CreditPurchaseStatus, Prisma } from '@prisma/client'
import jwt from 'jsonwebtoken'
import request from 'supertest'

jest.setTimeout(60000)

import app from '@/app'
import { configureToolCatalog } from '@/mcp/catalog'
import type { McpScope } from '@/mcp/scope'
import { registerCreditPackTools } from '@/mcp/tools/creditPacks'
import { recalcularVigencia } from '@/services/credits/vigenciaDesdePrimeraClase'
import { eliminarCliente, eliminarClienteEnTx } from '@/services/customers/eliminarCliente'
import { pasesDeLaReserva, redeemCreditsForReservation, revisarPase } from '@/services/reservation/creditRedemption.service'
import { redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
import { isRetryableDbError, type TxConReintento } from '@/utils/serializableRetry'
import prisma from '@/utils/prismaClient'
import { addCivilDays, firstInstantOfDay, venueDayKey } from '@/utils/venueDateKeys'
import { enFila } from './enFila'

const TZ = 'America/Mexico_City'
const RUN = `${Date.now()}-${process.pid}`
const H = 3_600_000
const hoy = () => venueDayKey(new Date(), TZ)
const dia = (n: number) => addCivilDays(hoy(), n)
const finDe = (d: string) => new Date(firstInstantOfDay(addCivilDays(d, 1), TZ) - 1)
const enDias = (n: number) => new Date(Date.now() + n * 24 * H)

let server: Server
let orgId: string
let venueId: string
let otroVenueId: string
let gerente: { id: string; sv: string }
let cajera: { id: string; sv: string }
let clientaId: string
let yogaId: string
let packId: string
let n = 0

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  orgId = (
    await prisma.organization.create({ data: { name: `D2 vence ${RUN}`, email: `d2-vence-${RUN}@example.test`, phone: '5550000000' } })
  ).id
  const sucursal = async (slug: string) =>
    (
      await prisma.venue.create({
        data: {
          name: slug,
          slug: `${slug}-${RUN}`,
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
  venueId = await sucursal('d2-vence')
  otroVenueId = await sucursal('d2-otra')
  const persona = async (role: 'CASHIER' | 'MANAGER') => {
    const s = await prisma.staff.create({
      data: {
        email: `${role.toLowerCase()}-vence-${RUN}@example.test`,
        firstName: role,
        lastName: 'D2',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role, active: true } },
      },
      include: { venues: true },
    })
    return { id: s.id, sv: s.venues[0].id }
  }
  cajera = await persona('CASHIER')
  gerente = await persona('MANAGER')
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-vence-${RUN}` } })
  yogaId = (
    await prisma.product.create({
      data: { venueId, sku: `VN-${RUN}`, name: 'Yoga', type: 'CLASS', categoryId: categoria.id, price: new Prisma.Decimal(200) },
    })
  ).id
  packId = (await prisma.creditPack.create({ data: { venueId, name: 'Paquete', price: new Prisma.Decimal(2000), validityDays: 90 } })).id
  clientaId = (await prisma.customer.create({ data: { venueId, firstName: 'Ana' } })).id
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (!venueId || !orgId) return
  const step = (fn: () => Promise<unknown>) => fn().catch(() => undefined)
  const where = { venueId }
  await step(() => prisma.creditTransaction.deleteMany({ where }))
  await step(() => prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: where } }))
  await step(() => prisma.creditPackPurchase.deleteMany({ where }))
  await step(() => prisma.creditPack.deleteMany({ where }))
  await step(() => prisma.reservation.deleteMany({ where }))
  await step(() => prisma.product.deleteMany({ where }))
  await step(() => prisma.menuCategory.deleteMany({ where }))
  await step(() => prisma.activityLog.deleteMany({ where }))
  await step(() => prisma.customer.deleteMany({ where }))
  await step(() => prisma.staffVenue.deleteMany({ where }))
  await step(() => prisma.venue.deleteMany({ where: { organizationId: orgId } }))
  await step(() => prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } }))
  await step(() => prisma.staff.deleteMany({ where: { email: { endsWith: `-vence-${RUN}@example.test` } } }))
  await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
})

const compra = async (
  o: { expiresAt?: Date | null; dias?: number | null; status?: CreditPurchaseStatus; quedan?: number; ilimitado?: boolean } = {},
) => {
  const quedan = o.ilimitado ? 99_999 : (o.quedan ?? 10)
  const c = await prisma.creditPackPurchase.create({
    data: {
      venueId,
      customerId: clientaId,
      creditPackId: packId,
      amountPaid: new Prisma.Decimal(2000),
      expiresAt: o.expiresAt === undefined ? enDias(90) : o.expiresAt,
      daysFromFirstClass: o.dias ?? null,
      status: o.status ?? 'ACTIVE',
      itemBalances: {
        create: { productId: yogaId, originalQuantity: Math.max(quedan, 10), remainingQuantity: quedan, unlimited: !!o.ilimitado },
      },
    },
    include: { itemBalances: true },
  })
  return { ...c, balanceId: c.itemBalances[0].id }
}
type Compra = Awaited<ReturnType<typeof compra>>

/** Una reserva de Ana a esa hora, pagada con 1 clase de ese paquete. */
const reservar = async (c: Compra, startsAt: Date) => {
  n += 1
  const endsAt = new Date(startsAt.getTime() + H)
  const r = await prisma.reservation.create({
    data: {
      venueId,
      confirmationCode: `VN-${RUN}-${n}`,
      startsAt,
      endsAt,
      blockedEndsAt: endsAt,
      duration: 60,
      status: 'CONFIRMED',
      customerId: clientaId,
      productId: yogaId,
    },
  })
  const mov = (type: 'REDEEM' | 'REFUND', quantity: number) =>
    prisma.creditTransaction.create({
      data: {
        venueId,
        customerId: clientaId,
        creditPackPurchaseId: c.id,
        creditItemBalanceId: c.balanceId,
        type,
        quantity,
        reservationId: r.id,
      },
    })
  await mov('REDEEM', -1)
  return { id: r.id, devolver: () => mov('REFUND', 1) }
}

const cambiar = (
  c: { id: string; updatedAt: Date },
  cuerpo: Record<string, unknown> = {},
  quien = gerente,
  role = 'MANAGER',
  en = venueId,
) =>
  request(server)
    .put(`/api/v1/dashboard/venues/${en}/credit-packs/purchases/${c.id}/expiration`)
    .set('Authorization', `Bearer ${jwt.sign({ sub: quien.id, orgId, venueId, role }, process.env.ACCESS_TOKEN_SECRET!)}`)
    .send({ expiresOn: dia(30), reason: 'Lo compró antes', lastSeenUpdatedAt: c.updatedAt.toISOString(), ...cuerpo })

const leer = (id: string) => prisma.creditPackPurchase.findUniqueOrThrow({ where: { id } })
const bitacora = (id: string) =>
  prisma.activityLog.findMany({ where: { venueId, entityId: id, action: 'CREDIT_PACK_EXPIRATION_CHANGED' }, orderBy: { createdAt: 'asc' } })

describe('hz:c222f6db:D2 · cambiar el vencimiento de un paquete ya comprado', () => {
  it('adelanta la fecha: sirve todo ese día en la zona del negocio, y queda quién, de qué fecha a cuál y por qué', async () => {
    const c = await compra()
    const r = await cambiar(c, { reason: '  Lo compró el 9 de diciembre  ' })
    expect(r.status).toBe(200)
    const despues = await leer(c.id)
    expect(r.body).toEqual({
      id: c.id,
      expiresAt: finDe(dia(30)).toISOString(),
      daysFromFirstClass: null,
      updatedAt: despues.updatedAt.toISOString(),
      reservationsAfter: 0,
    })
    expect(despues.expiresAt).toEqual(finDe(dia(30)))
    expect(despues.purchasedAt).toEqual(c.purchasedAt)
    expect(await bitacora(c.id)).toEqual([
      expect.objectContaining({
        staffId: gerente.id,
        entity: 'CreditPackPurchase',
        data: {
          reason: 'Lo compró el 9 de diciembre',
          customerId: clientaId,
          from: c.expiresAt!.toISOString(),
          to: finDe(dia(30)).toISOString(),
        },
      }),
    ])
  })

  it('un paquete vencido vuelve a servir', async () => {
    const c = await compra({ expiresAt: enDias(-5) })
    await expect(redeemItemManually(venueId, c.balanceId, gerente.sv)).rejects.toThrow('Los créditos han expirado')
    expect((await cambiar(c)).status).toBe(200)
    await expect(redeemItemManually(venueId, c.balanceId, gerente.sv)).resolves.toMatchObject({ type: 'REDEEM' })
  })

  it('le pone fecha a uno sin vencimiento, a un Ilimitado y a uno agotado, sin tocar su estado ni su saldo', async () => {
    for (const c of [
      await compra({ expiresAt: null }),
      await compra({ ilimitado: true }),
      await compra({ quedan: 0, status: 'EXHAUSTED', expiresAt: enDias(-1) }),
    ]) {
      expect((await cambiar(c)).status).toBe(200)
      expect(await leer(c.id)).toMatchObject({ expiresAt: finDe(dia(30)), status: c.status })
      expect((await prisma.creditItemBalance.findUniqueOrThrow({ where: { id: c.balanceId } })).remainingQuantity).toBe(
        c.itemBalances[0].remainingQuantity,
      )
    }
  })

  it('de los que empiezan en la primera clase: la fecha queda fija y ningún recálculo ni canje la mueve', async () => {
    const c = await compra({ expiresAt: null, dias: 30 })
    expect((await cambiar(c, { expiresOn: dia(60) })).status).toBe(200)
    await reservar(c, enDias(3))
    await prisma.$transaction(tx => recalcularVigencia(tx, [c.id]))
    await redeemItemManually(venueId, c.balanceId, gerente.sv)
    expect(await leer(c.id)).toMatchObject({ expiresAt: finDe(dia(60)), daysFromFirstClass: null })
    expect((await bitacora(c.id))[0].data).toMatchObject({ from: null, fromDaysFromFirstClass: 30 })
  })

  it('avisa cuántas reservas quedan después de la fecha nueva; la de ese mismo día y la cancelada no cuentan', async () => {
    const c = await compra()
    await reservar(c, enDias(40))
    await reservar(c, new Date(finDe(dia(30)).getTime() - H))
    await (await reservar(c, enDias(41))).devolver()
    // Cancelada sin devolverle la clase: el crédito se quedó gastado, pero el lugar ya no es suyo.
    await prisma.reservation.update({ where: { id: (await reservar(c, enDias(42))).id }, data: { status: 'CANCELLED' } })
    const r = await cambiar(c)
    expect(r.body.reservationsAfter).toBe(1)
  })

  it('hoy sí se puede; ayer, más de cinco años, una fecha que no existe y sin motivo, no', async () => {
    const c = await compra()
    for (const cuerpo of [
      { expiresOn: dia(-1) },
      { expiresOn: addCivilDays(`${Number(hoy().slice(0, 4)) + 5}${hoy().slice(4)}`, 1) },
      { expiresOn: '2027-02-30' },
      { expiresOn: '30/01/2027' },
      { reason: '   ' },
      { lastSeenUpdatedAt: undefined },
    ]) {
      expect([JSON.stringify(cuerpo), (await cambiar(c, cuerpo)).status]).toEqual([JSON.stringify(cuerpo), 400])
    }
    expect((await leer(c.id)).expiresAt).toEqual(c.expiresAt)
    expect(await bitacora(c.id)).toHaveLength(0)
    expect((await cambiar(c, { expiresOn: hoy() })).status).toBe(200)
  })

  it('repetir la misma petición (respuesta perdida) contesta lo mismo y deja un solo renglón', async () => {
    const c = await compra()
    const [a, b] = [await cambiar(c), await cambiar(c)]
    expect([a.status, b.status]).toEqual([200, 200])
    expect(b.body).toEqual(a.body)
    expect(await bitacora(c.id)).toHaveLength(1)
  })

  it('si otra persona ya la cambió, no la pisa: 409 con la fecha de ahora', async () => {
    const c = await compra()
    await cambiar(c, { expiresOn: dia(20) })
    const r = await cambiar(c, { expiresOn: dia(50) })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'CREDIT_PACK_EXPIRATION_CHANGED' })
    expect((await leer(c.id)).expiresAt).toEqual(finDe(dia(20)))
  })

  it('una petición vieja que llega tarde no deshace la corrección de otro, aunque la fecha haya vuelto a ser la que vio', async () => {
    const c = await compra({ expiresAt: finDe(dia(31)) })
    await cambiar(c, { expiresOn: dia(15) })
    await cambiar(await leer(c.id), { expiresOn: dia(31) }, gerente)
    expect((await cambiar(c, { expiresOn: dia(15) })).status).toBe(409)
    expect((await leer(c.id)).expiresAt).toEqual(finDe(dia(31)))
    expect(await bitacora(c.id)).toHaveLength(2)
  })

  it.each([
    ['Serializable', 'ya se estaba pagando'],
    ['Serializable', 'se paga después del cambio'],
    ['ReadCommitted', 'ya se estaba pagando'],
    ['ReadCommitted', 'se paga después del cambio'],
  ] as const)(
    'una reserva a la vez (%s, %s) se ve en el aviso o se rechaza por la fecha nueva, nunca ninguna de las dos',
    async (isolationLevel, orden) => {
      const c = await compra()
      const startsAt = enDias(40)
      n += 1
      const r = await prisma.reservation.create({
        data: {
          venueId,
          confirmationCode: `VN-${RUN}-${n}`,
          startsAt,
          endsAt: new Date(startsAt.getTime() + H),
          blockedEndsAt: new Date(startsAt.getTime() + H),
          duration: 60,
          status: 'CONFIRMED',
          customerId: clientaId,
          productId: yogaId,
        },
      })
      let cambio: Promise<request.Response>
      const canje = await prisma
        .$transaction(
          async tx => {
            // La foto de la reserva es de ANTES del cambio.
            await tx.creditPackPurchase.findUniqueOrThrow({ where: { id: c.id } })
            const pagar = () =>
              redeemCreditsForReservation(tx, {
                venueId,
                reservationId: r.id,
                confirmationCode: r.id,
                balanceIds: [c.balanceId],
                creditsPerBalance: 1,
                customerId: clientaId,
              })
            if (orden === 'ya se estaba pagando') await pagar()
            cambio = cambiar(c).then(x => x)
            await new Promise(listo => setTimeout(listo, 700))
            if (orden === 'se paga después del cambio') await pagar()
          },
          { isolationLevel, timeout: 30_000 },
        )
        .then(
          () => 'reservada',
          () => 'rechazada',
        )
      const respuesta = await cambio!
      expect(respuesta.status).toBe(200)
      expect([canje, respuesta.body.reservationsAfter]).toEqual(orden === 'ya se estaba pagando' ? ['reservada', 1] : ['rechazada', 0])
    },
  )

  // Codex código r1 #2: mover una cita pagada con un Ilimitado mira la fecha del pase sin su candado; sólo lo ve el SERIALIZABLE de los dos lados.
  it.each(['cambia la fecha entre que se revisa el pase y se mueve la cita', 'la cita ya se movió y falta el COMMIT'] as const)(
    'reagendar con Ilimitado a la vez: %s',
    async orden => {
      const c = await compra({ ilimitado: true })
      const { id: reservationId } = await reservar(c, enDias(5))
      const nueva = enDias(40)
      let respuesta: request.Response
      const movida = await prisma
        .$transaction(
          async tx => {
            const [pase] = await pasesDeLaReserva(tx, venueId, reservationId)
            await revisarPase(tx, {
              ...pase,
              venueId,
              timezone: TZ,
              startsAt: nueva,
              classSessionId: null,
              personas: 1,
              excludeReservationId: reservationId,
            })
            const mover = () =>
              tx.reservation.update({
                where: { id: reservationId },
                data: { startsAt: nueva, endsAt: new Date(nueva.getTime() + H), blockedEndsAt: new Date(nueva.getTime() + H) },
              })
            if (orden.startsWith('la cita')) await mover()
            respuesta = await cambiar(c)
            if (!orden.startsWith('la cita')) await mover()
          },
          { isolationLevel: 'Serializable', timeout: 30_000 },
        )
        .then(
          () => 'movida',
          e => (isRetryableDbError(e) ? 'se reintenta' : e),
        )
      expect(respuesta!.status).toBe(200)
      expect([movida, respuesta!.body.reservationsAfter]).toEqual(['se reintenta', 0])
    },
  )

  // Codex código r1 #1.
  it('eliminar a la clienta a la vez: no queda un paquete revivido en una ficha eliminada, en ninguno de los dos órdenes', async () => {
    const ficha = async () => {
      const { id } = await prisma.customer.create({ data: { venueId, firstName: 'Se va' } })
      const c = await compra({ expiresAt: enDias(-5) })
      await prisma.creditPackPurchase.update({ where: { id: c.id }, data: { customerId: id } })
      return { id, c: await leer(c.id), balanceId: c.balanceId }
    }
    const espera = () => new Promise(listo => setTimeout(listo, 700))

    const uno = await ficha()
    let cambio: Promise<request.Response>
    await prisma.$transaction(
      async tx => {
        await eliminarClienteEnTx(tx as TxConReintento, venueId, uno.id, gerente.id)
        cambio = cambiar(uno.c).then(x => x)
        await espera()
      },
      { timeout: 30_000 },
    )
    expect((await cambio!).body.code).toBe('CUSTOMER_DELETED')
    expect((await leer(uno.c.id)).expiresAt).toEqual(uno.c.expiresAt)

    const dos = await ficha()
    let baja: Promise<unknown>
    await prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "CreditItemBalance" WHERE id = ${dos.balanceId} FOR UPDATE`
        cambio = cambiar(dos.c).then(x => x)
        await espera()
        baja = eliminarCliente(venueId, dos.id, gerente.id).catch(e => e.code)
        await espera()
      },
      { timeout: 30_000 },
    )
    expect([(await cambio!).status, await baja!]).toEqual([200, 'CUSTOMER_HAS_PENDING'])
  })

  it('de una clienta eliminada: no se revive', async () => {
    const c = await compra({ expiresAt: enDias(-5) })
    await prisma.customer.update({ where: { id: clientaId }, data: { active: false } })
    try {
      expect((await cambiar(c)).body.code).toBe('CUSTOMER_DELETED')
    } finally {
      await prisma.customer.update({ where: { id: clientaId }, data: { active: true } })
    }
    expect((await leer(c.id)).expiresAt).toEqual(c.expiresAt)
  })

  it('dos gerentes a la vez: entra una y la otra se entera', async () => {
    const c = await compra()
    const rs = await enFila(
      tx => tx.$queryRaw`SELECT id FROM "CreditPackPurchase" WHERE id = ${c.id} FOR UPDATE`,
      [() => cambiar(c, { expiresOn: dia(20) }).then(r => r), () => cambiar(c, { expiresOn: dia(50) }).then(r => r)],
    )
    expect(rs.map(r => r.status)).toEqual([200, 409])
    expect((await leer(c.id)).expiresAt).toEqual(finDe(dia(20)))
    expect(await bitacora(c.id)).toHaveLength(1)
  })

  it('un recálculo que esperaba mientras se fijaba la fecha no la pisa', async () => {
    const c = await compra({ expiresAt: null, dias: 30 })
    await reservar(c, enDias(3))
    await enFila(
      tx => tx.$queryRaw`SELECT id FROM "CreditPackPurchase" WHERE id = ${c.id} FOR UPDATE`,
      [() => cambiar(c, { expiresOn: dia(60) }).then(r => r), () => prisma.$transaction(tx => recalcularVigencia(tx, [c.id]))],
    )
    expect((await leer(c.id)).expiresAt).toEqual(finDe(dia(60)))
  })

  it('devuelto mientras esperaba, de otra sucursal o inexistente: no se cambia', async () => {
    const c = await compra()
    const [r] = await enFila(
      tx => tx.creditPackPurchase.update({ where: { id: c.id }, data: { status: 'REFUNDED' } }),
      [() => cambiar(c).then(x => x)],
    )
    expect([r.status, r.body.code]).toEqual([409, 'PACK_ALREADY_REFUNDED'])
    expect((await cambiar({ id: 'cxxxxxxxxxxxxxxxxxxxxxxxx', updatedAt: new Date() })).status).toBe(404)
    const mia = await compra()
    expect([403, 404]).toContain((await cambiar(mia, {}, gerente, 'MANAGER', otroVenueId)).status)
    expect((await leer(mia.id)).expiresAt).toEqual(mia.expiresAt)
  })

  it('la cajera no puede: es el permiso de «Ajustar»', async () => {
    const c = await compra()
    expect((await cambiar(c, {}, cajera, 'CASHIER')).status).toBe(403)
    expect((await leer(c.id)).expiresAt).toEqual(c.expiresAt)
  })
})

describe('El asistente (`change_credit_pack_expiration`, con el catálogo real)', () => {
  let conector: McpServer
  let asistente: Client
  const llamar = async (search: string, args: object = {}) => {
    const r = await asistente.callTool({
      name: 'change_credit_pack_expiration',
      arguments: { venueId, search, expiresOn: dia(30), reason: 'Lo compró antes', ...args },
    })
    return JSON.parse((r.content as Array<{ text: string }>)[0].text)
  }
  const confirmar = (previa: { confirmationArguments: any; confirmationToken: string }) =>
    llamar(previa.confirmationArguments.search, {
      ...previa.confirmationArguments,
      confirm: true,
      confirmationToken: previa.confirmationToken,
    })
  const deNueva = async (firstName: string, o: Parameters<typeof compra>[0] = {}) => {
    const { id } = await prisma.customer.create({ data: { venueId, firstName } })
    const c = await compra(o)
    await prisma.creditPackPurchase.update({ where: { id: c.id }, data: { customerId: id } })
    return { ...c, customerId: id }
  }
  const conPermisos = async (corePermissions: string[]) => {
    const scope = {
      staffId: gerente.id,
      activeOrg: orgId,
      scopes: ['mcp:read', 'mcp:write'],
      allowedVenueIds: [venueId],
      perVenueAccess: new Map([[venueId, { corePermissions }]]),
    } as unknown as McpScope
    const servidor = new McpServer({ name: 'vence', version: '1' })
    configureToolCatalog(servidor, scope)
    registerCreditPackTools(servidor, scope)
    const cliente = new Client({ name: 'vence', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([servidor.connect(a), cliente.connect(b)])
    return { servidor, cliente }
  }
  beforeAll(async () => {
    ;({ servidor: conector, cliente: asistente } = await conPermisos(['creditPacks:read', 'creditPacks:update']))
  })
  afterAll(async () => {
    await asistente?.close()
    await conector?.close()
  })

  it('enseña antes, cambia al confirmar, y repetir la confirmación no deja otro renglón', async () => {
    const c = await deNueva('Lucía')
    const previa = await llamar('Lucía')
    expect(previa).toMatchObject({ requiresConfirmation: true, purchaseId: c.id, preview: { customer: 'Lucía', pack: 'Paquete' } })
    expect((await leer(c.id)).expiresAt).toEqual(c.expiresAt)
    const cambio = { ok: true, changed: { purchaseId: c.id, expiresAt: finDe(dia(30)).toISOString() }, reservationsAfter: 0 }
    expect(await confirmar(previa)).toMatchObject(cambio)
    // Repetir el mismo «sí» no vuelve a escribir y contesta lo de la primera vez (hz:39ee10e9:D4).
    expect(await confirmar(previa)).toMatchObject({ ok: true, alreadyConfirmed: true, primeraRespuesta: cambio })
    const renglones = await bitacora(c.id)
    expect(renglones).toHaveLength(1)
    expect(renglones[0]).toMatchObject({ staffId: gerente.id, data: { source: 'customer-mcp', reason: 'Lo compró antes' } })
  })

  it('si el paquete cambió después de la vista previa, no se pisa', async () => {
    const c = await deNueva('Marcela')
    const previa = await llamar('Marcela')
    await cambiar(await leer(c.id), { expiresOn: dia(50) })
    expect(await confirmar(previa)).toMatchObject({ ok: false, error: expect.stringContaining('cambió mientras lo editabas') })
    expect((await leer(c.id)).expiresAt).toEqual(finDe(dia(50)))
  })

  it('con varios paquetes pregunta cuál; el devuelto no cuenta', async () => {
    const a = await deNueva('Renata', { expiresAt: enDias(-5) })
    const b = await compra({ expiresAt: null, dias: 30 })
    const devuelto = await compra({ status: 'REFUNDED' })
    await prisma.creditPackPurchase.updateMany({ where: { id: { in: [b.id, devuelto.id] } }, data: { customerId: a.customerId } })
    const pregunta = await llamar('Renata')
    expect(pregunta.purchases.map((p: any) => p.purchaseId).sort()).toEqual([a.id, b.id].sort())
    expect(await llamar('Renata', { purchaseId: b.id })).toMatchObject({ requiresConfirmation: true, purchaseId: b.id })
    expect(await llamar('Renata', { purchaseId: devuelto.id })).toMatchObject({ ok: false })
  })

  it('si compra otro paquete justo mientras se busca, pregunta cuál: nunca propone el nuevo', async () => {
    const a = await deNueva('Zoé')
    const b = await compra()
    const contar = prisma.creditPackPurchase.count.bind(prisma.creditPackPurchase)
    const espia = jest.spyOn(prisma.creditPackPurchase, 'count').mockImplementation(((args: any) => {
      const cuenta = contar(args)
      const correr = cuenta.then.bind(cuenta)
      // Sólo corre si alguien espera la cuenta SUELTA; dentro de `$transaction([...])` Prisma no llama a este `then`.
      cuenta.then = ((ok: any, no: any) =>
        correr(async total => {
          await prisma.creditPackPurchase.update({ where: { id: b.id }, data: { customerId: a.customerId } })
          return total
        }).then(ok, no)) as typeof cuenta.then
      return cuenta
    }) as any)
    try {
      const r = await llamar('Zoé')
      expect(r.purchaseId ?? a.id).toBe(a.id)
      expect(r.preview.purchasedOn).toBeTruthy()
    } finally {
      espia.mockRestore()
    }
    expect((await llamar('Zoé', { page: 2, purchaseId: a.id })).purchaseId).toBe(a.id)
    expect((await llamar('Zoé', { page: 2 })).error).toContain('No hay página 2')
  })

  it('con más de 20 paquetes dice cuántos son y enseña los demás', async () => {
    const a = await deNueva('Ximena')
    const ids = [a.id]
    for (let i = 0; i < 20; i += 1) ids.push((await compra()).id)
    await prisma.creditPackPurchase.updateMany({ where: { id: { in: ids } }, data: { customerId: a.customerId, purchasedAt: enDias(-1) } })
    const [uno, dos] = [await llamar('Ximena'), await llamar('Ximena', { page: 2 })]
    expect([uno.total, uno.pages, uno.purchases.length, dos.purchases.length]).toEqual([21, 2, 20, 1])
    expect([...uno.purchases, ...dos.purchases].map((p: any) => p.purchaseId).sort()).toEqual([...ids].sort())
  })

  it('una fecha pasada o que no existe se rechaza sin pedir el «sí»; sin permiso no se ve ni se cambia', async () => {
    const c = await deNueva('Tamara')
    for (const expiresOn of [dia(-1), '2027-02-30']) {
      const r = await llamar('Tamara', { expiresOn })
      expect(r).toMatchObject({ ok: false, error: expect.any(String) })
      expect(r.requiresConfirmation).toBeUndefined()
    }
    const { servidor, cliente } = await conPermisos(['creditPacks:read', 'creditPacks:redeem'])
    const r = await cliente
      .callTool({
        name: 'change_credit_pack_expiration',
        arguments: { venueId, search: 'Tamara', expiresOn: dia(30), reason: 'x' },
      })
      .then(
        x => x.isError === true || /permis/i.test(JSON.stringify(x)),
        () => true,
      )
    expect(r).toBe(true)
    await cliente.close()
    await servidor.close()
    expect((await leer(c.id)).expiresAt).toEqual(c.expiresAt)
  })
})
