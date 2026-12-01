/**
 * Planes editables F2, Task 12c — contra Postgres REAL:
 *   1. la puesta al día de los contratos de plan (`addPlanFeatureToLivePlanContracts`) se niega cuando ya hay una versión de la oferta
 *      con funciones (desde entonces lo que se agrega a un plan les llega por la regla 6, y la puesta al día podría regalar algo ya
 *      quitado), y una corrida que ya empezó se DETIENE si una se publica a media corrida (Codex r6 #3, r7 #3);
 *   2. una promoción híbrida de plan NUEVA congela la composición de la vigente, no la regla fija.
 *
 * Las versiones, el puntero, el candado `plan-offer-publish`, el de entrega (`hybrid-delivery:<compra>`), los contratos, sus compras y
 * su historial son reales. «Publicar» la siguiente hace lo que `moverPunterosEnUnaTransaccion`: el candado de la oferta y mover el
 * puntero en una transacción. Ningún Stripe: la puesta al día no lo toca y la promoción no prepara precios aquí.
 *
 * Versiones:
 *   v1 y v2: el reparto de hoy (sin listas).
 *   v3: CON listas: INVENTORY_TRACKING entra a Pro y PROMOTIONS sale de Pro.
 *
 *   DOTENV_CONFIG_PATH=<avoqado-server>/.env node scripts/run-with-launch-campaigns-test-db.cjs npx jest --selectProjects integration \
 *     --runInBand --runTestsByPath tests/integration/billing/hybrid-puesta-al-dia-y-listas.integration.test.ts
 */
import prisma from '@/utils/prismaClient'
const cliente = prisma

jest.mock('@/services/launchCampaigns/hybridPrices', () => ({ ensureHybridPublicationPrices: jest.fn(async () => undefined) }))

import { Prisma } from '@prisma/client'
import * as auditoria from '@/services/activityAudit.service'
import { addPlanFeatureToLivePlanContracts } from '@/services/launchCampaigns/hybridPlanCatchUp'
import { createHybridCampaign, publishHybridCampaign } from '@/services/launchCampaigns/hybridCampaign.service'
import { olvidarRepartos } from '@/services/access/repartosDeLaOferta'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { tomarCandadoDeLaOferta } from '@/services/billing/planOffer'
import { definicionDePrueba } from '@tests/__helpers__/planOfferFixtures'

jest.setTimeout(60_000)

const CODIGO = 'DEVICE_MENUS'
const ANTES = ['LOYALTY_PROGRAM', 'RESERVATIONS']
const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
let n = 0
const unico = (prefijo: string) => `${prefijo}${stamp}x${++n}`
let staffId = ''
let organizationId = ''
let preparada = false
const contratos: string[] = []
const campanas: string[] = []

const base = definicionDePrueba()
const DEFINICIONES: Record<number, object> = {
  1: base,
  2: base,
  3: {
    ...base,
    FREE: { ...base.FREE, features: [] },
    PRO: { ...base.PRO, features: [...REPARTO_V1.PRO.filter(c => c !== 'PROMOTIONS'), 'INVENTORY_TRACKING'] },
    PREMIUM: { ...base.PREMIUM, features: [...REPARTO_V1.PREMIUM] },
  },
}

// ---------------------------------------------------------------------------------------------------------------------------
// La oferta
// ---------------------------------------------------------------------------------------------------------------------------

async function borrarLaOferta() {
  await prisma.planOfferPointer.deleteMany({})
  await prisma.planOfferVersion.deleteMany({})
  olvidarRepartos()
}

async function crearVersion(db: Prisma.TransactionClient, number: number, status: 'PUBLISHED' | 'SUPERSEDED') {
  return db.planOfferVersion.create({
    data: { status, number, definition: DEFINICIONES[number], createdById: staffId, publishedById: staffId, publishedAt: new Date() },
    select: { id: true },
  })
}

/** Deja publicadas de la v1 a la `hasta` (la última es la vigente). */
async function conVersiones(hasta: 2 | 3) {
  await borrarLaOferta()
  let ultima = ''
  for (let numero = 1; numero <= hasta; numero++)
    ultima = (await crearVersion(prisma, numero, numero === hasta ? 'PUBLISHED' : 'SUPERSEDED')).id
  await prisma.planOfferPointer.create({ data: { id: 'vigente', currentVersionId: ultima, revision: hasta } })
  olvidarRepartos()
}

