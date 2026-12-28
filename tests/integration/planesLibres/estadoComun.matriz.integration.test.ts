// Planes libres, ola E r4 (dirección de Astra §6): UNA matriz que compara, en cada caso, el cobro esperado (plan, importe, fecha), el
// acceso de hoy, «Tu plan», el bot de WhatsApp, el MCP, el correo y los botones, contra Postgres de verdad. Los dos casos decisivos:
//   1. Básico con su tarjeta guardada → cortesía Premium MÁS LARGA → «Cambiar tarjeta» → se cobra el Básico en la fecha desplazada.
//   2. Cortesía Premium → compró Básico con tarjeta → su renovación no pasó DURANTE la cortesía → la paga ahí mismo en sus 3 días.
// Cada uno se repite con una cortesía más corta, una confirmación vieja, un precio que cambió, una transferencia y una cancelación.
// Stripe, la oferta vigente, la destinataria del correo y el conciliador de la compra se simulan; lo demás es el código de verdad.
import type { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import express from 'express'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import { createSession } from '@/services/auth/session.service'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '@/mcp/scope'
import { ofertaVigente, versionQueCobra } from '@/services/billing/planOffer'
import { LECTURA_ACOTADA } from '@/services/billing/tarjetaQueCobraria'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import emailService from '@/services/email.service'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { getPlanState } from '@/services/dashboard/planState.service'
import { setVenueDefaultPaymentMethod } from '@/services/dashboard/venue.dashboard.service'
import { crearContratoLocal, moverFinDelContratoLocal, terminarContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import {
  avisarRenovacionFallida,
  diaLocal,
  mandarAviso,
  mandarAvisosDelDia,
  registrarAviso,
  registrarAvisoDelDia,
} from '@/services/planesLibres/avisosDelPlan.service'
import { barrerNegocio } from '@/services/planesLibres/barrido.service'
import { cobrarApuntesVencidos } from '@/services/planesLibres/cobroAlVencer/cobrar.service'
import { provisionHybridPurchase } from '@/services/launchCampaigns/hybridProvision.service'
import { avisarSiStripeLaRechazo, cerrarIntentoEnLaBase } from '@/services/launchCampaigns/hybridLifecycle.service'
import { aplicarTarjeta, cambiarIntervalo, prepararTarjeta, quitarTarjeta } from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { pagarAhora } from '@/services/planesLibres/cobroAlVencer/pagarAhora.service'
import { cotizarPlan, exigirQueSeCobreHoy } from '@/services/planesLibres/compraDePlan.service'
import * as compraHibrida from '@/services/launchCampaigns/hybridPurchase.service'
import { estadoDelPlan, estadosDelPlanPorLote, planQueManda } from '@/services/planesLibres/planQueManda'
import { registrarToqueCerrado } from '@/services/planesLibres/toques.service'
import { sinPlanNuevoSql, sinPlanNuevoWhere } from '@/services/crm/clientFacts'
import { conciliarTiers } from '@/services/planesLibres/conciliadorDelTier.service'
import { planStatus } from '@/services/support/data/capabilities/planStatus'
import { renderPlan } from '@/services/support/data/planText'
import type { DataScope } from '@/services/support/data/catalog'
import { fmtDate } from '@/services/support/data/format'
import { registerPlanAdminTools } from '@/mcp/tools/planAdmin'
import { registerSubscriptionTools } from '@/mcp/tools/subscriptions'
import superadminRoutes from '@/routes/superadmin.routes'
import { cotizar } from '@/services/planesLibres/pagoManual/cotizacion'
import { getVenueSubscriptions } from '@/services/superadmin/subscription.service'
import { hybridHash } from '@/services/launchCampaigns/hybridProvider'
import { checkRendered } from '@/services/support/data/check'
import { fechaCorta } from '@/services/depositos/depositos.service'
import { enCadaCliente } from '../../__helpers__/cadaCliente'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'
import { avisarPlanTerminado } from '@/services/billing/avisosDelBasico'
import { stripe } from '@/services/stripe.service'
import { renglon } from './pantallas.fixture'
import { alas19 } from './reloj.fixture'

jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return true
  },
}))
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaVigente: jest.fn(),
  versionQueCobra: jest.fn(),
}))
jest.mock('@/services/access/planNotification.service', () => ({
  ...jest.requireActual('@/services/access/planNotification.service'),
  resolvePlanNotificationTarget: jest.fn(),
}))
const mockConciliar = jest.fn()
jest.mock('@/services/launchCampaigns/hybridLifecycle.service', () => ({
  ...jest.requireActual('@/services/launchCampaigns/hybridLifecycle.service'),
  reconcileHybridPurchase: (...a: unknown[]) => mockConciliar(...a),
}))
jest.mock('@/mcp/guard', () => ({
  createGuard: (scope: McpScope) => ({
    venueFilter: (id: string) => {
      if (!scope.allowedVenueIds.includes(id)) throw new Error('ScopeError: venue out of scope')
      return { venueId: { in: [id] } }
    },
    requirePermission: jest.fn(),
  }),
}))
const mockCrearSetupIntent = jest.fn()
const mockSetupIntent = jest.fn()
const mockDetach = jest.fn()
/** Las tarjetas ligadas al cliente en Stripe (cada confirmación liga la suya). */
const mockLigadas: string[] = []
/** La renovación que Stripe no pudo cobrar: viva (past_due) y con su factura abierta. */
const FACTURA = 'https://pagar.test/in_renovacion'
/** Ola r5: las suscripciones que Stripe ya canceló (la cobranza en sus 3 días, con su motivo `payment_failed`, o «Quitar tarjeta»). */
const mockCanceladas = new Set<string>()
/** Ola r6 (A): lo que Stripe sabe de la factura de renovación (por default, ningún intento). */
let mockFactura: Record<string, unknown> = {}
/** Ola r5 (C): lo que hace Stripe al crear la suscripción de una compra (el cruce con la cancelación va aquí). */
const mockCrearSuscripcion = jest.fn()
/** B4 P6 (d): «Predeterminado» en «Métodos de pago», la del cliente y la de cada suscripción (las de verdad traen su propio Stripe). */
const mockPredeterminada = jest.fn()
const mockCobrarConLaPredeterminada = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  createPlanSetupIntent: (...a: unknown[]) => mockCrearSetupIntent(...a),
  setDefaultPaymentMethod: (...a: unknown[]) => mockPredeterminada(...a),
  cobrarConLaPredeterminada: (...a: unknown[]) => mockCobrarConLaPredeterminada(...a),
  stripe: {
    setupIntents: { retrieve: (...a: unknown[]) => mockSetupIntent(...a) },
    paymentMethods: {
      retrieve: async (id: string) => ({ id, customer: 'cus_m', card: { fingerprint: `fp_${id}`, brand: 'visa', last4: '4242' } }),
      list: async () => ({
        data: mockLigadas.map(id => ({ id, card: { fingerprint: `fp_${id}`, brand: 'visa', last4: '4242' } })),
      }),
      detach: (...a: unknown[]) => mockDetach(...a),
    },
    subscriptions: {
      list: async () => ({ data: [], has_more: false }),
      retrieve: async (id: string) => ({
        id,
        status: mockCanceladas.has(id) ? 'canceled' : 'past_due',
        cancellation_details: { reason: mockCanceladas.has(id) ? 'payment_failed' : null },
        latest_invoice: { id: 'in_renovacion', status: 'open', hosted_invoice_url: 'https://pagar.test/in_renovacion', ...mockFactura },
      }),
      cancel: async (id: string) => {
        mockCanceladas.add(id)
        return { id, status: 'canceled' }
      },
      create: (...a: unknown[]) => mockCrearSuscripcion(...a),
    },
    invoices: {
      list: async () => ({ data: [{ id: 'in_renovacion', status: 'open' }], has_more: false }),
      voidInvoice: async (id: string) => ({ id, status: 'void' }),
    },
    customers: { retrieve: async () => ({ id: 'cus_m', invoice_settings: { default_payment_method: null } }) },
  },
}))

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const ZONA = 'America/Mexico_City'
const OFERTA = 600_000 + (Date.now() % 90_000)
const OFERTA_VIEJA = OFERTA + 1
let n = 0
const unico = (p: string) => `${p}-mz${stamp}-${++n}`
const ids = {
  orgs: [] as string[],
  venues: [] as string[],
  staff: '',
  ofertas: [] as string[],
  campaign: '',
  publication: '',
  publicationAnual: '',
}
const compras: string[] = []
const DEF: PlanOfferDefinitionV2 = definicionV2DePrueba()
/** La versión con la que ella guardó su tarjeta: el Básico costaba menos (52,200 centavos con IVA). */
const IMPORTE_VIEJO = 52_200
/** Y el de 12 meses de entonces (también distinto del de hoy). */
const IMPORTE_VIEJO_ANUAL = 522_000
const DEF_VIEJA: PlanOfferDefinitionV2 = {
  ...DEF,
  planes: DEF.planes.map(p =>
    p.id === 'BASICO_2' && 'monthly' in p
      ? {
          ...p,
          monthly: { ...p.monthly, netCents: 45_000, grossCents: IMPORTE_VIEJO },
          annual: { ...p.annual, netCents: 450_000, grossCents: IMPORTE_VIEJO_ANUAL },
        }
      : p,
  ),
} as PlanOfferDefinitionV2
const PUB_VIEJA = unico('pub-basico-viejo')
const PUB_VIEJA_ANUAL = unico('pub-basico-viejo-a')
const PREMIUM = DEF.planes.find(p => p.id === 'PREMIUM')!
const BASICO = DEF.planes.find(p => p.id === 'BASICO_2')!

// El MCP de clientes, con la tool registrada de verdad (sólo el guardia de alcance se simula).
const alcance = { staffId: 's-mz', activeOrg: 'o-mz', allowedVenueIds: [] as string[], perVenueAccess: new Map() } as unknown as McpScope
const tools = new Map<string, (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>()
for (const registrar of [registerPlanAdminTools, registerSubscriptionTools])
  registrar({ tool: (...a: any[]) => tools.set(a[0], a[a.length - 1]) } as never, alcance)

beforeAll(async () => {
  for (const [number, definition, lista] of [
    [OFERTA, DEF, { BASICO_2: unico('pub-basico'), 'BASICO_2:YEARLY': unico('pub-basico-a') }],
    [OFERTA_VIEJA, DEF_VIEJA, { BASICO_2: PUB_VIEJA, 'BASICO_2:YEARLY': PUB_VIEJA_ANUAL }],
  ] as const) {
    const v = await prisma.planOfferVersion.create({
      data: { status: 'SUPERSEDED', number, definition: definition as object, hybridPublicationIds: lista, createdById: 'mz-test' },
    })
    ids.ofertas.push(v.id)
  }
  ids.staff = (await prisma.staff.create({ data: { email: `${unico('d')}@example.test`, firstName: 'Due', lastName: 'Ña' } })).id
  const key = unico('cam').replace(/-/g, '')
  const definition = { schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', terms: { interval: 'MONTHLY' } }
  ids.campaign = (
    await prisma.hybridCampaign.create({
      data: {
        code: key,
        slug: key,
        name: key,
        draftDefinition: definition,
        startsAt: new Date(Date.now() - 90 * DIA),
        endsAt: new Date(Date.now() + 90 * DIA),
        capacity: 50,
        audience: 'ALL',
        createdById: ids.staff,
      },
    })
  ).id
  const publicacion = async (version: number, interval: 'MONTHLY' | 'YEARLY') =>
    (
      await prisma.hybridOfferPublication.create({
        data: {
          campaignId: ids.campaign,
          version,
          name: `${key}-${version}`,
          definition: { ...definition, terms: { interval } },
          definitionHash: String(version).repeat(64),
          includedFeatureCodes: [...BASICO.features],
          createdById: ids.staff,
          stripePriceId: `price_${key}_${version}`,
          stripeProductId: `prod_${key}_${version}`,
        },
      })
    ).id
  ids.publication = await publicacion(1, 'MONTHLY')
  ids.publicationAnual = await publicacion(2, 'YEARLY')
})

beforeEach(() => {
  const vigente = { number: OFERTA, versionId: ids.ofertas[0], definition: DEF, respaldo: false }
  ;(ofertaVigente as jest.Mock).mockResolvedValue(vigente)
  ;(versionQueCobra as jest.Mock).mockResolvedValue(vigente)
  ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({
    email: 'duena@example.test',
    locale: 'es',
    venueName: 'Negocio de prueba',
    ownerName: null,
  })
  jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
  mockCrearSetupIntent.mockReset().mockResolvedValue('seti_secret')
  mockDetach.mockReset().mockResolvedValue({})
  mockConciliar.mockReset().mockResolvedValue({ status: 'RENEWAL_PENDING' })
  mockPredeterminada.mockReset().mockResolvedValue(undefined)
  mockCobrarConLaPredeterminada.mockReset().mockResolvedValue(true)
  mockFactura = {}
})

afterEach(() => {
  jest.restoreAllMocks()
  jest.useRealTimers()
})

afterAll(async () => {
  const deEstos = { venueId: { in: ids.venues } }
  // La compra, la publicación, el periodo y las concesiones híbridas son inmutables por trigger: se borran con los triggers apagados
  // SÓLO aquí y SÓLO por lo sembrado (como el barrido).
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.avisoDelPlan.deleteMany({ where: deEstos })
    await tx.cobroAlVencer.deleteMany({ where: deEstos })
    await tx.activityLog.deleteMany({ where: deEstos })
    await tx.capabilityGrant.deleteMany({ where: deEstos })
    await tx.contratoLocal.deleteMany({ where: deEstos })
    await tx.hybridPaymentPeriod.deleteMany({ where: deEstos })
    await tx.hybridBillingOperation.deleteMany({ where: { purchaseId: { in: compras } } })
    await tx.hybridContract.deleteMany({ where: deEstos })
    await tx.hybridPurchase.deleteMany({ where: { id: { in: compras } } })
    await tx.venueFeature.deleteMany({ where: deEstos })
    await tx.hybridOfferPublication.deleteMany({ where: { campaignId: ids.campaign } })
    if (ids.campaign) await tx.hybridCampaign.deleteMany({ where: { id: ids.campaign } })
  })
  await prisma.feature.deleteMany({ where: { id: { in: funcionesCreadas } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.planOfferVersion.deleteMany({ where: { id: { in: ids.ofertas } } })
  await prisma.staff.deleteMany({ where: { id: ids.staff } })
  await prisma.$disconnect()
})

// ---------------------------------------------------------------------------------------------------------------------------------
// Siembra
// ---------------------------------------------------------------------------------------------------------------------------------

const enDias = (d: number) => new Date(Date.now() + d * DIA)

/** La función de un plan de hoy. Si la base no la traía, se borra al final con sus filas. */
const funcionesCreadas: string[] = []
async function planDeHoy(code: 'PLAN_PRO' | 'PLAN_PREMIUM') {
  const hay = await prisma.feature.findUnique({ where: { code }, select: { id: true } })
  if (hay) return hay.id
  const { id } = await prisma.feature.create({ data: { code, name: code, category: 'OPERATIONS', monthlyPrice: 999 } })
  funcionesCreadas.push(id)
  return id
}
/** Una cortesía Premium de las de hoy: su fila de función, sin Stripe. */
const cortesiaDeHoy = async (venueId: string) =>
  prisma.venueFeature.create({
    data: { venueId, featureId: await planDeHoy('PLAN_PREMIUM'), active: true, monthlyPrice: 0, endDate: enDias(40) },
  })

async function negocio() {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, timezone: ZONA, conContratosNuevos: true },
  })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  alcance.allowedVenueIds.push(venue.id)
  return venue.id
}

const local = (venueId: string, tipo: 'PRUEBA' | 'PREPAGO' | 'CORTESIA', planId: string, desde: number, hasta: number) =>
  prisma.$transaction(tx =>
    crearContratoLocal(tx, {
      venueId,
      tipo,
      planId,
      ofertaNumero: OFERTA,
      featureCodes: [...DEF.planes.find(p => p.id === planId)!.features],
      seatCap: null,
      startsAt: enDias(desde),
      endsAt: enDias(hasta),
    }),
  )

/** La tarjeta que guardó para su Básico, con la versión (y el precio) de cuando la guardó. */
const tarjetaDelBasico = (venueId: string, intervalo: 'MONTHLY' | 'YEARLY' = 'MONTHLY') =>
  prisma.cobroAlVencer.create({
    data: {
      venueId,
      estado: 'PENDIENTE',
      planId: 'BASICO_2',
      publicationId: intervalo === 'YEARLY' ? PUB_VIEJA_ANUAL : PUB_VIEJA,
      intervalo,
      importeCents: intervalo === 'YEARLY' ? IMPORTE_VIEJO_ANUAL : IMPORTE_VIEJO,
      ofertaNumero: OFERTA_VIEJA,
      stripePaymentMethodId: 'pm_vieja',
      tarjetaMarca: 'visa',
      tarjetaUltimos4: '1111',
      setupIntentId: unico('seti'),
      revisionDeTarjeta: 0,
    },
  })

