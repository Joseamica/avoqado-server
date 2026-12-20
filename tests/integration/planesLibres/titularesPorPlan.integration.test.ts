/**
 * Planes libres P3b, contra Postgres: `titularesPorPlan` cuenta cada negocio UNA vez por plan (aunque tenga una prueba y un prepago
 * seguidos), sólo con su contrato vivo, y sin los negocios cerrados. La consulta entera (también la parte híbrida) corre aquí, con las
 * condiciones de cobertura del estado común (Codex b2-s1 r1 #4): gracia de 3 días, nada que empiece después, el híbrido con su periodo.
 */
import prisma from '@/utils/prismaClient'
import { titularesPorPlan } from '@/services/billing/planOfferImpacto'

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const PLAN = `BASICO_T${stamp}`
const OTRO = `OTRO_T${stamp}`
let n = 0
const ids = { orgs: [] as string[], venues: [] as string[] }
const hib = { campaign: [] as string[], publication: [] as string[], purchase: [] as string[], contract: [] as string[] }

afterAll(async () => {
  // La compra y la publicación son inmutables por trigger: se borran con los triggers apagados SÓLO en esta transacción y SÓLO por los
  // ids que creó esta suite (el patrón de planesPorVersion).
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.hybridPaymentPeriod.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridContract.deleteMany({ where: { id: { in: hib.contract } } })
    await tx.hybridPurchase.deleteMany({ where: { id: { in: hib.purchase } } })
    await tx.hybridOfferPublication.deleteMany({ where: { id: { in: hib.publication } } })
    await tx.hybridCampaign.deleteMany({ where: { id: { in: hib.campaign } } })
  })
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

const contrato = (
  venueId: string,
  tipo: string,
  desde: number,
  hasta: number,
  planId = PLAN,
  extra: { endedAt?: Date; prorrogaDe?: string } = {},
) =>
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

/** Un contrato de tarjeta v2 del plan; con `periodo`, su factura pagada que cubre de `desde` a `hasta` días (y lo nombra o no). */
async function conTarjeta(venueId: string, planId: string, periodo?: { desde: number; hasta: number; loNombra?: boolean }) {
  const key = `tit-h-${stamp}-${++n}`
  const definition = { schemaVersion: 1 }
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key,
      name: key,
      draftDefinition: definition,
      startsAt: new Date(Date.now() - 30 * DIA),
      endsAt: new Date(Date.now() + 30 * DIA),
      capacity: 5,
      audience: 'ALL',
      createdById: 'qa',
    },
  })
  const publication = await prisma.hybridOfferPublication.create({
    data: {
      campaignId: campaign.id,
      version: 1,
      name: key,
      definition,
      definitionHash: 'c'.repeat(64),
      includedFeatureCodes: [],
      createdById: 'qa',
    },
  })
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: 'qa',
      quote: { schemaVersion: 1, featureCodes: [] },
      quoteHash: key,
      quoteExpiresAt: new Date(Date.now() + DIA),
      status: 'COMPLETED',
      stripeSubscriptionId: `sub_${key}`,
    },
  })
  const contract = await prisma.hybridContract.create({
    data: {
      venueId,
      purchaseId: purchase.id,
      publicationId: publication.id,
      stripeSubscriptionId: `sub_${key}`,
      stripeItemId: `si_${key}`,
      featureCodes: [],
      planTier: 'PRO',
      planId,
      ofertaNumero: 1,
      startsAt: new Date(Date.now() - 10 * DIA),
    },
  })
  hib.campaign.push(campaign.id)
  hib.publication.push(publication.id)
  hib.purchase.push(purchase.id)
  hib.contract.push(contract.id)
  if (periodo)
    await prisma.hybridPaymentPeriod.create({
      data: {
        venueId,
        stripeSubscriptionId: `sub_${key}`,
        stripeInvoiceId: `in_${key}`,
        startsAt: new Date(Date.now() + periodo.desde * DIA),
        endsAt: new Date(Date.now() + periodo.hasta * DIA),
        fundedAmount: '499.00',
        composition: [{ contractId: periodo.loNombra === false ? 'otro-contrato' : contract.id, itemId: `si_${key}`, amount: '499.00' }],
      },
    })
}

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
  await contrato(vencido, 'PREPAGO', -40, -4)
  // Codex r1 #4: en sus 3 días de gracia sigue teniendo el plan; un prepago que empieza después y una prórroga ya terminada, no.
  const enGracia = await negocio()
  await contrato(enGracia, 'PREPAGO', -40, -1)
  const futuro = await negocio()
  await contrato(futuro, 'PREPAGO', 5, 35)
  const prorrogaTerminada = await negocio()
  const loProrrogado = await contrato(prorrogaTerminada, 'PREPAGO', -40, -10)
  await contrato(prorrogaTerminada, 'PRORROGA', -10, -1, PLAN, { prorrogaDe: loProrrogado.id })
  const cerrado = await negocio('CLOSED')
  await contrato(cerrado, 'PREPAGO', -1, 30)
  const deOtroPlan = await negocio()
  await contrato(deOtroPlan, 'PREPAGO', -1, 30, OTRO)
  // Con tarjeta: cuenta con su periodo pagado que cubre hoy; sin su primer cobro, o con un periodo que no lo nombra, no.
  await conTarjeta(await negocio(), OTRO, { desde: -10, hasta: 20 })
  await conTarjeta(await negocio(), OTRO)
  await conTarjeta(await negocio(), OTRO, { desde: -10, hasta: 20, loNombra: false })

  const titulares = await titularesPorPlan([PLAN, OTRO, `NADIE_T${stamp}`])
  expect(Object.fromEntries(titulares)).toEqual({ [PLAN]: 3, [OTRO]: 2 })
  expect(await titularesPorPlan([])).toEqual(new Map())
})
