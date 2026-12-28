/**
 * Integration (REAL DB) — dos personas (o el reloj) mueven la pausa del mismo canal a la vez (hz:8e9e1f77:D2, Codex r3).
 * El proveedor se sustituye por una tienda de mentira que obedece cuando la petición LLEGA, y las carreras se intercalan de verdad.
 */
import prisma from '@/utils/prismaClient'
import * as adapterRegistry from '@/services/delivery-channels/core/adapterRegistry'
import {
  cancelarSnooze,
  pauseChannelLink,
  renovarPausas,
  snoozeChannelLink,
} from '@/services/delivery-channels/core/deliveryChannelLink.service'

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))

describe.each(['UBER_EATS', 'RAPPI'] as const)('la pausa de un canal de %s, de una en una', provider => {
  const n = `${provider}-${Date.now()}`
  let orgId: string, venueId: string, id: string
  /** Lo que ve el cliente en la app, y cómo contesta a cada petición (en orden): demora y si la acepta. */
  let abierta: boolean, guion: { ms: number; ok: boolean }[], recibidas: boolean[], tienda: string, alLlamar: () => void

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: `Org ${n}`, email: `${n}@t.mx`, phone: '5555555555' } })).id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V ${n}`, slug: `v-${n}`.toLowerCase() } })).id
  })
  beforeEach(async () => {
    abierta = true
    guion = []
    recibidas = []
    tienda = `t-${n}-${Math.random()}`
    alLlamar = () => undefined
    jest.spyOn(adapterRegistry, 'hasAdapter').mockReturnValue(true)
    jest.spyOn(adapterRegistry, 'adapterFor').mockReturnValue({
      pausaConVencimiento: provider === 'UBER_EATS',
      setStoreStatus: async (paused: boolean, deQuien: string) => {
        if (deQuien !== tienda) return { ok: true, status: 200, raw: '' } // otro canal pausado de la misma base
        alLlamar()
        const { ms, ok } = guion.shift() ?? { ms: 0, ok: true }
        await sleep(ms)
        recibidas.push(paused)
        if (ok) abierta = !paused
        return { ok, status: ok ? 200 : 503, raw: '' }
      },
    } as never)
    const link = await prisma.deliveryChannelLink.create({
      data: { venueId, provider, externalLocationId: tienda, webhookSecret: 'x', status: 'ACTIVE' },
    })
    id = link.id
  })
  afterEach(async () => {
    jest.restoreAllMocks()
    if (!venueId) return
    await prisma.deliveryChannelLink.deleteMany({ where: { venueId } })
  })
  afterAll(async () => {
    if (!venueId) return
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.delete({ where: { id: venueId } })
    await prisma.organization.delete({ where: { id: orgId } })
  })
  const panel = () => prisma.deliveryChannelLink.findUniqueOrThrow({ where: { id }, select: { status: true, snoozedUntil: true } })

  it('🔴 cocina cancela «Me saturé» antes de que la app confirme: quedan abiertos los dos', async () => {
    guion = [{ ms: 150, ok: true }]
    const pausa = snoozeChannelLink(venueId, id, 20)
    await sleep(50)
    await Promise.all([pausa, cancelarSnooze(venueId, id)])
    expect({ abierta, ...(await panel()) }).toEqual({ abierta: true, status: 'ACTIVE', snoozedUntil: null })
  })

  it('🔴 cocina no reabre la pausa del dueño, aunque la app rechace los 20 minutos que pidió otra persona', async () => {
    await pauseChannelLink(venueId, id, true)
    guion = [{ ms: 150, ok: false }]
    const pausa = snoozeChannelLink(venueId, id, 20)
    await sleep(50)
    const [a, b] = await Promise.allSettled([pausa, cancelarSnooze(venueId, id)])
    expect([a.status, b.status]).toEqual(['rejected', 'rejected'])
    expect({ abierta, ...(await panel()) }).toEqual({ abierta: false, status: 'PAUSED', snoozedUntil: null })
  })

  it('🔴 si la app rechaza las dos pausas, el canal queda activo', async () => {
    guion = [
      { ms: 100, ok: false },
      { ms: 200, ok: false },
    ]
    const dueno = pauseChannelLink(venueId, id, true)
    await sleep(50)
    const r = await Promise.allSettled([dueno, snoozeChannelLink(venueId, id, 20)])
    expect(r.map(x => x.status)).toEqual(['rejected', 'rejected'])
    expect({ abierta, ...(await panel()) }).toEqual({ abierta: true, status: 'ACTIVE', snoozedUntil: null })
  })

  if (provider === 'UBER_EATS')
    it('🔴 el dueño lo prende mientras se renueva la pausa: la app acaba abierta', async () => {
      await pauseChannelLink(venueId, id, true)
      guion = [{ ms: 150, ok: true }]
      const empezo = new Promise<void>(r => (alLlamar = r))
      const renovacion = renovarPausas()
      await empezo
      await Promise.all([renovacion, pauseChannelLink(venueId, id, false)])
      expect({ abierta, ...(await panel()) }).toEqual({ abierta: true, status: 'ACTIVE', snoozedUntil: null })
      expect(recibidas).toEqual([true, true, false])
    })
})
