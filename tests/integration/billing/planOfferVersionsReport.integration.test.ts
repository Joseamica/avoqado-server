/**
 * Planes editables B3 (Task 2): «Versiones» contra Postgres REAL. Sólo la base prueba que las piezas SQL del CRM se juntan bien:
 * qué organización es un registro (alta propia, ni demo, ni de prueba, ni oculta), dónde está HOY cada una, evaluada POR SUCURSAL
 * (paga, pausa, cobro rechazado en gracia, prueba, alta), que ninguna condición dé NULL y que la página corte bien las ventanas.
 *
 * Higiene: las filas de la oferta (puntero y versiones) se borran antes y después, como en `plan-offer.candado`. Las 12 versiones
 * se publican en días de una fecha vieja ELEGIDA AL AZAR, y cada organización nace en esa ventana: lo que otras suites dejen hoy
 * cae en la versión abierta (la 12), que aquí no se cuenta, y otra corrida en la misma base cae en otras fechas (un contrato no se
 * puede borrar: su organización se queda). Todo lo demás se borra por los ids que crea este archivo.
 */
import { Prisma, VenueStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { definicionDePrueba } from '@tests/__helpers__/planOfferFixtures'
import { duenoActivoSql, registroContableSql } from '@/services/superadmin/registrosDelAlta'
import { resultadoDeHoySql, versionesConResultados } from '@/services/billing/planOfferVersionsReport'

const suffix = `b3v${Date.now()}`
const NOW = new Date()
const DIA = 86_400_000
const MIN = 60_000
const dentroDe = (ms: number) => new Date(NOW.getTime() + ms)
const hace = (ms: number) => new Date(NOW.getTime() - ms)
// Una fecha vieja al azar (2001–2019), a las 00:00 UTC: la v1 se publica ahí y cada versión siguiente un día después.
const BASE = Date.UTC(2001, 0, 1) + Math.floor(Math.random() * 6900) * DIA
const publicada = (k: number) => new Date(BASE + (k - 1) * DIA)
/** Un momento dentro de la ventana de la versión k (k ≥ 2): seis horas después de publicarse, más unos minutos. */
const enLaVentana = (k: number, minutos = 0) => new Date(publicada(k).getTime() + 6 * 3_600_000 + minutos * MIN)

const organizationIds: string[] = []
const venueIds: string[] = []
const staffIds: string[] = []
const hybridContractIds: string[] = []
let editorId: string
let planProId: string
let planPremiumId: string
let n = 0

async function limpiarLaOferta() {
  await prisma.planOfferPointer.deleteMany({})
  await prisma.planOfferVersion.deleteMany({})
}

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

async function venue(organizationId: string, status: VenueStatus = VenueStatus.ACTIVE) {
  const key = `${suffix}${++n}`
  const { id } = await prisma.venue.create({ data: { organizationId, name: `Negocio ${key}`, slug: `v-${key}`, status } })
  venueIds.push(id)
  return id
}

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

/** Un contrato comercial de plan; con `concesion`, su periodo pagado y la concesión en `[inicio, fin]` (como en el CRM). */
async function contrato(venueId: string, planTier: 'PRO' | 'PREMIUM', concesion: [Date, Date] | null) {
  const key = `b3${suffix}${++n}`
  const funciones = ['LOYALTY_PROGRAM']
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
      includedFeatureCodes: funciones,
      createdById: editorId,
      stripePriceId: `price_${key}`,
      stripeProductId: `prod_${key}`,
    },
  })
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: editorId,
      quote: { schemaVersion: 1, lines: [{ publicationId: publication.id, kind: 'PLAN', planTier, featureCodes: funciones, terms }] },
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
      publicationId: publication.id,
      stripeSubscriptionId: `sub_${key}`,
      stripeItemId: `si_${key}`,
      featureCodes: funciones,
      planTier,
      startsAt: concesion?.[0] ?? NOW,
      paidThrough: concesion?.[1] ?? NOW,
    },
  })
  hybridContractIds.push(created.id)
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
  const filas = await prisma.$queryRaw<Array<{ id: string; resultado: string }>>(
    Prisma.sql`SELECT o."id", ${resultadoDeHoySql(NOW)} AS "resultado" FROM "Organization" o
      WHERE o."id" IN (${Prisma.join(ids)}) AND ${await registroContableSql()}`,
  )
  return new Map(filas.map(f => [f.id, f.resultado]))
}

const casos: Record<string, string> = {}
const fuera: Record<string, string> = {}

