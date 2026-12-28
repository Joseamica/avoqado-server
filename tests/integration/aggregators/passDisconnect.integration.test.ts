/**
 * Integration (REAL DB) — conector de pases: desconectar nunca se queda esperando algo que nadie hará (C5 / P1-5).
 *
 * Lo que los mocks no pueden probar: el SQL que distingue una baja abandonada (DEAD_LETTER sin otra en camino) de una
 * pendiente, y que la bandeja NO junte una fila DEAD_LETTER con trabajo nuevo (nace otra y se reintenta).
 *
 * hz:a9278bba:D14 — y las carreras de «apagar la confirmación allá y luego revocar» contra SERIALIZABLE de verdad: dos
 * «Desconectar» a la vez, y una reserva que entra entre la llamada al proveedor y la revocación.
 * Datos inventados; sin llaves reales. El adaptador es siempre el falso: aquí nunca se llama a TotalPass.
 */
process.env.NODE_ENV = process.env.NODE_ENV || 'test'
process.env.AGGREGATOR_TOKEN_KEY = process.env.AGGREGATOR_TOKEN_KEY || 'b'.repeat(64) // conectar cifra la llave

import '../../__helpers__/integration-setup'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { env } from '@/config/env'
import * as registry from '@/services/aggregators/core/adapterRegistry'
import { decryptCredential, encryptCredential } from '@/services/aggregators/core/credentials'
import { resolveConnectionByToken } from '@/services/aggregators/core/inboundEvent.service'
import { connectTotalPass, disconnectPassProvider } from '@/services/aggregators/passIntegrations.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { fakeAdapter } from '../../unit/services/aggregators/fakeAdapter'

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

const RUN = Date.now()

