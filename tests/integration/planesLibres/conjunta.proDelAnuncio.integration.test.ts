/**
 * Planes libres B4 (P6), la prueba conjunta d): el Pro del anuncio, un plan OCULTO que sólo se abre con su liga, con 30 días sin tarjeta. Del
 * primer día al primer cobro: qué dice cada pantalla, el correo de los 7 días, el cargo único, el aviso repetido de Stripe, la tarjeta
 * rechazada que «Pagar ahora» recupera con la misma factura y quien nunca guardó tarjeta. Lo esperado se escribió antes de correr.
 *
 * La línea de tiempo termina en el presente: cada prueba empezó hace 30 días (33 la de control), para que el cobro ocurra ahora.
 *
 * Al final, aparte, la receta de prender con un plan regalado de los de hoy: va aquí porque este archivo ya guarda los correos.
 */
import { PlanRenewalReminderJob } from '@/jobs/plan-renewal-reminder.job'
import { SubscriptionCancellationJob } from '@/jobs/subscription-cancellation.job'
import { venueEndOfDay } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import type { EntradaDelPlanV2 } from '@/services/billing/problemasDeLaOfertaV2'
import emailService from '@/services/email.service'
import { fechaCorta, mandarAvisosDelDia } from '@/services/planesLibres/avisosDelPlan.service'
import { barrerNegocio } from '@/services/planesLibres/barrido.service'
import { cobrarApuntesVencidos } from '@/services/planesLibres/cobroAlVencer/cobrar.service'
import { pagarAhora } from '@/services/planesLibres/cobroAlVencer/pagarAhora.service'
import { aplicarTarjeta, prepararTarjeta } from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { cotizarPlan } from '@/services/planesLibres/compraDePlan.service'
import { darCortesia } from '@/services/planesLibres/cortesia.service'
import { empezarPruebaLocal } from '@/services/planesLibres/pruebaLocal.service'
import { entradaV2Valida } from '../../__helpers__/planOfferFixtures'
import {
  abrir,
  avisar,
  DIA,
  enElMomento,
  finDe,
  funcionesDe,
  limpiar,
  MINUTO,
  negocio,
  publicar,
  unico,
  type Negocio,
} from './conjunta.fixture'
import { cargos, cobrar, confirmarTarjeta, facturas, rechazadas, suscripciones } from './conjunta.stripe'
import { bot, fecha, herramienta, renglon, tuPlan } from './pantallas.fixture'

jest.mock('stripe', () => jest.fn(() => jest.requireActual('./conjunta.stripe').stripe))
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  PLANES_LIBRES_LISTOS: true,
}))
// La bienvenida del alta sale por aquí: no es lo que se prueba.
jest.mock(
  '@/services/resend.service',
  () => new Proxy({}, { get: (_, p) => (p === '__esModule' ? true : p === 'then' ? undefined : async () => true) }),
)

jest.setTimeout(120_000)

const ZONA = 'America/Mexico_City'
const ANUNCIO = 'PRO_ANUNCIO'
const LAS_DE_PRO = [...REPARTO_V1.PRO].sort()
/** Las pruebas que se cobran hoy terminaron hace 2 minutos. */
const FIN = Date.now() - 2 * MINUTO
const EMPIEZA = FIN - 30 * DIA

const dia = (momento: number) => fechaCorta(new Date(momento), ZONA)
const iso = (momento: number) => new Date(momento).toISOString()

let vigente: PlanOfferDefinitionV2
let liga: string
const correo = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)

/** Los correos que le llegaron desde la última vez: asunto y texto, sin la liga ni el pie. */
async function correosDe({ duena }: Negocio) {
  const { email } = await prisma.staff.findUniqueOrThrow({ where: { id: duena }, select: { email: true } })
  const suyos = correo.mock.calls.map(([c]) => c).filter(c => c.to === email)
  correo.mockClear()
  return suyos.map(c => [
    c.subject,
    String(c.text)
      .split('\n---')[0]
      .replace(/ https?:\S+/g, '')
      .trim(),
  ])
}

const empezar = ({ organizationId, duena }: Negocio, momento: number, i: { planId: string; ligaToken?: string }) =>
  enElMomento(momento, () => empezarPruebaLocal(organizationId, duena, { ...i, clientKey: unico('prueba') }))

