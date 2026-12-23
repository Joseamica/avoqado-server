/**
 * Planes editables B3 (Task 2): «Versiones» contra Postgres REAL. Sólo la base prueba que las piezas SQL del CRM se juntan bien:
 * qué organización es un registro (alta propia, ni demo, ni de prueba, ni oculta), dónde está HOY cada una, evaluada POR SUCURSAL
 * (paga, pausa, cobro rechazado, prueba, alta), que ninguna condición dé NULL, que la página corte bien las ventanas y la regla de la
 * v1 (sus 30 días antes de la v2, también para quien se registró antes de sembrarla).
 *
 * Base propia, como las pruebas de B1 (`plan-offer.http`): sólo corre en una base desechable y, bajo esa guarda, la suite es dueña de
 * la oferta: al empezar vacía el puntero y las versiones y publica las suyas con los números 1 a 12 de verdad. Sus versiones, sus
 * altas y el `now` que se pasa caen LEJOS (en 2090, en fechas fijas): ningún registro de otra suite cae en sus ventanas, así que los
 * conteos son exactos (también los de la versión abierta). Al terminar borra TODO lo que creó, por los ids que guardó: también los
 * contratos y su organización (la compra y la publicación son inmutables por trigger: se borran con los triggers apagados sólo en
 * esa transacción, como `venueDuplication.service.test.ts`). Así el archivo se puede correr dos veces seguidas en la misma base.
 */