describe('Conector de pases — desconectar con bajas fallidas (integration, real DB)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  let connId: string
  let sessionId: string

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: 'ITEST Pases Desconectar Org', email: `itest-pases-disc-${RUN}@test.com`, phone: '5550000000' },
    })
    orgId = org.id
    const venue = await prisma.venue.create({
      data: {
        name: 'ITEST Pases Desconectar',
        slug: `itest-pases-disc-${RUN}`,
        organizationId: org.id,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
    })
    venueId = venue.id
    const category = await prisma.menuCategory.create({ data: { venueId: venue.id, name: 'Clases', slug: `clases-disc-${RUN}` } })
    const product = await prisma.product.create({
      data: {
        venueId: venue.id,
        sku: `DISC-${RUN}`,
        name: 'Barre',
        type: 'CLASS',
        categoryId: category.id,
        price: new Prisma.Decimal(180),
      },
    })
    const startsAt = new Date(Date.now() + 48 * 3600_000)
    sessionId = (
      await prisma.classSession.create({
        data: {
          venueId: venue.id,
          productId: product.id,
          startsAt,
          endsAt: new Date(startsAt.getTime() + 3600_000),
          duration: 60,
          capacity: 10,
        },
      })
    ).id
    const c = await prisma.aggregatorConnection.create({
      data: {
        venueId: venue.id,
        provider: 'TOTALPASS',
        externalPlaceId: `place-disc-${RUN}`,
        webhookToken: `tok-disc-${RUN}`,
        status: 'ACTIVE',
      },
    })
    connId = c.id
    // Ya desligada (el primer clic de Desconectar), pero su ocurrencia sigue viva allá y su baja murió (DEAD_LETTER).
    await prisma.aggregatorSessionLink.create({
      data: {
        connectionId: c.id,
        venueId: venue.id,
        classSessionId: sessionId,
        externalOccurrenceId: `occ-disc-${RUN}`,
        publishedStartsAt: startsAt,
        live: true,
      },
    })
    await prisma.aggregatorOutbox.create({
      data: {
        venueId: venue.id,
        connectionId: c.id,
        operation: 'SYNC_SESSION',
        classSessionId: sessionId,
        coalesceKey: `SYNC_SESSION:${c.id}:${sessionId}`,
        status: 'DEAD_LETTER',
        attempts: 6,
        lastError: 'HTTP_500: caído',
      },
    })
  })

  afterAll(async () => {
    const step = (fn: () => Promise<unknown>) => fn().catch(() => {})
    if (venueId) {
      await step(() => prisma.aggregatorOutbox.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorSessionLink.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorBooking.deleteMany({ where: { venueId } }))
      await step(() => prisma.reservation.deleteMany({ where: { venueId } }))
      await step(() => prisma.aggregatorConnection.deleteMany({ where: { venueId } }))
      await step(() => prisma.classSession.deleteMany({ where: { venueId } }))
      await step(() => prisma.product.deleteMany({ where: { venueId } }))
      await step(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
      await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
    }
    if (orgId) await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  })

  const rows = () =>
    prisma.aggregatorOutbox.findMany({
      where: { coalesceKey: `SYNC_SESSION:${connId}:${sessionId}` },
      select: { status: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 10,
    })

  // C5 (P1-5)
  it('baja en DEAD_LETTER ⇒ el clic la re-encola y lo dice; el siguiente espera la nueva; ya dada de baja ⇒ desconecta', async () => {
    await expect(disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())).rejects.toMatchObject({
      statusCode: 409,
      code: 'PASS_DISCONNECT_BLOCKED',
      message:
        'No pudimos quitar 1 clase de TotalPass; la volvimos a intentar. Si sigue, bórrala desde su portal y vuelve a presionar Desconectar.',
    })
    expect((await rows()).map(r => r.status)).toEqual(['DEAD_LETTER', 'PENDING'])
    expect((await prisma.aggregatorConnection.findUniqueOrThrow({ where: { id: connId } })).status).toBe('ACTIVE')

    // Segundo clic con la baja nueva todavía en camino: espera (sin otra fila: se junta con la PENDING).
    await expect(disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())).rejects.toMatchObject({
      code: 'PASS_DISCONNECT_BLOCKED',
      message: 'Todavía no se puede desconectar TotalPass: 1 clase todavía publicada (espera unos minutos a que se dé de baja).',
    })
    expect((await rows()).map(r => r.status)).toEqual(['DEAD_LETTER', 'PENDING'])

    // El worker la dio de baja: el siguiente clic desconecta.
    await prisma.aggregatorSessionLink.updateMany({ where: { connectionId: connId }, data: { live: false } })
    await expect(disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())).resolves.toBeUndefined()
    expect(await prisma.aggregatorConnection.findUniqueOrThrow({ where: { id: connId } })).toMatchObject({
      status: 'REVOKED',
      credentialCiphertext: null,
      externalPlaceId: null,
    })
    // 🔴 La URL que TotalPass guarda de esta sucursal ya no es de nadie: si aquí se conecta otra, no recibe los avisos de la vieja.
    expect(await resolveConnectionByToken('TOTALPASS', `tok-disc-${RUN}`)).toBeNull()
  })

  // hz:a9278bba:D13 — la URL identifica a la sucursal: una ventana vieja no puede activar la conexión con una URL que ya no vale.
  it.each([
    ['sigue a medias', false], // primero: las dos ventanas van por PENDING y sólo el token las distingue
    ['ya terminó', true],
  ])(
    'desconectar y volver a conectar mientras otra ventana conectaba (la nueva %s) ⇒ la vieja recibe 409 y no activa nada',
    async (_caso, termina) => {
      const baseUrl = env.BASE_URL
      ;(env as { BASE_URL?: string }).BASE_URL = 'https://api.test'
      const suscritas: string[] = []
      let enMedio: (() => Promise<unknown>) | null = async () => {
        await disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())
        return connectTotalPass(venueId!, 'llave-nueva', null).catch(e => (termina ? Promise.reject(e) : undefined))
      }
      const setup = jest.fn(async (_c: unknown, urls: { booking: string }) => {
        const otra = enMedio
        enMedio = null
        if (otra) await otra()
        suscritas.push(urls.booking)
        // Sólo la nueva puede quedarse a medias: su fila sigue PENDING cuando la vieja quiere activar.
        if (!otra && !termina) return { ok: false as const, retryable: true, code: 'HTTP_500', message: 'caído' }
        return { ok: true as const, externalPlaceId: `place-2-${RUN}`, externalPlaceName: 'Dos', data: { plans: [] } }
      })
      const identify = jest.fn().mockResolvedValue({ ok: true, externalPlaceId: `place-2-${RUN}`, externalPlaceName: 'Dos' })
      const spy = jest.spyOn(registry, 'adapterFor').mockReturnValue(fakeAdapter({ identify, setup } as any))
      try {
        await expect(connectTotalPass(venueId!, 'llave-vieja', null)).rejects.toMatchObject({ code: 'PASS_CONNECT_INTERRUPTED' })
        const c = await prisma.aggregatorConnection.findUniqueOrThrow({ where: { id: connId } })
        expect(c.status).toBe(termina ? 'ACTIVE' : 'PENDING')
        // Suscribir reemplaza la anterior: la vieja llegó de última, así que al final se vuelve a dejar la que vale.
        expect(suscritas.map(u => u.includes(`/${c.webhookToken}/`))).toEqual([true, false, true])
      } finally {
        spy.mockRestore()
        ;(env as { BASE_URL?: string }).BASE_URL = baseUrl
      }
    },
  )

  describe('apagar la confirmación allá y luego revocar', () => {
    const LLAVE = 'llave-inventada-0000'
    let adapter: ReturnType<typeof fakeAdapter>

    /** Conectada otra vez, con llave, sin ligas ni clases publicadas: lista para desconectarse. */
    beforeEach(async () => {
      adapter = fakeAdapter()
      jest.spyOn(registry, 'adapterFor').mockImplementation(() => adapter)
      ;(logAction as jest.Mock).mockClear()
      await prisma.aggregatorSessionLink.updateMany({ where: { connectionId: connId }, data: { live: false } })
      await prisma.aggregatorConnection.update({
        where: { id: connId },
        data: { status: 'ACTIVE', externalPlaceId: `place-disc-${RUN}`, credentialCiphertext: encryptCredential(LLAVE) },
      })
    })
    afterEach(() => jest.restoreAllMocks())

    const connection = () => prisma.aggregatorConnection.findUniqueOrThrow({ where: { id: connId } })
    const trails = () => (logAction as jest.Mock).mock.calls.map(c => c[0]).filter(a => a.action === 'PASS_INTEGRATION_DISCONNECTED')
    /** Todos los que llaman a TotalPass se esperan aquí hasta que lleguen `n`: la carrera ocurre siempre, no por suerte. */
    const barrier = (n: number) => {
      let open!: () => void
      const all = new Promise<void>(resolve => (open = resolve))
      let waiting = 0
      return async () => {
        if (++waiting === n) open()
        await all
      }
    }

    it.each(['ACTIVE', 'REVOKED'] as const)(
      '%s: dos «Desconectar» a la vez ⇒ una sola desconexión, y los dos terminan bien',
      async status => {
        await prisma.aggregatorConnection.update({ where: { id: connId }, data: { status } })
        const together = barrier(2)
        adapter.teardown.mockImplementation(async () => {
          await together()
          return { ok: true }
        })
        const press = () => disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())
        await expect(Promise.all([press(), press()])).resolves.toEqual([undefined, undefined])
        expect(await connection()).toMatchObject({ status: 'REVOKED', credentialCiphertext: null, externalPlaceId: null })
        expect(trails()).toHaveLength(1)
        expect(adapter.undoTeardown).not.toHaveBeenCalled()
      },
    )

    // El panel borra la respuesta de Desconectar si la conexión cambió de estado o de fecha: el aviso no puede mover ninguno.
    it('TotalPass rechaza la llave ⇒ queda la nota con el mismo estado, fecha y llave; el segundo clic sí la desconecta', async () => {
      adapter.teardown.mockResolvedValue({ ok: false, retryable: false, code: 'UNAUTHORIZED', message: '401' })
      const before = await connection()
      const press = () => disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())
      await expect(press()).rejects.toMatchObject({ statusCode: 409, code: 'PASS_DISCONNECT_BLOCKED' })
      const noted = await connection()
      expect(noted).toMatchObject({ status: before.status, updatedAt: before.updatedAt, webhookToken: before.webhookToken })
      expect(noted.lastError).toMatch(/está negando las reservas de tu sucursal/)
      expect(decryptCredential(noted.credentialCiphertext)).toBe(LLAVE)
      expect(trails()).toHaveLength(0)

      await expect(press()).resolves.toBeUndefined()
      expect(await connection()).toMatchObject({ status: 'REVOKED', credentialCiphertext: null, lastError: null })
      expect(trails()).toEqual([expect.objectContaining({ data: { provider: 'TOTALPASS', teardown: 'UNAUTHORIZED' } })])
    })

    it('TotalPass no contesta ⇒ sigue conectada, con su llave; al volver, el siguiente clic la desconecta', async () => {
      adapter.teardown.mockResolvedValueOnce({ ok: false, retryable: true, code: 'TIMEOUT', message: 'no respondió' })
      await expect(disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())).rejects.toMatchObject({
        statusCode: 409,
        code: 'PASS_DISCONNECT_BLOCKED',
      })
      const kept = await connection()
      expect(kept).toMatchObject({ status: 'ACTIVE', externalPlaceId: `place-disc-${RUN}` })
      expect(decryptCredential(kept.credentialCiphertext)).toBe(LLAVE)

      await expect(disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())).resolves.toBeUndefined()
      expect(adapter.teardown.mock.calls.map(c => c[0].credential)).toEqual([LLAVE, LLAVE])
      expect((await connection()).status).toBe('REVOKED')
    })

    it('una reserva entra entre la llamada y la revocación ⇒ no se pierde: la conexión sigue viva para atenderla', async () => {
      const startsAt = new Date(Date.now() + 24 * 3600_000)
      const endsAt = new Date(startsAt.getTime() + 3600_000)
      let reservationId = ''
      adapter.teardown.mockImplementationOnce(async () => {
        const reservation = await prisma.reservation.create({
          data: {
            venueId: venueId!,
            confirmationCode: `DISC-${RUN}`,
            classSessionId: sessionId,
            startsAt,
            endsAt,
            blockedEndsAt: endsAt,
            duration: 60,
            status: 'CONFIRMED',
            channel: 'THIRD_PARTY',
            partySize: 1,
          },
        })
        reservationId = reservation.id
        await prisma.aggregatorBooking.create({
          data: {
            connectionId: connId,
            venueId: venueId!,
            provider: 'TOTALPASS',
            reservationId,
            classSessionId: sessionId,
            externalBookingId: `slot-disc-${RUN}`,
            externalUserId: `U${RUN}`,
            decision: 'ACCEPTED',
          },
        })
        return { ok: true }
      })
      await expect(disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())).rejects.toMatchObject({
        code: 'PASS_DISCONNECT_BLOCKED',
        message: 'Todavía no se puede desconectar TotalPass: 1 reserva de socio próxima o en curso.',
      })
      const kept = await connection()
      expect(kept.status).toBe('ACTIVE')
      expect(decryptCredential(kept.credentialCiphertext)).toBe(LLAVE)
      expect((await prisma.reservation.findUniqueOrThrow({ where: { id: reservationId } })).status).toBe('CONFIRMED')
      expect(adapter.undoTeardown.mock.calls.map(c => c[0].credential)).toEqual([LLAVE]) // sigue ACTIVE: se vuelve a prender

      // Con la reserva todavía viva, el siguiente clic ya ni llama a TotalPass; al cancelarse, desconecta.
      await expect(disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())).rejects.toMatchObject({
        code: 'PASS_DISCONNECT_BLOCKED',
      })
      expect(adapter.teardown).toHaveBeenCalledTimes(1)
      await prisma.reservation.update({ where: { id: reservationId }, data: { status: 'CANCELLED' } })
      await expect(disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())).resolves.toBeUndefined()
      expect(adapter.teardown).toHaveBeenCalledTimes(2)
      expect(adapter.undoTeardown).toHaveBeenCalledTimes(1)
      expect((await connection()).status).toBe('REVOKED')
    })

    it('pegan otra llave entre la llamada y la revocación ⇒ no se borra la llave nueva', async () => {
      adapter.teardown.mockImplementationOnce(async () => {
        await prisma.aggregatorConnection.update({
          where: { id: connId },
          data: { credentialCiphertext: encryptCredential('llave-nueva-0000') },
        })
        return { ok: true }
      })
      await expect(disconnectPassProvider(venueId!, 'TOTALPASS', null, new Date())).rejects.toMatchObject({
        message: 'La conexión cambió mientras se desconectaba. Recarga y vuelve a intentar.',
      })
      const kept = await connection()
      expect(kept.status).toBe('ACTIVE')
      expect(decryptCredential(kept.credentialCiphertext)).toBe('llave-nueva-0000')
      expect(trails()).toHaveLength(0)
      expect(adapter.undoTeardown.mock.calls.map(c => c[0].credential)).toEqual(['llave-nueva-0000'])
    })
  })
})