/** Guarda su tarjeta desde «Tu plan» al día siguiente de empezar. */
const guardarTarjeta = ({ venueId, duena }: Negocio, tarjeta: string) =>
  enElMomento(EMPIEZA + DIA, async () => {
    const { clientSecret } = await prepararTarjeta(venueId, duena, { planId: ANUNCIO, intervalo: 'MONTHLY' })
    expect(await aplicarTarjeta(confirmarTarjeta(clientSecret, tarjeta), venueId)).toMatchObject({ aplicada: true })
  })

/**
 * Lo que dice cada pantalla de ella en ese momento. Ninguna puede decir «Pro» a secas: su plan es «Pro Especial» (`cotizacion` son los otros
 * planes que se venden, con su nombre).
 */
const mirar = ({ venueId }: Negocio, momento = Date.now()) =>
  enElMomento(momento, async () => {
    const plan = await tuPlan(venueId)
    const dichas = { ...(await renglon(venueId, vigente)), bot: await bot(venueId), funciones: await funcionesDe(venueId) }
    const todas = [
      { ...plan, cotizacion: undefined },
      dichas,
      await herramienta('get_venue_plan_status', venueId),
      await herramienta('subscription_status', venueId),
    ]
    expect(JSON.stringify(todas)).not.toMatch(/\bPro\b(?! Especial)/)
    return { ...dichas, tuPlan: plan.planName, mensaje: plan.mensajeDelCobro ?? null }
  })

/** Lo que Stripe tiene de ella. */
async function enStripe({ venueId }: Negocio) {
  const { stripeCustomerId } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { stripeCustomerId: true } })
  const suyas = (mapa: Map<string, any>): string[] => [...mapa.values()].filter(x => x.customer === stripeCustomerId).map(x => x.id)
  const facturasSuyas = suyas(facturas)
  return {
    suscripciones: suyas(suscripciones),
    facturas: facturasSuyas,
    cargos: cargos.filter(c => facturasSuyas.includes(c.factura)).map(c => c.centavos),
  }
}

/** Las lecturas de quien usa el plan del anuncio; cada paso cambia lo suyo. */
const usando = (origen: 'PRUEBA' | 'SUSCRIPCION') => ({
  usa: { planId: ANUNCIO, planName: 'Pro Especial', origen },
  tuPlan: 'Pro Especial',
  funciones: LAS_DE_PRO,
  mensaje: null,
})
const cobro = (tipo: 'APUNTE' | 'SUSCRIPCION', estado: 'AL_DIA' | 'FALLO', el: string) => ({
  tipo,
  planId: ANUNCIO,
  planName: 'Pro Especial',
  importe: 694.84,
  estado,
  el,
})
/** Sigue teniendo su plan, se esté cobrando o en sus 3 días. */
const conserva = { tuPlan: 'Pro Especial', funciones: LAS_DE_PRO }
const EN_PRUEBA = {
  ...usando('PRUEBA'),
  cobro: null,
  fin: iso(FIN),
  ingreso: 0,
  clientes: ['PRO', 'PRUEBA_SIN_TARJETA', null],
  versiones: 'PRUEBA',
  bot: `Plan de Negocio de prueba: Pro Especial. Tu prueba termina el ${fecha(new Date(FIN))}.`,
}
const CON_TARJETA = {
  ...EN_PRUEBA,
  cobro: cobro('APUNTE', 'AL_DIA', iso(FIN)),
  clientes: ['PRO', 'PRUEBA_CON_TARJETA', null],
  mensaje: `Tu tarjeta ••4242 se cobrará al terminar tu plan, el ${dia(FIN)}`,
  bot: `${EN_PRUEBA.bot} Tu tarjeta paga tu plan Pro Especial el ${fecha(new Date(FIN))}.`,
}
const pagando = (el: Date) => ({
  ...usando('SUSCRIPCION'),
  cobro: cobro('SUSCRIPCION', 'AL_DIA', el.toISOString()),
  fin: el.toISOString(),
  ingreso: 694.84,
  clientes: ['PRO', 'PAGADO', 'PRO'],
  versiones: `PAGA_PLAN:${ANUNCIO}`,
  bot: `Plan de Negocio de prueba: Pro Especial. Se renueva el ${fecha(el)}.`,
})