/** Lo que hace `moverPunterosEnUnaTransaccion` al publicar la siguiente: el candado de la oferta y mover el puntero. */
async function publicarLaSiguiente(tx: Prisma.TransactionClient) {
  await tomarCandadoDeLaOferta(tx)
  const puntero = await tx.planOfferPointer.findUniqueOrThrow({ where: { id: 'vigente' }, select: { currentVersionId: true } })
  const vigente = await tx.planOfferVersion.findUniqueOrThrow({ where: { id: puntero.currentVersionId! } })
  const nueva = await crearVersion(tx, vigente.number! + 1, 'PUBLISHED')
  await tx.planOfferVersion.update({ where: { id: vigente.id }, data: { status: 'SUPERSEDED' } })
  await tx.planOfferPointer.update({ where: { id: 'vigente' }, data: { currentVersionId: nueva.id, revision: { increment: 1 } } })
}

/** ¿Alguna conexión espera un candado (asesor, o de una tabla)? Espera hasta 10 s a que aparezca. */
async function alguienEsperaUnCandadoAsesor(evento: 'advisory' | 'relation' = 'advisory'): Promise<boolean> {
  const limite = Date.now() + 10_000
  while (Date.now() < limite) {
    const [fila] = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND wait_event = ${evento}`
    if (Number(fila.n) > 0) return true
    await new Promise(r => setTimeout(r, 25))
  }
  return false
}

const resultado = <T>(p: Promise<T>) =>
  p.then(
    value => ({ value, error: null as unknown }),
    error => ({ value: null as T | null, error: error as unknown }),
  )

/** Una transacción que toma `candado` y se queda dentro hasta `soltar()`. */
function sostener(alTomar: (tx: Prisma.TransactionClient) => Promise<unknown>) {
  let entro!: () => void
  let soltar!: () => void
  const adentro = new Promise<void>(r => (entro = r))
  const pausa = new Promise<void>(r => (soltar = r))
  const fin = resultado(
    prisma.$transaction(
      async tx => {
        await alTomar(tx)
        entro()
        await pausa
      },
      { maxWait: 20_000, timeout: 30_000 },
    ),
  )
  return { adentro, soltar: () => soltar(), fin }
}
const candadoDeEntrega = (purchaseId: string) => (tx: Prisma.TransactionClient) =>
  tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`hybrid-delivery:${purchaseId}`}))::text`

// ---------------------------------------------------------------------------------------------------------------------------
// Contratos de plan vivos, con la composición de antes (sin DEVICE_MENUS)
// ---------------------------------------------------------------------------------------------------------------------------

async function contratoDePlan(prisma: Prisma.TransactionClient = cliente, createdAt?: Date) {
  const key = unico('pd')
  const venueId = (await prisma.venue.create({ data: { name: key, slug: key, organizationId } })).id
  const terms = {
    currency: 'MXN',
    interval: 'MONTHLY',
    price: 999,
    taxIncluded: true,
    promotionCycles: null,
    renewal: { kind: 'SAME_PRICE' },
  }
  const definition = { schemaVersion: 1, kind: 'PLAN', planTier: 'PRO', terms }
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key,
      name: key,
      draftDefinition: definition,
      startsAt: new Date(),
      endsAt: new Date(Date.now() + DIA),
      capacity: 5,
      audience: 'ALL',
      createdById: staffId,
    },
  })
  const publication = await prisma.hybridOfferPublication.create({
    data: {
      campaignId: campaign.id,
      version: 1,
      name: key,
      definition,
      definitionHash: 'c'.repeat(64),
      includedFeatureCodes: ANTES,
      createdById: staffId,
      stripePriceId: `price_${key}`,
      stripeProductId: `prod_${key}`,
    },
  })
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: staffId,
      quote: { schemaVersion: 1 },
      quoteHash: key,
      quoteExpiresAt: new Date(Date.now() + 300_000),
      status: 'COMPLETED',
      stripeCustomerId: `cus_${key}`,
      stripeSubscriptionId: `sub_${key}`,
      initialInvoiceId: `in_${key}`,
    },
  })
  const contract = await prisma.hybridContract.create({
    data: {
      venueId,
      purchaseId: purchase.id,
      publicationId: publication.id,
      stripeSubscriptionId: `sub_${key}`,
      stripeItemId: `si_${key}`,
      featureCodes: ANTES,
      planTier: 'PRO',
      startsAt: new Date(Date.now() - 10 * DIA),
      paidThrough: new Date(Date.now() + 20 * DIA),
      ...(createdAt ? { createdAt } : {}),
    },
  })
  contratos.push(contract.id)
  return { contractId: contract.id, purchaseId: purchase.id }
}

/** Dos contratos, el primero antes que el segundo en el orden de la corrida (por id). */
async function dosContratos() {
  const a = await contratoDePlan()
  const b = await contratoDePlan()
  return a.contractId < b.contractId ? [a, b] : [b, a]
}

const codigosDe = async (contractId: string) =>
  (await prisma.hybridContract.findUniqueOrThrow({ where: { id: contractId }, select: { featureCodes: true } })).featureCodes
const seleccionesDe = (contractId: string) => prisma.hybridContractSelection.count({ where: { contractId } })

