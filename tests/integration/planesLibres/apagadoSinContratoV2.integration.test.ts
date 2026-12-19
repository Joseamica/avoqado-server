/**
 * Planes libres, ola r11 (A): con el interruptor apagado no nace ningún contrato v2. La garantía con la que se une el bloque E a
 * `develop` (dirección «Parada tras la r9»): lo que necesita un contrato v2 vivo sólo puede pasar si alguno nació, y con el interruptor
 * apagado ninguna puerta lo deja nacer.
 *
 * Una fila por cada puerta que DECIDE un contrato v2 nuevo, contra Postgres, con una v2 vigente PUBLICADA en la base (el puntero apunta a
 * ella, como si se hubiera publicado antes; ola r12, D, Minor 4) y el registro de depósitos estrenado, para que el único candado en juego
 * sea el interruptor. Y el recorrido completo de la compra híbrida de un plan (cotizar y aceptar por el servicio que llaman la ruta y el
 * MCP), con Stripe prohibido. Después de cada una: sin
 * `ContratoLocal`, sin `HybridContract`, sin apunte de cobro y con `Venue.conContratosNuevos` en «no». Los escritores que sólo ENTREGAN
 * lo que una de estas puertas ya decidió (confirmar una transferencia, aprovisionar una compra, la prórroga del barrido) y la lista
 * completa de quién escribe están en `tests/unit/architecture/escritoresDeContratosV2.guard.test.ts`.
 *
 * 🔴 Mueve el puntero GLOBAL de la oferta (`PlanOfferPointer` «vigente») mientras corre: va con `--runInBand` o en su propia base.
 */
import prisma from '@/utils/prismaClient'
import { exigirCompraNuevaPermitida } from '@/services/billing/cotizacionDeLaOferta'
import { prepararTarjeta } from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { cotizarPlan } from '@/services/planesLibres/compraDePlan.service'
import { darCortesia } from '@/services/planesLibres/cortesia.service'
import { elegirOferta, TEXTO_DE_AVISOS } from '@/services/planesLibres/pagoManual/avisosDePago.service'
import { instruirTransferencia, MENSAJE_TRANSFERENCIA_APAGADA } from '@/services/planesLibres/pagoManual/intentos.service'
import { empezarPruebaLocal } from '@/services/planesLibres/pruebaLocal.service'
import { acceptHybridQuote, createHybridQuote } from '@/services/launchCampaigns/hybridPurchase.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'
import { estreno, habiaEstreno } from '../depositos/depositos.fixture'

jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return false
  },
}))
/** Stripe prohibido: cualquier llamada cuenta y truena (la compra apagada no llega a cobrar). */
const mockStripe = { veces: 0 }
jest.mock('@/services/stripe.service', () => {
  const prohibido = () => {
    mockStripe.veces++
    throw new Error('Stripe no se toca con el interruptor apagado')
  }
  return {
    ...jest.requireActual('@/services/stripe.service'),
    getOrCreateStripeCustomer: prohibido,
    stripe: new Proxy({}, { get: prohibido }),
  }
})

