// tests/integration/access/planesPorVersion.integration.test.ts
// Planes editables fase 2, Task 10: «conservan los que pagan; los demás siguen la versión vigente», en una base de verdad.
// Las versiones se simulan (v1; v3 con CFDI en Pro y RESERVATIONS en Gratis; v4 sin las dos y sin PROMOTIONS); las filas, los
// contratos y las concesiones son reales, así que las condiciones del lote y de la organización las evalúa Postgres. Cada caso
// vive en SU organización, y en cada caso, código y versión vigente la sucursal, el lote y la organización contestan igual.
// Aquí se ve la trampa del OR (Task 4): si la fila pagada y la ventana se esparcen en un mismo objeto, el lote concede a la fila
// que entró en la v4 o a la pagada vencida, y deja de contestar como la sucursal.
//
//   node scripts/run-with-launch-campaigns-test-db.cjs npx jest --selectProjects integration --runInBand \
//     --runTestsByPath tests/integration/access/planesPorVersion.integration.test.ts
import prisma from '@/utils/prismaClient'
import { organizationHasFeatureAccess, venueHasFeatureAccess, venuesWithFeatureAccess } from '@/services/access/basePlan.service'
import { funcionesClasicas, REPARTO_V1, type Repartos } from '@/services/access/repartoDePlanes'

let mockRepartos: Repartos | null = null
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  __esModule: true,
  repartosPublicados: jest.fn(async () => mockRepartos),
  olvidarRepartos: jest.fn(),
}))

