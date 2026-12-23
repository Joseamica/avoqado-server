// tests/integration/access/reglaUnica.mismaRespuesta.integration.test.ts
// Planes editables fase 2, bloque 1 (Task 5): la regla única del plan contesta IGUAL que la de antes, negocio por negocio y
// código por código, en las ocho salidas. La de antes es la copia congelada de origin/develop 56389e450
// (tests/__helpers__/reglaDeAccesoAnterior.ts). Cada caso vive en SU organización: un negocio exento o demo en la misma
// organización escondería las diferencias de la consulta por organización. Aparte, organizaciones de VARIAS sucursales donde
// sólo la segunda tiene acceso (o ninguna): una regla que mirara sólo la primera se vería ahí (Codex b1 #5). La comparación
// cubre también el portero HTTP, `getVenuePlanInfo` completo y `getVenueBaseTier` en sus dos modos (Codex b1 #4).
//
//   node scripts/run-with-launch-campaigns-test-db.cjs npx jest --selectProjects integration --runInBand \
//     --runTestsByPath tests/integration/access/reglaUnica.mismaRespuesta.integration.test.ts
import prisma from '@/utils/prismaClient'
import { organizationHasFeatureAccess, venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { repartosPublicados } from '@/services/access/repartosDeLaOferta'
import { CODIGOS_EDITABLES, repartoVigente } from '@/services/access/repartoDePlanes'
import {
  CODIGOS_A_COMPARAR,
  diferenciasDeLaOrganizacion,
  diferenciasDelLote,
  diferenciasDelNegocio,
  type Diferencia,
} from '@tests/__helpers__/compararReglaDeAcceso'

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const hace = (dias: number) => new Date(Date.now() - dias * DIA)
const en = (dias: number) => new Date(Date.now() + dias * DIA)
let n = 0
const unico = (prefijo: string) => `${prefijo}_rum${stamp}_${++n}`

interface Fila {
  code: string
  stripe?: boolean
  endDate?: Date
  suspendedAt?: Date
  gracePeriodEndsAt?: Date
}
interface Caso {
  nombre: string
  venue?: { seatCapExempt?: boolean; status?: 'TRIAL' }
  filas?: Fila[]
  /** Contrato híbrido de plan PRO: con concesión vigente para estos códigos, o con la factura pendiente (sin concesión). */
  contratoPro?: { concesion: string[] | null }
  /** Lo que el negocio alcanza de verdad entre las sondas: prueba que el caso sembró lo que dice. */
  alcanza: string[]
}

const SONDAS = ['CHATBOT', 'RESERVATIONS', 'LOYALTY_PROGRAM', 'CFDI', 'MESAS_SIN_RED'] as const
const PRO = ['CHATBOT', 'RESERVATIONS', 'LOYALTY_PROGRAM']
const PREMIUM = [...PRO, 'CFDI']

const CASOS: Caso[] = [
  { nombre: 'Gratis', alcanza: ['CHATBOT'] },
  { nombre: 'PLAN_PRO con Stripe', filas: [{ code: 'PLAN_PRO', stripe: true }], alcanza: PRO },
  { nombre: 'PLAN_PRO de cortesía', filas: [{ code: 'PLAN_PRO' }], alcanza: PRO },
  { nombre: 'PLAN_PREMIUM', filas: [{ code: 'PLAN_PREMIUM', stripe: true }], alcanza: PREMIUM },
  { nombre: 'PLAN_PRO con la prueba vencida', filas: [{ code: 'PLAN_PRO', endDate: hace(3) }], alcanza: ['CHATBOT'] },
  {
    nombre: 'PLAN_PRO suspendido con gracia vigente',
    filas: [{ code: 'PLAN_PRO', stripe: true, suspendedAt: hace(1), gracePeriodEndsAt: en(3) }],
    alcanza: ['CHATBOT'],
  },
  {
    // La otra lectura de «con gracia»: en cobranza, sin suspender, con la prueba ya vencida (D6: la gracia da acceso).
    nombre: 'PLAN_PRO en cobranza con gracia vigente, sin suspender',
    filas: [{ code: 'PLAN_PRO', stripe: true, endDate: hace(1), gracePeriodEndsAt: en(3) }],
    alcanza: PRO,
  },
  {
    nombre: 'PLAN_PRO y PLAN_PREMIUM a la vez',
    filas: [
      { code: 'PLAN_PRO', stripe: true },
      { code: 'PLAN_PREMIUM', stripe: true },
    ],
    alcanza: PREMIUM,
  },
  { nombre: 'exento', venue: { seatCapExempt: true }, alcanza: [...SONDAS] },
  { nombre: 'demo TRIAL', venue: { status: 'TRIAL' }, alcanza: [...SONDAS] },
  {
    nombre: 'contrato híbrido PRO con concesión vigente',
    contratoPro: { concesion: ['LOYALTY_PROGRAM', 'RESERVATIONS', 'SERVICE_PAY'] },
    alcanza: PRO,
  },
  { nombre: 'contrato híbrido PRO con la factura pendiente', contratoPro: { concesion: null }, alcanza: ['CHATBOT'] },
  { nombre: 'suelta propia RESERVATIONS', filas: [{ code: 'RESERVATIONS', stripe: true }], alcanza: ['CHATBOT', 'RESERVATIONS'] },
  { nombre: 'piloto concedido', filas: [{ code: 'MESAS_SIN_RED' }], alcanza: ['CHATBOT', 'MESAS_SIN_RED'] },
]

/**
 * Organizaciones de varias sucursales (Codex b1 #5). Las sucursales se crean en orden: la única con plan es la SEGUNDA.
 * `alcanza` es lo que la organización alcanza entre las sondas (alguna sucursal lo tiene).
 */
interface OrgDeVarias {
  nombre: string
  sucursales: Fila[][]
  alcanza: string[]
}
const ORGS_DE_VARIAS: OrgDeVarias[] = [
  {
    nombre: 'dos sucursales, sólo la segunda con PLAN_PREMIUM',
    sucursales: [[], [{ code: 'PLAN_PREMIUM', stripe: true }]],
    alcanza: PREMIUM,
  },
  { nombre: 'dos sucursales, ninguna con acceso', sucursales: [[], [{ code: 'PLAN_PRO', endDate: hace(3) }]], alcanza: ['CHATBOT'] },
]

const sembrados = new Map<string, { venueId: string; organizationId: string }>()
const deVarias = new Map<string, { organizationId: string; venueIds: string[] }>()
const featurePorCodigo = new Map<string, string>()
let featuresCreadas: string[] = []
const hibridos: { campaign: string; publication: string; purchase: string; contract: string; period?: string }[] = []

async function contratoPro(venueId: string, concesion: string[] | null) {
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
  const codigos = concesion ?? ['LOYALTY_PROGRAM', 'RESERVATIONS']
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
    },
  })
  hibridos.push({ campaign: campaign.id, publication: publication.id, purchase: purchase.id, contract: contract.id })
  if (concesion) {
    // La concesión nace de un periodo pagado de la MISMA suscripción (lo exige un trigger), como la entrega real.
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
      data: concesion.map(featureCode => ({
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
}

beforeAll(async () => {
  // Una fila Feature activa por código: sin ella el payload de funciones y el panel no enseñan ese código y la comparación
  // sería ciega. Sólo se crean (y después se borran) las que falten.
  const existentes = await prisma.feature.findMany({ where: { code: { in: [...CODIGOS_A_COMPARAR] } }, select: { code: true } })
  const yaEstan = new Set(existentes.map(f => f.code))
  featuresCreadas = CODIGOS_A_COMPARAR.filter(c => !yaEstan.has(c))
  await prisma.feature.createMany({
    data: featuresCreadas.map(code => ({ code, name: code, category: 'OPERATIONS' as const, monthlyPrice: 199 })),
  })
  for (const f of await prisma.feature.findMany({ where: { code: { in: [...CODIGOS_A_COMPARAR] } }, select: { id: true, code: true } })) {
    featurePorCodigo.set(f.code, f.id)
  }

  const organizacion = async () =>
    (await prisma.organization.create({ data: { name: unico('org'), email: `${unico('org')}@example.test`, phone: '5550000000' } })).id
  const sucursal = async (organizationId: string, nombre: string, filas: Fila[], venue: Caso['venue'] = {}) => {
    const slug = unico('v').toLowerCase()
    const venueId = (await prisma.venue.create({ data: { name: `Negocio ${nombre}`, slug, organizationId, ...venue } })).id
    for (const fila of filas) {
      await prisma.venueFeature.create({
        data: {
          venueId,
          featureId: featurePorCodigo.get(fila.code)!,
          active: true,
          monthlyPrice: fila.code === 'MESAS_SIN_RED' ? 0 : 999,
          stripeSubscriptionId: fila.stripe ? unico('sub') : null,
          endDate: fila.endDate ?? null,
          suspendedAt: fila.suspendedAt ?? null,
          gracePeriodEndsAt: fila.gracePeriodEndsAt ?? null,
        },
      })
    }
    return venueId
  }

  for (const caso of CASOS) {
    const organizationId = await organizacion()
    const venueId = await sucursal(organizationId, caso.nombre, caso.filas ?? [], caso.venue)
    if (caso.contratoPro) await contratoPro(venueId, caso.contratoPro.concesion)
    sembrados.set(caso.nombre, { venueId, organizationId })
  }
  for (const org of ORGS_DE_VARIAS) {
    const organizationId = await organizacion()
    const venueIds: string[] = []
    for (const [i, filas] of org.sucursales.entries()) venueIds.push(await sucursal(organizationId, `${org.nombre} #${i + 1}`, filas))
    deVarias.set(org.nombre, { organizationId, venueIds })
  }
})

afterAll(async () => {
  const venueIds = [...[...sembrados.values()].map(s => s.venueId), ...[...deVarias.values()].flatMap(o => o.venueIds)]
  const organizationIds = [...[...sembrados.values()].map(s => s.organizationId), ...[...deVarias.values()].map(o => o.organizationId)]
  // La compra y la publicación son inmutables por trigger: se borran con los triggers apagados SÓLO en esta transacción y SÓLO
  // por los ids que creó esta suite (mismo patrón que planOfferVersionsReport.integration.test.ts).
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

/**
 * Task 10 (conservan los que pagan): la ÚNICA diferencia permitida contra la regla de antes es que un contrato híbrido de plan
 * con concesión vigente GANE una función editable que su plan trae en la versión vigente y que su composición no traía (antes
 * sólo contaba su concesión; ahora su plan cuenta como plan). Se calcula de la regla, sin listas guardadas. Dos consecuencias de
 * esa misma ganancia también se permiten, y sólo para ese negocio: la lista `grantedFeatureCodes` crece (`.lista` distinta) y,
 * en el panel, la fila de un código de su composición sigue concedida pero ahora dice que la da el plan (`baseplan:`,
 * `grantedByBasePlan`), como ya lo decía la cuadrícula. Cualquier pérdida, o una ganancia de otro negocio o código, falla.
 */
async function separarPermitidas(diferencias: Diferencia[]): Promise<{ ganadas: Diferencia[]; otras: Diferencia[] }> {
  const pro = repartoVigente(await repartosPublicados()).PRO
  const ganadas: Diferencia[] = []
  const otras: Diferencia[] = []
  for (const d of diferencias) {
    const caso = CASOS.find(c => {
      const s = sembrados.get(c.nombre)
      return s && (d.negocio === s.venueId || d.negocio === `org:${s.organizationId}`)
    })
    const composicion = caso?.contratoPro?.concesion ?? null
    const codigo = d.codigo.split(' [')[0] // la cuadrícula va por entrada: «CÓDIGO [id]»
    const gana =
      composicion !== null &&
      d.tipo === 'gana' &&
      CODIGOS_EDITABLES.includes(codigo) &&
      pro.includes(codigo) &&
      !composicion.includes(codigo)
    const consecuencia =
      composicion !== null &&
      d.tipo === 'distinto' &&
      ((d.salida === 'grantedFeatureCodes.lista' && d.codigo === '—') || (d.salida === 'panel' && composicion.includes(codigo)))
    ;(gana || consecuencia ? ganadas : otras).push(d)
  }
  return { ganadas, otras }
}

describe('la regla única contesta igual que la de hoy, negocio por negocio', () => {
  it('cada código a comparar tiene su fila Feature activa (la comparación no es ciega)', async () => {
    const activas = await prisma.feature.findMany({
      where: { code: { in: [...CODIGOS_A_COMPARAR] }, active: true },
      select: { code: true },
    })
    expect(activas.map(f => f.code).sort()).toEqual([...CODIGOS_A_COMPARAR])
  })

  it.each(CASOS.map(c => [c.nombre, c] as const))('%s: el caso sembró lo que dice', async (_nombre, caso) => {
    const { venueId } = sembrados.get(caso.nombre)!
    const alcanza: string[] = []
    for (const codigo of SONDAS) if (await venueHasFeatureAccess(venueId, codigo)) alcanza.push(codigo)
    expect(alcanza).toEqual(SONDAS.filter(s => caso.alcanza.includes(s)))
  })

  it.each(CASOS.map(c => [c.nombre] as const))('%s: las salidas del negocio y de su organización contestan igual', async nombre => {
    const { venueId, organizationId } = sembrados.get(nombre)!
    const { diferencias, panelOmitido } = await diferenciasDelNegocio(venueId)
    expect(panelOmitido).toBe(false)
    const { ganadas, otras } = await separarPermitidas([...diferencias, ...(await diferenciasDeLaOrganizacion(organizationId))])
    expect(otras).toEqual([])
    // La prueba LISTA lo que se gana: en el acceso, exactamente lo editable del plan vigente que la composición no traía.
    const caso = CASOS.find(c => c.nombre === nombre)!
    const composicion = caso.contratoPro?.concesion ?? null
    const pro = repartoVigente(await repartosPublicados()).PRO
    const esperadas =
      composicion === null
        ? []
        : CODIGOS_A_COMPARAR.filter(c => CODIGOS_EDITABLES.includes(c) && pro.includes(c) && !composicion.includes(c))
    const enAcceso = ganadas.filter(d => d.salida === 'acceso').map(d => d.codigo)
    expect(enAcceso).toEqual(esperadas)
    if (ganadas.length) {
      const porSalida = new Map<string, string[]>()
      for (const d of ganadas) porSalida.set(`${d.salida}·${d.tipo}`, [...(porSalida.get(`${d.salida}·${d.tipo}`) ?? []), d.codigo])
      console.log(
        `[Task 10] ${nombre}: diferencias permitidas (gana el plan del contrato)\n${[...porSalida].map(([k, v]) => `  ${k} (${v.length}): ${v.join(', ')}`).join('\n')}`,
      )
    }
  })

  it('el lote con todos los negocios a la vez contesta igual', async () => {
    const todos = [...[...sembrados.values()].map(s => s.venueId), ...[...deVarias.values()].flatMap(o => o.venueIds)]
    const { ganadas, otras } = await separarPermitidas(await diferenciasDelLote(todos))
    expect(otras).toEqual([])
    expect(
      ganadas.every(d => d.tipo === 'gana' && d.negocio === sembrados.get('contrato híbrido PRO con concesión vigente')!.venueId),
    ).toBe(true)
  })
})

describe('organizaciones de varias sucursales: el acceso vive sólo en la segunda, o en ninguna (Codex b1 #5)', () => {
  it.each(ORGS_DE_VARIAS.map(o => [o.nombre, o] as const))('%s: la organización sembró lo que dice', async (nombre, org) => {
    const { organizationId, venueIds } = deVarias.get(nombre)!
    const alcanza: string[] = []
    for (const codigo of SONDAS) if (await organizationHasFeatureAccess(organizationId, codigo)) alcanza.push(codigo)
    expect(alcanza).toEqual(SONDAS.filter(s => org.alcanza.includes(s)))
    // La primera sucursal no tiene nada propio: si la organización alcanza algo de pago, viene de la segunda.
    for (const codigo of SONDAS) expect([codigo, await venueHasFeatureAccess(venueIds[0], codigo)]).toEqual([codigo, codigo === 'CHATBOT'])
  })

  it.each(ORGS_DE_VARIAS.map(o => [o.nombre] as const))('%s: la organización y cada sucursal contestan igual', async nombre => {
    const { organizationId, venueIds } = deVarias.get(nombre)!
    const diferencias = await diferenciasDeLaOrganizacion(organizationId)
    for (const venueId of venueIds) diferencias.push(...(await diferenciasDelNegocio(venueId)).diferencias)
    expect(diferencias).toEqual([])
  })

  it('el lote con SÓLO las primeras sucursales contesta igual, como conjunto (ninguna regla trae una de más)', async () => {
    expect(await diferenciasDelLote([...deVarias.values()].map(o => o.venueIds[0]))).toEqual([])
  })
})