jest.setTimeout(120_000)

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const OFERTA = 900_000 + (Date.now() % 90_000)
let n = 0
const unico = (p: string) => `${p}-r11${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], staff: '', oferta: '', campaign: '', publication: '' }
const compras: string[] = []
let estrenoAntes = false
/** El puntero de antes de la prueba (se restaura al final). */
let punteroAntes: { currentVersionId: string | null; pendingVersionId: string | null; revision: number } | null = null

beforeAll(async () => {
  estrenoAntes = await habiaEstreno()
  await estreno(true)
  process.env.HYBRID_BILLING_ENABLED = 'true'
  ids.staff = (await prisma.staff.create({ data: { email: `${unico('su')}@test.mx`, firstName: 'Su', lastName: 'Per' } })).id
  // La lista del Básico a la venta (como la deja publicada la v2), para el recorrido de la compra híbrida.
  const key = unico('cam').replace(/-/g, '')
  const terms = {
    currency: 'MXN',
    interval: 'MONTHLY',
    price: 578.84,
    taxIncluded: true,
    promotionCycles: null,
    renewal: { kind: 'SAME_PRICE' },
  }
  const definition = { schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', usuarios: 3, terms }
  ids.campaign = (
    await prisma.hybridCampaign.create({
      data: {
        code: key,
        slug: key,
        name: key,
        draftDefinition: definition,
        status: 'ACTIVE',
        startsAt: new Date(Date.now() - 90 * DIA),
        endsAt: new Date(Date.now() + 90 * DIA),
        capacity: 50,
        audience: 'ALL',
        createdById: ids.staff,
      },
    })
  ).id
  ids.publication = (
    await prisma.hybridOfferPublication.create({
      data: {
        campaignId: ids.campaign,
        version: 1,
        name: key,
        definition,
        definitionHash: 'e'.repeat(64),
        includedFeatureCodes: definicionV2DePrueba().planes.find(p => p.id === 'BASICO_2')!.features,
        createdById: ids.staff,
        stripePriceId: `price_${key}`,
        stripeProductId: `prod_${key}`,
      },
    })
  ).id
  await prisma.hybridCampaign.update({ where: { id: ids.campaign }, data: { currentPublicationId: ids.publication } })
  // Ola r12 (D, Minor 4): una v2 vigente de verdad (publicada y con el puntero), no el respaldo.
  ids.oferta = (
    await prisma.planOfferVersion.create({
      data: {
        status: 'PUBLISHED',
        number: OFERTA,
        definition: definicionV2DePrueba() as object,
        hybridPublicationIds: { BASICO_2: ids.publication },
        createdById: 'r11-test',
        publishedById: 'r11-test',
        publishedAt: new Date(),
      },
    })
  ).id
  punteroAntes = await prisma.planOfferPointer.findUnique({
    where: { id: 'vigente' },
    select: { currentVersionId: true, pendingVersionId: true, revision: true },
  })
  await prisma.planOfferPointer.upsert({
    where: { id: 'vigente' },
    create: { id: 'vigente', currentVersionId: ids.oferta, revision: 1 },
    update: { currentVersionId: ids.oferta, pendingVersionId: null },
  })
})

afterAll(async () => {
  const venueId = { in: ids.venues }
  if (punteroAntes) await prisma.planOfferPointer.update({ where: { id: 'vigente' }, data: punteroAntes })
  else await prisma.planOfferPointer.deleteMany({ where: { id: 'vigente' } })
  // Lo que dejaría una regresión (contratos, compras, apuntes, concesiones) se borra con los disparadores apagados, SÓLO lo sembrado.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.activityLog.deleteMany({ where: { venueId } })
    await tx.cobroAlVencer.deleteMany({ where: { venueId } })
    await tx.capabilityGrant.deleteMany({ where: { venueId } })
    await tx.intentoDePago.deleteMany({ where: { venueId } })
    await tx.contratoLocal.deleteMany({ where: { venueId } })
    await tx.hybridContract.deleteMany({ where: { venueId } })
    await tx.hybridPurchase.deleteMany({ where: { OR: [{ venueId }, { id: { in: compras } }] } })
    await tx.hybridOfferPublication.deleteMany({ where: { campaignId: ids.campaign } })
    await tx.hybridCampaign.deleteMany({ where: { id: ids.campaign } })
  })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.staff.deleteMany({ where: { id: ids.staff } })
  await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  delete process.env.HYBRID_BILLING_ENABLED
  await estreno(estrenoAntes)
  await prisma.$disconnect()
})

async function negocio() {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return { venueId: venue.id, organizationId: org.id }
}

/** «Ya te pagué» sin instrucción: el aviso donde el founder elige qué aplicar. */
const avisoSinInstruccion = (venueId: string) =>
  prisma.intentoDePago.create({
    data: {
      venueId,
      folio: `AVQ-${stamp.slice(-6)}${++n}`.slice(0, 20),
      motivo: 'SIN_INSTRUCCION',
      estado: 'AVISADO',
      creadoPorId: ids.staff,
    },
  })

type Negocio = Awaited<ReturnType<typeof negocio>>
const PUERTAS: [string, (x: Negocio) => Promise<unknown>, { code: string; message?: string }][] = [
  [
    'la prueba local del alta',
    x => empezarPruebaLocal(x.organizationId, ids.staff, { planId: 'BASICO_2', clientKey: unico('k') }),
    { code: 'PLANES_LIBRES_APAGADO' },
  ],
  [
    'la cortesía del SUPERADMIN',
    x => darCortesia(x.venueId, ids.staff, { planId: 'BASICO_2', hasta: new Date(Date.now() + 30 * DIA) }),
    { code: 'PLANES_LIBRES_APAGADO' },
  ],
  [
    'la compra con tarjeta de «Tu plan»',
    x => cotizarPlan(x.venueId, ids.staff, { planId: 'BASICO_2', intervalo: 'MONTHLY' }),
    { code: 'PLANES_LIBRES_APAGADO' },
  ],
  [
    'la compra híbrida con una línea de plan v2 (cotizar y aceptar, también por el MCP)',
    x => exigirCompraNuevaPermitida(prisma, { venueId: x.venueId, tier: null, planId: 'BASICO_2', basico: false, derecho: null }),
    { code: 'PLAN_FUERA_DE_VENTA' },
  ],
  [
    'la misma compra como titular',
    x => exigirCompraNuevaPermitida(prisma, { venueId: x.venueId, tier: null, planId: 'BASICO_2', basico: false, derecho: 'TITULAR' }),
    { code: 'PLAN_FUERA_DE_VENTA' },
  ],
  [
    'la tarjeta para cobrar al vencer (el apunte)',
    x => prepararTarjeta(x.venueId, ids.staff, { planId: 'BASICO_2', intervalo: 'MONTHLY' }),
    { code: 'PLANES_LIBRES_APAGADO' },
  ],
  [
    'la transferencia con instrucciones',
    x => instruirTransferencia(x.venueId, ids.staff, { motivo: 'NUEVO', planId: 'BASICO_2', opcion: 'MES' }),
    { code: 'PLANES_LIBRES_APAGADO', message: MENSAJE_TRANSFERENCIA_APAGADA },
  ],
  [
    'elegir un plan nuevo para un aviso sin instrucción (después se confirma)',
    async x => {
      const a = await avisoSinInstruccion(x.venueId)
      return elegirOferta(a.id, ids.staff, { revision: a.revision, motivo: 'NUEVO', planId: 'BASICO_2', opcion: 'MES' })
    },
    // Ola r12 (E): el texto es para el operador del SUPERADMIN, sin el «Escríbenos» de la dueña.
    { code: 'PLANES_LIBRES_APAGADO', message: TEXTO_DE_AVISOS.PLAN_NUEVO_APAGADO },
  ],
  [
    'renovar por un aviso sin instrucción pide un contrato v2 que ya exista',
    async x => {
      const a = await avisoSinInstruccion(x.venueId)
      return elegirOferta(a.id, ids.staff, { revision: a.revision, motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' })
    },
    { code: 'SIN_DERECHO_DE_TITULAR' },
  ],
]

async function sinContratoV2(venueId: string) {
  expect(await prisma.contratoLocal.count({ where: { venueId } })).toBe(0)
  expect(await prisma.hybridContract.count({ where: { venueId } })).toBe(0)
  expect(await prisma.cobroAlVencer.count({ where: { venueId } })).toBe(0)
  expect(await prisma.capabilityGrant.count({ where: { venueId } })).toBe(0)
  expect(await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { conContratosNuevos: true } })).toEqual({
    conContratosNuevos: false,
  })
}

describe('(ola r11, A) con el interruptor apagado no nace ningún contrato v2', () => {
  it.each(PUERTAS)('%s: se niega y el negocio sigue sin contrato v2', async (_nombre, intenta, rechazo) => {
    const x = await negocio()
    await expect(intenta(x)).rejects.toMatchObject(rechazo)
    await sinContratoV2(x.venueId)
    const intentos = await prisma.intentoDePago.findMany({ where: { venueId: x.venueId }, select: { cotizacion: true }, take: 5 })
    expect(intentos.map(i => i.cotizacion)).toEqual(intentos.map(() => null))
  })

  it('(ola r12, D) la compra híbrida del plan: cotizar se niega y aceptar una cotización de antes también; sin contrato v2 ni cobro', async () => {
    const x = await negocio()
    const lineas = { lines: [{ publicationId: ids.publication, selectedFeatureCodes: [] }] }
    // Cotizar, como lo llaman la ruta híbrida y el MCP (`quote_hybrid_purchase`).
    await expect(createHybridQuote(x.venueId, ids.staff, lineas)).rejects.toMatchObject({ code: 'PLAN_FUERA_DE_VENTA' })
    expect(await prisma.hybridPurchase.count({ where: { venueId: x.venueId } })).toBe(0)
    // Aceptar una cotización tomada antes de apagarlo (la única forma de llegar a aceptar), como lo llaman la ruta y el MCP.
    const quoteHash = 'a'.repeat(64)
    const cotizada = await prisma.hybridPurchase.create({
      data: {
        venueId: x.venueId,
        quotedById: ids.staff,
        status: 'QUOTED',
        quote: {
          schemaVersion: 1,
          input: { ...lineas, replaceSubscriptionIds: [], dropFeatureCodes: [] },
          effectiveAt: Math.floor(Date.now() / 1000),
        },
        quoteHash,
        quoteExpiresAt: new Date(Date.now() + 5 * 60_000),
      },
    })
    compras.push(cotizada.id)
    await expect(acceptHybridQuote(x.venueId, ids.staff, cotizada.id, { quoteHash, clientKey: unico('k') })).rejects.toMatchObject({
      code: 'PLAN_FUERA_DE_VENTA',
    })
    expect(await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: cotizada.id }, select: { status: true } })).toEqual({
      status: 'QUOTED',
    })
    await sinContratoV2(x.venueId)
    expect(mockStripe.veces).toBe(0)
  })
})
