/** hz:3d4be3d8:D1 · Contratos, precios y promociones: el asistente no pide un «sí» para algo que el SERVIDOR rechaza. */
jest.mock('@/services/launchCampaigns/launchCampaignStripe.service', () => ({
  ...jest.requireActual('@/services/launchCampaigns/launchCampaignStripe.service'),
  // Los montos salen del precio que tiene Stripe: aquí sólo importa si se puede crear.
  previewLaunchOffer: async () => ({ problems: [] }),
}))

import { registerHybridBillingTools } from '@/mcp/tools/hybridBilling'
import { registerLaunchCampaignTools } from '@/mcp/tools/launchCampaigns'
import { VIGENCIA_AL_REVES } from '@/services/launchCampaigns/launchCampaign.schema'
import prisma from '@/utils/prismaClient'
import type { Prisma } from '@prisma/client'
import { definicionV2DePrueba } from '../../../__helpers__/planOfferFixtures'
import { mundoDelAsistente } from './_mundo'
import { sinSiEnVano } from './_sinSiEnVano'

const PUNTERO = { id: 'vigente' }
const abierta = process.env.HYBRID_BILLING_ENABLED
let punteroAntes: { pendingVersionId: string | null } | null = null
beforeAll(async () => {
  process.env.HYBRID_BILLING_ENABLED = 'true'
  punteroAntes = await prisma.planOfferPointer.findUnique({ where: PUNTERO, select: { pendingVersionId: true } })
})
afterAll(async () => {
  if (abierta === undefined) delete process.env.HYBRID_BILLING_ENABLED
  else process.env.HYBRID_BILLING_ENABLED = abierta
  if (punteroAntes) await prisma.planOfferPointer.update({ where: PUNTERO, data: punteroAntes })
  else await prisma.planOfferPointer.deleteMany({ where: PUNTERO })
  if (!mundo.m) return
  const { venueId, owner: createdById } = mundo.m
  await prisma.launchCampaign.deleteMany({ where: { createdById } })
  // Lo publicado y lo contratado no se borra: en esta base desechable se quita con los disparadores apagados, SÓLO lo sembrado.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.hybridBillingOperation.deleteMany({ where: { purchase: { venueId } } })
    await tx.hybridContract.deleteMany({ where: { venueId } })
    await tx.hybridPurchase.deleteMany({ where: { venueId } })
    await tx.hybridOfferPublication.deleteMany({ where: { createdById } })
    await tx.hybridCampaign.deleteMany({ where: { createdById } })
    await tx.hybridPromotionGroup.deleteMany({ where: { createdById } })
    await tx.planOfferVersion.deleteMany({ where: { createdById } })
  })
})
const mundo = mundoDelAsistente(
  'sin-si-plataforma',
  (s, scope) => {
    registerHybridBillingTools(s, scope)
    registerLaunchCampaignTools(s, scope)
  },
  { isSuperAdmin: true },
)

const DIA = 86_400_000
const en = (dias: number) => new Date(Date.now() + dias * DIA)
let n = 0
const terminos = (price: number) => ({
  ...{ currency: 'MXN', interval: 'MONTHLY', price, taxIncluded: true, promotionCycles: null, renewal: { kind: 'SAME_PRICE' } },
})
const funciones = (price: number, ...featureCodes: string[]) => ({
  schemaVersion: 1,
  kind: 'FEATURES',
  featureCodes,
  terms: terminos(price),
})
const LEALTAD = funciones(290, 'LOYALTY_PROGRAM')

/** Una oferta publicada, con su publicación. */
async function oferta(definition: Prisma.InputJsonObject, datos: Partial<Prisma.HybridCampaignUncheckedCreateInput> = {}) {
  const clave = `${mundo.m.key}-${++n}`
  const createdById = mundo.m.owner
  const campaign = await prisma.hybridCampaign.create({
    data: {
      ...{ code: clave, slug: clave, name: `Oferta ${n}`, draftDefinition: definition, createdById, audience: 'ALL', status: 'PAUSED' },
      ...{ startsAt: en(-1), endsAt: en(5), capacity: 10, ...datos },
    },
  })
  const publication = await prisma.hybridOfferPublication.create({
    data: {
      ...{ campaignId: campaign.id, version: 1, name: campaign.name, definition, definitionHash: 'a'.repeat(64), createdById },
      includedFeatureCodes: (definition.featureCodes ?? definition.eligibleFeatureCodes) as string[],
    },
  })
  await prisma.hybridCampaign.update({ where: { id: campaign.id }, data: { currentPublicationId: publication.id } })
  return { campaign, publication }
}
const compra = (status: string, datos: Partial<Prisma.HybridPurchaseUncheckedCreateInput> = {}) =>
  prisma.hybridPurchase.create({
    data: {
      ...{ venueId: mundo.m.venueId, quotedById: mundo.m.owner, quoteHash: 'b'.repeat(64), quoteExpiresAt: en(1), status },
      quote: {
        ...{ schemaVersion: 1, lines: [], featureCodes: [], total: '290.00', credit: '0.00', dueNow: '290.00' },
        sources: [],
        replaces: [],
      },
      ...datos,
    },
  })