/** Su Básico con tarjeta (suscripción v2), con el periodo pagado que termina `finDelPeriodo`. */
async function suscripcionDelBasico(venueId: string, finDelPeriodo: Date, cancelAt: Date | null = null, anual = false) {
  const key = unico('v2').replace(/-/g, '')
  const sub = `sub_${key}`
  const compra = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: ids.staff,
      quote: { schemaVersion: 1, featureCodes: [] },
      quoteHash: key,
      quoteExpiresAt: enDias(1),
      status: 'COMPLETED',
      stripeSubscriptionId: sub,
      stripeCustomerId: 'cus_m',
    },
  })
  compras.push(compra.id)
  const contrato = await prisma.hybridContract.create({
    data: {
      venueId,
      purchaseId: compra.id,
      publicationId: anual ? ids.publicationAnual : ids.publication,
      stripeSubscriptionId: sub,
      stripeItemId: `si_${key}`,
      featureCodes: [...BASICO.features],
      planId: 'BASICO_2',
      ofertaNumero: OFERTA,
      startsAt: new Date(finDelPeriodo.getTime() - 30 * DIA),
      paidThrough: finDelPeriodo,
      cancelAt,
    },
  })
  await prisma.hybridPaymentPeriod.create({
    data: {
      venueId,
      stripeSubscriptionId: sub,
      stripeInvoiceId: `in_${key}`,
      startsAt: new Date(finDelPeriodo.getTime() - 30 * DIA),
      endsAt: finDelPeriodo,
      fundedAmount: '578.84',
      composition: [{ contractId: contrato.id, itemId: `si_${key}`, featureCodes: [], amount: '578.84' }],
    },
  })
  return sub
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Lo que ve cada quien
// ---------------------------------------------------------------------------------------------------------------------------------

interface Visto {
  acceso: string
  /** Lo que se cobraría: el plan, el importe (con IVA, centavos; el de la suscripción, en la versión de su contrato) y el día. */
  cobro: { tipo: string; planId: string; importeCents: number | null; el: string | null; estado: string } | null
  botones: string[]
  planDeLaTarjeta: string | null
  bot: string
  mcp: Record<string, unknown> | null
}

async function ver(venueId: string): Promise<Visto> {
  const ahora = new Date()
  // B4: leído JUNTO con los negocios de todos los casos anteriores contesta lo mismo que solo (Suscripciones, «Versiones» y el MCP leen así).
  const { estados } = await estadosDelPlanPorLote(ids.venues, ahora)
  expect(estados.get(venueId)).toEqual(await estadoDelPlan(venueId, ahora))
  // B4 (P5): y la foto que leen las listas del equipo de Avoqado dice lo mismo que el lector.
  await conciliarTiers(ahora)
  const { manda, obligacion, porCortar, yaPago } = estados.get(venueId)!
  const usaUnoNuevo = manda.fuente === 'LOCAL' || manda.fuente === 'HIBRIDO'
  expect(await prisma.fotoDelPlan.findUnique({ where: { venueId } })).toMatchObject({
    leidaEn: ahora,
    legible: true,
    planId: usaUnoNuevo ? manda.planId : null,
    nombre: usaUnoNuevo ? manda.planName : null,
    nivel: usaUnoNuevo ? { FREE: 'OTRO', PRO: 'PRO', PREMIUM: 'PREMIUM' }[manda.baseTier] : null,
    condicion: !usaUnoNuevo
      ? null
      : manda.tipo !== 'PRORROGA' && manda.finDelContrato! <= ahora
        ? 'POR_RENOVAR'
        : {
            SUSCRIPCION: 'PAGADO',
            PREPAGO: 'PAGADO',
            CORTESIA: 'CORTESIA',
            PRORROGA: 'PRORROGA',
            PRUEBA: obligacion ? 'PRUEBA_CON_TARJETA' : 'PRUEBA_SIN_TARJETA',
          }[manda.tipo!],
    yaPago: yaPago || obligacion?.tipo === 'SUSCRIPCION' || !!porCortar,
    cobroTipo: obligacion?.tipo ?? null,
    cobroPlanId: obligacion?.planId ?? null,
    cobroNombre: obligacion ? BASICO.displayName : null,
    cobroNivel: obligacion ? 'OTRO' : null,
    cobroIntervalo: obligacion?.intervalo ?? null,
    cobroCents: obligacion?.importeCents ?? null,
    cobroEstado: obligacion?.estado ?? null,
  })
  const tuPlan = await getPlanState(venueId, { degradar: true, conBotones: true })
  // B4 P6 (H4): si «Elegir» abre la compra de otro plan, su regla la deja pasar (reemplaza lo que sigue vivo en Stripe).
  if (tuPlan.puedeElegirOtroPlan) {
    const suyas = await prisma.hybridContract.findMany({ where: { venueId }, select: { stripeSubscriptionId: true }, take: 10 })
    const vivas = suyas.map(c => c.stripeSubscriptionId).filter(sub => !mockCanceladas.has(sub))
    await exigirQueSeCobreHoy(prisma, venueId, '', ahora, vivas)
  }
  const scope = {
    venueId,
    organizationId: 'o',
    venueName: 'Negocio de prueba',
    timezone: ZONA,
    day: '',
    kycVerified: true,
    now: ahora,
    rows: 5,
    openOrdersDays: 7,
    depositGroups: 2000,
    depositTimeoutMs: 3000,
  } as DataScope
  const mcp = JSON.parse((await tools.get('get_venue_plan_status')!({ venueId })).content[0].text)
  const ob = tuPlan.obligacion
  // Ola r6 (E): cada fila pasa por el verificador REAL del bot de WhatsApp (el que rechaza la respuesta con CHECK_FAILED).
  const bot = renderPlan(scope, await planStatus.read(scope, {}))
  if (!checkRendered(bot, ZONA)) throw new Error(`El verificador de WhatsApp rechaza «${bot.text}»`)
  return {
    acceso: (await planQueManda(venueId, ahora)).planId,
    cobro: ob
      ? {
          tipo: ob.tipo,
          planId: ob.planId,
          importeCents: ob.importeCents,
          el: ob.seCobraEl,
          estado: ob.estado,
        }
      : null,
    botones: tuPlan.botones ?? [],
    planDeLaTarjeta: tuPlan.planDeLaTarjeta?.planId ?? null,
    bot: bot.text,
    mcp: mcp.obligacion ?? null,
  }
}

/**
 * B4 P6: las pantallas que `ver()` no trae. Lo esperado de cada caso está escrito a mano. Dos casos salen al revés entre el ingreso y
 * «Versiones», y los dos están bien: a la que Stripe canceló con días pagados no se le cobrará más, pero hoy está en un periodo pagado
 * (B-r6a); la que terminó y Stripe todavía no intenta cobrar sigue siendo ingreso, pero hoy no corre ningún periodo pagado (`9b`
 * «cobrándose»). Si algún día uno cambia, se revisa el producto, no lo esperado.
 */
const enLasDemas = (venueId: string) => renglon(venueId, DEF)
const USA_PREMIUM_DE_CORTESIA = { planId: 'PREMIUM', planName: 'Premium', origen: 'CORTESIA' }
const USA_SU_BASICO = { planId: 'BASICO_2', planName: 'Básico', origen: 'SUSCRIPCION' }
const seCobraElBasico = (estado: string, el: Date) => ({
  tipo: 'SUSCRIPCION',
  planId: 'BASICO_2',
  planName: 'Básico',
  importe: 578.84,
  estado,
  el: el.toISOString(),
})

const avisos = (venueId: string) =>
  prisma.avisoDelPlan.findMany({ where: { venueId }, select: { tipo: true, paraFecha: true }, orderBy: { tipo: 'asc' }, take: 20 })

/** «Cambiar tarjeta»: abre la ventana y la confirma con otra tarjeta, como el banco. */
async function cambiarTarjeta(venueId: string, planId: string, intervalo: 'MONTHLY' | 'YEARLY' = 'MONTHLY') {
  await prepararTarjeta(venueId, ids.staff, { planId, intervalo })
  return confirmar(venueId)
}
async function confirmar(venueId: string, llamada = mockCrearSetupIntent.mock.calls.length - 1) {
  const metadata = { ...mockCrearSetupIntent.mock.calls[llamada][1], venueId }
  const si = { id: unico('seti'), status: 'succeeded', customer: 'cus_m', payment_method: unico('pm'), metadata }
  mockLigadas.push(si.payment_method)
  mockSetupIntent.mockResolvedValue(si)
  return aplicarTarjeta(si.id, venueId)
}
const vivo = (venueId: string) =>
  prisma.cobroAlVencer.findFirst({ where: { venueId, estado: { in: ['PENDIENTE', 'COBRANDO', 'FALLO', 'REVISAR'] } } })

// ---------------------------------------------------------------------------------------------------------------------------------
// B4 · Lo que USA y lo que se le COBRA, en «Suscripciones» del SUPERADMIN y en el MCP (Codex código r3 H3)
// ---------------------------------------------------------------------------------------------------------------------------------

