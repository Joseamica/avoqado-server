/**
 * hz:e5b93316:D6 · Pasar a Gratis y conservar funciones, con los planes nuevos prendidos: comprarlas mientras el plan vive (lo reemplaza)
 * o en los 3 días después de que terminó. Todo por el camino de verdad (cotizar, aceptar, abrir el cobro, pagar y el aviso de Stripe); sólo
 * Stripe es de mentira (`conjunta.stripe.ts`).
 */
import prisma from '@/utils/prismaClient'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { getPlanState } from '@/services/dashboard/planState.service'
import { createVenuePlanCheckoutSession } from '@/services/dashboard/venue.dashboard.service'
import { getHybridFeatureGrid } from '@/services/launchCampaigns/hybridFeatureGrid.service'
import { cancelHybridPurchase, reconcileHybridBatch } from '@/services/launchCampaigns/hybridLifecycle.service'
import { provisionHybridPurchase } from '@/services/launchCampaigns/hybridProvision.service'
import { createHybridQuote, getHybridPurchaseStatus, getHybridReplacementOptions } from '@/services/launchCampaigns/hybridPurchase.service'
import { mandarAviso, registrarAvisoDelDia, type TipoDeAviso } from '@/services/planesLibres/avisosDelPlan.service'
import { barrerNegocio } from '@/services/planesLibres/barrido.service'
import { cobrarApuntesVencidos } from '@/services/planesLibres/cobroAlVencer/cobrar.service'
import { quitarTarjeta } from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { crearContratoLocal, type TipoDeContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { entradaV2Valida } from '../../__helpers__/planOfferFixtures'
import {
  abrir,
  aceptar,
  avisar,
  comprar,
  comprarPublicacion,
  DIA,
  enElMomento,
  finDe,
  funcionesDe,
  limpiar,
  MINUTO,
  negocio,
  pagar,
  ponerEnLista,
  publicar,
  publicarLaDeHoy,
  type Negocio,
} from './conjunta.fixture'
import {
  cargos,
  cobrar,
  confirmarTarjeta,
  facturas,
  otroCiclo,
  pagarEnSuPagina,
  rechazadas,
  stripe,
  suscripciones,
} from './conjunta.stripe'

jest.mock('stripe', () => jest.fn(() => jest.requireActual('./conjunta.stripe').stripe))
jest.mock('@/services/billing/planesLibresListos', () => ({ PLANES_LIBRES_LISTOS: true }))
/** Resend caído: el correo se queda esperando su reintento. */
let mockSinCorreo = false
const mockCorreos: { venueName: string; subject: string; lineas: string[]; botones: { label: string; url: string }[] }[] = []
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy(
    {},
    {
      get: (_, p) =>
        p === 'then'
          ? undefined
          : async (_para: string, datos: (typeof mockCorreos)[number]) => {
              if (mockSinCorreo) return false
              if (p === 'sendAvisoDelPlanEmail') mockCorreos.push(datos)
              return true
            },
    },
  ),
}))
jest.setTimeout(120_000)

const HORA = 60 * MINUTO
/** El último mediodía de Ciudad de México: ahí «terminó hace una hora» siempre es hoy (después de medianoche sería ayer y no habría correo). */
const mediodia = () => Math.floor((Date.now() - 18 * HORA) / DIA) * DIA + 18 * HORA
const MENSUAL = { planId: 'BASICO_2', intervalo: 'MONTHLY' as const }
/** Una del Básico y una que no trae. */
const DEL_PLAN = 'RESERVATIONS'
let numero: number
let reservas: string
/** Compró Pro hace 25 días con la oferta de antes, en la página de Stripe. */
let proDeAntes: { quien: Negocio; sub: string }

beforeAll(async () => {
  await abrir()
  await publicarLaDeHoy()
  const quien = await negocio(['OWNER'])
  await enElMomento(Date.now() - 25 * DIA, async () => {
    const liga = await createVenuePlanCheckoutSession(quien.organizationId, quien.venueId, 'monthly', 'PRO')
    const sesion = await pagarEnSuPagina(liga, 'pm_card_visa')
    await avisar('checkout.session.completed', sesion)
    proDeAntes = { quien, sub: sesion.subscription }
  })
  // A la venta desde hace dos meses: varios casos compraron su plan el mes pasado.
  await enElMomento(Date.now() - 60 * DIA, async () => {
    ;({ numero } = await publicar(entradaV2Valida()))
    reservas = await ponerEnLista(DEL_PLAN, 350)
  })
})
afterAll(limpiar)

