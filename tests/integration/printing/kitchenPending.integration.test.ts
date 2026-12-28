/** hz:ffa5d034:D3 — contra Postgres de verdad: la última lista de cada aparato manda, y una vieja que llega tarde no la pisa. */
import prisma from '@/utils/prismaClient'
import { getKitchenPendingAlerts, reportKitchenPending } from '@/services/printing/kitchenPending.service'

const SUF = `kpend_${Date.now()}`
let orgId: string
let venueId: string
let otroVenue: string

const lista = (rev: number, ...folios: string[]) => ({
  deviceId: 'tablet-1',
  rev,
  stations: folios.length
    ? [
        {
          station: 'Cocina',
          total: folios.length,
          cause: 'La impresora no contesta',
          tickets: folios.map(orderNumber => ({ orderNumber, place: 'Mesa 5', ageSeconds: 60, items: [{ name: 'Taco', quantity: 2 }] })),
        },
      ]
    : [],
})
const folios = async (v = venueId) => (await getKitchenPendingAlerts(v)).alerts.flatMap(a => a.tickets.map(t => t.orderNumber))

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: SUF, email: `${SUF}@test.local`, phone: '0000000000' } })
  orgId = org.id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V1 ${SUF}`, slug: `v1-${SUF}` } })).id
  otroVenue = (await prisma.venue.create({ data: { organizationId: orgId, name: `V2 ${SUF}`, slug: `v2-${SUF}` } })).id
})

afterEach(async () => {
  if (!venueId) return
  await prisma.kitchenPendingReport.deleteMany({ where: { venueId: { in: [venueId, otroVenue] } } })
})

afterAll(async () => {
  if (!orgId) return
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  await prisma.organization.delete({ where: { id: orgId } })
})

describe('reportKitchenPending', () => {
  it('la segunda comanda de la misma cuenta también se ve, y el aviso se quita con la lista vacía', async () => {
    await reportKitchenPending(venueId, lista(1, '12'))
    await reportKitchenPending(venueId, lista(2, '12', '12'))
    expect(await folios()).toEqual(['12', '12'])
    await reportKitchenPending(venueId, lista(3))
    expect(await folios()).toEqual([])
  })

  it('una lista vieja que llega después de la vacía no revive el aviso, y dice en qué revisión va', async () => {
    await reportKitchenPending(venueId, lista(5))
    expect(await reportKitchenPending(venueId, lista(4, '12'))).toEqual({ accepted: false, rev: 5 })
    expect(await folios()).toEqual([])
  })

  it('dos primeras listas a la vez: queda la más nueva, en una sola fila', async () => {
    for (let i = 0; i < 10; i++) {
      await prisma.kitchenPendingReport.deleteMany({ where: { venueId } })
      await Promise.all([reportKitchenPending(venueId, lista(1, 'vieja')), reportKitchenPending(venueId, lista(2, 'nueva'))])
      expect(await folios()).toEqual(['nueva'])
      expect(await prisma.kitchenPendingReport.count({ where: { venueId } })).toBe(1)
    }
  })

  it('una edad negativa no deja una falla en el futuro', async () => {
    const l = lista(1, '12')
    l.stations[0].tickets[0].ageSeconds = -7200
    await reportKitchenPending(venueId, l)
    const [a] = (await getKitchenPendingAlerts(venueId)).alerts
    expect(Date.parse(a.since)).toBeLessThanOrEqual(Date.now())
  })

  it('lo de una sucursal no se ve en otra', async () => {
    await reportKitchenPending(venueId, lista(1, '12'))
    expect(await folios(otroVenue)).toEqual([])
  })
})