describe('B4 · dos cortesías Premium iguales; sólo una dueña dejó su tarjeta para el Básico', () => {
  const negociosConCortesia = async () => {
    const [conTarjeta, sinTarjeta] = [await negocio(), await negocio()]
    const fin = enDias(20)
    for (const venueId of [conTarjeta, sinTarjeta]) await local(venueId, 'CORTESIA', 'PREMIUM', -1, 20)
    await prisma.contratoLocal.updateMany({ where: { venueId: { in: [conTarjeta, sinTarjeta] } }, data: { endsAt: fin } })
    await tarjetaDelBasico(conTarjeta)
    return { conTarjeta, sinTarjeta, fin: fin.toISOString() }
  }

  it('por el endpoint del SUPERADMIN y por `subscription_status`: el mismo acceso, y sólo a la primera se le va a cobrar', async () => {
    const { conTarjeta, sinTarjeta, fin } = await negociosConCortesia()
    await prisma.staffVenue.create({ data: { staffId: ids.staff, venueId: conTarjeta, role: 'SUPERADMIN' } })
    // Con su sesión guardada, como la real (hz:4c6cc82a:D1).
    const { id: sid } = await createSession({ staffId: ids.staff, venueId: conTarjeta, authMethod: 'PASSWORD' })
    const sesion = { sub: ids.staff, orgId: ids.orgs[0], venueId: conTarjeta, role: 'SUPERADMIN', sid }
    const token = jwt.sign(sesion, process.env.ACCESS_TOKEN_SECRET!, { algorithm: 'HS256', expiresIn: '10m' })
    const api = express().use('/superadmin', superadminRoutes)
    const enSuscripciones = async (venueId: string) => {
      const { slug } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { slug: true } })
      const r = await request(api).get('/superadmin/subscriptions/venues').query({ q: slug }).set('Authorization', `Bearer ${token}`)
      expect(r.status).toBe(200)
      const fila = r.body.data.find((f: { venueId: string }) => f.venueId === venueId)
      // Codex código r4 H5: por su id exacto, la misma fila (con la revisión que pide «Corregir fin»).
      const suya = await request(api).get(`/superadmin/subscriptions/venues/${venueId}`).set('Authorization', `Bearer ${token}`)
      expect(suya.body).toEqual({ success: true, data: fila })
      return fila
    }
    const acceso = {
      planTier: 'PREMIUM',
      state: 'active',
      trialEndsAt: null,
      currentPeriodEnd: fin,
      mrr: 0,
      planV2: { planId: 'PREMIUM', planName: 'Premium', origen: 'CORTESIA', contratoId: expect.any(String), endsAt: fin },
      contratosLocales: [expect.objectContaining({ tipo: 'CORTESIA', planId: 'PREMIUM', endsAt: fin, puedeCorregir: true })],
    }
    const una = await enSuscripciones(conTarjeta)
    const otra = await enSuscripciones(sinTarjeta)
    expect(una).toMatchObject({
      ...acceso,
      obligacion: {
        tipo: 'APUNTE',
        planId: 'BASICO_2',
        planName: 'Básico',
        importe: 522,
        intervalo: 'MONTHLY',
        estado: 'AL_DIA',
        seCobraEl: fin,
      },
    })
    expect(otra).toMatchObject({ ...acceso, obligacion: null })

    // El MCP dice lo mismo, sin los contratos (con su revisión) que sólo sirven para «Corregir fin».
    for (const fila of [una, otra].map(({ contratosLocales: _contratos, ...f }) => f)) {
      const r = JSON.parse((await tools.get('subscription_status')!({ venueId: fila.venueId })).content[0].text)
      expect(r.venues).toEqual([fila])
    }
  }, 60_000)

  it('con la consulta del nombre histórico caída, cotizar su Básico sigue con su versión y su importe; sólo el nombre cae a su id', async () => {
    const { conTarjeta } = await negociosConCortesia()
    const deVerdad = prisma.planOfferVersion.findMany.bind(prisma.planOfferVersion)
    // La del nombre no pide `id`; la de las versiones que deciden el dinero, sí.
    const nombres = jest.fn(async () => Promise.reject(new Error('sin los nombres históricos')))
    jest
      .spyOn(prisma.planOfferVersion, 'findMany')
      .mockImplementation(((a: Parameters<typeof deVerdad>[0]) => (a?.select?.id ? deVerdad(a) : nombres())) as never)
    await expect(cotizar(prisma, conTarjeta, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' }, new Date())).resolves.toMatchObject({
      planId: 'BASICO_2',
      planName: 'Básico',
      ofertaNumero: OFERTA_VIEJA,
      importeCents: IMPORTE_VIEJO,
    })
    expect(nombres).not.toHaveBeenCalled()
    // Y de verdad está caída: la fila del SUPERADMIN trae su importe, con el id en vez del nombre.
    expect((await getVenueSubscriptions([conTarjeta]))[0].obligacion).toMatchObject({ planName: 'BASICO_2', importe: 522 })
    expect(nombres).toHaveBeenCalledTimes(1)
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------------------------------------------
// Caso 1 · Básico con tarjeta guardada y una cortesía Premium encima
// ---------------------------------------------------------------------------------------------------------------------------------

describe('caso 1 · Básico con su tarjeta guardada y una cortesía Premium encima', () => {
  it('1a (decisivo) · cortesía MÁS LARGA: usa Premium; se cobra el Básico (su versión y su importe) cuando termina la cortesía; «Cambiar tarjeta» lo conserva', async () => {
    const venueId = await negocio()
    await local(venueId, 'PRUEBA', 'BASICO_2', -10, 5)
    const cortesia = await local(venueId, 'CORTESIA', 'PREMIUM', -1, 20)
    await tarjetaDelBasico(venueId)
    const fin = cortesia.endsAt.toISOString()

    const antes = await ver(venueId)
    expect(antes).toMatchObject({
      acceso: 'PREMIUM',
      cobro: { tipo: 'APUNTE', planId: 'BASICO_2', importeCents: IMPORTE_VIEJO, el: fin, estado: 'AL_DIA' },
      planDeLaTarjeta: 'BASICO_2',
      mcp: { tipo: 'APUNTE', planId: 'BASICO_2', estado: 'AL_DIA', seCobraEl: expect.any(String) },
    })
    expect(antes.botones).toEqual(expect.arrayContaining(['QUITAR_TARJETA', 'CAMBIAR_TARJETA']))
    expect(antes.bot).toContain(PREMIUM.displayName)
    // La tarjeta guardada todavía no es ingreso; para «Versiones» sigue en su prueba, que es lo que corre hoy sin la cortesía.
    expect(await enLasDemas(venueId)).toEqual({
      usa: USA_PREMIUM_DE_CORTESIA,
      cobro: { tipo: 'APUNTE', planId: 'BASICO_2', planName: 'Básico', importe: 522, estado: 'AL_DIA', el: fin },
      fin,
      ingreso: 0,
      clientes: ['PREMIUM', 'CORTESIA', null],
      versiones: 'PRUEBA',
    })

    // El correo de «vence en 7 días» es del día en que se cobra (el fin de la cortesía).
    await registrarAvisoDelDia(venueId, new Date(cortesia.endsAt.getTime() - 7 * DIA))
    expect(await avisos(venueId)).toEqual([{ tipo: 'VENCE_7D', paraFecha: diaLocal(cortesia.endsAt, ZONA) }])

    // «Cambiar tarjeta» del Básico: se guarda con lo que ella autorizó (la versión vieja y su importe), nunca el precio de hoy.
    expect(await cambiarTarjeta(venueId, 'BASICO_2')).toMatchObject({ aplicada: true })
    expect(await vivo(venueId)).toMatchObject({
      estado: 'PENDIENTE',
      planId: 'BASICO_2',
      publicationId: PUB_VIEJA,
      ofertaNumero: OFERTA_VIEJA,
      intervalo: 'MONTHLY',
      importeCents: IMPORTE_VIEJO,
    })
    expect((await ver(venueId)).cobro).toEqual({
      tipo: 'APUNTE',
      planId: 'BASICO_2',
      importeCents: IMPORTE_VIEJO,
      el: fin,
      estado: 'AL_DIA',
    })
  }, 60_000)

  it('1b · cortesía MÁS CORTA: se cobra al fin de su propia cobertura; la cortesía no cambia el plan que se cobra', async () => {
    const venueId = await negocio()
    const prueba = await local(venueId, 'PRUEBA', 'BASICO_2', -10, 20)
    await local(venueId, 'CORTESIA', 'PREMIUM', -1, 5)
    await tarjetaDelBasico(venueId)
    const v = await ver(venueId)
    expect(v).toMatchObject({
      acceso: 'PREMIUM',
      cobro: { planId: 'BASICO_2', importeCents: IMPORTE_VIEJO, el: prueba.endsAt.toISOString() },
      planDeLaTarjeta: 'BASICO_2',
    })
  }, 60_000)

  it('1c · una confirmación vieja (otra ventana se confirmó después) no guarda nada ni deja su tarjeta ligada', async () => {
    const venueId = await negocio()
    await local(venueId, 'PRUEBA', 'BASICO_2', -10, 5)
    await local(venueId, 'CORTESIA', 'PREMIUM', -1, 20)
    await tarjetaDelBasico(venueId)
    await prepararTarjeta(venueId, ids.staff, { planId: 'BASICO_2', intervalo: 'MONTHLY' })
    const primera = mockCrearSetupIntent.mock.calls.length - 1
    expect(await cambiarTarjeta(venueId, 'BASICO_2')).toMatchObject({ aplicada: true })
    const guardado = await vivo(venueId)
    expect(await confirmar(venueId, primera)).toMatchObject({ aplicada: false })
    expect(mockDetach).toHaveBeenCalled()
    expect((await vivo(venueId))!.id).toBe(guardado!.id)
    expect((await ver(venueId)).cobro).toMatchObject({ planId: 'BASICO_2', importeCents: IMPORTE_VIEJO })
  }, 60_000)

  it('1d · otro plan con «Cambiar tarjeta» no espera al vencimiento: se compra hoy (sin tocar la tarjeta guardada)', async () => {
    const venueId = await negocio()
    await local(venueId, 'PRUEBA', 'BASICO_2', -10, 5)
    await local(venueId, 'CORTESIA', 'PREMIUM', -1, 20)
    const apunte = await tarjetaDelBasico(venueId)
    await expect(prepararTarjeta(venueId, ids.staff, { planId: 'PREMIUM', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAMBIO_SE_COBRA_HOY',
    })
    expect(await vivo(venueId)).toMatchObject({ id: apunte.id, revision: apunte.revision })
  }, 60_000)

  it('1e · una transferencia (prepago) de otro plan que termina la cobertura reemplaza la tarjeta: nadie promete cobrarla', async () => {
    const venueId = await negocio()
    await local(venueId, 'PRUEBA', 'BASICO_2', -10, 5)
    await local(venueId, 'CORTESIA', 'PREMIUM', -1, 20)
    await local(venueId, 'PREPAGO', 'PRO', 5, 40)
    await tarjetaDelBasico(venueId)
    const v = await ver(venueId)
    expect(v).toMatchObject({ acceso: 'PREMIUM', cobro: null, mcp: null })
    expect(v.botones).not.toContain('CAMBIAR_TARJETA')
  }, 60_000)

  it('1f · cancelación: quitar la tarjeta deja sin cobro; «Guardar tarjeta» vuelve', async () => {
    const venueId = await negocio()
    await local(venueId, 'PRUEBA', 'BASICO_2', -10, 5)
    await local(venueId, 'CORTESIA', 'PREMIUM', -1, 20)
    await tarjetaDelBasico(venueId)
    await quitarTarjeta(venueId, ids.staff)
    const v = await ver(venueId)
    expect(v).toMatchObject({ acceso: 'PREMIUM', cobro: null, mcp: null })
    expect(v.botones).toContain('GUARDAR_TARJETA')
    expect(v.botones).not.toContain('QUITAR_TARJETA')
  }, 60_000)

  it('1g · 12 meses con un precio que ya cambió: «Cambiar tarjeta» conserva sus 12 meses y su precio; pasarse a mensual no va por aquí', async () => {
    const venueId = await negocio()
    const prueba = await local(venueId, 'PRUEBA', 'BASICO_2', -10, 5)
    const cortesia = await local(venueId, 'CORTESIA', 'PREMIUM', -1, 20)
    await tarjetaDelBasico(venueId, 'YEARLY')
    expect(prueba.endsAt < cortesia.endsAt).toBe(true)
    await expect(prepararTarjeta(venueId, ids.staff, { planId: 'BASICO_2', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAMBIAR_TARJETA_CONSERVA_EL_PLAN',
    })
    expect(await cambiarTarjeta(venueId, 'BASICO_2', 'YEARLY')).toMatchObject({ aplicada: true })
    expect(await vivo(venueId)).toMatchObject({
      planId: 'BASICO_2',
      intervalo: 'YEARLY',
      publicationId: PUB_VIEJA_ANUAL,
      ofertaNumero: OFERTA_VIEJA,
      importeCents: IMPORTE_VIEJO_ANUAL,
    })
    const v = await ver(venueId)
    expect(v).toMatchObject({
      acceso: 'PREMIUM',
      cobro: { tipo: 'APUNTE', planId: 'BASICO_2', importeCents: IMPORTE_VIEJO_ANUAL, el: cortesia.endsAt.toISOString() },
      mcp: { tipo: 'APUNTE', planId: 'BASICO_2', intervalo: 'YEARLY' },
    })
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------------------------------------------
// Caso 2 · cortesía Premium encima de su Básico con tarjeta (suscripción)
// ---------------------------------------------------------------------------------------------------------------------------------

describe('caso 2 · cortesía Premium y su Básico con tarjeta que se renueva solo', () => {
  it('2a (decisivo) · su renovación no pasó DURANTE la cortesía: «Pagar ahora» paga esa factura en sus 3 días; bot, MCP y correo dicen su fecha', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PREMIUM', -20, 20)
    const finDelPeriodo = enDias(-1)
    const sub = await suscripcionDelBasico(venueId, finDelPeriodo)
    const hasta = new Date(finDelPeriodo.getTime() + 3 * DIA)
    // Ola r5 (revisión r4, Minor 5): FALLO sólo con evidencia de un intento rechazado: el aviso `invoice.payment_failed` de Stripe, que
    // registra el correo de la renovación rechazada (con SU fecha, aunque la cortesía siga).
    expect(await renovacionRechazada(sub)).toBe(true)
    expect(await avisos(venueId)).toEqual([{ tipo: 'COBRO_FALLIDO', paraFecha: diaLocal(finDelPeriodo, ZONA) }])

    const v = await ver(venueId)
    expect(v).toMatchObject({
      acceso: 'PREMIUM',
      cobro: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', importeCents: 57_884, el: finDelPeriodo.toISOString(), estado: 'FALLO' },
      mcp: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', importe: 578.84, estado: 'FALLO' },
    })
    expect(v.botones).toEqual(expect.arrayContaining(['PAGAR_AHORA', 'QUITAR_TARJETA']))
    expect(v.bot).toContain('No pudimos cobrar tu tarjeta')
    const tuPlan = await getPlanState(venueId, { degradar: true, conBotones: true })
    expect(tuPlan.cobroFallido).toEqual({ el: finDelPeriodo.toISOString(), hasta: hasta.toISOString() })
    expect(await enLasDemas(venueId)).toEqual({
      usa: USA_PREMIUM_DE_CORTESIA,
      cobro: seCobraElBasico('FALLO', finDelPeriodo),
      fin: finDelPeriodo.toISOString(),
      ingreso: 0,
      clientes: ['PREMIUM', 'CORTESIA', null],
      versiones: 'COBRO_RECHAZADO',
    })

    // «Pagar ahora»: la factura de esa renovación, dentro de sus 3 días.
    expect(await pagarAhora(venueId, ids.staff, unico('llave'))).toEqual({ tipo: 'FACTURA', url: FACTURA })
  }, 60_000)

  // Ensayo de la prueba final (H12): con otra predeterminada en su cuenta de Stripe, el mes siguiente volvía a la tarjeta que no pasó.
  it('2a · … y antes de darle la liga pide que la tarjeta con la que pague se quede para el siguiente cobro; si Stripe falla ahí, la liga sale igual', async () => {
    const venueId = await negocio()
    const sub = await suscripcionDelBasico(venueId, enDias(-1))
    expect(await renovacionRechazada(sub)).toBe(true)
    mockFactura = { parent: { subscription_details: { subscription: sub } } }
    // Corre la función de verdad: sólo se espía su cliente de Stripe (el de arriba es el que reciben los demás).
    const { stripe: suyo } = jest.requireActual<typeof import('@/services/stripe.service')>('@/services/stripe.service')
    const leer = jest.spyOn(suyo.subscriptions, 'retrieve').mockResolvedValue({
      id: sub,
      payment_settings: { save_default_payment_method: 'on_subscription' },
      latest_invoice: { id: 'in_renovacion', status: 'open', confirmation_secret: { client_secret: 'pi_renovacion_secret_x' } },
    } as never)
    let pedido = false
    const cobro = jest.spyOn(suyo.paymentIntents, 'update').mockImplementation((async () => {
      await new Promise(listo => setTimeout(listo, 50))
      pedido = true
    }) as never)

    expect(await pagarAhora(venueId, ids.staff, unico('llave'))).toEqual({ tipo: 'FACTURA', url: FACTURA })
    expect(pedido).toBe(true)
    expect(leer).toHaveBeenCalledWith(sub, { expand: ['latest_invoice.confirmation_secret'] }, LECTURA_ACOTADA)
    expect(cobro).toHaveBeenCalledWith('pi_renovacion', { setup_future_usage: 'off_session' }, LECTURA_ACOTADA)

    cobro.mockRejectedValue(new Error('Stripe 503'))
    expect(await pagarAhora(venueId, ids.staff, unico('llave'))).toEqual({ tipo: 'FACTURA', url: FACTURA })
    leer.mockRejectedValue(new Error('Request aborted due to timeout being reached (5000ms)'))
    expect(await pagarAhora(venueId, ids.staff, unico('llave'))).toEqual({ tipo: 'FACTURA', url: FACTURA })
  }, 60_000)

  it('2b · antes de su renovación: la tarjeta sigue automática y el «vence en 7 días» anuncia la renovación de Stripe, no el fin de la cortesía', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PREMIUM', -20, 20)
    const finDelPeriodo = enDias(3)
    await suscripcionDelBasico(venueId, finDelPeriodo)
    const v = await ver(venueId)
    expect(v).toMatchObject({
      acceso: 'PREMIUM',
      cobro: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', el: finDelPeriodo.toISOString(), estado: 'AL_DIA' },
    })
    // Ola r5 (D): lo que paga y cuándo, también de la suscripción: el importe de la versión de su contrato (MCP en pesos) y el bot, sin
    // precio, qué plan paga su tarjeta y qué día, aparte de la cortesía que usa hoy.
    expect(v).toMatchObject({ cobro: { importeCents: 57_884 }, mcp: { importe: 578.84, intervalo: 'MONTHLY' } })
    expect(v.bot).toContain(`Tu tarjeta paga tu plan Básico el ${fmtDate(finDelPeriodo, ZONA)}.`)
    expect(v.botones).toContain('QUITAR_TARJETA')
    expect(v.botones).not.toContain('PAGAR_AHORA')
    expect(v.botones).not.toContain('GUARDAR_TARJETA')
    expect(await enLasDemas(venueId)).toEqual({
      usa: USA_PREMIUM_DE_CORTESIA,
      cobro: seCobraElBasico('AL_DIA', finDelPeriodo),
      fin: finDelPeriodo.toISOString(),
      ingreso: 578.84,
      clientes: ['PREMIUM', 'CORTESIA', 'OTRO'],
      versiones: 'PAGA_PLAN:BASICO_2',
    })
    await expect(pagarAhora(venueId, ids.staff, unico('llave'))).rejects.toMatchObject({ statusCode: 409 })

    await registrarAvisoDelDia(venueId, new Date(finDelPeriodo.getTime() - 7 * DIA))
    expect(await avisos(venueId)).toEqual([{ tipo: 'VENCE_7D', paraFecha: diaLocal(finDelPeriodo, ZONA) }])
  }, 60_000)

  it('2c · cortesía MÁS CORTA que su periodo: lo que se cobra sigue siendo su renovación', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PREMIUM', -20, 1)
    const finDelPeriodo = enDias(3)
    await suscripcionDelBasico(venueId, finDelPeriodo)
    expect(await ver(venueId)).toMatchObject({
      acceso: 'PREMIUM',
      cobro: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', el: finDelPeriodo.toISOString(), estado: 'AL_DIA' },
    })
  }, 60_000)

  it('2d · cancelación (baja programada): ya no hay renovación que cobrar ni que pagar', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PREMIUM', -20, 20)
    const finDelPeriodo = enDias(-1)
    await suscripcionDelBasico(venueId, finDelPeriodo, finDelPeriodo)
    const v = await ver(venueId)
    expect(v).toMatchObject({ acceso: 'PREMIUM', cobro: null, mcp: null })
    expect(v.botones).not.toContain('PAGAR_AHORA')
    expect(v.bot).not.toContain('No pudimos cobrar')
    await expect(pagarAhora(venueId, ids.staff, unico('llave'))).rejects.toMatchObject({ statusCode: 409 })
  }, 60_000)

  it('2e · pasados sus 3 días: nada que pagar aquí (el barrido la corta); la cortesía sigue', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PREMIUM', -20, 20)
    const sub = await suscripcionDelBasico(venueId, enDias(-4))
    const v = await ver(venueId)
    expect(v).toMatchObject({ acceso: 'PREMIUM', cobro: null })
    expect(v.botones).not.toContain('PAGAR_AHORA')
    await expect(pagarAhora(venueId, ids.staff, unico('llave'))).rejects.toMatchObject({ statusCode: 409 })
    // Ola r5 (revisión r4, Minor 3): hasta que el barrido la corte sigue viva en Stripe, y guardar la tarjeta se rechazaría
    // (TARJETA_VIVA): «Tu plan» no lo ofrece. Cuando Stripe ya la canceló, «Guardar tarjeta» vuelve.
    expect(v.botones).not.toContain('GUARDAR_TARJETA')
    expect(v.botones).not.toContain('PAGAR_CON_TARJETA')
    await expect(prepararTarjeta(venueId, ids.staff, { planId: 'PREMIUM', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      code: 'TARJETA_VIVA',
    })
    mockCanceladas.add(sub)
    expect((await ver(venueId)).botones).toContain('GUARDAR_TARJETA')
  }, 60_000)

  it('2f · de 12 meses: su renovación anual que no pasó también se paga en sus 3 días; el MCP dice «cada 12 meses»', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PREMIUM', -20, 20)
    const finDelPeriodo = enDias(-2)
    expect(await renovacionRechazada(await suscripcionDelBasico(venueId, finDelPeriodo, null, true))).toBe(true)
    const v = await ver(venueId)
    expect(v).toMatchObject({
      acceso: 'PREMIUM',
      cobro: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', importeCents: 578_840, el: finDelPeriodo.toISOString(), estado: 'FALLO' },
      mcp: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', intervalo: 'YEARLY', importe: 5788.4, estado: 'FALLO' },
    })
    expect(v.botones).toContain('PAGAR_AHORA')
    expect(await pagarAhora(venueId, ids.staff, unico('llave'))).toEqual({ tipo: 'FACTURA', url: FACTURA })
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------------------------------------------
// Ola r5 · las tres suscripciones que no están al día, el plazo propio de cada factura y el cruce de aprovisionar con cancelar
// ---------------------------------------------------------------------------------------------------------------------------------

/**
 * Una compra cuya PRIMERA factura no se ha pagado: su contrato ya existe, sin ningún periodo. La del cobro al vencer de su apunte (mensual)
 * o, sin apunte, el anual que empezó a comprar ella.
 */
async function compraSinPagar(venueId: string, apunteId: string | null, aceptadaEn: Date) {
  const key = unico('sp').replace(/-/g, '')
  const publicationId = apunteId ? ids.publication : ids.publicationAnual
  const compra = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: ids.staff,
      // Ola r13 (C): la línea de su plan, de donde su contrato copia el `planId` (`hybridProvision`), como una compra real del apunte.
      quote: { schemaVersion: 1, featureCodes: [], lines: [{ publicationId, planId: 'BASICO_2' }] },
      quoteHash: key,
      quoteExpiresAt: enDias(1),
      status: 'PAYMENT_PENDING',
      acceptedAt: aceptadaEn,
      stripeSubscriptionId: `sub_${key}`,
      stripeCustomerId: 'cus_m',
      ...(apunteId ? { cobroAlVencerId: apunteId, cobroSinLaDuena: true, importeMaximoCents: IMPORTE_VIEJO } : {}),
    },
  })
  compras.push(compra.id)
  await prisma.hybridContract.create({
    data: {
      venueId,
      purchaseId: compra.id,
      publicationId,
      stripeSubscriptionId: `sub_${key}`,
      stripeItemId: `si_${key}`,
      featureCodes: [...BASICO.features],
      planId: 'BASICO_2',
      ofertaNumero: OFERTA_VIEJA,
      startsAt: aceptadaEn,
    },
  })
  return compra
}

const contratosVivos = (purchaseId: string) => prisma.hybridContract.count({ where: { purchaseId, endedAt: null } })

describe('ola r5 · A: suscripción impagada, cancelada por ella, cancelada por Stripe', () => {
  it('A1 · impagada: su primera factura se rechazó; manda el apunte en FALLO con «Pagar ahora» y el correo del rechazo sale', async () => {
    const venueId = await negocio()
    const prueba = await local(venueId, 'PRUEBA', 'BASICO_2', -10, -1)
    const apunte = await tarjetaDelBasico(venueId)
    const compra = await compraSinPagar(venueId, apunte.id, enDias(-0.5))
    await prisma.cobroAlVencer.update({ where: { id: apunte.id }, data: { estado: 'FALLO', purchaseId: compra.id } })

    const v = await ver(venueId)
    expect(v).toMatchObject({
      acceso: 'BASICO_2',
      cobro: { tipo: 'APUNTE', planId: 'BASICO_2', estado: 'FALLO', el: prueba.endsAt.toISOString() },
      mcp: { tipo: 'APUNTE', estado: 'FALLO' },
    })
    expect(v.botones).toContain('PAGAR_AHORA')
    expect(v.bot).toContain('No pudimos cobrar tu tarjeta')
    // El reintento del correo del rechazo no se descarta.
    expect(await mandarAviso(venueId, 'COBRO_FALLIDO', diaLocal(prueba.endsAt, ZONA))).toBe(true)
  }, 60_000)

  it.each([
    [
      'COBRO_FALLIDO' as const,
      'FALLO',
      'No pudimos cobrar tu tarjeta',
      (el: string, hasta: string) => `No pudimos cobrar tu tarjeta el ${el}. Tienes hasta el ${hasta}`,
    ],
    [
      'IMPORTE_CAMBIO' as const,
      'REVISAR',
      'No se hizo el cobro de tu plan',
      (el: string, hasta: string) => `No se hizo el cobro de tu plan del ${el}. Tienes hasta el ${hasta} para pagarlo`,
    ],
  ])(
    'P6 T4 · %s (%s): «Tu plan», el bot y el correo dicen la misma frase con las mismas fechas; si algo cambió, el correo no sale',
    async (tipo, estado, asunto, frase) => {
      const correo = jest.spyOn(emailService, 'sendAvisoDelPlanEmail').mockResolvedValue(true)
      /** Una prueba que terminó ayer con su tarjeta guardada, cuyo cobro no se hizo. */
      const sinCobrar = async (termino = -1) => {
        const venueId = await negocio()
        const prueba = await local(venueId, 'PRUEBA', 'BASICO_2', -10, termino)
        const { id } = await tarjetaDelBasico(venueId)
        await prisma.cobroAlVencer.update({ where: { id }, data: { estado } })
        return { venueId, apunteId: id, prueba, fin: prueba.endsAt, dia: diaLocal(prueba.endsAt, ZONA) }
      }
      const { venueId, fin, dia } = await sinCobrar()
      const hasta = new Date(fin.getTime() + 3 * DIA)
      const dicho = frase(fechaCorta(fin, ZONA), fechaCorta(hasta, ZONA))
      expect(await getPlanState(venueId, { degradar: true, conBotones: true })).toMatchObject({
        mensajeDelCobro: dicho,
        cobroFallido: { el: fin.toISOString(), hasta: hasta.toISOString() },
        obligacion: { estado },
      })
      const v = await ver(venueId)
      expect(v.bot).toContain(`${frase(fmtDate(fin, ZONA), fmtDate(hasta, ZONA))}.`)
      expect(v.botones).toEqual(expect.arrayContaining(['PAGAR_AHORA', 'QUITAR_TARJETA']))
      correo.mockClear()
      // Sin importe en la fila: ya no se lo pide.
      expect(await mandarAviso(venueId, tipo, dia)).toBe(true)
      expect(correo.mock.calls[0][1]).toMatchObject({ subject: asunto, lineas: [dicho], botones: [{ label: 'Ver mi plan' }] })

      const cambios: [string, number, (n: Awaited<ReturnType<typeof sinCobrar>>) => Promise<unknown>][] = [
        ['le dieron una cortesía encima', -1, n => local(n.venueId, 'CORTESIA', 'PREMIUM', 0, 20)],
        [
          'le extendieron la prueba',
          -1,
          n => prisma.$transaction(tx => moverFinDelContratoLocal(tx, n.prueba.id, enDias(10), n.prueba.revision)),
        ],
        [
          'guardó otra tarjeta',
          -1,
          async n => {
            await prisma.cobroAlVencer.update({ where: { id: n.apunteId }, data: { estado: 'REEMPLAZADO' } })
            await tarjetaDelBasico(n.venueId)
          },
        ],
        ['pagó', -1, n => prisma.cobroAlVencer.update({ where: { id: n.apunteId }, data: { estado: 'HECHO' } })],
        ['ya pasaron sus 3 días', -3.1, async () => undefined],
      ]
      correo.mockClear()
      for (const [caso, termino, cambio] of cambios) {
        const n = await sinCobrar(termino)
        await registrarAviso(n.venueId, tipo, n.dia)
        await cambio(n)
        expect([caso, await mandarAviso(n.venueId, tipo, n.dia)]).toEqual([caso, false])
        expect(await prisma.avisoDelPlan.findFirstOrThrow({ where: { venueId: n.venueId, tipo } })).toMatchObject({ estado: 'DESCARTADO' })
      }
      expect(correo).not.toHaveBeenCalled()
    },
    60_000,
  )

  it('P6 T4 · quitó su tarjeta con el plan ya pagado: la pasada del día le registra los tres «vence»; con ella viva, sólo el de 7 días', async () => {
    alas19()
    const correo = jest.spyOn(emailService, 'sendAvisoDelPlanEmail').mockResolvedValue(true)
    const casos = []
    for (const fin of [enDias(7), enDias(1), new Date(Date.now() + 60_000)]) {
      const [sinTarjeta, conTarjeta] = [await negocio(), await negocio()]
      await suscripcionDelBasico(sinTarjeta, fin, fin)
      await suscripcionDelBasico(conTarjeta, fin)
      casos.push({ sinTarjeta, conTarjeta, fin })
    }
    // Quitada en sus 3 días, el mismo día en que terminó: su suscripción ya está cancelada y sigue con acceso.
    const enLaGracia = await negocio()
    const finDeHoy = new Date(Date.now() - 1_000)
    const sub = await suscripcionDelBasico(enLaGracia, finDeHoy)
    expect(await renovacionRechazada(sub)).toBe(true)
    await quitarTarjeta(enLaGracia, ids.staff)
    expect(mockCanceladas.has(sub)).toBe(true)

    await mandarAvisosDelDia(new Date())
    const vences = async (venueId: string) => (await avisos(venueId)).filter(a => a.tipo.startsWith('VENCE'))
    const vence = (tipo: string, fin: Date) => [{ tipo, paraFecha: diaLocal(fin, ZONA) }]
    const [siete, uno, hoy] = casos
    expect(await vences(siete.sinTarjeta)).toEqual(vence('VENCE_7D', siete.fin))
    expect(await vences(uno.sinTarjeta)).toEqual(vence('VENCE_1D', uno.fin))
    expect(await vences(hoy.sinTarjeta)).toEqual(vence('VENCE_HOY', hoy.fin))
    expect(await vences(enLaGracia)).toEqual(vence('VENCE_HOY', finDeHoy))
    expect(await vences(siete.conTarjeta)).toEqual(vence('VENCE_7D', siete.fin))
    expect(await vences(uno.conTarjeta)).toEqual([])
    expect(await vences(hoy.conTarjeta)).toEqual([])
    // El texto y los botones, los de hoy de un plan que vence; con la tarjeta viva, sólo la fecha del cobro.
    const mandado = async (venueId: string, tipo: 'VENCE_7D', fin: Date) => {
      correo.mockClear()
      await prisma.avisoDelPlan.updateMany({ where: { venueId }, data: { estado: 'PENDIENTE', reclamadoEn: null } })
      expect(await mandarAviso(venueId, tipo, diaLocal(fin, ZONA))).toBe(true)
      return [correo.mock.calls[0][1].subject, correo.mock.calls[0][1].botones[0].label]
    }
    const el = fechaCorta(siete.fin, ZONA)
    expect(await mandado(siete.sinTarjeta, 'VENCE_7D', siete.fin)).toEqual([`Tu plan vence el ${el}`, 'Pagar con tarjeta'])
    expect(await mandado(siete.conTarjeta, 'VENCE_7D', siete.fin)).toEqual([`Tu tarjeta se cobrará el ${el}`, 'Ver mi plan'])
  }, 60_000)

  it('A2 · cancelada por ella en sus 3 días: sigue con acceso hasta el fin de la gracia, sin cobro ni renovación pendiente', async () => {
    const venueId = await negocio()
    const finDelPeriodo = enDias(-1)
    const sub = await suscripcionDelBasico(venueId, finDelPeriodo)
    expect(await renovacionRechazada(sub)).toBe(true)
    await quitarTarjeta(venueId, ids.staff)
    expect(mockCanceladas.has(sub)).toBe(true)

    const v = await ver(venueId)
    expect(v).toMatchObject({ acceso: 'BASICO_2', cobro: null, mcp: null })
    expect(v.botones).not.toContain('PAGAR_AHORA')
    expect(v.botones).not.toContain('QUITAR_TARJETA')
    expect(v.bot).not.toContain('No pudimos cobrar')
    expect(v.bot).not.toContain('Se renueva')
    expect(v.bot).toContain(`sigue hasta el ${fmtDate(new Date(finDelPeriodo.getTime() + 3 * DIA), ZONA)}`)
  }, 60_000)

  it('A2b · cancelada por ella con una cortesía encima: la tarjeta nueva que guarda es su obligación en ese momento', async () => {
    const venueId = await negocio()
    const cortesia = await local(venueId, 'CORTESIA', 'BASICO_2', -20, 20)
    const sub = await suscripcionDelBasico(venueId, enDias(-1))
    expect(await renovacionRechazada(sub)).toBe(true)
    await quitarTarjeta(venueId, ids.staff)
    expect((await ver(venueId)).cobro).toBeNull()

    expect(await cambiarTarjeta(venueId, 'BASICO_2')).toMatchObject({ aplicada: true })
    const v = await ver(venueId)
    expect(v).toMatchObject({
      cobro: { tipo: 'APUNTE', planId: 'BASICO_2', estado: 'AL_DIA', el: cortesia.endsAt.toISOString() },
      mcp: { tipo: 'APUNTE', planId: 'BASICO_2', estado: 'AL_DIA' },
    })
  }, 60_000)

  it('A3 · cancelada por Stripe en sus 3 días: nunca «Se renueva el» con una fecha pasada; el cobro que falló, con «Pagar con tarjeta»', async () => {
    const venueId = await negocio()
    const finDelPeriodo = enDias(-1)
    const sub = await suscripcionDelBasico(venueId, finDelPeriodo)
    expect(await renovacionRechazada(sub)).toBe(true)
    mockCanceladas.add(sub)

    const v = await ver(venueId)
    expect(v).toMatchObject({ acceso: 'BASICO_2', cobro: { tipo: 'SUSCRIPCION', estado: 'FALLO' } })
    expect(v.bot).toContain('No pudimos cobrar tu tarjeta')
    expect(v.bot).not.toContain('Se renueva')
    expect(v.botones).toContain('PAGAR_CON_TARJETA')
    expect(v.botones).not.toContain('PAGAR_AHORA')
  }, 60_000)

  it('F2 · su periodo acaba de terminar y Stripe todavía no intenta cobrar: «cobrándose», nunca «No pudimos cobrar»', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PREMIUM', -20, 20)
    await suscripcionDelBasico(venueId, new Date(Date.now() - 20 * 60_000))
    const v = await ver(venueId)
    expect(v).toMatchObject({ acceso: 'PREMIUM', cobro: { tipo: 'SUSCRIPCION', estado: 'COBRANDO' }, mcp: { estado: 'COBRANDO' } })
    expect(v.botones).not.toContain('PAGAR_AHORA')
    expect(v.bot).not.toContain('No pudimos cobrar')
  }, 60_000)
})

describe('ola r5 · B: «Pagar ahora» revisa el plazo propio de cada factura', () => {
  it('B1 · la renovación del Básico ya pasó SUS 3 días; aunque la cortesía siga en su gracia, esa factura no se ofrece', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PREMIUM', -20, -1)
    const sub = await suscripcionDelBasico(venueId, enDias(-4))
    mockConciliar.mockResolvedValue({ status: 'RENEWAL_PENDING' })
    await expect(pagarAhora(venueId, ids.staff, unico('llave'))).rejects.toMatchObject({ statusCode: 409 })
    expect(mockCanceladas.has(sub)).toBe(false)
  }, 60_000)
})

describe('ola r5 · C: aprovisionar y cancelar a la vez no deja contratos vivos', () => {
  it('C1 · la compra (v2) se cancela mientras Stripe crea su suscripción: no se escribe ningún contrato', async () => {
    const venueId = await negocio()
    const key = unico('c1').replace(/-/g, '')
    // Ola r5, seguimiento: el candado es de una compra v2 (su línea trae `planId`): su publicación del plan y la versión que la lista.
    const publicacion = await prisma.hybridOfferPublication.create({
      data: {
        campaignId: ids.campaign,
        version: 3,
        name: `${key}-3`,
        definition: {
          schemaVersion: 1,
          kind: 'PLAN',
          planId: 'BASICO_2',
          terms: {
            currency: 'MXN',
            interval: 'MONTHLY',
            price: 499,
            taxIncluded: true,
            promotionCycles: null,
            renewal: { kind: 'SAME_PRICE' },
          },
        },
        definitionHash: '3'.repeat(64),
        includedFeatureCodes: [...BASICO.features],
        createdById: ids.staff,
        stripePriceId: `price_${key}_3`,
        stripeProductId: `prod_${key}_3`,
      },
    })
    const OFERTA_C1 = OFERTA + 2
    const version = await prisma.planOfferVersion.create({
      data: {
        status: 'SUPERSEDED',
        number: OFERTA_C1,
        definition: DEF as object,
        hybridPublicationIds: { BASICO_2: publicacion.id },
        createdById: 'mz-test',
      },
    })
    ids.ofertas.push(version.id)
    const compra = await prisma.hybridPurchase.create({
      data: {
        venueId,
        quotedById: ids.staff,
        quote: {
          schemaVersion: 1,
          total: '499.00',
          credit: '0.00',
          dueNow: '499.00',
          sources: [],
          offerVersion: OFERTA_C1,
          lines: [
            {
              publicationId: publicacion.id,
              definitionHash: publicacion.definitionHash,
              planTier: null,
              planId: 'BASICO_2',
              featureCodes: [],
            },
          ],
        },
        quoteHash: key,
        quoteExpiresAt: enDias(1),
        status: 'ACCEPTED',
        acceptedAt: new Date(),
        stripeCustomerId: 'cus_m',
      },
    })
    compras.push(compra.id)
    mockCrearSuscripcion.mockImplementation(async (params: { metadata: Record<string, string>; items: Array<{ price: string }> }) => {
      // La dueña cancela justo ahora (Stripe ya cerró lo suyo): la compra queda CANCELLED antes de que se escriban los contratos.
      await cerrarIntentoEnLaBase(venueId, compra.id, ids.staff, false, { providerClosed: true, sinNadaEnStripe: false })
      const ahora = Math.floor(Date.now() / 1000)
      return {
        id: `sub_${key}`,
        customer: 'cus_m',
        status: 'incomplete',
        metadata: params.metadata,
        items: {
          has_more: false,
          data: [
            { id: `si_${key}`, quantity: 1, price: { id: params.items[0].price }, current_period_start: ahora, current_period_end: ahora },
          ],
        },
        latest_invoice: {
          id: `in_${key}`,
          customer: 'cus_m',
          currency: 'mxn',
          total: 49_900,
          amount_due: 49_900,
          status: 'open',
          hosted_invoice_url: 'https://pagar.test/c1',
        },
      }
    })
    const r = await provisionHybridPurchase(venueId, compra.id)
    expect(r.paymentUrl).toBeNull()
    expect(await prisma.hybridContract.count({ where: { purchaseId: compra.id } })).toBe(0)
    expect((await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: compra.id } })).status).toBe('CANCELLED')
  }, 60_000)

  it('C2 · un contrato que ya quedó vivo bajo una compra cancelada: el conciliador lo termina', async () => {
    const venueId = await negocio()
    const apunte = await tarjetaDelBasico(venueId)
    const compra = await compraSinPagar(venueId, apunte.id, enDias(-0.5))
    // Lo que dejaba el cruce antes de la ola r5: la compra cancelada y su contrato sin terminar.
    await prisma.hybridPurchase.update({ where: { id: compra.id }, data: { status: 'CANCELLED' } })
    expect(await contratosVivos(compra.id)).toBe(1)
    const { reconcileHybridPurchase } = jest.requireActual('@/services/launchCampaigns/hybridLifecycle.service')
    await reconcileHybridPurchase(venueId, compra.id)
    expect(await contratosVivos(compra.id)).toBe(0)
    // Ola r6 (L): el cierre correctivo queda en la bitácora del negocio.
    expect(
      await prisma.activityLog.findMany({ where: { venueId, entityId: compra.id }, select: { action: true, data: true }, take: 5 }),
    ).toEqual([{ action: 'HYBRID_CONTRACT_ENDED_UNDER_CLOSED_PURCHASE', data: { contratos: 1, estadoDeLaCompra: 'CANCELLED' } }])
  }, 60_000)
})