/** Un plan que no paga con tarjeta (prueba, cortesía o prepago) que termina en `endsAt`. */
const conPlanLocal = async (tipo: TipoDeContratoLocal, endsAt: Date) => {
  const quien = await negocio(['OWNER'])
  await prisma.$transaction(tx =>
    crearContratoLocal(tx, {
      venueId: quien.venueId,
      tipo,
      planId: 'BASICO_2',
      ofertaNumero: numero,
      featureCodes: ['LOYALTY_PROGRAM', DEL_PLAN],
      seatCap: 3,
      startsAt: new Date(endsAt.getTime() - 20 * DIA),
      endsAt,
    }),
  )
  return quien
}
/** La tarjeta que dejó guardada para cobrarle su plan cuando termine lo que ya pagó. */
const tarjetaGuardada = async (venueId: string, estado: string) => {
  const { hybridPublicationIds } = await prisma.planOfferVersion.findUniqueOrThrow({ where: { number: numero } })
  return prisma.cobroAlVencer.create({
    data: {
      venueId,
      estado,
      planId: 'BASICO_2',
      publicationId: (hybridPublicationIds as Record<string, string>).BASICO_2,
      intervalo: 'MONTHLY',
      importeCents: 57884,
      ofertaNumero: numero,
      stripePaymentMethodId: 'pm_x',
      tarjetaMarca: 'visa',
      tarjetaUltimos4: '4242',
      setupIntentId: `seti_${venueId}`,
      revisionDeTarjeta: 0,
    },
  })
}
const cotizar = ({ venueId, duena }: Negocio, publicationId = reservas, mas: object = {}) =>
  createHybridQuote(venueId, duena, { lines: [{ publicationId, selectedFeatureCodes: [] }], ...mas })
const enLaCuadricula = async (venueId: string, code = DEL_PLAN) =>
  (await getHybridFeatureGrid(venueId)).entries.find(e => e.featureCode === code)!.access
/** Lo que le escribiríamos hoy de su plan: lo que ya esperaba salir y lo que registra la pasada del día. */
const correosDeHoy = async (venueId: string) => {
  await registrarAvisoDelDia(venueId, new Date())
  mockCorreos.length = 0
  for (const a of await prisma.avisoDelPlan.findMany({ where: { venueId, estado: 'PENDIENTE' } }))
    await mandarAviso(venueId, a.tipo as TipoDeAviso, a.paraFecha)
  return mockCorreos.map(c => c.subject)
}
/** Los cobros rechazados de su plan que cerró la compra de sus funciones, como quedan en la Bitácora. */
const cobrosCerrados = (venueId: string) =>
  prisma.activityLog.findMany({
    where: { venueId, action: 'COBRO_AL_VENCER_REEMPLAZADO' },
    select: { staffId: true, entity: true, entityId: true, data: true },
  })
const yaLasTiene = async (venueId: string) => (await getHybridReplacementOptions(venueId)).standaloneFeatureCodes