import { Prisma, VenueStatus } from '@prisma/client'
import cuid from 'cuid'
import { formatInTimeZone } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { definicionDePrueba, definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'
import * as inbound from '@/services/crm/inbound.service'
import * as registrosDelAlta from '@/services/superadmin/registrosDelAlta'
import { duenoActivoSql, registroContableSql } from '@/services/superadmin/registrosDelAlta'
import { estadoDeLasCandidatas, resultadoDeHoySql, versionesConResultados } from '@/services/billing/planOfferVersionsReport'
import { estadosDelPlanPorLote } from '@/services/planesLibres/planQueManda'

/**
 * B4 (plan v5): si el cobro v2 sigue rechazado lo dice el estado común, y aquí se lee DE VERDAD (contratos, periodos, avisos y tarjetas
 * en Postgres), no simulado. Sólo se anota a qué sucursales se les preguntó.
 */
jest.mock('@/services/planesLibres/planQueManda', () => {
  const real = jest.requireActual('@/services/planesLibres/planQueManda')
  return { ...real, estadosDelPlanPorLote: jest.fn(real.estadosDelPlanPorLote) }
})
const elLote = estadosDelPlanPorLote as jest.Mock
/** Las tandas de sucursales que se le han preguntado al estado común desde el último `elLote.mockClear()`. */
const tandas = () => elLote.mock.calls.map(([ids]) => ids as string[])

const suffix = `b3v${Date.now()}`
const DIA = 86_400_000
const MIN = 60_000
// Fecha FIJA (dos corridas seguidas en la misma base dan lo mismo): la v1 se publica el 1-ene-2090 y cada versión siguiente un
// día después.
const BASE = Date.UTC(2090, 0, 1)
const publicada = (k: number) => new Date(BASE + (k - 1) * DIA)
/** El «ahora» de la suite: después de la última versión (las filas de plan se miden contra él). */
const NOW = new Date(BASE + 60 * DIA)
const dentroDe = (ms: number) => new Date(NOW.getTime() + ms)
const hace = (ms: number) => new Date(NOW.getTime() - ms)
/** Un momento dentro de la ventana de la versión k: seis horas después de publicarse, más unos minutos. */
const enLaVentana = (k: number, minutos = 0) => new Date(publicada(k).getTime() + 6 * 3_600_000 + minutos * MIN)

const organizationIds: string[] = []
const venueIds: string[] = []
const staffIds: string[] = []
/** La cadena de cada contrato, para borrarla completa al final. */
const hibridos: Array<{ campaign: string; publication: string; purchase: string; contract: string; period?: string }> = []
/** Los planes que esta suite tuvo que crear (si ya existían, no se tocan). */
const planesCreados: string[] = []
let editorId: string
let planProId: string
let planPremiumId: string
let n = 0
const versionIds: string[] = []
let equipoId: string
/** `true` sólo cuando pasó la guarda de la base desechable: si no, la limpieza no toca nada. */
let preparada = false

interface Alta {
  createdAt: Date
  /** `null` = sin progreso del alta. */
  acquisitionSource?: string | null
  startedAt?: Date
  tipo?: 'DEMO' | 'REAL' | null
  email?: string
  terminada?: boolean
}

/** Una organización y su progreso del alta (por default: alta propia de la landing, nacida junta, sin terminar). */
async function org(a: Alta) {
  const key = `${suffix}${++n}`
  const { id } = await prisma.organization.create({
    data: {
      name: `Org ${key}`,
      email: a.email ?? `org-${key}@test.mx`,
      phone: '5555555555',
      createdAt: a.createdAt,
      onboardingCompletedAt: a.terminada ? a.createdAt : null,
    },
  })
  organizationIds.push(id)
  if (a.acquisitionSource !== null) {
    await prisma.onboardingProgress.create({
      data: {
        organizationId: id,
        completedSteps: [],
        acquisitionSource: a.acquisitionSource ?? 'landing_oferta',
        startedAt: a.startedAt ?? a.createdAt,
        step2_onboardingType: a.tipo === undefined ? 'REAL' : a.tipo,
        completedAt: a.terminada ? a.createdAt : null,
      },
    })
  }
  return id
}

/** P4: un contrato local de planes libres (prepago, prueba o cortesía); vigente en NOW si no se dice otra cosa. */
async function contratoLocal(
  venueId: string,
  tipo: 'PREPAGO' | 'PRUEBA' | 'CORTESIA',
  planId: string,
  o: { ofertaNumero?: number; endsAt?: Date } = {},
) {
  await prisma.contratoLocal.create({
    data: {
      venueId,
      tipo,
      planId,
      ofertaNumero: o.ofertaNumero ?? 12,
      featureCodes: ['LOYALTY_PROGRAM'],
      startsAt: hace(35 * DIA),
      endsAt: o.endsAt ?? dentroDe(25 * DIA),
    },
  })
}

/** Una versión que nadie publicó: el contrato que la nombra es ilegible. */
const VERSION_QUE_NO_EXISTE = 13

const datosDelApunte = (publicationId: string) => ({
  planId: 'PRO',
  publicationId,
  intervalo: 'MONTHLY',
  importeCents: 115_884,
  ofertaNumero: 12,
  stripePaymentMethodId: `pm_${suffix}`,
  tarjetaMarca: 'visa',
  tarjetaUltimos4: '4242',
  setupIntentId: `seti_${suffix}${++n}`,
  revisionDeTarjeta: 0,
})

/**
 * Planes libres: la renovación con tarjeta del Pro que el banco rechazó cuando terminó lo pagado (`fin`) en cada una de `suyas`: su compra
 * ya pagada, su contrato, el periodo que terminó y el aviso COBRO_FALLIDO de ese día. Las comparte una sola publicación.
 */
async function renovacionRechazada(suyas: string[], fin: Date = hace(DIA)): Promise<{ publicationId: string }> {
  const { campaignId, publicationId } = await publicacion('PRO')
  const filas = suyas.map(venueId => {
    const key = `b4${suffix}${++n}`
    const cadena = { campaign: campaignId, publication: publicationId, purchase: cuid(), contract: cuid(), period: cuid() }
    hibridos.push(cadena)
    return { ...cadena, venueId, key, sub: `sub_${key}` }
  })
  const inicio = new Date(fin.getTime() - 30 * DIA)
  await prisma.hybridPurchase.createMany({
    data: filas.map(f => ({
      id: f.purchase,
      venueId: f.venueId,
      quotedById: editorId,
      quote: { schemaVersion: 1, lines: [] },
      quoteHash: f.key,
      quoteExpiresAt: inicio,
      status: 'COMPLETED',
      stripeCustomerId: `cus_${f.key}`,
      stripeSubscriptionId: f.sub,
      initialInvoiceId: `in_${f.key}`,
    })),
  })
  await prisma.hybridContract.createMany({
    data: filas.map(f => ({
      id: f.contract,
      venueId: f.venueId,
      purchaseId: f.purchase,
      publicationId,
      stripeSubscriptionId: f.sub,
      stripeItemId: `si_${f.key}`,
      featureCodes: ['LOYALTY_PROGRAM'],
      planId: 'PRO',
      ofertaNumero: 12,
      startsAt: inicio,
      paidThrough: fin,
    })),
  })
  await prisma.hybridPaymentPeriod.createMany({
    data: filas.map(f => ({
      id: f.period,
      venueId: f.venueId,
      stripeSubscriptionId: f.sub,
      stripeInvoiceId: `inv_${f.key}`,
      startsAt: inicio,
      endsAt: fin,
      fundedAmount: '1158.84',
      composition: [{ contractId: f.contract }],
    })),
  })
  const paraFecha = new Date(`${formatInTimeZone(fin, 'America/Mexico_City', 'yyyy-MM-dd')}T00:00:00.000Z`)
  await prisma.avisoDelPlan.createMany({
    data: filas.map(f => ({ venueId: f.venueId, tipo: 'COBRO_FALLIDO', paraFecha, createdAt: fin })),
  })
  return { publicationId }
}

async function venue(organizationId: string, status: VenueStatus = VenueStatus.ACTIVE, conContratosNuevos = false) {
  const key = `${suffix}${++n}`
  const { id } = await prisma.venue.create({
    data: { organizationId, name: `Negocio ${key}`, slug: `v-${key}`, status, conContratosNuevos },
  })
  venueIds.push(id)
  return id
}

/** `cuantas` altas propias de la landing nacidas en `createdAt`, sin terminar. */
async function organizaciones(cuantas: number, createdAt: Date): Promise<string[]> {
  const ids = Array.from({ length: cuantas }, () => cuid())
  organizationIds.push(...ids)
  await prisma.organization.createMany({
    data: ids.map(id => ({ id, name: `Org ${id}`, email: `org-${id}@test.mx`, phone: '5555555555', createdAt })),
  })
  await prisma.onboardingProgress.createMany({
    data: ids.map(organizationId => ({
      organizationId,
      completedSteps: [],
      acquisitionSource: 'landing_oferta',
      startedAt: createdAt,
      step2_onboardingType: 'REAL' as const,
    })),
  })
  return ids
}
/** Una sucursal con la marca de contratos nuevos por cada organización de `orgs` (repetidas = varias sucursales de la misma). */
async function sucursales(orgs: string[]): Promise<string[]> {
  const filas = orgs.map(organizationId => ({ id: cuid(), organizationId }))
  venueIds.push(...filas.map(f => f.id))
  await prisma.venue.createMany({ data: filas.map(f => ({ ...f, name: `Negocio ${f.id}`, slug: `v-${f.id}`, conContratosNuevos: true })) })
  return filas.map(f => f.id)
}
let deApuntes: Promise<{ publicationId: string }> | undefined
/** La publicación que nombran las tarjetas guardadas: una para todas. */
const publicacionDeApuntes = () =>
  (deApuntes ??= publicacion('PRO').then(p => {
    hibridos.push({ campaign: p.campaignId, publication: p.publicationId, purchase: '', contract: '' })
    return p
  }))

async function planRow(
  venueId: string,
  tier: 'PRO' | 'PREMIUM',
  o: { sub?: string | null; endDate?: Date | null; gracePeriodEndsAt?: Date | null } = {},
) {
  return prisma.venueFeature.create({
    data: {
      venueId,
      featureId: tier === 'PREMIUM' ? planPremiumId : planProId,
      monthlyPrice: tier === 'PREMIUM' ? 1699 : 999,
      active: true,
      endDate: o.endDate ?? null,
      gracePeriodEndsAt: o.gracePeriodEndsAt ?? null,
      stripeSubscriptionId: o.sub === undefined ? `sub_${suffix}${++n}` : o.sub,
      startDate: hace(30 * DIA),
    },
  })
}

/** La pausa de retención como la escribe `applyRetentionOffer`: en la sucursal, con su suscripción y cuándo reanuda. */
async function pausa(venueId: string, subscriptionId: string, resumesAt: Date) {
  await prisma.activityLog.create({
    data: { venueId, action: 'PLAN_RETENTION_PAUSE', entity: 'VenueFeature', data: { subscriptionId, resumesAt: resumesAt.toISOString() } },
  })
}

/** Una publicación comercial de plan, con su campaña. */
async function publicacion(planTier: 'PRO' | 'PREMIUM') {
  const key = `b3${suffix}${++n}`
  const terms = {
    currency: 'MXN',
    interval: 'MONTHLY',
    price: 999,
    taxIncluded: true,
    promotionCycles: null,
    renewal: { kind: 'SAME_PRICE' },
  }
  const definition = { schemaVersion: 1, kind: 'PLAN', planTier, terms }
  const campaign = await prisma.hybridCampaign.create({
    data: {
      code: key,
      slug: key,
      name: key,
      draftDefinition: definition,
      startsAt: hace(60 * DIA),
      endsAt: dentroDe(60 * DIA),
      capacity: 5,
      audience: 'ALL',
      createdById: editorId,
    },
  })
  const publication = await prisma.hybridOfferPublication.create({
    data: {
      campaignId: campaign.id,
      version: 1,
      name: key,
      definition,
      definitionHash: 'b'.repeat(64),
      includedFeatureCodes: ['LOYALTY_PROGRAM'],
      createdById: editorId,
      stripePriceId: `price_${key}`,
      stripeProductId: `prod_${key}`,
    },
  })
  return { key, terms, campaignId: campaign.id, publicationId: publication.id }
}

/** Un contrato comercial de plan; con `concesion`, su periodo pagado y la concesión en `[inicio, fin]` (como en el CRM). */
async function contrato(venueId: string, planTier: 'PRO' | 'PREMIUM', concesion: [Date, Date] | null, planIdV2?: string) {
  const { key, terms, campaignId, publicationId } = await publicacion(planTier)
  const funciones = ['LOYALTY_PROGRAM']
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: editorId,
      quote: { schemaVersion: 1, lines: [{ publicationId, kind: 'PLAN', planTier, featureCodes: funciones, terms }] },
      quoteHash: key,
      quoteExpiresAt: dentroDe(DIA),
      status: 'COMPLETED',
      stripeCustomerId: `cus_${key}`,
      stripeSubscriptionId: `sub_${key}`,
      initialInvoiceId: `in_${key}`,
    },
  })
  const created = await prisma.hybridContract.create({
    data: {
      venueId,
      purchaseId: purchase.id,
      publicationId,
      stripeSubscriptionId: `sub_${key}`,
      stripeItemId: `si_${key}`,
      featureCodes: funciones,
      // P4: un plan v2 pagado con tarjeta va sin tier y con su plan.
      ...(planIdV2 ? { planTier: null, planId: planIdV2, ofertaNumero: 12 } : { planTier }),
      startsAt: concesion?.[0] ?? NOW,
      paidThrough: concesion?.[1] ?? NOW,
    },
  })
  const cadena = {
    campaign: campaignId,
    publication: publicationId,
    purchase: purchase.id,
    contract: created.id,
  } as (typeof hibridos)[number]
  hibridos.push(cadena)
  if (!concesion) return
  const [inicio, fin] = concesion
  const period = await prisma.hybridPaymentPeriod.create({
    data: {
      venueId,
      stripeSubscriptionId: `sub_${key}`,
      stripeInvoiceId: `inv_${key}`,
      startsAt: inicio,
      endsAt: fin,
      fundedAmount: '999.00',
      composition: [{ contractId: created.id, itemId: `si_${key}`, featureCodes: funciones, priceId: `price_${key}`, amount: '999.00' }],
    },
  })
  cadena.period = period.id
  await prisma.capabilityGrant.create({
    data: {
      venueId,
      featureCode: funciones[0],
      sourceId: `${period.id}:${created.id}`,
      contractId: created.id,
      paymentPeriodId: period.id,
      startsAt: inicio,
      endsAt: fin,
    },
  })
}