describe('ola r5 · E: «Tu plan» no ofrece un botón de tarjeta que el servidor rechazaría', () => {
  it('E1 (coherencia r3 #8) · en la gracia de su prueba con un prepago confirmado que empieza en esos 3 días: ni «Pagar con tarjeta» ni «Guardar tarjeta»', async () => {
    const venueId = await negocio()
    await local(venueId, 'PRUEBA', 'BASICO_2', -10, -1)
    await local(venueId, 'PREPAGO', 'PREMIUM', 1, 31)
    const v = await ver(venueId)
    expect(v.acceso).toBe('BASICO_2')
    expect(v.botones).not.toContain('PAGAR_CON_TARJETA')
    expect(v.botones).not.toContain('GUARDAR_TARJETA')
    // Lo que rechazaría el servidor: la compra (un prepago vigente) y `/preparar` (nada que cubrir hoy).
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'PREMIUM', new Date())).rejects.toMatchObject({ code: 'GUARDA_LA_TARJETA' })
    await expect(prepararTarjeta(venueId, ids.staff, { planId: 'PREMIUM', intervalo: 'MONTHLY' })).rejects.toMatchObject({
      statusCode: 409,
    })
  }, 60_000)
})

// B4 P6 (founder, 22-dic): lo que vence suspendida ya no se cobra solo, así que al reactivarla tiene que poder pagarlo ella.
describe('B4 P6 · su plan venció con la sucursal suspendida', () => {
  it('reactivada en sus 3 días: «Tu plan» ofrece «Pagar con tarjeta», no «Pagar ahora»', async () => {
    const venueId = await negocio()
    await local(venueId, 'PRUEBA', 'BASICO_2', -10, -1)
    await tarjetaDelBasico(venueId)
    // La pasada recorre todos los apuntes: los de las pruebas anteriores no entran.
    await prisma.cobroAlVencer.updateMany({
      where: { venueId: { in: ids.venues.filter(id => id !== venueId) }, estado: 'PENDIENTE' },
      data: { estado: 'QUITADO' },
    })
    await prisma.venue.update({ where: { id: venueId }, data: { status: 'SUSPENDED' } })
    await cobrarApuntesVencidos(new Date())
    await prisma.venue.update({ where: { id: venueId }, data: { status: 'ACTIVE' } })

    const v = await ver(venueId)
    expect(v.botones).toContain('PAGAR_CON_TARJETA')
    expect(v.botones).not.toContain('PAGAR_AHORA')
  }, 60_000)
})