describe('en los 3 días después de que terminó su plan', () => {
  it.each(['PRUEBA', 'CORTESIA', 'PREPAGO'] as const)('%s: compra la función y no se apaga ni un segundo', async tipo => {
    const vivo = await conPlanLocal(tipo, new Date(Date.now() + HORA))
    await expect(cotizar(vivo)).rejects.toMatchObject({ statusCode: 400 })
    expect(await enLaCuadricula(vivo.venueId)).toEqual({ source: 'PLAN', contractId: null, paidThrough: null, cancelAt: null })
    expect(await yaLasTiene(vivo.venueId)).toContain(DEL_PLAN)

    const quien = await conPlanLocal(tipo, new Date(Date.now() - HORA))
    expect(await enLaCuadricula(quien.venueId)).toMatchObject({ source: 'PLAN', soloPorLaGracia: true })
    expect(await yaLasTiene(quien.venueId)).not.toContain(DEL_PLAN)
    await comprarPublicacion(quien, reservas)
    expect(await funcionesDe(quien.venueId)).toEqual(['LOYALTY_PROGRAM', DEL_PLAN])
    // No tenía un cobro rechazado: no se anota ninguno.
    expect(await cobrosCerrados(quien.venueId)).toEqual([])
    // Desde ese momento viene de su compra; la otra, todavía de su plan.
    expect(await enLaCuadricula(quien.venueId)).toMatchObject({ source: 'CONTRACT' })
    expect(await enLaCuadricula(quien.venueId, 'LOYALTY_PROGRAM')).toMatchObject({ source: 'PLAN', soloPorLaGracia: true })
    // Pasados sus 3 días queda la que compró, y sólo esa.
    await enElMomento(Date.now() + 4 * DIA, async () => expect(await funcionesDe(quien.venueId)).toEqual([DEL_PLAN]))
  })

  it.each(['PRUEBA', 'CORTESIA', 'PREPAGO'] as const)('%s: el día que terminó sólo le escribimos a quien no ha elegido', tipo =>
    enElMomento(mediodia(), async () => {
      const [eligio, sinElegir] = [
        await conPlanLocal(tipo, new Date(Date.now() - HORA)),
        await conPlanLocal(tipo, new Date(Date.now() - HORA)),
      ]
      await comprarPublicacion(eligio, reservas)
      expect(await correosDeHoy(eligio.venueId)).toEqual([])
      expect(await correosDeHoy(sinElegir.venueId)).toHaveLength(1)
    }),
  )

  it('un plan pagado que ya no se renueva: igual', async () => {
    const quien = await negocio(['OWNER'])
    const sub = await enElMomento(Date.now() - 30 * DIA - HORA, () => comprar(quien, MENSUAL))
    await prisma.hybridContract.updateMany({ where: { venueId: quien.venueId }, data: { cancelAt: finDe(sub) } })
    await avisar('customer.subscription.deleted', await stripe.subscriptions.cancel(sub))
    expect(await enLaCuadricula(quien.venueId)).toMatchObject({ source: 'PLAN', soloPorLaGracia: true })
    expect(await yaLasTiene(quien.venueId)).not.toContain(DEL_PLAN)
    await comprarPublicacion(quien, reservas)
    expect(await enLaCuadricula(quien.venueId)).toMatchObject({ source: 'CONTRACT' })
    await enElMomento(Date.now() + 4 * DIA, async () => expect(await funcionesDe(quien.venueId)).toEqual([DEL_PLAN]))
  })

  it('con su renovación todavía por cobrarse, la función sigue siendo de su plan', async () => {
    const quien = await negocio(['OWNER'])
    const sub = await enElMomento(Date.now() - 30 * DIA - HORA, () => comprar(quien, MENSUAL))
    expect(suscripciones.get(sub).status).toBe('active')
    expect(await enLaCuadricula(quien.venueId)).not.toHaveProperty('soloPorLaGracia')
    await expect(cotizar(quien)).rejects.toMatchObject({ statusCode: 400 })
  })

  it.each([true, false])(
    'el banco rechazó la renovación: quita su tarjeta y elige sus funciones en los 3 días (¿llegó el aviso de Stripe? %s)',
    async llego => {
      const quien = await negocio(['OWNER'])
      const { venueId, duena } = quien
      const sub = await enElMomento(Date.now() - 30 * DIA - HORA, () => comprar(quien, MENSUAL))
      const renovacion = otroCiclo(sub)
      rechazadas.add('pm_rechazada')
      expect(() => cobrar(renovacion.id, 'pm_rechazada')).toThrow()
      suscripciones.get(sub).status = 'past_due'
      await avisar('invoice.payment_failed', facturas.get(renovacion.id))
      expect((await getPlanState(venueId, { conBotones: true })).pasarAGratis).toMatchObject({
        como: 'ESPERAR',
        motivo: 'QUITA_TU_TARJETA',
      })
      await expect(cotizar(quien)).rejects.toMatchObject({ statusCode: 400 })

      expect(await quitarTarjeta(venueId, duena)).toMatchObject({ quitada: true })
      expect(suscripciones.get(sub).status).toBe('canceled')
      if (llego) await avisar('customer.subscription.deleted', suscripciones.get(sub))
      expect((await getPlanState(venueId, { conBotones: true })).pasarAGratis).toMatchObject({
        como: 'ELEGIR',
        eligeHasta: expect.any(String),
      })
      expect(await yaLasTiene(venueId)).not.toContain(DEL_PLAN)
      await comprarPublicacion(quien, reservas)
      expect(await enLaCuadricula(venueId)).toMatchObject({ source: 'CONTRACT' })
      expect(await enLaCuadricula(venueId, 'LOYALTY_PROGRAM')).toMatchObject({ source: 'PLAN', soloPorLaGracia: true })
      expect(facturas.get(renovacion.id).status).toBe('void')
    },
  )

  it('le rechazaron el cobro de su plan y esa compra sigue abierta: la cancela y enseguida elige y paga sus funciones', () =>
    enElMomento(mediodia(), async () => {
      const quien = await conPlanLocal('PREPAGO', new Date(Date.now() - 5 * MINUTO))
      const { venueId, duena } = quien
      const { id: customer } = await stripe.customers.create({})
      const { client_secret } = await stripe.setupIntents.create({ customer })
      confirmarTarjeta(client_secret, 'pm_rechazada')
      rechazadas.add('pm_rechazada')
      await prisma.venue.update({ where: { id: venueId }, data: { stripeCustomerId: customer } })
      const guardada = await tarjetaGuardada(venueId, 'PENDIENTE')
      await prisma.cobroAlVencer.update({
        where: { id: guardada.id },
        data: { stripePaymentMethodId: 'pm_rechazada', guardadaPorId: duena },
      })
      // Resend caído en ese momento: el «No pudimos cobrar» se queda esperando su reintento, junto con el de que su plan vence hoy.
      mockSinCorreo = true
      await cobrarApuntesVencidos(new Date()).finally(() => (mockSinCorreo = false))
      const avisos = async () =>
        Object.fromEntries((await prisma.avisoDelPlan.findMany({ where: { venueId }, take: 10 })).map(a => [a.tipo, a.estado]))
      expect(await avisos()).toEqual({ COBRO_FALLIDO: 'PENDIENTE', VENCE_HOY: 'PENDIENTE' })
      const abierta = await prisma.hybridPurchase.findFirstOrThrow({ where: { venueId } })
      expect(abierta).toMatchObject({ status: 'PAYMENT_PENDING' })
      expect((await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: guardada.id } })).estado).toBe('FALLO')
      // Mientras sigue abierta es de su plan: no se le vende dos veces.
      await expect(cotizar(quien)).rejects.toMatchObject({ statusCode: expect.any(Number) })

      await cancelHybridPurchase(venueId, abierta.id, duena)
      expect(facturas.get(abierta.initialInvoiceId!).status).toBe('void')
      const sinElegir = await getPlanState(venueId, { conBotones: true })
      expect(sinElegir).toMatchObject({ pasarAGratis: { como: 'ELEGIR' }, cobroFallido: { el: expect.any(String) }, pasaAGratisEl: null })
      expect(sinElegir.botones).toContain('PAGAR_AHORA')
      await comprarPublicacion(quien, reservas)
      expect(await enLaCuadricula(venueId)).toMatchObject({ source: 'CONTRACT' })
      // Ya eligió: no se le pide el cobro del plan que dejó, ni aquí ni por correo. Ve lo mismo que a quien no le rechazaron nada.
      const eligio = await getPlanState(venueId, { conBotones: true })
      expect(eligio).toMatchObject({
        cobroFallido: null,
        mensajeDelCobro: null,
        obligacion: null,
        pasaAGratisEl: sinElegir.pasarAGratis!.eligeHasta,
      })
      expect(eligio.botones).not.toContain('PAGAR_AHORA')
      expect(await correosDeHoy(venueId)).toEqual([])
      expect(await avisos()).toEqual({ COBRO_FALLIDO: 'DESCARTADO', VENCE_HOY: 'DESCARTADO' })
      // La Bitácora dice qué compra cerró ese cobro.
      const { id: purchaseId } = await prisma.hybridPurchase.findFirstOrThrow({ where: { venueId, status: 'COMPLETED' } })
      expect(await cobrosCerrados(venueId)).toEqual([
        { staffId: duena, entity: 'CobroAlVencer', entityId: guardada.id, data: expect.objectContaining({ purchaseId }) },
      ])
      await enElMomento(Date.now() + 4 * DIA, async () => expect(await funcionesDe(venueId)).toEqual([DEL_PLAN]))
    }))

  it.each([
    ['PENDIENTE', false],
    ['COBRANDO', false],
    ['FALLO', true],
    ['REVISAR', true],
  ])('con el cobro de su plan guardado (%s): ¿la vende? %s', async (estado, seVende) => {
    const quien = await conPlanLocal('PRUEBA', new Date(Date.now() - HORA))
    await tarjetaGuardada(quien.venueId, estado)
    expect((await enLaCuadricula(quien.venueId)).soloPorLaGracia).toBe(seVende || undefined)
    expect((await yaLasTiene(quien.venueId)).includes(DEL_PLAN)).toBe(!seVende)
    if (!seVende) return void (await expect(cotizar(quien)).rejects.toMatchObject({ statusCode: 400 }))
    await comprarPublicacion(quien, reservas)
    expect(await getPlanState(quien.venueId, { conBotones: true })).toMatchObject({ obligacion: null, cobroFallido: null })
  })
})