async function dueno(
  organizationId: string,
  o: { email?: string; isPrimary?: boolean; isActive?: boolean; active?: boolean; joinedAt?: Date },
) {
  const key = `${suffix}${++n}`
  const staff = await prisma.staff.create({
    data: {
      email: o.email ?? `owner-${key}@test.mx`,
      firstName: `Dueño${n}`,
      lastName: 'Prueba',
      phone: `55${n}`,
      active: o.active ?? true,
    },
  })
  staffIds.push(staff.id)
  await prisma.staffOrganization.create({
    data: {
      staffId: staff.id,
      organizationId,
      role: 'OWNER',
      isPrimary: o.isPrimary ?? false,
      isActive: o.isActive ?? true,
      joinedAt: o.joinedAt ?? hace(DIA),
    },
  })
  return staff
}

/** Cada organización de este archivo: si cuenta como registro y, si cuenta, dónde está hoy. */
async function resultados(ids: string[]): Promise<Map<string, string>> {
  const registros = {
    de: Prisma.sql`"Organization" o`,
    donde: Prisma.sql`o."id" IN (${Prisma.join(ids)}) AND ${await registroContableSql()}`,
  }
  const { rechazadas, ilegibles } = await estadoDeLasCandidatas(NOW, registros)
  const filas = await prisma.$queryRaw<Array<{ id: string; resultado: string }>>(
    Prisma.sql`SELECT o."id", ${resultadoDeHoySql(NOW, undefined, rechazadas, ilegibles)} AS "resultado"
      FROM ${registros.de} WHERE ${registros.donde}`,
  )
  return new Map(filas.map(f => [f.id, f.resultado]))
}

const casos: Record<string, string> = {}
const fuera: Record<string, string> = {}
let rechazadaDeLaOculta: string
/** La organización de la v6: cortesía Premium encima de una renovación rechazada. */
let bajoCortesia: { venueId: string; publicationId: string }