beforeAll(async () => {
  if (!/test|hybrid/i.test(new URL(process.env.TEST_DATABASE_URL!).pathname)) throw new Error('Disposable test DB required')
  preparada = true
  staffId = (await prisma.staff.create({ data: { email: `${unico('pd')}@example.test`, firstName: 'Puesta', lastName: 'AlDia' } })).id
  organizationId = (
    await prisma.organization.create({ data: { name: unico('pd'), email: `${unico('pd')}@example.test`, phone: '5550000000' } })
  ).id
})

// Cada prueba recorre sólo sus contratos: los de las anteriores ya no están vivos para la siguiente corrida.
afterEach(async () => {
  jest.restoreAllMocks()
  await prisma.hybridContract.updateMany({ where: { id: { in: contratos }, endedAt: null }, data: { endedAt: new Date() } })
})

afterAll(async () => {
  if (!preparada) return
  await borrarLaOferta()
  await prisma.hybridCampaign.updateMany({ where: { id: { in: campanas } }, data: { status: 'PAUSED' } })
})

// ---------------------------------------------------------------------------------------------------------------------------

describe('la puesta al día de los contratos de plan, una vez que la oferta publica sus funciones', () => {
  it('🔴 con una versión con funciones ya publicada se niega con un mensaje claro y no toca ningún contrato', async () => {
    await conVersiones(3)
    const a = await contratoDePlan()
    await expect(addPlanFeatureToLivePlanContracts(CODIGO)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_OFFER_OWNS_PLAN_FEATURES',
      message: expect.stringMatching(/funciones/),
    })
    expect(await codigosDe(a.contractId)).toEqual(ANTES)
    expect(await seleccionesDe(a.contractId)).toBe(0)
  })

  it('sin versión con funciones (v2) sigue como hoy: pone al día los contratos vivos', async () => {
    await conVersiones(2)
    const a = await contratoDePlan()
    const r = await addPlanFeatureToLivePlanContracts(CODIGO)
    expect(r.contracts).toBeGreaterThanOrEqual(1)
    expect(await codigosDe(a.contractId)).toEqual([...ANTES, CODIGO].sort())
  })

  it('🔴 arrancó con la v2 y se publica la v3 a media corrida: se detiene; lo de antes se queda y lo demás queda intacto', async () => {
    await conVersiones(2)
    const [a, b] = await dosContratos()
    // La corrida se queda esperando la entrega de B (después de terminar A).
    const entregaDeB = sostener(candadoDeEntrega(b.purchaseId))
    await entregaDeB.adentro
    const corrida = resultado(addPlanFeatureToLivePlanContracts(CODIGO))
    try {
      expect(await alguienEsperaUnCandadoAsesor()).toBe(true)
      await prisma.$transaction(publicarLaSiguiente)
      olvidarRepartos()
    } finally {
      entregaDeB.soltar()
    }
    await entregaDeB.fin
    const r = await corrida
    expect(r.error).toMatchObject({ statusCode: 409, code: 'PLAN_OFFER_OWNS_PLAN_FEATURES', message: expect.stringMatching(/detuvo/) })
    expect(await codigosDe(a.contractId)).toEqual([...ANTES, CODIGO].sort())
    expect(await codigosDe(b.contractId)).toEqual(ANTES)
    expect(await seleccionesDe(b.contractId)).toBe(0)
  })

  it('🔴 la publicación tiene el candado de la oferta: el contrato en curso espera, lee la v3 y la corrida se detiene sin tocarlo', async () => {
    await conVersiones(2)
    const a = await contratoDePlan()
    const publicacion = sostener(publicarLaSiguiente)
    await publicacion.adentro
    const corrida = resultado(addPlanFeatureToLivePlanContracts(CODIGO))
    let espera = false
    try {
      espera = await alguienEsperaUnCandadoAsesor()
    } finally {
      publicacion.soltar()
    }
    expect((await publicacion.fin).error).toBeNull()
    olvidarRepartos()
    const r = await corrida
    expect(espera).toBe(true)
    expect(r.error).toMatchObject({ code: 'PLAN_OFFER_OWNS_PLAN_FEATURES' })
    expect(await codigosDe(a.contractId)).toEqual(ANTES)
  })

  it('🔴 la corrida tiene el candado de la oferta: la publicación espera; el contrato en curso termina antes de que exista la v3', async () => {
    await conVersiones(2)
    await dosContratos()
    // Se pausa la corrida dentro de la transacción del primer contrato que escribe (con el candado de la oferta ya tomado).
    let entro!: (contractId: string) => void
    let soltar!: () => void
    const adentro = new Promise<string>(r => (entro = r))
    const pausa = new Promise<void>(r => (soltar = r))
    const original = auditoria.writeLegacyActivityAuditTx
    jest.spyOn(auditoria, 'writeLegacyActivityAuditTx').mockImplementationOnce(async (tx, datos) => {
      entro(datos.entityId as string)
      await pausa
      return original(tx, datos)
    })
    const corrida = resultado(addPlanFeatureToLivePlanContracts(CODIGO))
    const enCurso = await adentro
    const publicacion = resultado(prisma.$transaction(publicarLaSiguiente, { maxWait: 20_000, timeout: 20_000 }))
    let espera = false
    try {
      espera = await alguienEsperaUnCandadoAsesor()
    } finally {
      soltar()
    }
    expect((await publicacion).error).toBeNull()
    olvidarRepartos()
    const r = await corrida
    expect(espera).toBe(true)
    // El que tenía el candado terminó (antes de la v3); el siguiente ya vio la v3 y la corrida se detuvo.
    expect(await codigosDe(enCurso)).toEqual([...ANTES, CODIGO].sort())
    expect(r.error).toMatchObject({ code: 'PLAN_OFFER_OWNS_PLAN_FEATURES' })
    const otro = contratos.slice(-2).find(id => id !== enCurso)!
    expect(await codigosDe(otro)).toEqual(ANTES)
  })

  it.each([
    ['con la fecha de su insert', false],
    // Codex b23 #4: la entrega fecha el contrato con la ACEPTACIÓN (antes de la corrida); lo deja fuera el tope por id.
    ['fechado con su aceptación, anterior a la corrida', true],
  ])('🔴 un contrato comprado después de que la corrida arrancó queda intacto (%s)', async (_caso, aceptadoAntes) => {
    await conVersiones(2)
    const aceptadoEn = new Date(Date.now() - 60_000)
    const a = await contratoDePlan()
    // La corrida arranca y se queda esperando en su lectura de compras (la tabla está tomada); mientras, se compra C, que se
    // confirma al soltar la tabla: la corrida lo encuentra vivo, completado y sin DEVICE_MENUS, pero llegó después de arrancar.
    let c: { contractId: string } | null = null
    let entro!: () => void
    let soltar!: () => void
    const adentro = new Promise<void>(r => (entro = r))
    const pausa = new Promise<void>(r => (soltar = r))
    const compra = resultado(
      prisma.$transaction(
        async tx => {
          await tx.$executeRawUnsafe('LOCK TABLE "HybridPurchase" IN ACCESS EXCLUSIVE MODE')
          entro()
          await pausa
          c = await contratoDePlan(tx, aceptadoAntes ? aceptadoEn : undefined)
        },
        { maxWait: 20_000, timeout: 30_000 },
      ),
    )
    await adentro
    const corrida = resultado(addPlanFeatureToLivePlanContracts(CODIGO))
    try {
      expect(await alguienEsperaUnCandadoAsesor('relation')).toBe(true)
    } finally {
      soltar()
    }
    expect((await compra).error).toBeNull()
    const r = await corrida
    expect(r.error).toBeNull()
    expect(await codigosDe(a.contractId)).toEqual([...ANTES, CODIGO].sort())
    expect(await codigosDe(c!.contractId)).toEqual(ANTES)
    expect(await seleccionesDe(c!.contractId)).toBe(0)
  })
})