const sin = (lista: readonly string[], ...fuera: string[]) => lista.filter(c => !fuera.includes(c))
const PUBLICADA_V3 = new Date('2026-06-01T00:00:00Z')
const PUBLICADA_V4 = new Date('2026-09-01T00:00:00Z')
const conVigente = (vigente: 3 | 4): Repartos => ({
  vigente,
  versiones: [
    { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
    { numero: 2, publicadaEn: new Date('2026-03-01T00:00:00Z'), ...funcionesClasicas(REPARTO_V1) },
    {
      numero: 3,
      publicadaEn: PUBLICADA_V3,
      ...funcionesClasicas({ FREE: ['RESERVATIONS'], PRO: [...REPARTO_V1.PRO, 'CFDI'], PREMIUM: REPARTO_V1.PREMIUM }),
    },
    ...(vigente === 4
      ? [
          {
            numero: 4,
            publicadaEn: PUBLICADA_V4,
            ...funcionesClasicas({ FREE: [], PRO: sin(REPARTO_V1.PRO, 'PROMOTIONS'), PREMIUM: sin(REPARTO_V1.PREMIUM, 'PROMOTIONS') }),
          },
        ]
      : []),
  ],
})

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const hace = (dias: number) => new Date(Date.now() - dias * DIA)
const en = (dias: number) => new Date(Date.now() + dias * DIA)
let n = 0
const unico = (prefijo: string) => `${prefijo}_ppv${stamp}_${++n}`

interface Fila {
  code: 'PLAN_PRO' | 'PLAN_PREMIUM'
  stripe?: boolean
  entrada?: number
  endDate?: Date
}
interface Caso {
  nombre: string
  filas?: Fila[]
  /** Contrato híbrido de plan PRO creado en `creado`: con concesión vigente (de LOYALTY_PROGRAM) o con la factura pendiente. */
  contratoPro?: { creado: Date; concesion: boolean }
}

const CASOS: Caso[] = [
  { nombre: 'Gratis' },
  { nombre: 'Pro con Stripe, entrada null', filas: [{ code: 'PLAN_PRO', stripe: true }] },
  { nombre: 'Pro con Stripe, entrada 4', filas: [{ code: 'PLAN_PRO', stripe: true, entrada: 4 }] },
  { nombre: 'Pro de cortesía', filas: [{ code: 'PLAN_PRO' }] },
  { nombre: 'Pro con Stripe vencido', filas: [{ code: 'PLAN_PRO', stripe: true, endDate: hace(3) }] },
  {
    nombre: 'PLAN_PRO entrada 1 y PLAN_PREMIUM entrada 4',
    filas: [
      { code: 'PLAN_PRO', stripe: true, entrada: 1 },
      { code: 'PLAN_PREMIUM', stripe: true, entrada: 4 },
    ],
  },
  { nombre: 'PLAN_PREMIUM entrada 4', filas: [{ code: 'PLAN_PREMIUM', stripe: true, entrada: 4 }] },
  { nombre: 'contrato PRO antes de v4, con concesión', contratoPro: { creado: new Date('2026-07-15T00:00:00Z'), concesion: true } },
  { nombre: 'contrato PRO antes de v4, factura pendiente', contratoPro: { creado: new Date('2026-07-15T00:00:00Z'), concesion: false } },
  { nombre: 'contrato PRO después de v4, con concesión', contratoPro: { creado: new Date('2026-10-01T00:00:00Z'), concesion: true } },
]

const CODIGOS = ['CFDI', 'RESERVATIONS', 'PROMOTIONS', 'LOYALTY_PROGRAM', 'TABLE_SERVICE'] as const
const FEATURES = ['PLAN_PRO', 'PLAN_PREMIUM', ...CODIGOS]

/** Lo que pide el brief, explícito: [vigente, caso, código, ¿lo tiene?]. Lo demás sólo tiene que contestar igual en las tres. */
const ESPERADO: [3 | 4, string, string, boolean][] = [
  [4, 'Pro con Stripe, entrada null', 'CFDI', true],
  [4, 'Pro con Stripe, entrada 4', 'CFDI', false],
  [4, 'Pro de cortesía', 'CFDI', false],
  [4, 'Pro con Stripe vencido', 'CFDI', false],
  [3, 'Gratis', 'RESERVATIONS', true],
  [4, 'Gratis', 'RESERVATIONS', false],
  [3, 'contrato PRO antes de v4, con concesión', 'CFDI', true],
  [4, 'contrato PRO antes de v4, con concesión', 'CFDI', true],
  [3, 'contrato PRO antes de v4, factura pendiente', 'CFDI', false],
  [4, 'contrato PRO antes de v4, factura pendiente', 'CFDI', false],
  [4, 'contrato PRO después de v4, con concesión', 'CFDI', false],
  [4, 'PLAN_PRO entrada 1 y PLAN_PREMIUM entrada 4', 'PROMOTIONS', true],
  [4, 'PLAN_PREMIUM entrada 4', 'PROMOTIONS', false],
]

const sembrados = new Map<string, { venueId: string; organizationId: string }>()
const featurePorCodigo = new Map<string, string>()
let featuresCreadas: string[] = []
const hibridos: { campaign: string; publication: string; purchase: string; contract: string; period?: string }[] = []

/** Un contrato híbrido de plan PRO con su campaña, publicación y compra; con concesión, su periodo pagado y la concesión. */
async function contratoPro(venueId: string, creado: Date, concesion: boolean) {
  const key = unico('hc')
  const terms = {
    currency: 'MXN',
    interval: 'MONTHLY',
    price: 999,
    taxIncluded: true,
    promotionCycles: null,
    renewal: { kind: 'SAME_PRICE' },
  }
  const definition = { schemaVersion: 1, kind: 'PLAN', planTier: 'PRO', terms }
  const codigos = ['LOYALTY_PROGRAM']
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key,
      name: key,
      draftDefinition: definition,
      startsAt: hace(30),
      endsAt: en(30),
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
      includedFeatureCodes: codigos,
      createdById: 'qa',
    },
  })
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: 'qa',
      quote: { schemaVersion: 1, featureCodes: codigos },
      quoteHash: key,
      quoteExpiresAt: en(1),
      status: concesion ? 'COMPLETED' : 'PAYMENT_PENDING',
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
      featureCodes: codigos,
      planTier: 'PRO',
      startsAt: hace(10),
      paidThrough: concesion ? en(20) : null,
      createdAt: creado,
    },
  })
  hibridos.push({ campaign: campaign.id, publication: publication.id, purchase: purchase.id, contract: contract.id })
  if (!concesion) return
  const period = await prisma.hybridPaymentPeriod.create({
    data: {
      venueId,
      stripeSubscriptionId: `sub_${key}`,
      stripeInvoiceId: `in_${key}`,
      startsAt: hace(10),
      endsAt: en(20),
      fundedAmount: '999.00',
      composition: [{ contractId: contract.id, itemId: `si_${key}`, featureCodes: codigos, amount: '999.00' }],
    },
  })
  hibridos[hibridos.length - 1].period = period.id
  await prisma.capabilityGrant.createMany({
    data: codigos.map(featureCode => ({
      venueId,
      featureCode,
      sourceId: `${period.id}:${contract.id}`,
      contractId: contract.id,
      paymentPeriodId: period.id,
      startsAt: period.startsAt,
      endsAt: period.endsAt,
    })),
  })
}