// B4 P6 (founder, 22-dic): suspendida no se cobra su plan. Mientras siga así, nadie dice el día de un cobro que no va a pasar.
describe('B4 P6 · con la sucursal suspendida, su cobro al día se enseña sin fecha; reactivada, como antes', () => {
  it.each([
    ['su suscripción', false, (venueId: string) => suscripcionDelBasico(venueId, enDias(5))],
    [
      'su tarjeta guardada',
      true,
      async (venueId: string) => {
        await local(venueId, 'PRUEBA', 'BASICO_2', -10, 5)
        await tarjetaDelBasico(venueId)
      },
    ],
  ])(
    '%s: «Tu plan», el asistente, «Suscripciones» y el bot; «Pagar ahora» contesta lo mismo',
    async (_, elBotDiceElDia, sembrar) => {
      const venueId = await negocio()
      await sembrar(venueId)
      const poner = (status: 'ACTIVE' | 'SUSPENDED') => prisma.venue.update({ where: { id: venueId }, data: { status } })
      const todas = async () => {
        const { cobro, mcp, bot } = await ver(venueId)
        return {
          tuPlan: cobro,
          asistente: mcp,
          suscripciones: (await enLasDemas(venueId)).cobro,
          elBotDiceElDia: bot.includes('Tu tarjeta paga'),
          pagarAhora: await pagarAhora(venueId, ids.staff, unico('pagar')).catch(e => e.message),
        }
      }

      await poner('ACTIVE')
      const operando = await todas()
      expect(operando).toMatchObject({
        tuPlan: { estado: 'AL_DIA', el: expect.any(String) },
        asistente: { estado: 'AL_DIA', seCobraEl: expect.any(String) },
        suscripciones: { estado: 'AL_DIA', el: expect.any(String) },
        elBotDiceElDia,
        pagarAhora: 'Tu plan sigue cubierto: no hay nada que pagar ahora.',
      })

      await poner('SUSPENDED')
      expect(await todas()).toEqual({
        ...operando,
        tuPlan: { ...operando.tuPlan, el: null },
        asistente: { ...operando.asistente, seCobraEl: null },
        suscripciones: { ...operando.suscripciones, el: null },
        elBotDiceElDia: false,
      })

      await poner('ACTIVE')
      expect(await todas()).toEqual(operando)
    },
    60_000,
  )
})

/** Ola r6 (A), r7 (B): la factura de la renovación que empezaba en `inicio` y que Stripe intentó cobrar y rechazó. */
const rechazada = (inicio: Date, extra: Record<string, unknown> = {}) => ({
  billing_reason: 'subscription_cycle',
  attempted: true,
  attempt_count: 1,
  lines: {
    data: [
      {
        parent: { subscription_item_details: { subscription_item: 'si_renovacion', proration: false } },
        period: { start: inicio.getTime() / 1000, end: inicio.getTime() / 1000 + 30 * 86_400 },
        quantity: 1,
        amount: 58_000,
      },
    ],
  },
  ...extra,
})

describe('ola r6 · A: la renovación rechazada cuyo aviso de Stripe nunca llegó', () => {
  it('A-r6 · el conciliador ve el intento rechazado en la factura: deja el MISMO aviso, «No pudimos cobrar» y «Pagar ahora»; repetirlo no manda otro', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PREMIUM', -20, 20)
    const finDelPeriodo = enDias(-1)
    const sub = await suscripcionDelBasico(venueId, finDelPeriodo)
    const { purchaseId } = await prisma.hybridContract.findFirstOrThrow({
      where: { stripeSubscriptionId: sub },
      select: { purchaseId: true },
    })
    // Sin el aviso `invoice.payment_failed`: Stripe todavía no ha intentado, o el intento no llegó. «Cobrándose», sin botón.
    expect(await avisarSiStripeLaRechazo(venueId, purchaseId)).toBe(false)
    expect((await ver(venueId)).cobro).toMatchObject({ estado: 'COBRANDO' })

    mockFactura = rechazada(finDelPeriodo)
    expect(await avisarSiStripeLaRechazo(venueId, purchaseId)).toBe(true)
    expect(await avisos(venueId)).toEqual([{ tipo: 'COBRO_FALLIDO', paraFecha: diaLocal(finDelPeriodo, ZONA) }])
    const v = await ver(venueId)
    expect(v).toMatchObject({
      acceso: 'PREMIUM',
      cobro: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', estado: 'FALLO' },
      mcp: { estado: 'FALLO' },
    })
    expect(v.botones).toContain('PAGAR_AHORA')
    expect(v.bot).toContain('No pudimos cobrar tu tarjeta')
    expect(await pagarAhora(venueId, ids.staff, unico('llave'))).toEqual({ tipo: 'FACTURA', url: FACTURA })

    // El webhook llega tarde, o el conciliador vuelve a pasar: la misma fila del día, ningún correo de más.
    expect(await avisarSiStripeLaRechazo(venueId, purchaseId)).toBe(false)
    expect(await renovacionRechazada(sub)).toBe(false)
    expect(await avisos(venueId)).toHaveLength(1)
  }, 60_000)
})

describe('ola r6 · G: el correo del cobro fallido abre «Tu plan», que ofrece lo que se acepta', () => {
  /** El texto plano del último correo que salió (cada botón va como «etiqueta: liga»). */
  const ultimoCorreo = () => {
    const llamadas = (emailService.sendEmail as jest.Mock).mock.calls
    return String(llamadas[llamadas.length - 1]?.[0]?.text ?? '')
  }
  const VER_MI_PLAN = /^Ver mi plan: .*\/subscriptions$/m

  it('G-r6 · la renovación sigue viva: «Tu plan» ofrece «Pagar ahora»; la cobranza de Stripe ya la canceló: «Pagar con tarjeta»', async () => {
    const viva = await negocio()
    const subViva = await suscripcionDelBasico(viva, enDias(-1))
    ;(emailService.sendEmail as jest.Mock).mockClear()
    expect(await renovacionRechazada(subViva)).toBe(true)
    expect((await ver(viva)).botones).toContain('PAGAR_AHORA')
    expect(ultimoCorreo()).toMatch(VER_MI_PLAN)

    const cancelada = await negocio()
    const subCancelada = await suscripcionDelBasico(cancelada, enDias(-1))
    mockCanceladas.add(subCancelada)
    // Ola r10 (B): el conciliador de verdad dice GRACE_PERIOD de una suscripción que Stripe canceló (`entregaV2`).
    mockConciliar.mockResolvedValue({ status: 'GRACE_PERIOD' })
    ;(emailService.sendEmail as jest.Mock).mockClear()
    expect(await renovacionRechazada(subCancelada)).toBe(true)
    const v = await ver(cancelada)
    expect(v.botones).toContain('PAGAR_CON_TARJETA')
    expect(v.botones).not.toContain('PAGAR_AHORA')
    expect(ultimoCorreo()).toMatch(VER_MI_PLAN)
  }, 60_000)
})

/**
 * El aviso `invoice.payment_failed` de la renovación de `sub`: el ciclo de su factura empieza donde terminó su último periodo pagado (lo
 * que el webhook lee con `cicloDeLaFactura`).
 */
async function renovacionRechazada(sub: string) {
  const { endsAt } = await prisma.hybridPaymentPeriod.findFirstOrThrow({
    where: { stripeSubscriptionId: sub },
    orderBy: { endsAt: 'desc' },
    select: { endsAt: true },
  })
  return avisarRenovacionFallida(sub, new Date(), endsAt)
}

/** Lo que deja la entrega de una factura pagada de una suscripción que Stripe ya canceló (R21): su cancelación, ya observada. */
async function stripeLaCancelo(sub: string) {
  mockCanceladas.add(sub)
  const { purchaseId } = await prisma.hybridContract.findFirstOrThrow({
    where: { stripeSubscriptionId: sub },
    select: { purchaseId: true },
  })
  const request = { subscriptionId: sub }
  await prisma.hybridBillingOperation.create({
    data: { purchaseId, step: 'CANCEL_AT_CUT', request, requestHash: hybridHash(request), status: 'OBSERVED', providerId: sub },
  })
}

describe('ola r6 · B: una suscripción que Stripe canceló con su periodo pagado', () => {
  it('B-r6a · «Pagado hasta … · sin cobro automático»: ni obligación ni «Quitar tarjeta»; «Paga 12 meses» empieza cuando termina lo pagado', async () => {
    const venueId = await negocio()
    const finDelPeriodo = enDias(20)
    const sub = await suscripcionDelBasico(venueId, finDelPeriodo)
    await stripeLaCancelo(sub)

    const v = await ver(venueId)
    expect(v).toMatchObject({ acceso: 'BASICO_2', cobro: null, mcp: null, planDeLaTarjeta: 'BASICO_2' })
    // B4 (P5): cancelado con días pagados sigue siendo «Pagado» y de quien paga, sin mensualidad.
    expect(await prisma.fotoDelPlan.findUnique({ where: { venueId } })).toMatchObject({
      condicion: 'PAGADO',
      yaPago: true,
      cobroTipo: null,
    })
    expect(v.botones).toEqual(expect.arrayContaining(['GUARDAR_TARJETA', 'PAGA_12_MESES']))
    expect(v.botones).not.toContain('QUITAR_TARJETA')
    const tuPlan = await getPlanState(venueId, { degradar: true, conBotones: true })
    expect(tuPlan.mensajeDelCobro).toBe(
      `Pagado hasta el ${fechaCorta(finDelPeriodo, ZONA)} · sin cobro automático. Pon tu tarjeta para que se renueve sola`,
    )
    expect(tuPlan.pagoManual?.conTarjetaAutomatica ?? null).toBeNull()
    // Codex d3a r3 #2: nada lo renueva: pasa a Gratis al terminar lo pagado más los 3 días de gracia.
    expect(tuPlan.pasaAGratisEl).toBe(new Date(finDelPeriodo.getTime() + 3 * DIA).toISOString())
    // Ya no es ingreso, y para «Versiones» hoy paga: así debe ser (`enLasDemas`).
    expect(await enLasDemas(venueId)).toEqual({
      usa: USA_SU_BASICO,
      cobro: null,
      fin: finDelPeriodo.toISOString(),
      ingreso: 0,
      clientes: ['OTRO', 'PAGADO', null],
      versiones: 'PAGA_PLAN:BASICO_2',
    })

    // Comprar el mismo plan HOY cobraría otra vez los días pagados: se guarda la tarjeta y se cobra al terminar (R34).
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'BASICO_2', new Date())).rejects.toMatchObject({ code: 'GUARDA_LA_TARJETA' })
    // Otro plan tampoco se cobra encima de lo pagado: B-r6c.
    // «Paga 12 meses»: la tarjeta queda para el día que termina lo pagado, con el anual del Básico.
    await cambiarTarjeta(venueId, 'BASICO_2', 'YEARLY')
    const conTarjeta = await ver(venueId)
    expect(conTarjeta.cobro).toMatchObject({ tipo: 'APUNTE', planId: 'BASICO_2', el: finDelPeriodo.toISOString(), estado: 'AL_DIA' })
    expect(await vivo(venueId)).toMatchObject({ intervalo: 'YEARLY' })
    expect(conTarjeta.botones).toContain('QUITAR_TARJETA')
    // Con la tarjeta guardada se renueva: no pasa a Gratis.
    expect((await getPlanState(venueId, { degradar: true, conBotones: true })).pasaAGratisEl).toBeNull()
  }, 60_000)

  it('Codex d3a r3 #2 · una cortesía y un prepago que empieza dentro de su gracia: pasa a Gratis al terminar el PREPAGO más su gracia', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PRO', -5, 10)
    await local(venueId, 'PREPAGO', 'BASICO_2', 12, 42)
    const prepago = await prisma.contratoLocal.findFirstOrThrow({ where: { venueId, tipo: 'PREPAGO' }, select: { endsAt: true } })
    const tuPlan = await getPlanState(venueId, { degradar: true, conBotones: true })
    // «Pagado hasta» sigue siendo el de la cortesía; el día de Gratis es el de toda la cadena.
    expect(tuPlan.pasaAGratisEl).toBe(new Date(prepago.endsAt.getTime() + 3 * DIA).toISOString())
  }, 60_000)

  it('B-r6b · con una cortesía encima, la tarjeta que guarda DESPUÉS de que Stripe canceló la renovación es su obligación, con «Quitar tarjeta»', async () => {
    const venueId = await negocio()
    const cortesia = await local(venueId, 'CORTESIA', 'PREMIUM', -20, 20)
    const sub = await suscripcionDelBasico(venueId, enDias(-1))
    expect(await renovacionRechazada(sub)).toBe(true)
    mockCanceladas.add(sub)
    await tarjetaDelBasico(venueId)

    const v = await ver(venueId)
    expect(v).toMatchObject({
      acceso: 'PREMIUM',
      cobro: { tipo: 'APUNTE', planId: 'BASICO_2', estado: 'AL_DIA', el: cortesia.endsAt.toISOString() },
      mcp: { tipo: 'APUNTE', planId: 'BASICO_2', estado: 'AL_DIA' },
    })
    expect(v.botones).toContain('QUITAR_TARJETA')
    expect(v.botones).not.toContain('PAGAR_AHORA')
    expect(v.bot).not.toContain('No pudimos cobrar')
  }, 60_000)

  it('B-r6c · OTRO plan sobre el periodo pagado: 409 antes de cobrar con la fecha en que termina; desde esa fecha se cobra hoy', async () => {
    const venueId = await negocio()
    const finDelPeriodo = enDias(20)
    const sub = await suscripcionDelBasico(venueId, finDelPeriodo)
    // Con la renovación viva, la cotización la reemplaza y acredita lo no usado (R31): no frena.
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'PREMIUM', new Date(), [sub])).resolves.toBeUndefined()
    // Ola r7 (G): tres toques a una función que su plan no trae: con la renovación viva, «Sube a…» se ofrece.
    const cerrada = PREMIUM.features.find(f => !BASICO.features.includes(f) && f !== 'COMMISSIONS')!
    await prisma.toqueDeFuncionCerrada.createMany({
      data: [1, 2, 3].map(h => ({ venueId, featureCode: cerrada, createdAt: new Date(Date.now() - h * 3_600_000) })),
    })
    expect((await ver(venueId)).botones).toContain('SUBE_A')
    await stripeLaCancelo(sub)
    // Sobre los días pagados otro plan da 409 (abajo): «Tu plan» ya no ofrece «Sube a…».
    expect((await ver(venueId)).botones).not.toContain('SUBE_A')

    // Cancelada en Stripe ya no hay suscripción que reemplazar ni crédito: cobrar hoy el otro plan pagaría dos veces esos días y la
    // entrega se los quitaría. Se rechaza antes de cobrar (la cotización y la aceptación pasan por aquí).
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'PREMIUM', new Date())).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_PAGADO_VIGENTE',
      message: `Tu plan pagado sigue hasta el ${fechaCorta(finDelPeriodo, ZONA)}; podrás cambiarlo desde esa fecha`,
    })
    // El contrato pagado sigue vivo hasta su fin.
    expect((await ver(venueId)).acceso).toBe('BASICO_2')
    // Terminado lo pagado, el otro plan se cobra hoy (R31).
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'PREMIUM', new Date(finDelPeriodo.getTime() + 1000))).resolves.toBeUndefined()
  }, 60_000)

  it('REGRESIÓN · con su renovación viva, «Paga 12 meses» sigue siendo el cambio de intervalo de hoy (con crédito), no una tarjeta guardada', async () => {
    const venueId = await negocio()
    const sub = await suscripcionDelBasico(venueId, enDias(20))
    const v = await ver(venueId)
    expect(v.cobro).toMatchObject({ tipo: 'SUSCRIPCION', estado: 'AL_DIA' })
    expect(v.botones).toEqual(expect.arrayContaining(['PAGA_12_MESES', 'QUITAR_TARJETA']))
    // Ola r7 (ronda 1, M6): la cotización de «Paga 12 meses» por `cotizarPlan`, de punta a punta: lee el estado común y Stripe (viva) y
    // manda la renovación viva como origen, que se reemplaza con crédito (R31). La compra híbrida se detiene ahí (su inventario de Stripe
    // es otra prueba).
    const compra = jest.spyOn(compraHibrida, 'createHybridQuote').mockRejectedValueOnce(new Error('alto: sólo la cotización'))
    await expect(cotizarPlan(venueId, ids.staff, { planId: 'BASICO_2', intervalo: 'YEARLY' })).rejects.toThrow('alto: sólo la cotización')
    expect(compra).toHaveBeenCalledWith(
      venueId,
      ids.staff,
      { lines: [{ publicationId: expect.any(String) }], replaceSubscriptionIds: [sub] },
      { reemplazarSueltasQueTrae: true },
    )
    // Y con ese origen, su guarda no la frena: no hay periodo pagado que esta compra no reemplace.
    const { replaceSubscriptionIds } = compra.mock.calls[0][2] as { replaceSubscriptionIds: string[] }
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'BASICO_2', new Date(), replaceSubscriptionIds)).resolves.toBeUndefined()
    compra.mockRestore()
  }, 60_000)
})