describe('una promoción híbrida de plan NUEVA se compila con la vigente', () => {
  async function promocionPro() {
    const k = unico('PDP').toUpperCase()
    const campana = await createHybridCampaign(
      {
        code: k.slice(0, 32),
        slug: k.toLowerCase(),
        name: `Promo ${k}`,
        startsAt: new Date(Date.now() - DIA).toISOString(),
        endsAt: new Date(Date.now() + 30 * DIA).toISOString(),
        capacity: 10,
        audience: 'ALL',
        definition: {
          schemaVersion: 1,
          kind: 'PLAN',
          planTier: 'PRO',
          terms: {
            currency: 'MXN',
            interval: 'MONTHLY',
            price: 19,
            taxIncluded: true,
            promotionCycles: null,
            renewal: { kind: 'SAME_PRICE' },
          },
        },
      },
      staffId,
    )
    campanas.push(campana.id)
    return publishHybridCampaign(campana.id, campana.revision, staffId)
  }

  it('🔴 con la v3 vigente trae INVENTORY_TRACKING y no PROMOTIONS', async () => {
    await conVersiones(3)
    const pub = await promocionPro()
    expect(pub.includedFeatureCodes).toContain('INVENTORY_TRACKING')
    expect(pub.includedFeatureCodes).not.toContain('PROMOTIONS')
  })

  it('con la v2 vigente (sin listas) trae lo de hoy: PROMOTIONS y no INVENTORY_TRACKING', async () => {
    await conVersiones(2)
    const pub = await promocionPro()
    expect(pub.includedFeatureCodes).toContain('PROMOTIONS')
    expect(pub.includedFeatureCodes).not.toContain('INVENTORY_TRACKING')
  })
})
