/**
 * Planes libres P3b, contra Postgres: `titularesPorPlan` cuenta cada negocio UNA vez por plan (aunque tenga una prueba y un prepago
 * seguidos), sólo con su contrato vivo, y sin los negocios cerrados. La consulta entera (también la parte híbrida) corre aquí.
 */
import prisma from '@/utils/prismaClient'
import { titularesPorPlan } from '@/services/billing/planOfferImpacto'

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const PLAN = `BASICO_T${stamp}`
const OTRO = `OTRO_T${stamp}`
let n = 0
const ids = { orgs: [] as string[], venues: [] as string[] }

afterAll(async () => {
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.$disconnect()
})

async function negocio(status: 'ACTIVE' | 'CLOSED' = 'ACTIVE') {
  const id = `tit-${stamp}-${++n}`
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, status } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue.id
}

const contrato = (venueId: string, tipo: string, desde: number, hasta: number, planId = PLAN, extra: { endedAt?: Date } = {}) =>
  prisma.contratoLocal.create({
    data: {
      venueId,
      tipo,
      planId,
      ofertaNumero: 1,
      featureCodes: [],
      startsAt: new Date(Date.now() + desde * DIA),
      endsAt: new Date(Date.now() + hasta * DIA),
      ...extra,
    },
  })

it('cuenta cada negocio una vez, sólo con contrato vivo y sin los cerrados; un plan sin titulares no sale', async () => {
  const conPruebaYPrepago = await negocio()
  await contrato(conPruebaYPrepago, 'PRUEBA', -40, -10)
  await contrato(conPruebaYPrepago, 'PREPAGO', -10, 20)
  await contrato(conPruebaYPrepago, 'CORTESIA', -5, 5)
  const otro = await negocio()
  await contrato(otro, 'PREPAGO', -1, 30)
  const terminado = await negocio()
  await contrato(terminado, 'PREPAGO', -10, 20, PLAN, { endedAt: new Date() })
  const vencido = await negocio()
  await contrato(vencido, 'PREPAGO', -40, -1)
  const cerrado = await negocio('CLOSED')
  await contrato(cerrado, 'PREPAGO', -1, 30)
  const deOtroPlan = await negocio()
  await contrato(deOtroPlan, 'PREPAGO', -1, 30, OTRO)

  const titulares = await titularesPorPlan([PLAN, OTRO, `NADIE_T${stamp}`])
  expect(Object.fromEntries(titulares)).toEqual({ [PLAN]: 2, [OTRO]: 1 })
  expect(await titularesPorPlan([])).toEqual(new Map())
})