describe('ola r7 · B: la renovación rechazada, el aviso de Stripe perdido y la cobranza que ya canceló la suscripción', () => {
  it('B-r7 · factura incobrable de una suscripción ya cancelada: el conciliador deja el aviso, «No pudimos cobrar» y «Pagar con tarjeta»', async () => {
    const venueId = await negocio()
    const finDelPeriodo = enDias(-1)
    const sub = await suscripcionDelBasico(venueId, finDelPeriodo)
    const { purchaseId } = await prisma.hybridContract.findFirstOrThrow({
      where: { stripeSubscriptionId: sub },
      select: { purchaseId: true },
    })
    // La cobranza de Stripe la canceló en sus 3 días y dejó la factura incobrable; el aviso `invoice.payment_failed` no llegó.
    mockCanceladas.add(sub)
    expect((await ver(venueId)).cobro).toMatchObject({ estado: 'COBRANDO' })
    // La factura de OTRO ciclo no es evidencia de esta renovación: nada.
    mockFactura = rechazada(enDias(29), { status: 'uncollectible' })
    expect(await avisarSiStripeLaRechazo(venueId, purchaseId)).toBe(false)
    mockFactura = rechazada(finDelPeriodo, { status: 'uncollectible' })
    expect(await avisarSiStripeLaRechazo(venueId, purchaseId)).toBe(true)
    expect(await avisos(venueId)).toEqual([{ tipo: 'COBRO_FALLIDO', paraFecha: diaLocal(finDelPeriodo, ZONA) }])
    const v = await ver(venueId)
    expect(v.cobro).toMatchObject({ tipo: 'SUSCRIPCION', planId: 'BASICO_2', estado: 'FALLO' })
    expect(v.botones).toContain('PAGAR_CON_TARJETA')
    expect(v.botones).not.toContain('PAGAR_AHORA')
    expect(v.bot).toContain('No pudimos cobrar tu tarjeta')
    // La misma fila del día: el webhook tardío no manda otro.
    expect(await renovacionRechazada(sub)).toBe(false)
    expect(await avisos(venueId)).toHaveLength(1)
  }, 60_000)
})

describe('ola r7 · A y C: los días pagados se protegen desde la entrega, con los periodos válidos del estado común', () => {
  it('A-r7 · Stripe ya la canceló y la entrega guardó su periodo, pero falta su CANCEL_AT_CUT: igual protege los días pagados', async () => {
    const venueId = await negocio()
    const finDelPeriodo = enDias(20)
    const sub = await suscripcionDelBasico(venueId, finDelPeriodo)
    // Cancelada en Stripe (la cotización nunca la reemplaza: no está viva), sin la marca R21 todavía.
    mockCanceladas.add(sub)
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'PREMIUM', new Date())).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_PAGADO_VIGENTE',
      message: `Tu plan pagado sigue hasta el ${fechaCorta(finDelPeriodo, ZONA)}; podrás cambiarlo desde esa fecha`,
    })
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'BASICO_2', new Date())).rejects.toMatchObject({ code: 'GUARDA_LA_TARJETA' })
  }, 60_000)

  it('C-r7 · REGRESIÓN de la r6: un periodo reembolsado (revertido) ya no frena otro plan aunque `paidThrough` siga adelante', async () => {
    const venueId = await negocio()
    const sub = await suscripcionDelBasico(venueId, enDias(20))
    await stripeLaCancelo(sub)
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'PREMIUM', new Date())).rejects.toMatchObject({ code: 'PLAN_PAGADO_VIGENTE' })
    // Se revierte por completo su pago: la entrega sella el periodo y retira sus accesos (`paidThrough` no se mueve).
    await prisma.hybridPaymentPeriod.updateMany({ where: { stripeSubscriptionId: sub }, data: { revertidoAt: new Date() } })
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'PREMIUM', new Date())).resolves.toBeUndefined()
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'BASICO_2', new Date())).resolves.toBeUndefined()
  }, 60_000)
})

describe('ola r7 · ronda 1 · M3: «Sube a…» sale de la misma regla que el 409 de la compra', () => {
  it('M3 · una cortesía Pro encima de un Básico pagado que Stripe canceló: ni «Tu plan» ni el correo de 7 días ofrecen «Sube a…»', async () => {
    const venueId = await negocio()
    const PRO = DEF.planes.find(p => p.id === 'PRO')!
    // La cortesía termina 2 días antes que lo pagado: a 7 días del fin, ella manda y el Básico termina la cobertura.
    await local(venueId, 'CORTESIA', 'PRO', -20, 18)
    const finDelPeriodo = enDias(20)
    const sub = await suscripcionDelBasico(venueId, finDelPeriodo)
    // Tres toques a una función que sólo trae Premium: «Sube a Premium».
    const cerrada = PREMIUM.features.find(f => !PRO.features.includes(f) && f !== 'COMMISSIONS')!
    await prisma.toqueDeFuncionCerrada.createMany({
      data: [1, 2, 3].map(h => ({ venueId, featureCode: cerrada, createdAt: new Date(Date.now() - h * 3_600_000) })),
    })
    // Con su renovación viva, la compra la reemplaza (con crédito): se ofrece.
    expect((await ver(venueId)).botones).toContain('SUBE_A')
    await stripeLaCancelo(sub)
    // Cancelada: comprar Premium hoy da 409 PLAN_PAGADO_VIGENTE, y por la misma regla «Tu plan» ya no lo ofrece.
    await expect(exigirQueSeCobreHoy(prisma, venueId, 'PREMIUM', new Date())).rejects.toMatchObject({ code: 'PLAN_PAGADO_VIGENTE' })
    const tuPlan = await getPlanState(venueId, { degradar: true, conBotones: true })
    expect(tuPlan.subeA).toBeNull()
    expect(tuPlan.botones).not.toContain('SUBE_A')
    // El correo de «vence en 7 días» (fin de lo pagado) tampoco.
    ;(emailService.sendEmail as jest.Mock).mockClear()
    const a7Dias = new Date(finDelPeriodo.getTime() - 7 * DIA)
    expect(await mandarAviso(venueId, 'VENCE_7D', diaLocal(finDelPeriodo, ZONA), undefined, a7Dias)).toBe(true)
    const correo = String((emailService.sendEmail as jest.Mock).mock.calls.at(-1)?.[0]?.text ?? '')
    expect(correo).toMatch(/^Pagar con tarjeta: /m)
    expect(correo).not.toMatch(/Sube a/)
  }, 60_000)

  it.each([
    ['un prepago', 'PREPAGO', 'PREPAGO_VIGENTE'],
    ['su prueba', 'PRUEBA', null],
  ] as const)(
    'con %s del Básico y tres toques a una función del Pro, «Tu plan» y los correos de 7 días y de 1 día contestan lo que la compra',
    async (_, tipo, rechazo) => {
      const venueId = await negocio()
      const { endsAt } = await local(venueId, tipo, 'BASICO_2', -10, 20)
      const cerrada = PREMIUM.features.find(f => !BASICO.features.includes(f) && f !== 'COMMISSIONS')!
      for (const h of [3, 2, 1]) await registrarToqueCerrado(venueId, null, cerrada, new Date(Date.now() - h * 3_600_000))
      const compra = exigirQueSeCobreHoy(prisma, venueId, 'PRO', new Date())
      if (rechazo) await expect(compra).rejects.toMatchObject({ code: rechazo })
      else await expect(compra).resolves.toBeUndefined()

      const { botones } = await getPlanState(venueId, { degradar: true, conBotones: true })
      const correos: string[] = []
      for (const [aviso, dias] of [
        ['VENCE_7D', 7],
        ['VENCE_1D', 1],
      ] as const) {
        ;(emailService.sendEmail as jest.Mock).mockClear()
        expect(await mandarAviso(venueId, aviso, diaLocal(endsAt!, ZONA), undefined, new Date(endsAt!.getTime() - dias * DIA))).toBe(true)
        correos.push(String((emailService.sendEmail as jest.Mock).mock.calls.at(-1)?.[0]?.text ?? ''))
      }
      for (const correo of correos) expect(correo).toMatch(/^Pagar con tarjeta: /m)
      expect([botones!.includes('SUBE_A'), ...correos.map(correo => /^Sube a Pro: /m.test(correo))]).toEqual(Array(3).fill(!rechazo))
    },
    60_000,
  )
})