describe('«Versiones»: registros por versión y dónde están hoy (Postgres)', () => {
  beforeAll(async () => {
    if (!/test|hybrid/i.test(new URL(process.env.TEST_DATABASE_URL!).pathname)) throw new Error('Disposable DB required')
    preparada = true
    // La suite es dueña de la oferta, como B1: empieza sin puntero ni versiones.
    await prisma.planOfferPointer.deleteMany({})
    await prisma.planOfferVersion.deleteMany({})
    editorId = (await prisma.staff.create({ data: { email: `editor-${suffix}@test.mx`, firstName: 'Beto', lastName: 'Editor' } })).id
    staffIds.push(editorId)
    const plan = async (code: string, name: string, monthlyPrice: number) => {
      const ya = await prisma.feature.findUnique({ where: { code }, select: { id: true } })
      if (ya) return ya.id
      const { id } = await prisma.feature.create({ data: { code, name, category: 'OPERATIONS', monthlyPrice } })
      planesCreados.push(id)
      return id
    }
    planProId = await plan('PLAN_PRO', 'Plan Pro', 999)
    planPremiumId = await plan('PLAN_PREMIUM', 'Plan Premium', 1699)

    // 12 versiones publicadas (la 12, vigente, es una v2 con el Básico) y una en preparación que no sale.
    let vigenteId = ''
    for (let k = 1; k <= 12; k++) {
      const v = await prisma.planOfferVersion.create({
        data: {
          number: k,
          status: k === 12 ? 'PUBLISHED' : 'SUPERSEDED',
          definition: (k === 12 ? definicionV2DePrueba() : definicionDePrueba({ netos: { 'PRO:monthly': 79900 + k * 100 } })) as object,
          createdById: editorId,
          publishedById: editorId,
          publishedAt: publicada(k),
        },
      })
      versionIds.push(v.id)
      if (k === 12) vigenteId = v.id
    }
    const preparando = await prisma.planOfferVersion.create({
      data: { status: 'PREPARING', definition: definicionDePrueba(), createdById: editorId },
    })
    versionIds.push(preparando.id)
    await prisma.planOfferPointer.create({ data: { id: 'vigente', currentVersionId: vigenteId, revision: 12 } })

    // ── Cuentan, en la ventana de la v2 ──────────────────────────────────────────────────────────────────────────────
    let m = 0
    const enV2 = () => ({ createdAt: enLaVentana(2, ++m) })
    const conSucursal = async (nombre: string, build: (venueId: string) => Promise<unknown>) => {
      const id = await org(enV2())
      casos[nombre] = id
      await build(await venue(id))
      return id
    }

    await conSucursal('pagaPro', v => planRow(v, 'PRO'))
    await conSucursal('pagaPremium', v => planRow(v, 'PREMIUM'))
    const proYPrueba = await conSucursal('pagaProYPruebaPremium', v => planRow(v, 'PRO'))
    await planRow(await venue(proYPrueba), 'PREMIUM', { endDate: dentroDe(10 * DIA) })
    await conSucursal('pruebaPro', v => planRow(v, 'PRO', { endDate: dentroDe(10 * DIA) }))
    await conSucursal('pruebaProEnElInstante', v => planRow(v, 'PRO', { endDate: NOW }))
    // Las dos formas en que `stripe.service` deja un cobro rechazado: tras la prueba, el fin pasa al fin de la gracia (4 días);
    // a quien ya pagaba sólo le pone la gracia.
    await conSucursal('cobroRechazadoTrasLaPrueba', v =>
      planRow(v, 'PRO', { endDate: dentroDe(4 * DIA), gracePeriodEndsAt: dentroDe(4 * DIA) }),
    )
    await conSucursal('cobroRechazadoDeQuienPagaba', v => planRow(v, 'PRO', { gracePeriodEndsAt: dentroDe(7 * DIA) }))
    // Quien ya pagaba conserva el acceso hasta el 4.º intento: con la gracia vencida sigue siendo un cobro rechazado (un pago la
    // habría limpiado) y no vuelve a «pagan» sólo porque pasó el tiempo.
    await conSucursal('cobroRechazadoConGraciaVencida', v => planRow(v, 'PRO', { gracePeriodEndsAt: hace(DIA) }))
    // Tras la prueba, la gracia y el fin son la misma fecha (`stripe.service`, TRAS_PRUEBA): vencidas las dos, ya perdió el acceso
    // por no pagar y sale de «cobro rechazado», como una prueba que venció (codex-b3-code r3 #1).
    await conSucursal('trasLaPruebaConTodoVencido', v => planRow(v, 'PRO', { endDate: hace(DIA), gracePeriodEndsAt: hace(DIA) }))
    await conSucursal('pausaDeLaUnica', async v => {
      await planRow(v, 'PRO', { sub: `sub_pausa_${suffix}` })
      await pausa(v, `sub_pausa_${suffix}`, dentroDe(60 * DIA))
    })
    const pausaYPago = await conSucursal('pausaEnAyPagoEnB', async v => {
      await planRow(v, 'PRO', { sub: `sub_pausaA_${suffix}` })
      await pausa(v, `sub_pausaA_${suffix}`, dentroDe(60 * DIA))
    })
    await planRow(await venue(pausaYPago), 'PRO', { sub: `sub_pagaB_${suffix}` })
    // Una pausa que ya reanudó no aparta a nadie: paga.
    await conSucursal('pausaVencida', async v => {
      await planRow(v, 'PRO', { sub: `sub_vencida_${suffix}` })
      await pausa(v, `sub_vencida_${suffix}`, hace(DIA))
    })
    await conSucursal('contratoSinConcesion', v => contrato(v, 'PRO', [hace(60 * DIA), hace(30 * DIA)]))
    await conSucursal('contratoPremiumPendienteConPro', async v => {
      await contrato(v, 'PRO', [hace(10 * DIA), dentroDe(20 * DIA)])
      await contrato(v, 'PREMIUM', null)
    })
    casos.altaSinSucursal = await org({ ...enV2(), tipo: null })
    casos.reclamoCampana = await org({ ...enV2(), acquisitionSource: 'dashboard_attach' })
    await prisma.onboardingProgress.update({
      where: { organizationId: casos.reclamoCampana },
      data: { launchCampaignClaimedAt: dentroDe(0) },
    })
    // Un dueño inactivo con correo de prueba no la saca; el dueño activo (no el primario inactivo) es el de `duenoActivoSql`.
    casos.conDuenos = await org(enV2())
    await venue(casos.conDuenos)
    await dueno(casos.conDuenos, { email: `inactivo-${suffix}@avoqado.io`, isPrimary: true, isActive: false })
    await dueno(casos.conDuenos, { email: `staffbaja-${suffix}@test.mx`, isPrimary: true, active: false })
    await dueno(casos.conDuenos, { email: `segundo-${suffix}@test.mx`, joinedAt: hace(DIA) })
    await dueno(casos.conDuenos, { email: `primero-${suffix}@test.mx`, joinedAt: hace(2 * DIA) })
    casos.terminadaSinPlan = await org({ ...enV2(), terminada: true })
    await venue(casos.terminadaSinPlan)

    // ── No cuentan ───────────────────────────────────────────────────────────────────────────────────────────────────
    fuera.demoSinSucursal = await org({ ...enV2(), tipo: 'DEMO' })
    fuera.correoDePrueba = await org({ ...enV2(), email: `alguien-${suffix}@RESEND.dev` })
    fuera.duenoDePrueba = await org(enV2())
    await venue(fuera.duenoDePrueba)
    await dueno(fuera.duenoDePrueba, { email: `dueno-${suffix}@avoqado.io` })
    fuera.oculta = await org(enV2())
    await prisma.crmHiddenClient.create({ data: { organizationId: fuera.oculta } })
    rechazadaDeLaOculta = await venue(fuera.oculta, VenueStatus.ACTIVE, true)
    await renovacionRechazada([rechazadaDeLaOculta])
    fuera.sinOrigen = await org({ ...enV2(), acquisitionSource: null })
    // Hecha a mano en la v2; abre el asistente un día después (`dashboard_attach`): no es un alta de esa versión.
    const aMano = enV2()
    fuera.hechaAMano = await org({ ...aMano, acquisitionSource: 'dashboard_attach', startedAt: new Date(aMano.createdAt.getTime() + DIA) })
    fuera.soloLiveDemo = await org(enV2())
    await venue(fuera.soloLiveDemo, VenueStatus.LIVE_DEMO)
    fuera.soloTrial = await org(enV2())
    await venue(fuera.soloTrial, VenueStatus.TRIAL)
    // Hecha a mano; el dueño abre el asistente a los 5 min y reclama una campaña: tampoco es un alta propia (codex-b3-code r1 #4).
    const aMano5 = enV2()
    fuera.abreElAsistenteA5Min = await org({
      ...aMano5,
      acquisitionSource: 'dashboard_attach',
      startedAt: new Date(aMano5.createdAt.getTime() + 5 * MIN),
    })
    // Un tabulador y un espacio duro alrededor no esconden un correo de prueba (`BTRIM` recorta lo mismo que `trim()` de JS).
    fuera.correoDePruebaConEspacios = await org({ ...enV2(), email: `\talguien-${suffix}@resend.dev\u00a0\n` })

    // ── P4 (planes libres), en la ventana de la v5: planes v2 por prepago, tarjeta, prueba y cortesía ─────────────────
    let m5 = 0
    const enV5 = async (nombre: string, build: (venueId: string) => Promise<unknown>, terminada = false) => {
      casos[nombre] = await org({ createdAt: enLaVentana(5, ++m5), terminada })
      await build(await venue(casos[nombre], VenueStatus.ACTIVE, true))
    }
    const otraSucursalDe = (nombre: string) => venue(casos[nombre], VenueStatus.ACTIVE, true)
    await enV5('v2PrepagoBasico', v => contratoLocal(v, 'PREPAGO', 'BASICO_2'))
    await enV5('v2TarjetaPro', v => contrato(v, 'PRO', [hace(10 * DIA), dentroDe(20 * DIA)], 'PRO'))
    await enV5('v2PruebaLocal', v => contratoLocal(v, 'PRUEBA', 'BASICO_2'))
    // Una cortesía no es pago ni prueba.
    await enV5('v2Cortesia', v => contratoLocal(v, 'CORTESIA', 'PREMIUM'), true)
    // Codex b2-s1 r1 #6: Pro clásico en una sucursal y Premium v2 en otra: cuenta el de rango más alto.
    await enV5('proClasicoYPremiumV2', async v => {
      await planRow(v, 'PRO')
      await contratoLocal(await otraSucursalDe('proClasicoYPremiumV2'), 'PREPAGO', 'PREMIUM')
    })
    // B4 (Codex código r1 #6): una sucursal ilegible (su contrato nombra una versión que no existe) con un prepago vigente NO cuenta como
    // pago: la organización es INDETERMINADA…
    await enV5('v2IlegibleConPrepago', v => contratoLocal(v, 'PREPAGO', 'BASICO_2', { ofertaNumero: VERSION_QUE_NO_EXISTE }))
    // …pero si otra sucursal DETERMINADA de la misma organización paga, esa gana.
    await enV5('v2IlegibleYOtraPaga', async v => {
      await contratoLocal(v, 'PREPAGO', 'BASICO_2', { ofertaNumero: VERSION_QUE_NO_EXISTE })
      await contratoLocal(await otraSucursalDe('v2IlegibleYOtraPaga'), 'PREPAGO', 'PREMIUM')
    })
    // Codex b2-s1 r1 #7 y r2 #5: la renovación que el banco rechazó ayer sigue en sus 3 días.
    await enV5('v2CobroRechazado', v => renovacionRechazada([v]))
    // Una organización que paga en otra sucursal sigue contando como pagada (plan v2 #9).
    await enV5('v2RechazoYOtraPaga', async v => {
      await renovacionRechazada([v])
      await contratoLocal(await otraSucursalDe('v2RechazoYOtraPaga'), 'PREPAGO', 'PREMIUM')
    })
    // La tarjeta guardada para renovar su prepago no pasó. Sus tarjetas de ciclos anteriores no cuentan: manda la última tocada (B4,
    // plan v3 H5: una por negocio, elegida en Postgres).
    await enV5('v2TarjetaGuardadaNoPaso', async v => {
      await contratoLocal(v, 'PREPAGO', 'PRO', { endsAt: hace(DIA) })
      const { publicationId } = await publicacionDeApuntes()
      for (const updatedAt of [hace(60 * DIA), dentroDe(-DIA + MIN), hace(90 * DIA)])
        await prisma.cobroAlVencer.create({ data: { ...datosDelApunte(publicationId), venueId: v, estado: 'FALLO', updatedAt } })
    })
    // Aquí la última tocada es de un ciclo anterior: no es un rechazo de hoy.
    await enV5(
      'v2FalloDeUnCicloAnterior',
      async v => {
        await contratoLocal(v, 'PREPAGO', 'PRO', { endsAt: hace(DIA) })
        const { publicationId } = await publicacionDeApuntes()
        for (const updatedAt of [hace(90 * DIA), hace(60 * DIA)])
          await prisma.cobroAlVencer.create({ data: { ...datosDelApunte(publicationId), venueId: v, estado: 'FALLO', updatedAt } })
      },
      true,
    )
    // Uno de hace 10 días ya pasó sus 3 días: el barrido la corta.
    await enV5('v2CobroRechazadoHaceDiezDias', v => renovacionRechazada([v], hace(10 * DIA)), true)

    // ── La v6: el caso del plan v2 #5; la v7, 501 organizaciones; la v8, una organización con 501 sucursales ────────
    const enV6 = await venue(await org({ createdAt: enLaVentana(6), terminada: true }), VenueStatus.ACTIVE, true)
    await contratoLocal(enV6, 'CORTESIA', 'PREMIUM')
    bajoCortesia = { venueId: enV6, ...(await renovacionRechazada([enV6])) }
    await renovacionRechazada(await sucursales(await organizaciones(501, enLaVentana(7))))
    const unaConMuchas = await org({ createdAt: enLaVentana(8) })
    const las501 = (await sucursales(Array.from({ length: 501 }, () => unaConMuchas))).sort()
    await prisma.contratoLocal.createMany({
      data: las501.slice(0, 500).map(venueId => ({
        venueId,
        tipo: 'CORTESIA',
        planId: 'PREMIUM',
        ofertaNumero: 12,
        featureCodes: ['LOYALTY_PROGRAM'],
        startsAt: hace(5 * DIA),
        endsAt: dentroDe(25 * DIA),
      })),
    })
    // Sólo la última en leerse trae el rechazo.
    await renovacionRechazada([las501[500]])

    // ── Otras ventanas: la v3 (página 1) y la v1 recortada (página 2) ───────────────────────────────────────────────
    casos.enV3 = await org({ createdAt: enLaVentana(3) })
    // Eligió DEMO pero tiene una sucursal real: sí es un registro.
    casos.demoConSucursalReal = await org({ createdAt: enLaVentana(3, 5), tipo: 'DEMO' })
    await venue(casos.demoConSucursalReal)
    // La v1 es la semilla: cuenta los 30 días antes de la v2, también a quien se registró ANTES de sembrarla.
    casos.enV1AntesDeSembrarla = await org({ createdAt: new Date(publicada(2).getTime() - 10 * DIA) })
    casos.enV1 = await org({ createdAt: enLaVentana(1) })
    // 31 días antes de la v2: fuera de la v1 recortada, sin versión.
    casos.antesDeLaV1 = await org({ createdAt: new Date(publicada(2).getTime() - 31 * DIA) })
    // La del equipo de ventas, fuera de toda ventana: sólo la prueba del equipo la mira.
    equipoId = await org({ createdAt: new Date(publicada(1).getTime() - 40 * DIA) })
  })

  afterAll(async () => {
    if (!preparada) return
    // Primero el puntero (su llave impide borrar la versión a la que apunta).
    await prisma.planOfferPointer.deleteMany({ where: { id: 'vigente', currentVersionId: { in: versionIds } } })
    if (versionIds.length) await prisma.planOfferVersion.deleteMany({ where: { id: { in: versionIds } } })
    if (venueIds.length) await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
    if (organizationIds.length) await prisma.crmHiddenClient.deleteMany({ where: { organizationId: { in: organizationIds } } })
    if (organizationIds.length) await prisma.staffOrganization.deleteMany({ where: { organizationId: { in: organizationIds } } })
    // La cadena de los contratos: la compra y la publicación son inmutables por trigger; se borran con los triggers apagados SÓLO en
    // esta transacción y SÓLO por los ids que creó esta suite.
    if (hibridos.length) {
      const de = (k: 'campaign' | 'publication' | 'purchase' | 'contract' | 'period') => [
        ...new Set(hibridos.map(h => h[k]).filter((id): id is string => !!id)),
      ]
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
    if (venueIds.length) {
      await prisma.contratoLocal.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.cobroAlVencer.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venueFeature.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (organizationIds.length) {
      await prisma.onboardingProgress.deleteMany({ where: { organizationId: { in: organizationIds } } })
      await prisma.organization.deleteMany({ where: { id: { in: organizationIds } } })
    }
    if (staffIds.length) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    if (planesCreados.length) await prisma.feature.deleteMany({ where: { id: { in: planesCreados } } })
  })

  it('cada organización, evaluada por sucursal, cae donde dicen las reglas del CRM', async () => {
    const r = await resultados(Object.values(casos))
    // Todas de un jalón: si una regla se rompe, se ven todas las que cambian (`NO CUENTA` = desapareció de los registros).
    const vistas = Object.fromEntries(Object.entries(casos).map(([nombre, id]) => [nombre, r.get(id) ?? 'NO CUENTA']))
    expect(vistas).toEqual({
      pagaPro: 'PAGA_PRO',
      pagaPremium: 'PAGA_PREMIUM',
      // Paga Pro en una sucursal y prueba Premium en otra: paga Pro, no «en prueba».
      pagaProYPruebaPremium: 'PAGA_PRO',
      pruebaPro: 'PRUEBA',
      pruebaProEnElInstante: 'PRUEBA',
      // Un cobro rechazado (conserva el acceso con la gracia puesta) no paga ni es prueba: va aparte.
      cobroRechazadoTrasLaPrueba: 'COBRO_RECHAZADO',
      cobroRechazadoDeQuienPagaba: 'COBRO_RECHAZADO',
      cobroRechazadoConGraciaVencida: 'COBRO_RECHAZADO',
      // Sin acceso por no pagar: ni cobro rechazado ni paga.
      trasLaPruebaConTodoVencido: 'RESTO',
      pausaDeLaUnica: 'PAUSA',
      // La pausa es de SU sucursal y SU suscripción: la otra sucursal sí paga.
      pausaEnAyPagoEnB: 'PAGA_PRO',
      pausaVencida: 'PAGA_PRO',
      // Un contrato sin concesión vigente no paga; el Premium pendiente no se adueña del Pro ya entregado.
      contratoSinConcesion: 'RESTO',
      contratoPremiumPendienteConPro: 'PAGA_PRO',
      // Alta a medias sin sucursal y con el tipo sin elegir (NULL): cuenta, en el alta.
      altaSinSucursal: 'ALTA',
      reclamoCampana: 'ALTA',
      conDuenos: 'ALTA',
      terminadaSinPlan: 'RESTO',
      enV3: 'ALTA',
      demoConSucursalReal: 'ALTA',
      enV1AntesDeSembrarla: 'ALTA',
      enV1: 'ALTA',
      antesDeLaV1: 'ALTA',
      v2PrepagoBasico: 'PAGA_PLAN:BASICO_2',
      v2TarjetaPro: 'PAGA_PLAN:PRO',
      v2PruebaLocal: 'PRUEBA',
      v2Cortesia: 'RESTO',
      proClasicoYPremiumV2: 'PAGA_PLAN:PREMIUM',
      v2IlegibleConPrepago: 'INDETERMINADA',
      v2IlegibleYOtraPaga: 'PAGA_PLAN:PREMIUM',
      v2CobroRechazado: 'COBRO_RECHAZADO',
      v2RechazoYOtraPaga: 'PAGA_PLAN:PREMIUM',
      v2TarjetaGuardadaNoPaso: 'COBRO_RECHAZADO',
      v2FalloDeUnCicloAnterior: 'RESTO',
      v2CobroRechazadoHaceDiezDias: 'RESTO',
    })
  })

  it('no cuentan: demo sin sucursal, correo de prueba (también con espacios), oculta, sin origen, hecha a mano (un día o 5 min después), sólo demo o TRIAL', async () => {
    const r = await resultados(Object.values(fuera))
    expect(Object.keys(fuera).filter(nombre => r.has(fuera[nombre]))).toEqual([])
  })

  it('la organización del equipo de ventas no cuenta, aunque por lo demás sea un alta propia', async () => {
    expect((await resultados([equipoId])).get(equipoId)).toBe('ALTA')
    const spy = jest.spyOn(inbound, 'teamOrganizationId').mockResolvedValue(equipoId)
    try {
      expect((await resultados([equipoId])).has(equipoId)).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('duenoActivoSql: el dueño activo primario, si no el que entró primero; nunca uno inactivo ni dado de baja', async () => {
    const [d] = await prisma.$queryRaw<
      Array<{ email: string | null; firstName: string | null; lastName: string | null; phone: string | null }>
    >(Prisma.sql`SELECT d.* FROM "Organization" o LEFT JOIN LATERAL ${duenoActivoSql} d ON true WHERE o."id" = ${casos.conDuenos}`)
    expect(d.email).toBe(`primero-${suffix}@test.mx`)
    expect(d).toMatchObject({ lastName: 'Prueba' })
    const [sin] = await prisma.$queryRaw<Array<{ email: string | null }>>(
      Prisma.sql`SELECT d."email" FROM "Organization" o LEFT JOIN LATERAL ${duenoActivoSql} d ON true WHERE o."id" = ${casos.pagaPro}`,
    )
    expect(sin.email).toBeNull()
  })

  it('página 1: 12…3, total 12; la v3 cuenta lo suyo, nada de la v2, y las demás (también la abierta) en cero', async () => {
    const p = await versionesConResultados({ page: 1, now: NOW })
    expect(p.versiones.map(v => v.number)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3])
    expect(p).toMatchObject({ total: 12, page: 1, pageSize: 10 })
    expect(p.versiones[0]).toMatchObject({ vigente: true, hasta: null, publicadaPor: 'Beto Editor' })
    const v3 = p.versiones.find(v => v.number === 3)!
    expect(v3).toMatchObject({ hasta: publicada(4).toISOString(), registros: 2, seQuedaronEnElAlta: 2 })
    for (const k of [4, 9, 10, 11, 12]) expect(p.versiones.find(v => v.number === k)!.registros).toBe(0)
    // P4: la v5 cuenta sus planes v2 por su id (el Pro v2 suma a `pro`; el Premium v2 que gana al Pro clásico, a `premium`), y su
    // renovación rechazada en «cobro rechazado» (Codex b2-s1 r1 #6 y #7).
    expect(p.versiones.find(v => v.number === 5)).toMatchObject({
      registros: 12,
      enPrueba: 1,
      cobroRechazado: 2,
      // B4 (Codex código r1 #6): una sucursal ilegible no paga (v2IlegibleConPrepago es INDETERMINADA y cuenta como registro, no como
      // pago); con otra sucursal determinada que paga Premium, esa gana (v2IlegibleYOtraPaga).
      indeterminadas: 1,
      pagan: { total: 5, pro: 1, premium: 3, porPlan: { BASICO_2: 1, PRO: 1, PREMIUM: 3 } },
      pagaDeCada100: 42,
    })
    expect(p.versiones.find(v => v.number === 4)!.oferta!.PRO.monthlyNetCents).toBe(80300)
  })

  it('B4 (plan v2 #9): cuenta el rechazo de 501 organizaciones y el de la sucursal 501 de una sola, en tandas de 200', async () => {
    elLote.mockClear()
    const p = await versionesConResultados({ page: 1, now: NOW })
    const resumen = { indeterminadas: 0, pagan: { total: 0 }, enPrueba: 0, enPausa: 0, seQuedaronEnElAlta: 0 }
    expect(p.versiones.find(v => v.number === 7)).toMatchObject({ registros: 501, cobroRechazado: 501, ...resumen })
    expect(p.versiones.find(v => v.number === 8)).toMatchObject({ registros: 1, cobroRechazado: 1, ...resumen })
    const leidas = tandas()
    expect(Math.max(...leidas.map(t => t.length))).toBe(200)
    // Cada sucursal se decide una sola vez, y las que no son de las organizaciones de la página no se leen.
    expect(new Set(leidas.flat()).size).toBe(leidas.flat().length)
    expect(leidas.flat()).not.toContain(rechazadaDeLaOculta)
  })

  it('B4 (plan v2 #5): cortesía encima de una renovación rechazada → cuenta; la dueña guarda otra tarjeta a media lectura → esa foto la cuenta y la siguiente ya no', async () => {
    const enLaV6 = async () => (await versionesConResultados({ page: 1, now: NOW })).versiones.find(v => v.number === 6)
    expect(await enLaV6()).toMatchObject({ registros: 1, cobroRechazado: 1 })
    const { venueId, publicationId } = bajoCortesia
    const { estadosDelPlanPorLote: real } = jest.requireActual('@/services/planesLibres/planQueManda')
    elLote.mockImplementationOnce(async (...a: unknown[]) => {
      await prisma.cobroAlVencer.create({ data: { ...datosDelApunte(publicationId), venueId, estado: 'PENDIENTE' } })
      return real(...a)
    })
    expect(await enLaV6()).toMatchObject({ registros: 1, cobroRechazado: 1 })
    expect(await enLaV6()).toMatchObject({ registros: 1, cobroRechazado: 0, pagan: { total: 0 }, enPrueba: 0, seQuedaronEnElAlta: 0 })
  })

  // Codex código r3 H3 (plan v2 #4): en UN cambio, la organización pasa a ser la del equipo de ventas (deja de contar) y su dueña
  // guarda otra tarjeta (su rechazo se resuelve). Antes: 1 registro con 1 rechazo. Después: ninguno. «1 registro sin rechazo» nunca
  // existió: sólo sale si el equipo, las candidatas y los conteos no se leen en la misma foto.
  it.each([
    ['justo después de leer al equipo', 9],
    ['mientras se leen las candidatas', 10],
  ])(
    'B4 (plan v2 #4): el equipo comercial cambia %s → esa lectura conserva su foto y la siguiente ya no la cuenta (v%i)',
    async (momento, version) => {
      const organizationId = await org({ createdAt: enLaVentana(version), terminada: true })
      const venueId = await venue(organizationId, VenueStatus.ACTIVE, true)
      await contratoLocal(venueId, 'CORTESIA', 'PREMIUM')
      const { publicationId } = await renovacionRechazada([venueId])
      const enSuVersion = async () => (await versionesConResultados({ page: 1, now: NOW })).versiones.find(v => v.number === version)
      expect(await enSuVersion()).toMatchObject({ registros: 1, cobroRechazado: 1 })

      const deAntes = await prisma.crmTeam.findUnique({ where: { key: 'default' }, select: { organizationId: true, venueId: true } })
      const equipo = { organizationId, venueId }
      const cambia = () =>
        prisma.$transaction([
          prisma.crmTeam.upsert({ where: { key: 'default' }, create: equipo, update: equipo }),
          prisma.cobroAlVencer.create({ data: { ...datosDelApunte(publicationId), venueId, estado: 'PENDIENTE' } }),
        ])
      const cambios = jest.fn(cambia)
      const espia = jest.spyOn(registrosDelAlta, 'registroContableSql')
      if (momento === 'justo después de leer al equipo') {
        espia.mockImplementationOnce(async (...a) => {
          const leido = await registroContableSql(...a)
          await cambios()
          return leido
        })
      } else {
        const { estadosDelPlanPorLote: real } = jest.requireActual('@/services/planesLibres/planQueManda')
        elLote.mockImplementationOnce(async (...a: unknown[]) => {
          await cambios()
          return real(...a)
        })
      }
      try {
        expect(await enSuVersion()).toMatchObject({ registros: 1, cobroRechazado: 1 })
        expect(cambios).toHaveBeenCalledTimes(1)
        expect(await enSuVersion()).toMatchObject({ registros: 0, cobroRechazado: 0 })
      } finally {
        espia.mockRestore()
        if (deAntes) await prisma.crmTeam.update({ where: { key: 'default' }, data: deAntes })
        else await prisma.crmTeam.deleteMany({ where: { key: 'default', organizationId } })
      }
    },
  )

  it('página 2: la v2 termina donde empieza la v3; la v1 recortada cuenta sus 30 días (también antes de sembrarla) y nada antes', async () => {
    elLote.mockClear()
    const p = await versionesConResultados({ page: 2, now: NOW })
    // Ninguna de sus organizaciones tiene planes nuevos (la oculta no cuenta): no se le pregunta a nadie, aunque la página 1 tenga cientos.
    expect(tandas().flat()).toEqual([])
    expect(p.versiones.map(v => v.number)).toEqual([2, 1])
    const [v2, v1] = p.versiones
    expect(v2).toMatchObject({ desde: publicada(2).toISOString(), hasta: publicada(3).toISOString(), recortada: false })
    // Los 18 de la ventana de la v2 (todos los del primer caso menos enV3, demoConSucursalReal, enV1AntesDeSembrarla, enV1 y
    // antesDeLaV1): 6 pagan (5 Pro, 1 Premium), 2 en prueba, 1 en pausa, 3 con cobro rechazado, 3 en el alta y 3 en el resto.
    expect(v2).toMatchObject({
      registros: 18,
      pagan: { total: 6, pro: 5, premium: 1 },
      enPrueba: 2,
      enPausa: 1,
      cobroRechazado: 3,
      seQuedaronEnElAlta: 3,
      pagaDeCada100: 33,
    })
    // enV1AntesDeSembrarla y enV1 entran; antesDeLaV1 (31 días antes de la v2) no cuenta en ninguna.
    expect(v1).toMatchObject({
      recortada: true,
      desde: new Date(publicada(2).getTime() - 30 * DIA).toISOString(),
      hasta: publicada(2).toISOString(),
      registros: 2,
      seQuedaronEnElAlta: 2,
      publicadaPor: 'Beto Editor',
    })
  })
})
