/**
 * Planes libres B4 (P6) · La prueba conjunta, escenario c: el interruptor prendido y todavía con la oferta de hoy (la versión 1). Así queda
 * producción entre publicar el código y publicar la primera oferta nueva. Seis negocios que nacieron con el interruptor apagado: al prenderlo,
 * las cinco lecturas de su plan contestan lo mismo y sólo se agrega `modoDelPlan`. Con él prendido, lo de hoy se sigue vendiendo de principio
 * a fin y lo nuevo todavía no. Lo esperado está escrito a mano.
 */
import prisma from '@/utils/prismaClient'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { getVenueSeatStatus } from '@/services/dashboard/seatReconciliation.service'
import { createVenuePlanCheckoutSession } from '@/services/dashboard/venue.dashboard.service'
import { activatePlan } from '@/services/onboarding/planActivation.service'
import { cotizarPlan } from '@/services/planesLibres/compraDePlan.service'
import { createPlanSetupIntent } from '@/services/stripe.service'
import {
  abrir,
  avisar,
  comprarPublicacion,
  DIA,
  enElMomento,
  finDe,
  funcionesDe,
  limpiar,
  negocio,
  ponerEnCampana,
  publicarLaDeHoy,
  TARJETA,
  type Negocio,
} from './conjunta.fixture'
import { cargos, confirmarTarjeta, facturas, pagarEnSuPagina, suscripciones } from './conjunta.stripe'
import { bot, fecha, herramienta, tuPlan } from './pantallas.fixture'

let mockListos = false
jest.mock('stripe', () => jest.fn(() => jest.requireActual('./conjunta.stripe').stripe))
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_, p) => (p === 'then' ? undefined : async () => true) }),
}))
jest.mock(
  '@/services/resend.service',
  () => new Proxy({}, { get: (_, p) => (p === '__esModule' ? true : p === 'then' ? undefined : async () => true) }),
)

jest.setTimeout(120_000)

const LAS_DE_PRO = [...REPARTO_V1.PRO].sort()

beforeAll(async () => {
  await abrir()
  await publicarLaDeHoy()
})
afterAll(limpiar)

/** Lo de hoy: contrata un plan desde «Tu plan», lo paga en la página de Stripe y Stripe avisa. Devuelve su suscripción. */
async function comprarUnoDeHoy({ venueId, organizationId }: Negocio, plan: 'PRO' | 'PREMIUM'): Promise<string> {
  const sesion = await pagarEnSuPagina(await createVenuePlanCheckoutSession(organizationId, venueId, 'monthly', plan), TARJETA)
  await avisar('checkout.session.completed', sesion)
  return sesion.subscription
}

/** Lo de hoy: termina su alta guardando su tarjeta para la prueba de Pro. */
async function altaDeHoy() {
  const quien = await negocio(['OWNER'], { enElAlta: true })
  const tarjeta = `pm_${quien.venueId}4242`
  confirmarTarjeta(await createPlanSetupIntent(quien.venueId), tarjeta)
  const alta = await activatePlan({
    organizationId: quien.organizationId,
    staffId: quien.duena,
    tier: 'PRO',
    interval: 'monthly',
    payNow: false,
    paymentMethodId: tarjeta,
    offer: { kind: 'STANDARD', expectedFirstChargeCents: 0 },
  })
  const { planStripeSubscriptionId } = await prisma.onboardingProgress.findUniqueOrThrow({
    where: { organizationId: quien.organizationId },
  })
  return { ...quien, alta, suscripcion: planStripeSubscriptionId! }
}

/** Las cinco lecturas de su plan en un mismo instante, con el interruptor así. */
const leer = (venueId: string, listos: boolean, ahora: number) =>
  enElMomento(ahora, async () => {
    mockListos = listos
    return {
      tuPlan: await tuPlan(venueId),
      delMcp: await herramienta('get_venue_plan_status', venueId),
      bot: await bot(venueId),
      suscripciones: await herramienta('subscription_status', venueId),
      usuarios: await getVenueSeatStatus(venueId),
    }
  })

/** Prendido contesta lo mismo que apagado, más `modoDelPlan`. Devuelve lo de apagado. */
async function lasMismas(venueId: string) {
  const ahora = Date.now()
  const apagado = await leer(venueId, false, ahora)
  expect(await leer(venueId, true, ahora)).toEqual({
    ...apagado,
    tuPlan: { ...apagado.tuPlan, modoDelPlan: 'CLASICO' },
    delMcp: { ...apagado.delMcp, modoDelPlan: 'CLASICO' },
  })
  expect(apagado.tuPlan).not.toHaveProperty('modoDelPlan')
  expect(apagado.delMcp).not.toHaveProperty('modoDelPlan')
  return apagado
}

/** Su plan quedó entregado: la fila que le da acceso apunta a su suscripción, y puede usar las funciones de Pro y ninguna otra. */
async function tienePro(venueId: string, suscripcion: string) {
  expect(
    await prisma.venueFeature.findMany({
      where: { venueId },
      select: { active: true, stripeSubscriptionId: true, feature: { select: { code: true } } },
    }),
  ).toEqual([{ active: true, stripeSubscriptionId: suscripcion, feature: { code: 'PLAN_PRO' } }])
  expect(await funcionesDe(venueId)).toEqual(LAS_DE_PRO)
}

const cargosDe = (suscripcion: string) =>
  cargos.filter(c => facturas.get(c.factura).parent.subscription_details.subscription === suscripcion).map(c => c.centavos)