describe('mientras su plan vive: la compra lo reemplaza', () => {
  /** Compró su plan mensual hace esos días. */
  const conPlanPagado = async (hace: number, equipo: Parameters<typeof negocio>[0] = ['OWNER']) => {
    const quien = await negocio(equipo)
    const sub = await enElMomento(Date.now() - hace * DIA, () => comprar(quien, MENSUAL))
    return { quien, sub }
  }
  /** Se queda con Reservaciones y suelta lo demás de su plan. */
  const cambiar = (quien: Negocio, sub: string, keepStaffVenueIds?: string[]) =>
    cotizar(quien, reservas, { replaceSubscriptionIds: [sub], dropFeatureCodes: ['LOYALTY_PROGRAM'], keepStaffVenueIds })
  const activos = async (venueId: string) =>
    (await prisma.staffVenue.findMany({ where: { venueId, active: true }, select: { id: true } })).map(s => s.id).sort()

  it('al confirmarse, su plan termina en ese momento y conserva sólo lo que eligió', async () => {
    const { quien, sub } = await conPlanPagado(10)
    const nueva = await pagar(quien, await cambiar(quien, sub))
    expect(suscripciones.get(sub).status).toBe('canceled')
    expect(suscripciones.get(nueva).status).toBe('active')
    expect(await funcionesDe(quien.venueId)).toEqual([DEL_PLAN])
    expect(await enLaCuadricula(quien.venueId)).toMatchObject({ source: 'CONTRACT' })
  })

  /** El renglón de la Bitácora y los avisos de haber pasado a Gratis con funciones. */
  const loQueQuedo = async (venueId: string) => ({
    bitacora: await prisma.activityLog.findMany({
      where: { venueId, action: 'PLAN_PASO_A_GRATIS_CON_FUNCIONES' },
      select: { staffId: true, data: true },
    }),
    avisos: await prisma.avisoDelPlan.findMany({
      where: { venueId, tipo: { in: ['GRATIS_CON_FUNCIONES', 'PASO_A_GRATIS'] } },
      select: { tipo: true, paraFecha: true, estado: true },
    }),
  })
  const mandar = async (venueId: string) => {
    mockCorreos.length = 0
    for (const { tipo, paraFecha } of (await loQueQuedo(venueId)).avisos) await mandarAviso(venueId, tipo as TipoDeAviso, paraFecha)
    return mockCorreos
  }

  it('queda en la Bitácora y le llega un correo, uno solo aunque Stripe repita su aviso', async () => {
    const { quien, sub } = await conPlanPagado(10)
    const { venueId } = quien
    const nueva = await pagar(quien, await cambiar(quien, sub))
    await avisar('invoice.payment_succeeded', facturas.get(suscripciones.get(nueva).latest_invoice))
    const { bitacora, avisos } = await loQueQuedo(venueId)
    expect(bitacora).toEqual([{ staffId: quien.duena, data: expect.objectContaining({ funciones: [expect.any(String)] }) }])
    expect(avisos).toEqual([{ tipo: 'GRATIS_CON_FUNCIONES', paraFecha: expect.any(Date), estado: 'PENDIENTE' }])
    const [correo, ...mas] = await mandar(venueId)
    expect(mas).toEqual([])
    expect(correo.subject).toBe('Tu negocio pasó a Gratis y conserva tus funciones')
    expect(correo.lineas.join(' ')).toContain((bitacora[0].data as { funciones: string[] }).funciones[0])
    expect(await mandar(venueId)).toEqual([])
    // Y al recorrer los vencimientos no sale además el «Tu negocio pasó a Gratis» de quien pierde su plan.
    await enElMomento(Date.now() + 25 * DIA, () => barrerNegocio(venueId, new Date()))
    expect((await loQueQuedo(venueId)).avisos.map(a => a.tipo)).toEqual(['GRATIS_CON_FUNCIONES'])
  })

  it('el correo dice cuánto le quedó a favor; si pagó hoy y no le quedó nada, no lo menciona', async () => {
    const correoTras = async (diasUsados: number) => {
      const { quien, sub } = await conPlanPagado(diasUsados)
      const cotizacion = await cambiar(quien, sub)
      await pagar(quien, cotizacion)
      return {
        queda: Number((cotizacion.quote as { creditBalanceAfter: string }).creditBalanceAfter),
        texto: (await mandar(quien.venueId))[0].lineas.join(' '),
      }
    }
    const conSaldo = await correoTras(10)
    expect(conSaldo.queda).toBeGreaterThan(0)
    expect(conSaldo.texto).toContain(
      `Te quedan ${formatoPesos(conSaldo.queda)} a favor: se usan solos en tus siguientes cobros; no se regresan a tu tarjeta.`,
    )
    const pagoHoy = await correoTras(20)
    expect(pagoHoy.queda).toBe(0)
    expect(pagoHoy.texto).not.toMatch(/a favor/)
  })

  it('con una cortesía encima no pasó a Gratis: ni renglón ni correo; y si cancela la función antes de mandarlo, no sale', async () => {
    const { quien, sub } = await conPlanPagado(10)
    await prisma.$transaction(tx =>
      crearContratoLocal(tx, {
        venueId: quien.venueId,
        tipo: 'CORTESIA',
        planId: 'BASICO_2',
        ofertaNumero: numero,
        featureCodes: ['LOYALTY_PROGRAM'],
        seatCap: 3,
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 5 * DIA),
      }),
    )
    await pagar(quien, await cotizar(quien, reservas, { replaceSubscriptionIds: [sub], dropFeatureCodes: [] }))
    expect(await funcionesDe(quien.venueId)).toEqual(['LOYALTY_PROGRAM', DEL_PLAN])
    expect(await loQueQuedo(quien.venueId)).toEqual({ bitacora: [], avisos: [] })

    const otro = await conPlanPagado(10)
    await pagar(otro.quien, await cambiar(otro.quien, otro.sub))
    await prisma.hybridContract.updateMany({ where: { venueId: otro.quien.venueId }, data: { endedAt: new Date() } })
    expect(await mandar(otro.quien.venueId)).toEqual([])
  })

  it('si su plan no se puede leer completo, no se afirma que pasó a Gratis; lo que compró se entrega igual', async () => {
    const { quien, sub } = await conPlanPagado(10)
    const cotizacion = await cambiar(quien, sub)
    // Una cortesía viva que nombra una versión de la oferta que no existe.
    await prisma.contratoLocal.create({
      data: {
        venueId: quien.venueId,
        tipo: 'CORTESIA',
        planId: 'BASICO_2',
        ofertaNumero: 2_000_000_000,
        featureCodes: [],
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 5 * DIA),
      },
    })
    // Ya entregada, el ajuste del equipo sí espera a poder leer el plan: Stripe lo repite.
    await expect(pagar(quien, cotizacion)).rejects.toMatchObject({ code: 'LECTURA_INCOMPLETA' })
    expect(await prisma.hybridPurchase.findUnique({ where: { id: cotizacion.id }, select: { status: true } })).toEqual({
      status: 'COMPLETED',
    })
    expect(await loQueQuedo(quien.venueId)).toEqual({ bitacora: [], avisos: [] })
  })

  it('cuando hoy no paga nada le dice a qué tarjeta van sus siguientes cobros; cuando paga, no', async () => {
    const { quien, sub } = await conPlanPagado(10)
    const sinPagar = await cambiar(quien, sub)
    expect(sinPagar).toMatchObject({ quote: { dueNow: '0.00' }, paymentCard: { last4: expect.any(String), brand: 'visa' } })
    // No es la tarjeta de hoy: ésa viaja dentro de la cotización.
    expect(sinPagar.quote).not.toHaveProperty('paymentMethodId')
    // La ventana relee su cotización al pintarla y al recargar: ahí también la dice. Ya aceptada, no.
    expect(await getHybridPurchaseStatus(quien.venueId, sinPagar.id)).toMatchObject({ paymentCard: sinPagar.paymentCard })
    await pagar(quien, sinPagar)
    expect(await getHybridPurchaseStatus(quien.venueId, sinPagar.id)).not.toHaveProperty('paymentCard')
    const otro = await conPlanPagado(20)
    const conPago = await cambiar(otro.quien, otro.sub)
    expect(conPago.paymentCard).toBeNull()
    expect(await getHybridPurchaseStatus(otro.quien.venueId, conPago.id)).not.toHaveProperty('paymentCard')
  })

  it('en sus últimas 24 horas con la baja puesta también; sin la baja, le dice la hora', async () => {
    const { quien, sub } = await conPlanPagado(29.5)
    await expect(cambiar(quien, sub)).rejects.toMatchObject({
      code: 'HYBRID_SOURCE_RENEWING',
      message: expect.stringMatching(/ a las? \d+:\d\d [ap]\.m\. /),
    })
    Object.assign(suscripciones.get(sub), { cancel_at: Math.floor(finDe(sub).getTime() / 1000) })
    await prisma.hybridContract.updateMany({ where: { venueId: quien.venueId }, data: { cancelAt: finDe(sub) } })
    await pagar(quien, await cambiar(quien, sub))
    expect(await funcionesDe(quien.venueId)).toEqual([DEL_PLAN])
  })

  it('con otra tarjeta guardada para cobrarle su plan al terminar: cambia, y ese cobro ya no se hace', async () => {
    const { quien, sub } = await conPlanPagado(10)
    const { venueId } = quien
    const fin = finDe(sub)
    Object.assign(suscripciones.get(sub), { cancel_at: Math.floor(fin.getTime() / 1000) })
    await prisma.hybridContract.updateMany({ where: { venueId }, data: { cancelAt: fin } })
    const guardada = await tarjetaGuardada(venueId, 'PENDIENTE')
    await pagar(quien, await cambiar(quien, sub))
    const antes = cargos.length
    for (const dias of [1, 21, 25])
      await enElMomento(Date.now() + dias * DIA, async () => {
        await cobrarApuntesVencidos(new Date())
        await barrerNegocio(venueId, new Date())
      })
    expect(cargos.length).toBe(antes)
    expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: guardada.id } })).toMatchObject({
      estado: 'VENCIDO',
      purchaseId: null,
    })
    expect((await loQueQuedo(venueId)).avisos.map(a => a.tipo)).toEqual(['GRATIS_CON_FUNCIONES'])
  })

  /**
   * Acepta el cambio, abre su pago, pasa lo que pasa y lo paga; desde ahí su entrega se niega cada vez. A las 24 h deja su caso de dinero, uno
   * solo, y pasados los 3 días termina sola, sin tocar el plan que tenía.
   */
  const pagadaSinEntregar = async (
    quien: Negocio,
    sub: string,
    cotizada: Awaited<ReturnType<typeof cotizar>>,
    pasa: { antes?: () => Promise<unknown>; despues?: (factura: any) => void },
  ) => {
    const { venueId } = quien
    await aceptar(quien, cotizada)
    await provisionHybridPurchase(venueId, cotizada.id)
    const compra = () => prisma.hybridPurchase.findUniqueOrThrow({ where: { id: cotizada.id } })
    const { stripeSubscriptionId: nueva, initialInvoiceId } = await compra()
    const factura = facturas.get(initialInvoiceId!)
    await pasa.antes?.()
    const cobrada = factura.status === 'open' ? cobrar(factura.id, 'pm_card_visa') : factura
    pasa.despues?.(factura)
    await avisar('invoice.paid', cobrada).catch(() => null)
    const vuelta = (dias: number) =>
      enElMomento(Date.now() + dias * DIA, async () => {
        await prisma.hybridPurchase.update({ where: { id: cotizada.id }, data: { nextAttemptAt: new Date(0) } })
        await reconcileHybridBatch()
        return (await compra()).status
      })
    const casos = () => prisma.moneyAnomaly.findMany({ where: { venueId }, select: { stripeEventId: true, category: true } })
    const suCaso = [{ stripeEventId: `factura-pagada-sin-entregar:${factura.id}`, category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR' }]

    await vuelta(0)
    expect(await casos()).toEqual([])
    expect(await vuelta(1.1)).not.toBe('CANCELLED')
    expect(await casos()).toEqual(suCaso)
    expect(await vuelta(5)).toBe('CANCELLED')
    expect(await casos()).toEqual(suCaso)
    expect(suscripciones.get(nueva!).status).toBe('canceled')
    // Su plan nunca se tocó.
    expect(suscripciones.get(sub).status).toBe('active')
    expect(await prisma.hybridPaymentPeriod.count({ where: { stripeInvoiceId: factura.id } })).toBe(0)
  }
  /** Un renglón que no cuadra con lo aceptado. */
  const noCuadra = (factura: any) => void (factura.lines.data[0].amount += 1)

  it('pagada y sin poderse entregar: deja su caso de dinero, termina sola y ella puede volver a comprar', async () => {
    const { quien, sub } = await conPlanPagado(20)
    await pagadaSinEntregar(quien, sub, await cambiar(quien, sub), { despues: noCuadra })
    expect(await cambiar(quien, sub)).toMatchObject({ status: 'QUOTED' })
  })

  it('un Pro de antes: lo mismo; y si nada estorba, se cambia', async () => {
    const { quien, sub } = proDeAntes
    const tenia = await funcionesDe(quien.venueId)
    // Lo que deja, como lo arma la ventana: lo que el SERVIDOR dice que trae su plan, menos lo que ya es suyo y lo que eligió.
    const { items, standaloneFeatureCodes } = await getHybridReplacementOptions(quien.venueId)
    expect(items).toEqual([expect.objectContaining({ subscriptionId: sub, replaceable: true })])
    const deja = items[0].featureCodes.filter(code => ![DEL_PLAN, ...standaloneFeatureCodes].includes(code))
    expect(deja).toContain('LOYALTY_PROGRAM')
    const cambia = () => cotizar(quien, reservas, { replaceSubscriptionIds: [sub], dropFeatureCodes: deja })
    await pagadaSinEntregar(quien, sub, await cambia(), { despues: noCuadra })
    expect(await funcionesDe(quien.venueId)).toEqual(tenia)
    await pagar(quien, await cambia())
    expect(suscripciones.get(sub).status).toBe('canceled')
    expect(await funcionesDe(quien.venueId)).toEqual([DEL_PLAN])
  })

  it('reactiva su plan después de aceptar y antes de pagar: no se lo quita ni le entrega las dos cosas; queda su caso y sale sola', async () => {
    const { quien, sub } = await conPlanPagado(29.5)
    const { venueId } = quien
    const seVa = (cuando: Date | null) => async () => {
      Object.assign(suscripciones.get(sub), { cancel_at: cuando && Math.floor(cuando.getTime() / 1000) })
      await prisma.hybridContract.updateMany({ where: { venueId, stripeSubscriptionId: sub }, data: { cancelAt: cuando } })
    }
    await seVa(finDe(sub))()
    await pagadaSinEntregar(quien, sub, await cambiar(quien, sub), { antes: seVa(null) })
    expect(await funcionesDe(venueId)).toEqual(['LOYALTY_PROGRAM', DEL_PLAN])
  })

  it('abandona el pago: su plan y su equipo siguen igual, aunque ya había elegido quién se quedaba; si paga, se aplica', async () => {
    const { quien, sub } = await conPlanPagado(20, ['OWNER', 'WAITER', 'WAITER'])
    const { venueId } = quien
    const todos = await activos(venueId)
    expect(todos).toHaveLength(3)
    const duena = (await prisma.staffVenue.findFirstOrThrow({ where: { venueId, role: 'OWNER' } })).id
    const seQuedan = [duena, todos.find(id => id !== duena)!].sort()

    const abandonada = await cambiar(quien, sub, seQuedan)
    await aceptar(quien, abandonada)
    await provisionHybridPurchase(venueId, abandonada.id)
    const compra = () => prisma.hybridPurchase.findUniqueOrThrow({ where: { id: abandonada.id } })
    const { stripeSubscriptionId: nueva, initialInvoiceId } = await compra()
    // Stripe la vence a las 23 h y anula su factura.
    Object.assign(suscripciones.get(nueva!), { status: 'incomplete_expired' })
    Object.assign(facturas.get(initialInvoiceId!), { status: 'void' })
    await enElMomento(Date.now() + DIA, () => avisar('customer.subscription.updated', suscripciones.get(nueva!)))
    expect((await compra()).status).toMatch(/EXPIRED|CANCELLED/)
    expect(await activos(venueId)).toEqual(todos)
    expect(await funcionesDe(venueId)).toEqual(['LOYALTY_PROGRAM', DEL_PLAN])

    await pagar(quien, await cambiar(quien, sub, seQuedan))
    expect(await activos(venueId)).toEqual(seQuedan)
  })
})