const PRIMER_AVISO = unico('evt')
let paga: Negocio, rechazada: Negocio

beforeAll(async () => {
  await abrir()
  const entrada = entradaV2Valida()
  const planes = entrada.planes.flatMap((p): EntradaDelPlanV2[] => {
    if (p.id === 'PREMIUM') return [{ ...p, rango: 4 }]
    if (p.id !== 'PRO') return [p]
    const precio = { monthlyNetCents: 59900, annualNetCents: 599000 }
    return [
      p,
      { ...p, ...precio, id: ANUNCIO, displayName: 'Pro Especial', rango: 3, estado: 'OCULTO', requiresCard: false, trialDays: 30 },
    ]
  })
  vigente = (await enElMomento(EMPIEZA - 4 * DIA, () => publicar({ ...entrada, planes }))).oferta
  liga = vigente.planes.find(p => p.id === ANUNCIO)!.ligaToken!
})
afterAll(limpiar)

it('sin su liga, la prueba y la compra contestan lo mismo que con un plan que no existe, y no queda nada', async () => {
  paga = await negocio(undefined, { enElAlta: true })
  const curiosa = await negocio()
  const noHay = { statusCode: 409, code: 'PLAN_FUERA_DE_VENTA', message: 'Este plan no está disponible por ahora. Escríbenos' }
  for (const i of [{ planId: ANUNCIO }, { planId: ANUNCIO, ligaToken: `${liga}x` }, { planId: 'NO_EXISTE' }]) {
    await expect(empezar(paga, EMPIEZA, i)).rejects.toMatchObject(noHay)
    await expect(cotizarPlan(curiosa.venueId, curiosa.duena, { ...i, intervalo: 'MONTHLY' })).rejects.toMatchObject(noHay)
  }
  const where = { venueId: { in: [paga.venueId, curiosa.venueId] } }
  expect([await prisma.contratoLocal.count({ where }), await prisma.hybridPurchase.count({ where })]).toEqual([0, 0])
  // El control: con su liga, sí se cotiza.
  await cotizarPlan(curiosa.venueId, curiosa.duena, { planId: ANUNCIO, intervalo: 'MONTHLY', ligaToken: liga })
})

it('con su liga empieza su prueba: «Pro Especial», 30 días, sin tarjeta', async () => {
  const { contrato } = await empezar(paga, EMPIEZA, { planId: ANUNCIO, ligaToken: liga })
  expect([contrato.startsAt.getTime(), contrato.endsAt.getTime()]).toEqual([EMPIEZA, FIN])
  expect(await mirar(paga, EMPIEZA + MINUTO)).toEqual(EN_PRUEBA)
  expect(await enStripe(paga)).toEqual({ suscripciones: [], facturas: [], cargos: [] })
})

it('guarda su tarjeta: se le cobrarán $694.84 el día 30, y todavía no es ingreso', async () => {
  await guardarTarjeta(paga, 'pm_paga4242')
  expect(await mirar(paga, EMPIEZA + DIA + MINUTO)).toEqual(CON_TARJETA)
  expect(await enStripe(paga)).toEqual({ suscripciones: [], facturas: [], cargos: [] })
})

it('faltan 7 días: le llega un solo correo', async () => {
  correo.mockClear()
  const faltan7 = FIN - 7 * DIA
  await enElMomento(faltan7, () => mandarAvisosDelDia(new Date()))
  await enElMomento(faltan7 + 5 * MINUTO, () => mandarAvisosDelDia(new Date()))
  expect(await correosDe(paga)).toEqual([
    [`Tu tarjeta se cobrará el ${dia(FIN)}`, `Tu tarjeta se cobrará al terminar tu plan, el ${dia(FIN)}\n\nVer mi plan:`],
  ])
  expect(await mirar(paga, faltan7 + 6 * MINUTO)).toEqual(CON_TARJETA)
})