beforeAll(async () => {
  const existentes = await prisma.feature.findMany({ where: { code: { in: FEATURES } }, select: { code: true } })
  const yaEstan = new Set(existentes.map(f => f.code))
  featuresCreadas = FEATURES.filter(c => !yaEstan.has(c))
  await prisma.feature.createMany({
    data: featuresCreadas.map(code => ({ code, name: code, category: 'OPERATIONS' as const, monthlyPrice: 199 })),
  })
  for (const f of await prisma.feature.findMany({ where: { code: { in: FEATURES } }, select: { id: true, code: true } })) {
    featurePorCodigo.set(f.code, f.id)
  }
  for (const caso of CASOS) {
    const organizationId = (
      await prisma.organization.create({ data: { name: unico('org'), email: `${unico('org')}@example.test`, phone: '5550000000' } })
    ).id
    const venueId = (
      await prisma.venue.create({ data: { name: `Negocio ${caso.nombre}`, slug: unico('v').toLowerCase(), organizationId } })
    ).id
    for (const fila of caso.filas ?? []) {
      await prisma.venueFeature.create({
        data: {
          venueId,
          featureId: featurePorCodigo.get(fila.code)!,
          active: true,
          monthlyPrice: 999,
          stripeSubscriptionId: fila.stripe ? unico('sub') : null,
          planOfferVersionNumber: fila.entrada ?? null,
          endDate: fila.endDate ?? null,
        },
      })
    }
    if (caso.contratoPro) await contratoPro(venueId, caso.contratoPro.creado, caso.contratoPro.concesion)
    sembrados.set(caso.nombre, { venueId, organizationId })
  }
})

afterAll(async () => {
  const venueIds = [...sembrados.values()].map(s => s.venueId)
  const organizationIds = [...sembrados.values()].map(s => s.organizationId)
  // La compra y la publicación son inmutables por trigger: se borran con los triggers apagados SÓLO en esta transacción y SÓLO
  // por los ids que creó esta suite (mismo patrón que reglaUnica.mismaRespuesta).
  if (hibridos.length) {
    const de = (k: 'campaign' | 'publication' | 'purchase' | 'contract' | 'period') =>
      hibridos.map(h => h[k]).filter((id): id is string => !!id)
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.capabilityGrant.deleteMany({ where: { contractId: { in: de('contract') } } })
      await tx.hybridPaymentPeriod.deleteMany({ where: { id: { in: de('period') } } })
      await tx.hybridContract.deleteMany({ where: { id: { in: de('contract') } } })
      await tx.hybridPurchase.deleteMany({ where: { id: { in: de('purchase') } } })
      await tx.hybridOfferPublication.deleteMany({ where: { id: { in: de('publication') } } })
      await tx.hybridCampaign.deleteMany({ where: { id: { in: de('campaign') } } })
    })
  }
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: venueIds } } })
  await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
  await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } })
  await prisma.feature.deleteMany({ where: { code: { in: featuresCreadas } } })
})

afterEach(() => {
  mockRepartos = null
})

describe.each([3, 4] as const)('con la v%i vigente', vigente => {
  beforeEach(() => {
    mockRepartos = conVigente(vigente)
  })

  it.each(ESPERADO.filter(([v]) => v === vigente).map(([, caso, codigo, tiene]) => [caso, codigo, tiene] as const))(
    '%s · %s → %s',
    async (caso, codigo, tiene) => {
      expect(await venueHasFeatureAccess(sembrados.get(caso)!.venueId, codigo)).toBe(tiene)
    },
  )

  it.each(CODIGOS.map(c => [c] as const))('%s: el lote y cada organización contestan igual que la sucursal', async codigo => {
    const todos = [...sembrados.values()].map(s => s.venueId)
    const lote = await venuesWithFeatureAccess(todos, codigo)
    const diferencias: string[] = []
    for (const [nombre, { venueId, organizationId }] of sembrados) {
      const sucursal = await venueHasFeatureAccess(venueId, codigo)
      const organizacion = await organizationHasFeatureAccess(organizationId, codigo)
      if (lote.has(venueId) !== sucursal) diferencias.push(`lote ${lote.has(venueId)} ≠ sucursal ${sucursal}: ${nombre}`)
      if (organizacion !== sucursal) diferencias.push(`organización ${organizacion} ≠ sucursal ${sucursal}: ${nombre}`)
    }
    // El lote como CONJUNTO: ningún negocio que no se pidió.
    for (const id of lote) if (!todos.includes(id)) diferencias.push(`lote trae uno que no se pidió: ${id}`)
    expect(diferencias).toEqual([])
  })
})