const contrato = async (purchaseId: string, definition: Prisma.InputJsonObject, featureCodes: string[], paidThrough: Date) => {
  const { publication } = await oferta(definition)
  const clave = `${mundo.m.key}-c${++n}`
  return prisma.hybridContract.create({
    data: {
      ...{ venueId: mundo.m.venueId, purchaseId, publicationId: publication.id, featureCodes, startsAt: en(-40), paidThrough },
      ...{ stripeSubscriptionId: `sub_${purchaseId}`, stripeItemId: `si_${clave}` },
    },
  })
}

// ─── Lo que contrata el dueño ──────────────────────────────────────────────────────────────────────────────
sinSiEnVano(
  mundo,
  'schedule_hybrid_selection',
  'más funciones de las que trae su paquete',
  { error: 'Elige exactamente 1 funciones distintas.' },
  async () => {
    const eligibleFeatureCodes = ['LOYALTY_PROGRAM', 'COMMISSIONS']
    const paquete = { schemaVersion: 1, kind: 'CHOICE_BUNDLE', eligibleFeatureCodes, choiceCount: 1, terms: terminos(290) }
    const { id: contractId } = await contrato((await compra('COMPLETED')).id, paquete, ['LOYALTY_PROGRAM'], en(20))
    return {
      pide: { contractId, expectedRevision: 1, featureCodes: eligibleFeatureCodes },
      corregido: { featureCodes: ['COMMISSIONS'] },
    }
  },
)
it('cancel_hybrid_contract · se cobra junto con otra: la vista previa la nombra y su «sí» la lleva', async () => {
  const { id } = await compra('COMPLETED')
  const pagadoHasta = en(-1)
  const lealtad = await contrato(id, LEALTAD, ['LOYALTY_PROGRAM'], pagadoHasta)
  const comisiones = await contrato(id, funciones(230, 'COMMISSIONS'), ['COMMISSIONS'], pagadoHasta)
  const previa = await mundo.c.call('cancel_hybrid_contract', {
    ...{ venueId: mundo.m.venueId, contractId: lealtad.id, expectedRevision: 1 },
  })
  // Una lista puesta por la persona se respeta: si falta una, se dice cuál; nunca se le agrega.
  const conLista = (alsoCancelContractIds: string[]) =>
    mundo.c.call('cancel_hybrid_contract', {
      ...{ venueId: mundo.m.venueId, contractId: lealtad.id, expectedRevision: 1, alsoCancelContractIds },
    })
  expect(await conLista([])).toMatchObject({
    ok: false,
    code: 'HYBRID_CANCEL_TOGETHER',
    error: expect.stringContaining(' se cobran juntas'),
  })
  expect(await conLista([comisiones.id])).toMatchObject({
    requiresConfirmation: true,
    confirmationArguments: { alsoCancelContractIds: [comisiones.id] },
  })
  expect(previa).toMatchObject({
    requiresConfirmation: true,
    mensaje: expect.stringContaining('se cancelan juntas: también'),
    confirmationArguments: { alsoCancelContractIds: [comisiones.id] },
  })
  const { confirmationArguments, confirmationToken } = previa as { confirmationArguments: object; confirmationToken: string }
  // Aquí no hay Stripe: la baja queda empezada (el conciliador la termina). Antes, el servicio la rechazaba sin empezarla.
  await mundo.c.call('cancel_hybrid_contract', { ...confirmationArguments, confirm: true, confirmationToken }).catch(() => null)
  expect(await prisma.hybridBillingOperation.count({ where: { purchaseId: id, step: { startsWith: 'CLOSE_UNPAID:' } } })).toBe(1)
  // Ya empezada, pedirla otra vez la retoma: el servicio ya no exige la lista.
  expect(await conLista([])).toMatchObject({ requiresConfirmation: true })
})
it('cancel_hybrid_contract · su baja de siempre ya había empezado: no se le exige la lista', async () => {
  const { id: purchaseId } = await compra('COMPLETED')
  const pagadoHasta = en(-1)
  const lealtad = await contrato(purchaseId, LEALTAD, ['LOYALTY_PROGRAM'], pagadoHasta)
  await contrato(purchaseId, funciones(230, 'COMMISSIONS'), ['COMMISSIONS'], pagadoHasta)
  const pedir = () =>
    mundo.c.call('cancel_hybrid_contract', {
      ...{ venueId: mundo.m.venueId, contractId: lealtad.id, expectedRevision: 1, alsoCancelContractIds: [] },
    })
  expect(await pedir()).toMatchObject({ ok: false, code: 'HYBRID_CANCEL_TOGETHER' })
  await prisma.hybridBillingOperation.create({
    data: { purchaseId, step: `SCHEDULE_CONFIGURE:${lealtad.id}:1`, request: {}, requestHash: 'x' },
  })
  expect(await pedir()).toMatchObject({ requiresConfirmation: true })
})
sinSiEnVano(
  mundo,
  'accept_hybrid_purchase',
  'la cotización venció',
  { error: 'La cotización venció. Revisa una nueva antes de aceptar.', code: 'HYBRID_QUOTE_EXPIRED' },
  async () => {
    const [vencida, nueva] = [await compra('QUOTED', { quoteExpiresAt: en(-1) }), await compra('QUOTED')]
    return {
      pide: { purchaseId: vencida.id, quoteHash: vencida.quoteHash, clientKey: `llave-${mundo.m.key}` },
      corregido: { purchaseId: nueva.id },
    }
  },
)
sinSiEnVano(
  mundo,
  'cancel_hybrid_purchase',
  'ya se pagó',
  { error: 'El pago ya fue confirmado. Puedes gestionar la renovación desde tus suscripciones.', code: 'HYBRID_ALREADY_PAID' },
  async () => ({
    pide: { purchaseId: (await compra('COMPLETED')).id },
    corregido: { purchaseId: (await compra('PAYMENT_PENDING')).id },
  }),
)

