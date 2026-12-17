import { readFileSync } from 'fs'
import path from 'path'
import { PaymentMethod } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { normalizeTenderName } from '@/services/dashboard/tenderType.dashboard.service'

// hz:e1c9f36f:D4: los tipos de pago que el canal creó ANTES de nacer con la 31 la reciben al publicar. Los que hizo o decidió el dueño, no.
const SQL = readFileSync(path.join(process.cwd(), 'prisma/migrations/20261216190000_forma_sat_de_los_canales/migration.sql'), 'utf8')

describe('migración: la forma del SAT de los canales de pedidos', () => {
  let orgId: string
  const venues: string[] = []

  const negocio = async () => {
    const slug = `fs-${Date.now()}-${venues.length}`
    const v = await prisma.venue.create({ data: { organizationId: orgId, name: slug, slug } })
    venues.push(v.id)
    return v.id
  }
  /** Un tipo de pago con su historial: `formas` = la forma de cada revisión; `autor` = quién lo creó (`null` = el canal). */
  const tipo = async (venueId: string, name: string, autor: string | null, formas: (string | null)[] = [null], comision?: string) => {
    const t = await prisma.venueTenderType.create({
      data: {
        venueId,
        name,
        normalizedName: normalizeTenderName(name),
        baseMethod: PaymentMethod.OTHER,
        captureTip: false,
        showOnPos: autor !== null,
        commissionPercent: comision,
        satFormaPago: formas[formas.length - 1],
        revision: formas.length,
      },
    })
    for (const [i, satFormaPago] of formas.entries())
      await prisma.venueTenderTypeRevision.create({
        data: {
          venueId,
          tenderTypeId: t.id,
          revision: i + 1,
          name,
          countsAsPhysicalCash: false,
          captureTip: false,
          commissionPercent: comision,
          satFormaPago,
          createdBy: i === 0 ? autor : 'dueno',
        },
      })
    return t.id
  }
  const ver = (id: string) =>
    prisma.venueTenderType.findUniqueOrThrow({ where: { id }, include: { revisions: { orderBy: { revision: 'asc' } } } })

  beforeAll(async () => {
    const org = await prisma.organization.create({ data: { name: 'Org fs', email: `fs${Date.now()}@t.mx`, phone: '5555555555' } })
    orgId = org.id
  })
  afterAll(async () => {
    if (!orgId || venues.length === 0) return
    await prisma.venueTenderTypeRevision.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venueTenderType.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venue.deleteMany({ where: { id: { in: venues } } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('el que creó el canal y nunca tuvo forma recibe la 31 con una revisión NUEVA; correrla otra vez no cambia nada', async () => {
    const v = await negocio()
    const rappi = await tipo(v, 'Rappi', null)
    const uber = await tipo(v, 'Uber Eats', null, [null, null], '28.5') // el dueño sólo le puso su comisión
    await prisma.$executeRawUnsafe(SQL)
    await prisma.$executeRawUnsafe(SQL)

    const r = await ver(rappi)
    expect([r.satFormaPago, r.revision]).toEqual(['31', 2])
    expect(r.revisions.map(x => [x.revision, x.satFormaPago])).toEqual([
      [1, null], // el historial no se reescribe
      [2, '31'],
    ])
    expect(r.revisions[1].id).toMatch(/^c[a-z0-9]{24}$/)
    const u = await ver(uber)
    expect([u.satFormaPago, u.revision, u.commissionPercent?.toString()]).toEqual(['31', 3, '28.5'])
    expect(u.revisions[2].commissionPercent?.toString()).toBe('28.5')
  })

  it('NO toca: el que hizo el dueño a mano, el que el dueño dejó «No facturable» después de tener forma, Deliverect, ni otro nombre', async () => {
    const v = await negocio()
    const aMano = await tipo(v, 'Uber Eats', 'dueno')
    const quitada = await tipo(v, 'Rappi', null, [null, '31', null])
    const puesta = await tipo(v, 'DiDi Food', null, [null, '03'])
    const deliverect = await tipo(v, 'Deliverect', null) // todavía no revierte un pedido cancelado afuera
    const otro = await tipo(v, 'Vale de despensa', null)
    await prisma.$executeRawUnsafe(SQL)
    expect(
      (await Promise.all([aMano, quitada, puesta, deliverect, otro].map(ver))).map(t => [t.name, t.satFormaPago, t.revisions.length]),
    ).toEqual([
      ['Uber Eats', null, 1],
      ['Rappi', null, 3],
      ['DiDi Food', '03', 2],
      ['Deliverect', null, 1],
      ['Vale de despensa', null, 1],
    ])
  })
})