describe('ola r6 · C: «Paga 12 meses» con una confirmación vieja', () => {
  it('C-r6 · otra pestaña cambió la tarjeta: la confirmación vieja da 409 y no toca la tarjeta nueva; la de hoy sí cambia', async () => {
    const venueId = await negocio()
    await local(venueId, 'CORTESIA', 'PREMIUM', -20, 20)
    await tarjetaDelBasico(venueId)
    const tuPlan = async () => (await getPlanState(venueId, { degradar: true, conBotones: true })).cobroAlVencer!
    const vista = await tuPlan()
    expect(vista).toMatchObject({ apunteId: expect.any(String), revision: expect.any(Number) })

    // Otra pestaña: cambia su tarjeta (otra fila, con el precio de hoy).
    expect(await cambiarTarjeta(venueId, 'BASICO_2')).toMatchObject({ aplicada: true })
    const nueva = await vivo(venueId)
    expect(nueva?.id).not.toBe(vista.apunteId)
    await expect(
      cambiarIntervalo(venueId, ids.staff, { intervalo: 'YEARLY', apunteId: vista.apunteId, revision: vista.revision }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CONFIRMACION_VIEJA' })
    expect(await vivo(venueId)).toEqual(nueva)

    // Con lo que ve ahora, sí.
    const hoy = await tuPlan()
    await cambiarIntervalo(venueId, ids.staff, { intervalo: 'YEARLY', apunteId: hoy.apunteId, revision: hoy.revision })
    expect(await vivo(venueId)).toMatchObject({ id: nueva!.id, intervalo: 'YEARLY', revision: nueva!.revision + 1 })
  }, 60_000)
})

describe('ola r8 · D: «Tu Pro terminó» decide con el estado común', () => {
  // Codex coherencia r6 #2: el Pro clásico (Stripe) termina al fin de su periodo y el FOUNDER ya le regaló un plan nuevo (contrato
  // local): el correo decía «Tu negocio sigue funcionando con el plan Gratis». Con el lector común de verdad (Postgres).
  it('D-r8 · con un plan nuevo regalado que manda no sale; sin él (control), sí, con «el plan Gratis»', async () => {
    const featureId = await planDeHoy('PLAN_PRO')
    const fin = Math.floor(Date.now() / 1000) - 3600
    const proQueTermino = async () => {
      const venueId = await negocio()
      await prisma.venue.update({ where: { id: venueId }, data: { status: 'ACTIVE' } })
      const sub = unico('sub_pro')
      await prisma.venueFeature.create({
        data: { venueId, featureId, active: false, monthlyPrice: 0, startDate: enDias(-40), stripeSubscriptionId: sub },
      })
      const terminada = {
        id: sub,
        status: 'canceled',
        ended_at: fin,
        cancel_at_period_end: true,
        cancel_at: fin,
        items: { data: [{ current_period_end: fin }] },
        cancellation_details: { reason: 'cancellation_requested' },
      } as unknown as Parameters<typeof avisarPlanTerminado>[0]
      return { venueId, terminada }
    }
    const enviados = () => (emailService.sendEmail as jest.Mock).mock.calls.map(c => String(c[0]?.text ?? ''))

    const control = await proQueTermino()
    await expect(avisarPlanTerminado(control.terminada)).resolves.toBe(true)
    expect(enviados().some(t => t.includes('sigue funcionando con el plan Gratis'))).toBe(true)
    ;(emailService.sendEmail as jest.Mock).mockClear()

    const caso = await proQueTermino()
    await local(caso.venueId, 'CORTESIA', 'PRO', -1, 20)
    expect((await planQueManda(caso.venueId, new Date())).fuente).toBe('LOCAL')
    await expect(avisarPlanTerminado(caso.terminada)).resolves.toBe(false)
    expect(enviados()).toEqual([])
  }, 60_000)
})

// ---------------------------------------------------------------------------------------------------------------------------------
// B4 P6 · Avoqado le devolvió un cobro y su suscripción sigue viva: cuándo se le cobra otra vez, que lo vea y que lo pueda quitar
// ---------------------------------------------------------------------------------------------------------------------------------

const masDias = (d: Date, n: number) => new Date(d.getTime() + n * DIA)

/**
 * La renovación de su Básico (del fin de su último periodo a `fin`) que se le devolvió: su periodo queda sellado y la suscripción sigue viva
 * en Stripe. `entregada`: la devolución llegó después de la entrega (`paidThrough` ya iba en `fin`); si no, la entrega ya la vio devuelta.
 */
async function renovacionDevuelta(sub: string, fin: Date, entregada = true) {
  const ultimo = await prisma.hybridPaymentPeriod.findFirstOrThrow({ where: { stripeSubscriptionId: sub }, orderBy: { endsAt: 'desc' } })
  await prisma.hybridPaymentPeriod.create({
    data: {
      venueId: ultimo.venueId,
      stripeSubscriptionId: sub,
      stripeInvoiceId: unico('in_devuelta'),
      startsAt: ultimo.endsAt,
      endsAt: fin,
      fundedAmount: ultimo.fundedAmount,
      refundedAmount: ultimo.fundedAmount,
      composition: ultimo.composition as Prisma.InputJsonValue,
      revertidoAt: new Date(),
    },
  })
  if (entregada) await prisma.hybridContract.updateMany({ where: { stripeSubscriptionId: sub }, data: { paidThrough: fin } })
}

describe('P6 · la fecha del siguiente cobro es el fin del último periodo, devuelto o no', () => {
  it.each([
    ['después de entregarla', true],
    ['antes de entregarla', false],
  ])(
    '1 · renovación devuelta %s: se cobra al fin de la renovación, y el corte no llega antes de sus 3 días',
    async (_, entregada) => {
      const venueId = await negocio()
      // «5-feb» y «5-mar»: el fin del periodo de enero y el de su renovación, que se le devolvió el 6-feb.
      const [feb5, mar5] = [enDias(1), enDias(29)]
      const sub = await suscripcionDelBasico(venueId, feb5)
      await renovacionDevuelta(sub, mar5, entregada)
      const el = async (hoy: Date) => {
        const { manda, obligacion, porCortar } = await estadoDelPlan(venueId, hoy)
        return [manda.planId, obligacion?.seCobraEl, obligacion?.hasta, obligacion?.estado, porCortar]
      }
      const hasta = masDias(mar5, 3)
      const unInstanteAntes = new Date(hasta.getTime() - 1)
      // El 6-feb el periodo de enero sigue en sus 3 días; el 10-feb ya nada le da acceso; el 5-mar, a la hora del fin, Stripe la cobra.
      expect(await el(masDias(feb5, 1))).toEqual(['BASICO_2', mar5, hasta, 'AL_DIA', null])
      expect(await el(masDias(feb5, 5))).toEqual(['FREE', mar5, hasta, 'AL_DIA', null])
      expect(await el(mar5)).toEqual(['FREE', mar5, hasta, 'COBRANDO', null])
      expect(await el(unInstanteAntes)).toEqual(['FREE', mar5, hasta, 'COBRANDO', null])
      expect(await barrerNegocio(venueId, unInstanteAntes)).toBe('SIGUE')
      expect(mockCanceladas.has(sub)).toBe(false)

      expect(await el(hasta)).toEqual(['FREE', undefined, undefined, undefined, sub])
      expect(await barrerNegocio(venueId, hasta)).toBe('A_GRATIS')
      expect(mockCanceladas.has(sub)).toBe(true)
    },
    60_000,
  )

  it('2 · cambió de mensual a anual: la fecha es la del anual, también si se lo devuelven; las del mensual ya terminado no cuentan', async () => {
    const venueId = await negocio()
    // A propósito, lo último del mensual termina DESPUÉS que el anual: si contara, saldría su fecha.
    const mensual = await suscripcionDelBasico(venueId, enDias(20))
    await renovacionDevuelta(mensual, enDias(50))
    await prisma.hybridContract.updateMany({ where: { stripeSubscriptionId: mensual }, data: { endedAt: new Date() } })
    const finDelAnual = enDias(10)
    const anual = await suscripcionDelBasico(venueId, finDelAnual, null, true)
    const suCobro = { tipo: 'SUSCRIPCION', stripeSubscriptionId: anual, intervalo: 'YEARLY', seCobraEl: finDelAnual, estado: 'AL_DIA' }
    expect((await estadoDelPlan(venueId, new Date())).obligacion).toMatchObject(suCobro)
    await prisma.hybridPaymentPeriod.updateMany({ where: { stripeSubscriptionId: anual }, data: { revertidoAt: new Date() } })
    expect(await estadoDelPlan(venueId, new Date())).toMatchObject({ manda: { planId: 'FREE' }, obligacion: suCobro })
  }, 60_000)

  it('3 · renovación devuelta con el periodo anterior todavía en sus 3 días: el plan dice hasta cuándo da acceso, y aparte cuándo se cobra', async () => {
    const venueId = await negocio()
    const [daAcceso, seCobraEl] = [enDias(-1), enDias(29)]
    await renovacionDevuelta(await suscripcionDelBasico(venueId, daAcceso), seCobraEl)
    expect(await getPlanState(venueId, { degradar: true, conBotones: true })).toMatchObject({
      planId: 'BASICO_2',
      origin: { kind: 'CONTRACT', currentPeriodEnd: daAcceso.toISOString() },
      // Lo pagado ya terminó: nada que prometerle, aunque se cobre el mes que viene.
      obligacion: { tipo: 'SUSCRIPCION', estado: 'AL_DIA', seCobraEl: seCobraEl.toISOString(), sigueHasta: null },
    })
    expect((await ver(venueId)).bot).toContain(`Básico. Tu tarjeta paga tu plan Básico el ${fmtDate(seCobraEl, ZONA)}.`)
  }, 60_000)

  it('3 b · su único periodo devuelto y la tarjeta falla en el ciclo siguiente: UN «No pudimos cobrar» con sus fechas, y sigue en Gratis', async () => {
    const venueId = await negocio()
    const el = enDias(-1)
    const sub = await suscripcionDelBasico(venueId, el)
    await prisma.hybridPaymentPeriod.updateMany({
      where: { stripeSubscriptionId: sub },
      data: { refundedAmount: '578.84', revertidoAt: enDias(-20) },
    })
    const { purchaseId, cancelAt } = await prisma.hybridContract.findFirstOrThrow({
      where: { stripeSubscriptionId: sub },
      select: { purchaseId: true, cancelAt: true },
    })
    expect(cancelAt).toBeNull()
    // Lo devuelto no da acceso, tampoco en sus 3 días; Stripe la cobra otra vez al fin de ese periodo.
    const enGratis = (estado: string) => ({
      acceso: 'FREE',
      cobro: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', el: el.toISOString(), estado },
    })
    expect(await ver(venueId)).toMatchObject(enGratis('COBRANDO'))
    ;(emailService.sendEmail as jest.Mock).mockClear()

    // 1 · El aviso de Stripe (`invoice.payment_failed`) de ese ciclo.
    expect(await avisarRenovacionFallida(sub, new Date(), el)).toBe(true)
    // 2 · Y el conciliador, que ve la misma factura rechazada: la misma fila, ningún correo de más.
    mockFactura = rechazada(el)
    expect(await avisarSiStripeLaRechazo(venueId, purchaseId)).toBe(false)
    expect(await avisos(venueId)).toEqual([{ tipo: 'COBRO_FALLIDO', paraFecha: diaLocal(el, ZONA) }])
    const correos = (emailService.sendEmail as jest.Mock).mock.calls.map(c => String(c[0]?.text ?? ''))
    expect(correos).toHaveLength(1)
    expect(correos[0]).toContain(
      `No pudimos cobrar tu tarjeta el ${fechaCorta(el, ZONA)}. Tienes hasta el ${fechaCorta(masDias(el, 3), ZONA)}`,
    )

    // 3 · El periodo devuelto no recupera acceso.
    expect(await ver(venueId)).toMatchObject(enGratis('FALLO'))
  }, 60_000)

  it('3 c · lo mismo con el aviso de Stripe perdido: lo registra el conciliador, y el aviso que llega tarde no manda otro', async () => {
    const venueId = await negocio()
    const el = enDias(-1)
    const sub = await suscripcionDelBasico(venueId, el)
    await prisma.hybridPaymentPeriod.updateMany({ where: { stripeSubscriptionId: sub }, data: { revertidoAt: enDias(-20) } })
    const { purchaseId } = await prisma.hybridContract.findFirstOrThrow({
      where: { stripeSubscriptionId: sub },
      select: { purchaseId: true },
    })
    mockFactura = rechazada(el)
    expect(await avisarSiStripeLaRechazo(venueId, purchaseId)).toBe(true)
    expect(await avisarRenovacionFallida(sub, new Date(), el)).toBe(false)
    expect(await avisos(venueId)).toEqual([{ tipo: 'COBRO_FALLIDO', paraFecha: diaLocal(el, ZONA) }])
    expect((await planQueManda(venueId, new Date())).planId).toBe('FREE')
  }, 60_000)
})

describe('P6 · el nombre de lo que se cobra es el que ella contrató', () => {
  it.each([
    [
      'su suscripción, con una cortesía encima',
      async (venueId: string) => {
        await local(venueId, 'CORTESIA', 'PREMIUM', -1, 30)
        await suscripcionDelBasico(venueId, enDias(20))
      },
    ],
    [
      'su tarjeta guardada',
      async (venueId: string) => {
        await local(venueId, 'PRUEBA', 'BASICO_2', -10, 20)
        await tarjetaDelBasico(venueId)
      },
    ],
  ])(
    '%s, y la oferta de hoy le cambió el nombre: «Tu plan», el bot y el MCP dicen el de su versión',
    async (_caso, sembrar) => {
      const venueId = await negocio()
      await sembrar(venueId)
      const deHoy = { ...DEF, planes: DEF.planes.map(p => (p.id === 'BASICO_2' ? { ...p, displayName: 'Esencial' } : p)) }
      ;(ofertaVigente as jest.Mock).mockResolvedValue({ number: OFERTA, versionId: ids.ofertas[0], definition: deHoy, respaldo: false })
      const v = await ver(venueId)
      expect(v.bot).toMatch(/Tu tarjeta paga tu plan Básico el /)
      expect(v.mcp).toMatchObject({ planId: 'BASICO_2', planName: 'Básico' })
      expect((await laQueVe(venueId)).obligacion).toMatchObject({ planName: 'Básico' })
    },
    60_000,
  )
})

/** La suscripción que «Tu plan» le enseña, y su id y revisión como los manda «Quitar tarjeta». */
async function laQueVe(venueId: string) {
  const { obligacion } = await getPlanState(venueId, { degradar: true, conBotones: true })
  return { obligacion, confirmacion: { obligacionId: obligacion?.id, revision: obligacion?.revision } }
}

describe('P6 · lo que se le cobra se ve, y se puede quitar', () => {
  it('4 · devuelta y viva: «Tu plan», el bot y el MCP dicen Gratis y lo que se le va a cobrar; «Quitar tarjeta» la cancela una sola vez', async () => {
    const venueId = await negocio()
    const el = enDias(20)
    const sub = await suscripcionDelBasico(venueId, enDias(-10))
    await renovacionDevuelta(sub, el)
    // Para Stripe está al corriente: una devolución no despaga la factura.
    const periodos = await prisma.hybridPaymentPeriod.findMany({
      where: { stripeSubscriptionId: sub },
      orderBy: { endsAt: 'desc' },
      take: 5,
    })
    const pagadas = periodos.map(p => ({ id: p.stripeInvoiceId, status: 'paid' }))
    jest.spyOn(stripe.subscriptions, 'retrieve').mockImplementation((async (id: string) => ({
      id,
      status: mockCanceladas.has(id) ? 'canceled' : 'active',
      latest_invoice: pagadas[0],
    })) as never)
    const facturas = jest.spyOn(stripe.invoices, 'list').mockResolvedValue({ data: pagadas, has_more: false } as never)
    const anular = jest.spyOn(stripe.invoices, 'voidInvoice')

    const v = await ver(venueId)
    expect(v).toMatchObject({
      acceso: 'FREE',
      cobro: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', importeCents: 57_884, el: el.toISOString(), estado: 'AL_DIA' },
      botones: ['HABLAR', 'QUITAR_TARJETA'],
      planDeLaTarjeta: null,
    })
    expect(v.bot).toContain(`Tu negocio está en el plan Gratis. Tu tarjeta paga tu plan Básico el ${fmtDate(el, ZONA)}.`)
    const mcp = JSON.parse((await tools.get('get_venue_plan_status')!({ venueId })).content[0].text)
    expect(mcp).toMatchObject({
      planId: 'FREE',
      obligacion: {
        tipo: 'SUSCRIPCION',
        planId: 'BASICO_2',
        planName: 'Básico',
        importe: 578.84,
        estado: 'AL_DIA',
        seCobraEl: formatInTimeZone(el, ZONA, 'yyyy-MM-dd HH:mm'),
      },
      pagaDoce: null,
    })
    expect(await enLasDemas(venueId)).toEqual({
      usa: { planId: 'FREE', planName: 'Gratis', origen: 'SIN_ACCESO' },
      cobro: seCobraElBasico('AL_DIA', el),
      fin: el.toISOString(),
      ingreso: 578.84,
      clientes: ['FREE', 'GRATIS', 'OTRO'],
      versiones: 'RESTO',
    })

    const { confirmacion } = await laQueVe(venueId)
    const cancelar = jest.spyOn(stripe.subscriptions, 'cancel')
    // Ningún cobro falló: no dice «No volveremos a intentar el cobro».
    expect(await quitarTarjeta(venueId, ids.staff, confirmacion)).toEqual({ mensaje: 'Listo. Ya no se cobrará tu plan', quitada: true })
    expect(cancelar.mock.calls.map(([id]) => id)).toEqual([sub])
    expect(anular).not.toHaveBeenCalled()
    // Se cerró en el momento: nada quedó programado para el fin del periodo.
    expect(
      await prisma.hybridContract.findFirstOrThrow({
        where: { stripeSubscriptionId: sub },
        select: { cancelAt: true, purchase: { select: { operations: { select: { step: true, status: true } } } } },
      }),
    ).toEqual({ cancelAt: null, purchase: { operations: [{ step: 'CANCEL_AT_CUT', status: 'OBSERVED' }] } })
    expect(await ver(venueId)).toMatchObject({ acceso: 'FREE', cobro: null, botones: ['PAGAR_CON_TARJETA', 'HABLAR'], mcp: null })

    // Otro toque (con la pantalla de antes, o desde una app que no manda qué vio) no llama a Stripe.
    const lecturas = facturas.mock.calls.length
    await expect(quitarTarjeta(venueId, ids.staff, confirmacion)).rejects.toMatchObject({ statusCode: 409, code: 'CONFIRMACION_VIEJA' })
    expect((await quitarTarjeta(venueId, ids.staff)).quitada).toBe(false)
    expect(cancelar).toHaveBeenCalledTimes(1)
    expect(facturas).toHaveBeenCalledTimes(lecturas)
  }, 60_000)

  it('4b · sin plan y su siguiente cobro tampoco pasó: lo mismo que con plan («Pagar ahora» y «Quitar tarjeta», o «Pagar con tarjeta» si Stripe ya la canceló)', async () => {
    const venueId = await negocio()
    const sub = await suscripcionDelBasico(venueId, enDias(-31))
    await renovacionDevuelta(sub, enDias(-1))
    expect(await renovacionRechazada(sub)).toBe(true)

    const v = await ver(venueId)
    expect(v).toMatchObject({
      acceso: 'FREE',
      cobro: { tipo: 'SUSCRIPCION', estado: 'FALLO' },
      botones: ['PAGAR_AHORA', 'HABLAR', 'QUITAR_TARJETA'],
      mcp: { estado: 'FALLO' },
    })
    expect(v.bot).toContain(`Tu negocio está en el plan Gratis. No pudimos cobrar tu tarjeta el ${fmtDate(enDias(-1), ZONA)}.`)
    expect(await pagarAhora(venueId, ids.staff, unico('llave'))).toEqual({ tipo: 'FACTURA', url: FACTURA })

    mockCanceladas.add(sub)
    expect(await ver(venueId)).toMatchObject({ cobro: { estado: 'FALLO' }, botones: ['PAGAR_CON_TARJETA', 'HABLAR'] })
  }, 60_000)

  it.each([
    ['con su mes corriendo', 10, 'AL_DIA'],
    ['en sus 3 días', -1, 'COBRANDO'],
  ])(
    '5 · mensual pagado, %s, y un anual a medias: la pantalla y «Quitar tarjeta» hablan del mensual, y primero se resuelve esa compra',
    async (_, dias, estado) => {
      const venueId = await negocio()
      const sub = await suscripcionDelBasico(venueId, enDias(dias))
      const anual = await compraSinPagar(venueId, null, new Date())
      const { obligacion, confirmacion } = await laQueVe(venueId)
      expect(obligacion).toMatchObject({ tipo: 'SUSCRIPCION', intervalo: 'MONTHLY', estado })

      const revision = async () =>
        (await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { revisionDeTarjeta: true } })).revisionDeTarjeta
      const antes = await revision()
      for (const c of [confirmacion, {}])
        await expect(quitarTarjeta(venueId, ids.staff, c)).rejects.toMatchObject({
          statusCode: 409,
          code: 'HYBRID_PROVIDER_UNKNOWN',
          message: 'Resuelve primero la compra pendiente.',
        })
      expect(await revision()).toBe(antes)
      expect(mockCanceladas.has(sub)).toBe(false)

      // Resuelta esa compra, la misma confirmación sigue hablando del mensual (con su mes corriendo se programa en Stripe: otra suite).
      await prisma.hybridPurchase.update({ where: { id: anual.id }, data: { status: 'CANCELLED' } })
      expect((await laQueVe(venueId)).confirmacion).toEqual(confirmacion)
      if (estado === 'AL_DIA') return
      expect((await quitarTarjeta(venueId, ids.staff, confirmacion)).quitada).toBe(true)
      expect(mockCanceladas.has(sub)).toBe(true)
    },
    60_000,
  )

  it('5b · dos suscripciones que cobran a la vez: «Quitar tarjeta» cierra la que enseña la pantalla (la más nueva), y otro toque la que queda', async () => {
    const venueId = await negocio()
    const subs = [await suscripcionDelBasico(venueId, enDias(-1)), await suscripcionDelBasico(venueId, enDias(-1))]
    for (const cerradas of [[subs[1]], subs]) {
      expect((await quitarTarjeta(venueId, ids.staff, (await laQueVe(venueId)).confirmacion)).quitada).toBe(true)
      expect(subs.filter(sub => mockCanceladas.has(sub))).toEqual(cerradas)
    }
    expect((await laQueVe(venueId)).obligacion).toBeNull()
  }, 60_000)

  it('8 · Gratis sin deber nada, y con una tarjeta guardada que ya nada cubre: sin cobro y con los botones de hoy', async () => {
    const [sinNada, conTarjeta] = [await negocio(), await negocio()]
    await tarjetaDelBasico(conTarjeta)
    for (const venueId of [sinNada, conTarjeta]) {
      const v = await ver(venueId)
      expect(v).toMatchObject({
        acceso: 'FREE',
        cobro: null,
        botones: ['PAGAR_CON_TARJETA', 'HABLAR'],
        planDeLaTarjeta: null,
        mcp: null,
      })
      expect(v.bot).toMatch(/Tu negocio está en el plan Gratis\.$/)
    }
  }, 60_000)

  it('9 · «Predeterminado»: la suscripción de su plan nuevo se cobra con esa tarjeta, una sola vez; las demás conservan la suya; y deja quién', async () => {
    const venueId = await negocio()
    const [stripeCustomerId, tarjeta] = [unico('cus'), unico('pm')]
    await prisma.venue.update({ where: { id: venueId }, data: { stripeCustomerId } })
    const delPlan = await suscripcionDelBasico(venueId, enDias(20))
    // Dos contratos de plan en la misma suscripción: se mueve una vez.
    const contrato = await prisma.hybridContract.findFirstOrThrow({
      where: { stripeSubscriptionId: delPlan },
      omit: { id: true, pendingFeatureCodes: true },
    })
    await prisma.hybridContract.create({ data: { ...contrato, publicationId: ids.publicationAnual, stripeItemId: unico('si') } })
    // Un plan nuevo que ya terminó, una función suelta y una campaña (las dos, sin `planId`).
    for (const data of [{ endedAt: new Date() }, { planId: null }, { planId: null, planTier: 'PRO' }]) {
      const otra = await suscripcionDelBasico(venueId, enDias(20))
      await prisma.hybridContract.updateMany({ where: { stripeSubscriptionId: otra }, data })
    }

    const { logAction: laDeVerdad } = jest.requireActual('@/services/dashboard/activity-log.service')
    jest.mocked(logAction).mockImplementationOnce(laDeVerdad).mockImplementationOnce(laDeVerdad)
    const elegir = () => setVenueDefaultPaymentMethod('', venueId, tarjeta, { skipOrgCheck: true, staffId: ids.staff })
    await elegir()
    expect(mockPredeterminada.mock.calls).toEqual([[stripeCustomerId, tarjeta]])
    expect(mockCobrarConLaPredeterminada.mock.calls).toEqual([[delPlan]])

    // Sin la marca, ni una lectura de contratos.
    await prisma.venue.update({ where: { id: venueId }, data: { conContratosNuevos: false } })
    const contratos = jest.spyOn(prisma.hybridContract, 'findMany')
    await elegir()
    expect(contratos).not.toHaveBeenCalled()
    expect(mockCobrarConLaPredeterminada).toHaveBeenCalledTimes(1)

    // Las dos veces deja su renglón: quién, qué tarjeta y lo que pasó a cobrarse con ella.
    const renglones = await prisma.activityLog.findMany({
      where: { venueId, action: 'TARJETA_PREDETERMINADA_CAMBIADA' },
      orderBy: { createdAt: 'asc' },
      select: { staffId: true, entity: true, entityId: true, data: true },
    })
    expect(renglones).toEqual(
      [[delPlan], []].map(stripeSubscriptionIds => ({
        staffId: ids.staff,
        entity: 'Venue',
        entityId: venueId,
        data: { stripePaymentMethodId: tarjeta, stripeSubscriptionIds },
      })),
    )
  }, 60_000)

  it('9a · «Predeterminado» con dos suscripciones de plan nuevo: mueve las dos, la más nueva primero (la lectura tiene tope)', async () => {
    const venueId = await negocio()
    await prisma.venue.update({ where: { id: venueId }, data: { stripeCustomerId: unico('cus') } })
    const subs = [await suscripcionDelBasico(venueId, enDias(20)), await suscripcionDelBasico(venueId, enDias(20))]
    await setVenueDefaultPaymentMethod('', venueId, unico('pm'), { skipOrgCheck: true, staffId: ids.staff })
    expect(mockCobrarConLaPredeterminada.mock.calls).toEqual([[subs[1]], [subs[0]]])
  }, 60_000)

  // «Cobrándose» es la de F2 y «rechazada» la de A-r6, sin su cortesía encima: usa su Básico, en sus 3 días.
  it.each([
    [
      'al día',
      10,
      ['HABLAR', 'PAGA_12_MESES', 'QUITAR_TARJETA', 'CAMBIAR_TARJETA'],
      { estado: 'AL_DIA', ingreso: 578.84, clientes: ['OTRO', 'PAGADO', 'OTRO'], versiones: 'PAGA_PLAN:BASICO_2' },
    ],
    [
      'cobrándose',
      -1,
      ['HABLAR', 'QUITAR_TARJETA'],
      { estado: 'COBRANDO', ingreso: 578.84, clientes: ['OTRO', 'POR_RENOVAR', 'OTRO'], versiones: 'RESTO' },
    ],
    [
      'rechazada',
      -1,
      ['PAGAR_AHORA', 'HABLAR', 'QUITAR_TARJETA'],
      { estado: 'FALLO', ingreso: 0, clientes: ['OTRO', 'POR_RENOVAR', null], versiones: 'COBRO_RECHAZADO' },
    ],
  ])(
    '9b · su suscripción %s, con su plan mandando: los botones exactos y lo que dicen las demás pantallas',
    async (_, dias, botones, { estado, ...demas }) => {
      const venueId = await negocio()
      const fin = enDias(dias)
      const sub = await suscripcionDelBasico(venueId, fin)
      if (estado === 'FALLO') expect(await renovacionRechazada(sub)).toBe(true)
      expect((await ver(venueId)).botones).toEqual(botones)
      expect(await enLasDemas(venueId)).toEqual({
        usa: USA_SU_BASICO,
        cobro: seCobraElBasico(estado, fin),
        fin: fin.toISOString(),
        ...demas,
      })
    },
    60_000,
  )

  // Medido en Stripe de prueba (c19): pagó su Básico con una cortesía Premium de las de hoy encima, «Tu plan» no se lo enseñaba y lo volvió
  // a comprar.
  const en20 = enDias(20)
  it.each([
    [
      'su Básico al día',
      (v: string) => suscripcionDelBasico(v, en20),
      {
        botones: ['HABLAR', 'PAGA_12_MESES', 'QUITAR_TARJETA', 'CAMBIAR_TARJETA'],
        obligacion: { tipo: 'SUSCRIPCION', planId: 'BASICO_2', planName: 'Básico', importeCents: 57_884, estado: 'AL_DIA' },
        planDeLaTarjeta: { planId: 'BASICO_2', planName: 'Básico' },
        pagaDoce: { via: 'COMPRA', planId: 'BASICO_2', planName: 'Básico', importeCents: null },
      },
    ],
    [
      'su Básico pagado, con la tarjeta quitada',
      (v: string) => suscripcionDelBasico(v, en20, en20),
      {
        botones: ['GUARDAR_TARJETA', 'HABLAR', 'PAGA_12_MESES'],
        obligacion: null,
        mensajeDelCobro: `Pagado hasta el ${fechaCorta(en20, ZONA)} · sin cobro automático. Pon tu tarjeta para que se renueve sola`,
      },
    ],
    [
      'su renovación devuelta',
      async (v: string) => renovacionDevuelta(await suscripcionDelBasico(v, enDias(-10)), en20),
      {
        botones: ['HABLAR', 'QUITAR_TARJETA'],
        obligacion: { tipo: 'SUSCRIPCION', estado: 'AL_DIA' },
        planDeLaTarjeta: null,
        pagaDoce: null,
      },
    ],
    [
      'su renovación rechazada',
      async (v: string) => renovacionRechazada(await suscripcionDelBasico(v, enDias(-1))),
      { botones: ['PAGAR_AHORA', 'HABLAR', 'QUITAR_TARJETA'], obligacion: { tipo: 'SUSCRIPCION', estado: 'FALLO' } },
    ],
    [
      'su prepago, con la tarjeta que lo va a renovar',
      async (v: string) => {
        await local(v, 'PREPAGO', 'BASICO_2', -10, 20)
        await tarjetaDelBasico(v)
      },
      {
        botones: ['HABLAR', 'PAGA_12_MESES', 'QUITAR_TARJETA', 'CAMBIAR_TARJETA'],
        obligacion: { tipo: 'APUNTE', planId: 'BASICO_2', importeCents: IMPORTE_VIEJO, estado: 'AL_DIA' },
        pagaDoce: { via: 'APUNTE', planId: 'BASICO_2', planName: 'Básico', importeCents: IMPORTE_VIEJO_ANUAL },
      },
    ],
  ])(
    '10 · %s, con una cortesía Premium de las de hoy encima: se ve y se maneja igual que sin ella',
    async (_, sembrar, esperado) => {
      const venueId = await negocio()
      await sembrar(venueId)
      const loSuyo = async () => {
        const plan = await getPlanState(venueId, { degradar: true, conBotones: true })
        const { botones, puedeElegirOtroPlan, obligacion, cobroAlVencer, planDeLaTarjeta, pagaDoce, mensajeDelCobro, cobroFallido } = plan
        return { botones, puedeElegirOtroPlan, obligacion, cobroAlVencer, planDeLaTarjeta, pagaDoce, mensajeDelCobro, cobroFallido }
      }
      const sinCortesia = await loSuyo()
      expect(sinCortesia).toMatchObject(esperado)
      await cortesiaDeHoy(venueId)
      expect(await loSuyo()).toEqual(sinCortesia)
      expect(await ver(venueId)).toMatchObject({
        acceso: 'PREMIUM',
        mcp: esperado.obligacion && { tipo: esperado.obligacion.tipo, estado: esperado.obligacion.estado },
      })
    },
    60_000,
  )

  // Su suscripción sigue viva hasta su fin aunque ya no mande ni sea obligación: sin reemplazarla, la compra contestaba 409 hasta entonces. De
  // la cotización a la entrega, en `entregaV2`.
  it.each([
    ['y una cortesía de hoy encima', cortesiaDeHoy],
    [
      'y todo devuelto',
      (venueId: string) => prisma.hybridPaymentPeriod.updateMany({ where: { venueId }, data: { revertidoAt: new Date() } }),
    ],
  ])(
    '11 · con la baja programada %s: lo que compra reemplaza esa suscripción',
    async (_, ademas) => {
      const venueId = await negocio()
      const sub = await suscripcionDelBasico(venueId, enDias(20), enDias(20))
      await ademas(venueId)
      const compra = jest.spyOn(compraHibrida, 'createHybridQuote').mockRejectedValueOnce(new Error('alto: sólo la cotización'))
      await expect(cotizarPlan(venueId, ids.staff, { planId: 'BASICO_2', intervalo: 'MONTHLY' })).rejects.toThrow(
        'alto: sólo la cotización',
      )
      expect(compra.mock.calls[0][2]).toEqual({ lines: [{ publicationId: expect.any(String) }], replaceSubscriptionIds: [sub] })
    },
    60_000,
  )

  it('11b · la que empezó a comprar y no ha pagado no se reemplaza: la compra la rechaza como hoy, sin mandarla a «resolver la factura»', async () => {
    const venueId = await negocio()
    await compraSinPagar(venueId, null, enDias(-0.1))
    const compra = jest.spyOn(compraHibrida, 'createHybridQuote').mockRejectedValueOnce(new Error('alto: sólo la cotización'))
    await expect(cotizarPlan(venueId, ids.staff, { planId: 'BASICO_2', intervalo: 'MONTHLY' })).rejects.toThrow('alto: sólo la cotización')
    expect(compra.mock.calls[0][2]).toEqual({ lines: [{ publicationId: expect.any(String) }] })
  }, 60_000)
})