describe('«Versiones»: registros por versión y dónde están hoy (Postgres)', () => {
  beforeAll(async () => {
    await limpiarLaOferta()
    editorId = (await prisma.staff.create({ data: { email: `editor-${suffix}@test.mx`, firstName: 'Beto', lastName: 'Editor' } })).id
    staffIds.push(editorId)
    planProId = (
      await prisma.feature.upsert({
        where: { code: 'PLAN_PRO' },
        update: {},
        create: { code: 'PLAN_PRO', name: 'Plan Pro', category: 'OPERATIONS', monthlyPrice: 999 },
      })
    ).id
    planPremiumId = (
      await prisma.feature.upsert({
        where: { code: 'PLAN_PREMIUM' },
        update: {},
        create: { code: 'PLAN_PREMIUM', name: 'Plan Premium', category: 'OPERATIONS', monthlyPrice: 1699 },
      })
    ).id

    // 12 versiones publicadas (la 12 vigente) y una en preparación que no sale.
    let vigenteId = ''
    for (let k = 1; k <= 12; k++) {
      const v = await prisma.planOfferVersion.create({
        data: {
          number: k,
          status: k === 12 ? 'PUBLISHED' : 'SUPERSEDED',
          definition: definicionDePrueba({ netos: { 'PRO:monthly': 79900 + k * 100 } }),
          createdById: editorId,
          publishedById: editorId,
          publishedAt: publicada(k),
        },
      })
      if (k === 12) vigenteId = v.id
    }
    await prisma.planOfferVersion.create({ data: { status: 'PREPARING', definition: definicionDePrueba(), createdById: editorId } })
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
    fuera.sinOrigen = await org({ ...enV2(), acquisitionSource: null })
    // Hecha a mano en la v2; abre el asistente un día después (`dashboard_attach`): no es un alta de esa versión.
    const aMano = enV2()
    fuera.hechaAMano = await org({ ...aMano, acquisitionSource: 'dashboard_attach', startedAt: new Date(aMano.createdAt.getTime() + DIA) })
    fuera.soloLiveDemo = await org(enV2())
    await venue(fuera.soloLiveDemo, VenueStatus.LIVE_DEMO)

    // ── Otras ventanas: la v3 (página 1) y la v1 recortada (página 2) ───────────────────────────────────────────────
    casos.enV3 = await org({ createdAt: enLaVentana(3) })
    casos.enV1 = await org({ createdAt: new Date(publicada(2).getTime() - 10 * DIA) })
    // 31 días antes de la v2: fuera de la v1 recortada, sin versión.
    casos.antesDeLaV1 = await org({ createdAt: new Date(publicada(2).getTime() - 31 * DIA) })
  })

  afterAll(async () => {
    await limpiarLaOferta()
    if (venueIds.length) await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
    if (organizationIds.length) await prisma.crmHiddenClient.deleteMany({ where: { organizationId: { in: organizationIds } } })
    if (organizationIds.length) await prisma.staffOrganization.deleteMany({ where: { organizationId: { in: organizationIds } } })
    if (hybridContractIds.length) {
      await prisma.hybridContract.updateMany({ where: { id: { in: hybridContractIds } }, data: { endedAt: new Date() } })
    }
    if (venueIds.length) {
      await prisma.venueFeature.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds }, hybridContracts: { none: {} } } })
    }
    if (organizationIds.length) {
      await prisma.onboardingProgress.deleteMany({
        where: { organizationId: { in: organizationIds }, organization: { venues: { none: {} } } },
      })
      await prisma.organization.deleteMany({ where: { id: { in: organizationIds }, venues: { none: {} } } })
    }
    // El editor se queda si un contrato lo cita (sus campañas y publicaciones no se borran).
    const libres = staffIds.filter(id => id !== editorId || !hybridContractIds.length)
    if (libres.length) await prisma.staff.deleteMany({ where: { id: { in: libres } } })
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
      // Un cobro rechazado (en gracia) no paga ni es prueba: va aparte.
      cobroRechazadoTrasLaPrueba: 'COBRO_RECHAZADO',
      cobroRechazadoDeQuienPagaba: 'COBRO_RECHAZADO',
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
      enV1: 'ALTA',
      antesDeLaV1: 'ALTA',
    })
  })

  it('no cuentan: demo sin sucursal, correo de la organización o de un dueño activo de prueba, oculta, sin origen, hecha a mano, sólo demo', async () => {
    const r = await resultados(Object.values(fuera))
    expect(Object.keys(fuera).filter(nombre => r.has(fuera[nombre]))).toEqual([])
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

  it('página 1: 12…3, total 12; la v3 cuenta lo suyo y nada de la v2', async () => {
    const p = await versionesConResultados({ page: 1, now: NOW })
    expect(p.versiones.map(v => v.number)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3])
    expect(p).toMatchObject({ total: 12, page: 1, pageSize: 10 })
    expect(p.versiones[0]).toMatchObject({ vigente: true, hasta: null, publicadaPor: 'Beto Editor' })
    const v3 = p.versiones.find(v => v.number === 3)!
    expect(v3).toMatchObject({ hasta: publicada(4).toISOString(), registros: 1, seQuedaronEnElAlta: 1 })
    for (const k of [4, 5, 6, 7, 8, 9, 10, 11]) expect(p.versiones.find(v => v.number === k)!.registros).toBe(0)
    expect(p.versiones.find(v => v.number === 4)!.oferta.PRO.monthlyNetCents).toBe(80300)
  })

  it('página 2: la v2 termina donde empieza la v3 y cuenta lo de su ventana; la v1 recortada cuenta sus 30 días', async () => {
    const p = await versionesConResultados({ page: 2, now: NOW })
    expect(p.versiones.map(v => v.number)).toEqual([2, 1])
    const [v2, v1] = p.versiones
    expect(v2).toMatchObject({ desde: publicada(2).toISOString(), hasta: publicada(3).toISOString(), recortada: false })
    // Los 16 de la ventana de la v2 (todos los del primer caso menos enV3, enV1 y antesDeLaV1): 6 pagan (5 Pro, 1 Premium),
    // 2 en prueba, 1 en pausa, 2 con cobro rechazado, 3 en el alta y 2 en el resto.
    expect(v2).toMatchObject({
      registros: 16,
      pagan: { total: 6, pro: 5, premium: 1 },
      enPrueba: 2,
      enPausa: 1,
      cobroRechazado: 2,
      seQuedaronEnElAlta: 3,
      pagaDeCada100: 38,
    })
    expect(v1).toMatchObject({
      recortada: true,
      desde: new Date(publicada(2).getTime() - 30 * DIA).toISOString(),
      hasta: publicada(2).toISOString(),
      registros: 1,
      seQuedaronEnElAlta: 1,
      publicadaPor: 'Beto Editor',
    })
  })
})