it('día 30: un cargo de $694.84, una suscripción y su plan sin hueco', async () => {
  const antes = await mirar(paga, FIN - MINUTO)
  const sinCobrar = await mirar(paga, FIN + MINUTO)
  await cobrarApuntesVencidos(new Date())
  const suyo = await enStripe(paga)
  const sinEntregar = await mirar(paga)
  await avisar('invoice.paid', facturas.get(suyo.facturas[0]), PRIMER_AVISO)
  const despues = await mirar(paga)

  expect(suyo).toEqual({ suscripciones: [expect.any(String)], facturas: [expect.any(String)], cargos: [69484] })
  expect(antes).toEqual(CON_TARJETA)
  // Ni mientras no pasa el cobro, ni entre el cargo y el aviso de Stripe (que es quien entrega el periodo nuevo) se queda sin su plan.
  expect(sinCobrar).toMatchObject(conserva)
  expect(sinEntregar).toMatchObject(conserva)
  expect(despues).toEqual(pagando(finDe(suyo.suscripciones[0])))
})

it('el aviso de Stripe llega otra vez, el mismo y con otro id: nada cambia, y ningún correo', async () => {
  const todo = async () => {
    const where = { venueId: paga.venueId }
    const guardado = [await prisma.hybridContract.count({ where }), await prisma.hybridPaymentPeriod.count({ where })]
    return { ...(await mirar(paga)), stripe: await enStripe(paga), guardado }
  }
  const antes = await todo()
  expect(antes.guardado).toEqual([1, 1])
  for (const id of [PRIMER_AVISO, unico('evt')]) await avisar('invoice.paid', facturas.get(antes.stripe.facturas[0]), id)
  await mandarAvisosDelDia(new Date())
  expect(await todo()).toEqual(antes)
  expect(await correosDe(paga)).toEqual([])
})

it('si ese primer cobro se rechaza: sigue 3 días con su plan, y se lo dicen «Tu plan», el bot y un correo', async () => {
  rechazada = await negocio(undefined, { enElAlta: true })
  await empezar(rechazada, EMPIEZA, { planId: ANUNCIO, ligaToken: liga })
  await guardarTarjeta(rechazada, 'pm_rechazada4242')
  rechazadas.add('pm_rechazada4242')
  correo.mockClear()

  await cobrarApuntesVencidos(new Date())
  const suyo = await enStripe(rechazada)
  await avisar('invoice.payment_failed', facturas.get(suyo.facturas[0]))
  await mandarAvisosDelDia(new Date())

  expect(suyo).toEqual({ suscripciones: [expect.any(String)], facturas: [expect.any(String)], cargos: [] })
  const frase = (escrito: (momento: number) => string) =>
    `No pudimos cobrar tu tarjeta el ${escrito(FIN)}. Tienes hasta el ${escrito(FIN + 3 * DIA)}`
  expect(await mirar(rechazada)).toEqual({
    ...EN_PRUEBA,
    cobro: cobro('APUNTE', 'FALLO', iso(FIN)),
    clientes: ['PRO', 'POR_RENOVAR', null],
    versiones: 'COBRO_RECHAZADO',
    mensaje: frase(dia),
    bot: `Plan de Negocio de prueba: Pro Especial. ${frase(m => fecha(new Date(m)))}.`,
  })
  expect((await tuPlan(rechazada.venueId)).botones?.[0]).toBe('PAGAR_AHORA')
  expect(await correosDe(rechazada)).toEqual([['No pudimos cobrar tu tarjeta', `${frase(dia)}\n\nVer mi plan:`]])
})

it('… y «Pagar ahora» la recupera con la misma factura: un solo cargo, una sola suscripción', async () => {
  const suyo = await enStripe(rechazada)
  const factura = facturas.get(suyo.facturas[0])
  expect(await pagarAhora(rechazada.venueId, rechazada.duena, unico('pagar'))).toEqual({ tipo: 'FACTURA', url: factura.hosted_invoice_url })
  cobrar(factura.id, 'pm_otra1881')
  await avisar('invoice.paid', factura)

  expect(await enStripe(rechazada)).toEqual({ ...suyo, cargos: [69484] })
  expect(await mirar(rechazada)).toEqual(pagando(finDe(suyo.suscripciones[0])))
  await mandarAvisosDelDia(new Date())
  expect(await correosDe(rechazada)).toEqual([])
})