// Ensayo de la prueba final (H4): quien ya pagaba, estaba en prueba o tenía cortesía acababa en WhatsApp aunque la compra sí la dejaba.
describe('H4 · «Elegir» otro plan: la compra se abre cuando el SERVIDOR la aceptaría', () => {
  const vencida = async (v: string) => {
    const sub = await suscripcionDelBasico(v, enDias(-1))
    expect(await renovacionRechazada(sub)).toBe(true)
    return sub
  }
  /** `rechazo`: con qué 409 la rechaza la regla de la compra; null, la deja pasar. */
  it.each<[string, (v: string) => Promise<unknown>, boolean, string | null]>([
    ['en Gratis, sin nada', async () => undefined, true, null],
    ['en su prueba', v => local(v, 'PRUEBA', 'BASICO_2', -10, 20), true, null],
    [
      'en su prueba, con la tarjeta guardada',
      async v => {
        await local(v, 'PRUEBA', 'BASICO_2', -10, 20)
        await tarjetaDelBasico(v)
      },
      true,
      null,
    ],
    ['con una cortesía de las nuevas', v => local(v, 'CORTESIA', 'PREMIUM', -10, 20), true, null],
    ['paga su Básico, al día', v => suscripcionDelBasico(v, enDias(20)), true, null],
    ['ya quitó su tarjeta y le quedan días pagados', v => suscripcionDelBasico(v, enDias(20), enDias(20)), true, null],
    [
      'Stripe ya canceló su Básico pagado',
      async v => stripeLaCancelo(await suscripcionDelBasico(v, enDias(20))),
      false,
      'PLAN_PAGADO_VIGENTE',
    ],
    ['con un prepago', v => local(v, 'PREPAGO', 'BASICO_2', -10, 20), false, 'PREPAGO_VIGENTE'],
    // Lo que la regla deja pasar y aun así no se ofrece. La rechazada: la cotización pide pagar antes su factura (`hybridPurchase.planV2`).
    ['mientras se cobra su renovación', v => suscripcionDelBasico(v, enDias(-1)), false, null],
    [
      'se le devolvió su cobro y le toca otro',
      async v => renovacionDevuelta(await suscripcionDelBasico(v, enDias(-10)), enDias(20)),
      false,
      null,
    ],
    ['su renovación rechazada, con la factura abierta', vencida, false, null],
    ['su renovación rechazada, y Stripe ya la canceló', async v => mockCanceladas.add(await vencida(v)), true, null],
    [
      'su renovación rechazada, y ella quitó su tarjeta',
      async v => {
        await vencida(v)
        await quitarTarjeta(v, ids.staff)
      },
      true,
      null,
    ],
  ])(
    '%s',
    async (_, sembrar, puede, rechazo) => {
      const venueId = await negocio()
      await sembrar(venueId)
      expect((await getPlanState(venueId, { degradar: true, conBotones: true })).puedeElegirOtroPlan).toBe(puede)
      // Lo que la compra reemplazaría de verdad (le pregunta a Stripe si sigue viva), y su regla.
      const compra = jest.spyOn(compraHibrida, 'createHybridQuote').mockRejectedValueOnce(new Error('alto: sólo la cotización'))
      await expect(cotizarPlan(venueId, ids.staff, { planId: 'BASICO_2', intervalo: 'YEARLY' })).rejects.toThrow('alto: sólo la cotización')
      const { replaceSubscriptionIds } = compra.mock.calls[0][2] as { replaceSubscriptionIds?: string[] }
      const laRegla = exigirQueSeCobreHoy(prisma, venueId, '', new Date(), replaceSubscriptionIds)
      if (rechazo) await expect(laRegla).rejects.toMatchObject({ statusCode: 409, code: rechazo })
      else await expect(laRegla).resolves.toBeUndefined()
    },
    60_000,
  )

  // El panel le dice «Primero resuelve el cobro que no pasó…» con esos dos botones: los dos tienen que estar, y quitarla tiene que bastar.
  it('su renovación rechazada: no elige otro plan, y «Quitar tarjeta» lo resuelve en ese momento', async () => {
    const venueId = await negocio()
    await vencida(venueId)
    const plan = () => getPlanState(venueId, { degradar: true, conBotones: true })
    expect(await plan()).toMatchObject({
      puedeElegirOtroPlan: false,
      botones: ['PAGAR_AHORA', 'HABLAR', 'QUITAR_TARJETA'],
      obligacion: { estado: 'FALLO' },
    })
    expect(await quitarTarjeta(venueId, ids.staff)).toMatchObject({ quitada: true })
    const { puedeElegirOtroPlan, botones, obligacion } = await plan()
    expect(puedeElegirOtroPlan).toBe(true)
    expect(obligacion).toBeNull()
    expect(botones).not.toContain('PAGAR_AHORA')
  }, 60_000)

  it('ya quitó su tarjeta y le quedan días: con tres toques a una función cerrada también sale «Sube a…»', async () => {
    const venueId = await negocio()
    await suscripcionDelBasico(venueId, enDias(20), enDias(20))
    const cerrada = PREMIUM.features.find(f => !BASICO.features.includes(f) && f !== 'COMMISSIONS')!
    await prisma.toqueDeFuncionCerrada.createMany({
      data: [1, 2, 3].map(h => ({ venueId, featureCode: cerrada, createdAt: new Date(Date.now() - h * 3_600_000) })),
    })
    expect((await ver(venueId)).botones).toContain('SUBE_A')
  }, 60_000)
})

// Codex P5 r4 #1: la foto lee primero los contratos locales y luego las suscripciones, en consultas sueltas.
describe('B4 P5 · la foto de quien cambia de forma de pago entre dos consultas de su página', () => {
  /** Corre `cambio` una vez: ya se leyeron sus contratos locales y todavía no sus suscripciones. */
  function entreLasDosConsultas(venueId: string, cambio: () => Promise<unknown>) {
    let yaCambio = false
    enCadaCliente(db => {
      const deVerdad = db.hybridContract.findMany.bind(db.hybridContract)
      jest.spyOn(db.hybridContract, 'findMany').mockImplementation((async (q: { where: { venueId: { in: string[] } } }) => {
        if (!yaCambio && q.where.venueId.in.includes(venueId)) {
          yaCambio = true
          await cambio()
        }
        return deVerdad(q as never)
      }) as never)
    })
    return () => yaCambio
  }
  const foto = (venueId: string) => prisma.fotoDelPlan.findUniqueOrThrow({ where: { venueId } })

  it('🔴 de la tarjeta a un prepago: el plan de antes o el de ahora, nunca «sin plan»', async () => {
    const venueId = await negocio()
    const sub = await suscripcionDelBasico(venueId, enDias(20))
    const cambio = entreLasDosConsultas(venueId, async () => {
      await prisma.hybridContract.updateMany({ where: { venueId, stripeSubscriptionId: sub }, data: { endedAt: new Date() } })
      await local(venueId, 'PREPAGO', 'PREMIUM', 0, 30)
    })
    await conciliarTiers()
    expect(cambio()).toBe(true)
    const { planId, yaPago } = await foto(venueId)
    expect({ planId, yaPago }).toEqual({ planId: expect.stringMatching(/^(BASICO_2|PREMIUM)$/), yaPago: true })
  })

  it('de un prepago a la tarjeta: igual', async () => {
    const venueId = await negocio()
    const { id } = await local(venueId, 'PREPAGO', 'PREMIUM', -1, 20)
    const cambio = entreLasDosConsultas(venueId, async () => {
      await prisma.$transaction(tx => terminarContratoLocal(tx, id, new Date()))
      await suscripcionDelBasico(venueId, enDias(30))
    })
    await conciliarTiers()
    expect(cambio()).toBe(true)
    const { planId, yaPago } = await foto(venueId)
    expect({ planId, yaPago }).toEqual({ planId: expect.stringMatching(/^(BASICO_2|PREMIUM)$/), yaPago: true })
  })
})

// Codex P5 r4 #2: la foto tiraba `porCortar`, y a quien Stripe todavía le puede cobrar le llegaba «Pásate a Pro».
describe('B4 P5 · una renovación que no se cobró, con sus 3 días vencidos', () => {
  /** ¿Le tocan las campañas (SQL) y los anuncios (Prisma) de «Gratis»? */
  async function leTocaGratis(venueId: string) {
    await conciliarTiers()
    const ahora = new Date()
    const campanas = await prisma.$queryRaw<{ id: string }[]>`
      SELECT v."id" FROM "Venue" v WHERE v."id" = ${venueId} AND ${sinPlanNuevoSql(ahora)}`
    const anuncios = await prisma.venue.count({ where: { id: venueId, ...sinPlanNuevoWhere(ahora) } })
    return { campanas: campanas.length === 1, anuncios: anuncios === 1 }
  }

  it('🔴 mientras nadie la corta no es «Gratis»; ya cortada, sí', async () => {
    const venueId = await negocio()
    const sub = await suscripcionDelBasico(venueId, enDias(-4))
    expect(await estadoDelPlan(venueId, new Date())).toMatchObject({ obligacion: null, porCortar: sub, yaPago: false })
    expect(await leTocaGratis(venueId)).toEqual({ campanas: false, anuncios: false })

    await prisma.hybridContract.updateMany({ where: { venueId, stripeSubscriptionId: sub }, data: { endedAt: new Date() } })
    expect(await leTocaGratis(venueId)).toEqual({ campanas: true, anuncios: true })
  })
})