// ─── Lo que administra Avoqado ─────────────────────────────────────────────────────────────────────────────
sinSiEnVano(
  mundo,
  'save_hybrid_campaign',
  'termina antes de empezar',
  { error: 'La vigencia debe terminar después de empezar.' },
  async () => {
    const campaign = {
      ...{ code: `SSV${Date.now().toString(36)}`, slug: `ssv-${Date.now()}`, name: 'Lealtad de enero', capacity: 10, audience: 'ALL' },
      ...{ startsAt: en(5).toISOString(), endsAt: en(1).toISOString(), definition: LEALTAD },
    }
    return { pide: { campaign }, corregido: { campaign: { ...campaign, endsAt: en(9).toISOString() } } }
  },
)
sinSiEnVano(
  mundo,
  'publish_hybrid_campaign',
  'la oferta ya terminó',
  { error: 'La oferta terminó; duplica la ficha para publicar otra.' },
  async () => ({
    pide: { campaignId: (await oferta(LEALTAD, { endsAt: en(-0.5) })).campaign.id, expectedRevision: 1 },
    corregido: { campaignId: (await oferta(LEALTAD)).campaign.id },
  }),
  'solo-vista',
)
sinSiEnVano(
  mundo,
  'set_hybrid_campaign_status',
  'ya terminó',
  { error: 'Esta campaña terminó. Duplica la ficha para crear otra.' },
  async () => ({
    pide: { campaignId: (await oferta(LEALTAD, { status: 'ENDED' })).campaign.id, expectedRevision: 1, status: 'PAUSED' },
    corregido: { campaignId: (await oferta(LEALTAD, { status: 'ACTIVE' })).campaign.id },
  }),
)
sinSiEnVano(
  mundo,
  'set_feature_list_price',
  'un precio de $0',
  { error: 'El precio mínimo es $10.00 MXN', code: 'HYBRID_LIST_INVALID' },
  async () => ({
    pide: { productKey: 'FEATURE:LOYALTY_PROGRAM', price: 0, expectedRevision: null },
    corregido: { price: 290 },
  }),
  'solo-vista',
)
sinSiEnVano(
  mundo,
  'create_percent_promotion',
  'termina antes de empezar',
  { error: 'La vigencia debe terminar después de empezar.' },
  async () => {
    await oferta(LEALTAD, {
      ...{ purpose: 'LIST', listProductKey: 'FEATURE:LOYALTY_PROGRAM', status: 'ACTIVE', endsAt: null, capacity: null },
    })
    return {
      pide: {
        ...{ name: 'Enero', percentOff: 20, target: { kind: 'FEATURES', featureCodes: ['LOYALTY_PROGRAM'] }, promotionCycles: 3 },
        ...{ capacityPerFeature: 10, startsAt: en(5).toISOString(), endsAt: en(1).toISOString() },
      },
      corregido: { endsAt: en(9).toISOString() },
    }
  },
)
sinSiEnVano(mundo, 'set_promotion_group_status', 'el descuento ya terminó', { error: 'Este descuento terminó. Crea otro.' }, async () => {
  const grupo = async (status: 'ENDED' | 'ACTIVE') => {
    const datos = { name: 'Enero', percentOff: 20, target: {}, startsAt: en(-1), endsAt: en(5), capacityPerFeature: 10 }
    const { id } = await prisma.hybridPromotionGroup.create({ data: { ...datos, status, createdById: mundo.m.owner } })
    await oferta(LEALTAD, { promotionGroupId: id, status })
    return id
  }
  return { pide: { groupId: await grupo('ENDED'), status: 'PAUSED', expectedRevision: 1 }, corregido: { groupId: await grupo('ACTIVE') } }
})
const ficha = () => ({ planTier: 'PRO' as const, advertisedPriceCents: 2200, discountMonths: 3, redemptionCap: 10 })
sinSiEnVano(mundo, 'create_launch_campaign', 'termina antes de empezar', { error: VIGENCIA_AL_REVES }, async () => {
  const code = `SSV${++n}`
  return {
    pide: {
      ...{ ...ficha(), code, name: 'Retail enero', landingSlug: code.toLowerCase() },
      ...{ validFrom: en(5).toISOString(), validUntil: en(1).toISOString() },
    },
    corregido: { validUntil: en(9).toISOString() },
  }
})
sinSiEnVano(
  mundo,
  'set_launch_campaign_status',
  'pausar un borrador',
  { error: 'No se puede pausar una campaña en estado DRAFT' },
  async () => {
    const code = `SSV${Date.now().toString(36)}${++n}`.toUpperCase()
    const { id } = await prisma.launchCampaign.create({
      data: {
        ...{ ...ficha(), code, name: 'Retail enero', landingSlug: code.toLowerCase(), listPriceCentsSnapshot: 115884 },
        ...{
          discountAmountCents: 113684,
          validFrom: en(-1),
          validUntil: en(5),
          createdById: mundo.m.owner,
          status: 'DRAFT',
          stripeCouponId: `cupon-${code}`,
        },
      } as never,
    })
    return {
      pide: { code, action: 'pause', reason: 'Sin presupuesto' },
      corregido: async () => {
        await prisma.launchCampaign.update({ where: { id }, data: { status: 'ACTIVE' } })
        return {}
      },
    }
  },
)
sinSiEnVano(
  mundo,
  'resolve_pending_plan_offer',
  'ya no es la pendiente',
  { error: 'La oferta de los planes cambió mientras la editabas. Vuelve a cargarla y revisa los cambios.' },
  async () => {
    const version = (number: number) =>
      prisma.planOfferVersion.create({
        data: { status: 'PREPARING', number, definition: definicionV2DePrueba() as object, createdById: mundo.m.owner },
      })
    const numero = 900_000_000 + (Date.now() % 1_000_000)
    const [vieja, pendiente] = [await version(numero), await version(numero + 1)]
    const pendingVersionId = pendiente.id
    await prisma.planOfferPointer.upsert({ where: PUNTERO, create: { ...PUNTERO, pendingVersionId }, update: { pendingVersionId } })
    return { pide: { versionId: vieja.id, accion: 'descartar' }, corregido: { versionId: pendiente.id } }
  },
)
it('resolve_pending_plan_offer · reintentar la que ya quedó publicada (se perdió la respuesta) pide el «sí»; descartarla, no', async () => {
  const number = 950_000_000 + (Date.now() % 1_000_000)
  const { id: versionId } = await prisma.planOfferVersion.create({
    data: { status: 'PUBLISHED', number, definition: definicionV2DePrueba() as object, createdById: mundo.m.owner },
  })
  const antes = await prisma.planOfferPointer.findUnique({ where: PUNTERO })
  await prisma.planOfferPointer.upsert({
    where: PUNTERO,
    create: { ...PUNTERO, currentVersionId: versionId },
    update: { currentVersionId: versionId },
  })
  try {
    const pedir = (accion: string) => mundo.c.call('resolve_pending_plan_offer', { versionId, accion })
    expect(await pedir('reintentar')).toMatchObject({ requiresConfirmation: true })
    expect(await pedir('descartar')).toMatchObject({ ok: false, code: 'PLAN_OFFER_STALE' })
  } finally {
    await prisma.planOfferPointer.update({ where: PUNTERO, data: { currentVersionId: antes?.currentVersionId ?? null } })
  }
})