it('el control, que nunca guardó tarjeta: a los 3 días queda en Gratis, sin ningún cargo', async () => {
  const control = await negocio(undefined, { enElAlta: true })
  await empezar(control, EMPIEZA - 3 * DIA, { planId: ANUNCIO, ligaToken: liga })
  expect(await mirar(control, FIN - DIA)).toMatchObject(conserva)
  await cobrarApuntesVencidos(new Date())
  expect(await barrerNegocio(control.venueId, new Date())).toBe('A_GRATIS')
  expect(await mirar(control)).toEqual({
    usa: null,
    cobro: null,
    fin: null,
    ingreso: 0,
    clientes: ['FREE', 'GRATIS', null],
    versiones: 'RESTO',
    tuPlan: 'Gratis',
    mensaje: null,
    funciones: [],
    bot: 'Negocio de prueba: Tu negocio está en el plan Gratis.',
  })
  expect(await enStripe(control)).toEqual({ suscripciones: [], facturas: [], cargos: [] })
})

// La receta del día de prender para quien trae un plan regalado de los de hoy (B4 P6): no se le toca, y encima se le da una cortesía del
// mismo plan hasta el final del día en que termina. Aquí, el regalo terminó ayer a media tarde.
it('la receta de prender, con un Premium regalado de hoy: puede guardar su tarjeta, sólo recibe los correos nuevos y el regalo termina solo', async () => {
  const regalada = await negocio()
  const { venueId, duena } = regalada
  const hasta = venueEndOfDay(ZONA, new Date(Date.now() - DIA))
  const fin = hasta.getTime()
  const premium = await prisma.feature.upsert({
    where: { code: 'PLAN_PREMIUM' },
    update: {},
    create: { code: 'PLAN_PREMIUM', name: 'Plan Premium', category: 'OPERATIONS', monthlyPrice: 1699 },
  })
  const deHoy = await prisma.venueFeature.create({
    data: {
      venueId,
      featureId: premium.id,
      monthlyPrice: 1699,
      startDate: new Date(fin - 30 * DIA),
      endDate: new Date(fin - 8 * 60 * MINUTO),
    },
  })
  const suRegalo = () => prisma.venueFeature.findUniqueOrThrow({ where: { id: deHoy.id } })

  const plan = await enElMomento(fin - 10 * DIA, async () => {
    await darCortesia(venueId, duena, { planId: 'PREMIUM', hasta })
    return tuPlan(venueId)
  })
  expect(plan.botones).toContain('GUARDAR_TARJETA')
  expect(plan.planDeLaTarjeta).toEqual({ planId: 'PREMIUM', planName: 'Premium' })

  // Los dos trabajos, cada día a mediodía: el aviso de hoy («Tu prueba gratis… termina») y los nuevos.
  const avisoDeHoy = new PlanRenewalReminderJob() as unknown as { avisarPruebasSinTarjeta(): Promise<void> }
  const recibe: Array<[faltan: number, asunto: string]> = []
  for (let faltan = 9; faltan >= 0; faltan--) {
    await enElMomento(fin - faltan * DIA - 12 * 60 * MINUTO, async () => {
      await avisoDeHoy.avisarPruebasSinTarjeta()
      await mandarAvisosDelDia(new Date())
    })
    for (const [asunto] of await correosDe(regalada)) recibe.push([faltan, asunto])
  }
  expect(recibe).toEqual([
    [7, `Tu plan vence el ${dia(fin)}`],
    [1, `Tu plan vence el ${dia(fin)}`],
    [0, 'Tu plan vence hoy'],
  ])
  expect(await suRegalo()).toEqual(deHoy)

  // La revisión de cada noche lo apaga, sin «Tu prueba terminó»: ella sigue en Premium, en los 3 días que tiene para pagarlo.
  await (new SubscriptionCancellationJob() as unknown as { expireDbOnlyTrials(): Promise<void> }).expireDbOnlyTrials()
  expect((await suRegalo()).active).toBe(false)
  expect(await correosDe(regalada)).toEqual([])
  expect((await tuPlan(venueId)).planName).toBe('Premium')
})