/** Una campaña de Pro de hoy, a $799. */
let campana: string
/** Los seis que ya estaban, con lo que el bot dice de cada uno y sus usuarios (`null` = sin límite). */
let losDeHoy: Array<{ quien: string; venueId: string; bot: string; usuarios: number | null; exento: boolean }>

it('los seis que ya estaban nacen con el interruptor apagado', async () => {
  const gratis = await negocio()
  const [pro, premium, contrato, fundador] = [await negocio(), await negocio(), await negocio(), await negocio()]
  const dePro = await comprarUnoDeHoy(pro, 'PRO')
  const dePremium = await comprarUnoDeHoy(premium, 'PREMIUM')
  const prueba = await altaDeHoy()
  campana = await ponerEnCampana('PRO', 799)
  const deCampana = await comprarPublicacion(contrato, campana)
  await prisma.venue.update({ where: { id: fundador.venueId }, data: { seatCapExempt: true } })

  const conPlan = (plan: string, frase: string, suscripcion: string) =>
    `Plan de Negocio de prueba: ${plan}. ${frase} el ${fecha(finDe(suscripcion))}.`
  losDeHoy = [
    { quien: 'Gratis', ...gratis, bot: 'Negocio de prueba: Tu negocio está en el plan Gratis.', usuarios: 2, exento: false },
    { quien: 'Pro por Stripe', ...pro, bot: conPlan('Pro', 'Se renueva', dePro), usuarios: null, exento: false },
    { quien: 'Premium por Stripe', ...premium, bot: conPlan('Premium', 'Se renueva', dePremium), usuarios: null, exento: false },
    { quien: 'prueba de Pro', ...prueba, bot: conPlan('Pro', 'Tu primer cobro será', prueba.suscripcion), usuarios: null, exento: false },
    { quien: 'contrato de campaña', ...contrato, bot: conPlan('Pro', 'Se renueva', deCampana), usuarios: null, exento: false },
    {
      quien: 'fundador',
      ...fundador,
      bot: 'Negocio de prueba: Tu negocio es fundador: tienes todas las funciones sin costo.',
      usuarios: null,
      exento: true,
    },
  ]
})

it('al prenderlo, las cinco lecturas de los seis contestan lo mismo', async () => {
  for (const { quien, venueId, bot: frase, usuarios, exento } of losDeHoy) {
    const leido = await lasMismas(venueId)
    // El control de la siembra: cada uno es quien dice ser, para no comparar dos lecturas igual de vacías.
    expect({ quien, bot: leido.bot, usuarios: leido.usuarios.cap, exento: leido.usuarios.exempt }).toEqual({
      quien,
      bot: frase,
      usuarios,
      exento,
    })
  }
})

it('prendido, una compra de hoy se completa: un cargo, su suscripción y su acceso', async () => {
  mockListos = true
  const quien = await negocio()
  const suscripcion = await comprarUnoDeHoy(quien, 'PRO')
  expect(suscripciones.get(suscripcion).status).toBe('active')
  expect(cargosDe(suscripcion)).toEqual([115884])
  await tienePro(quien.venueId, suscripcion)
  await lasMismas(quien.venueId)
})

it('prendido, una campaña de hoy se compra completa: un cargo, su contrato y su acceso', async () => {
  mockListos = true
  const quien = await negocio()
  const suscripcion = await comprarPublicacion(quien, campana)
  expect(cargosDe(suscripcion)).toEqual([79900])
  expect(
    await prisma.hybridContract.findMany({
      where: { venueId: quien.venueId },
      select: { stripeSubscriptionId: true, planTier: true, planId: true },
    }),
  ).toEqual([{ stripeSubscriptionId: suscripcion, planTier: 'PRO', planId: null }])
  expect(await funcionesDe(quien.venueId)).toEqual(LAS_DE_PRO)
  await lasMismas(quien.venueId)
})

it('prendido, un alta de hoy se completa: 30 días de Pro con su tarjeta, sin cargo, y su negocio abierto', async () => {
  mockListos = true
  const { venueId, alta, suscripcion } = await altaDeHoy()
  expect(alta).toMatchObject({ status: 'ACTIVE', alreadyActive: false, tier: 'PRO', interval: 'monthly', firstChargeCents: 0 })
  const { status, trial_start, trial_end } = suscripciones.get(suscripcion)
  expect([status, (trial_end - trial_start) * 1000]).toEqual(['trialing', 30 * DIA])
  expect(cargosDe(suscripcion)).toEqual([])
  expect((await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).status).toBe('ACTIVE')
  await tienePro(venueId, suscripcion)
  await lasMismas(venueId)
})

it('prendido, un plan nuevo todavía no se vende: 409, y no queda contrato, periodo ni obligación', async () => {
  mockListos = true
  const { venueId, duena } = await negocio()
  const habia = [suscripciones.size, facturas.size]
  await expect(cotizarPlan(venueId, duena, { planId: 'BASICO_2', intervalo: 'MONTHLY' })).rejects.toMatchObject({
    statusCode: 409,
    code: 'PLANES_LIBRES_APAGADO',
  })
  const where = { venueId }
  expect(
    await Promise.all([
      prisma.hybridPurchase.count({ where }),
      prisma.hybridContract.count({ where }),
      prisma.contratoLocal.count({ where }),
      prisma.hybridPaymentPeriod.count({ where }),
      prisma.cobroAlVencer.count({ where }),
    ]),
  ).toEqual([0, 0, 0, 0, 0])
  expect([suscripciones.size, facturas.size]).toEqual(habia)
})
