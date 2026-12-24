/**
 * hz:e5b93316:D6 · Pasar a Gratis y conservar funciones, con los planes nuevos prendidos: comprarlas mientras el plan vive (lo reemplaza)
 * o en los 3 días después de que terminó. Todo por el camino de verdad (cotizar, aceptar, abrir el cobro, pagar y el aviso de Stripe); sólo
 * Stripe es de mentira (`conjunta.stripe.ts`).
 */
import prisma from '@/utils/prismaClient'
import { getHybridFeatureGrid } from '@/services/launchCampaigns/hybridFeatureGrid.service'
import { createHybridQuote, getHybridReplacementOptions } from '@/services/launchCampaigns/hybridPurchase.service'
import { crearContratoLocal, type TipoDeContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { entradaV2Valida } from '../../__helpers__/planOfferFixtures'
import {
  abrir,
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
  ponerEnLista,
  publicar,
  type Negocio,
} from './conjunta.fixture'
import { stripe, suscripciones } from './conjunta.stripe'

jest.mock('stripe', () => jest.fn(() => jest.requireActual('./conjunta.stripe').stripe))
jest.mock('@/services/billing/planesLibresListos', () => ({ PLANES_LIBRES_LISTOS: true }))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_, p) => (p === 'then' ? undefined : async () => true) }),
}))
jest.setTimeout(120_000)

const HORA = 60 * MINUTO
const MENSUAL = { planId: 'BASICO_2', intervalo: 'MONTHLY' as const }
/** Una del Básico y una que no trae. */
const DEL_PLAN = 'RESERVATIONS'
let numero: number
let reservas: string

beforeAll(async () => {
  await abrir()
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
const cotizar = ({ venueId, duena }: Negocio, publicationId = reservas, mas: object = {}) =>
  createHybridQuote(venueId, duena, { lines: [{ publicationId, selectedFeatureCodes: [] }], ...mas })
const enLaCuadricula = async (venueId: string, code = DEL_PLAN) =>
  (await getHybridFeatureGrid(venueId)).entries.find(e => e.featureCode === code)!.access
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
    // Desde ese momento viene de su compra; la otra, todavía de su plan.
    expect(await enLaCuadricula(quien.venueId)).toMatchObject({ source: 'CONTRACT' })
    expect(await enLaCuadricula(quien.venueId, 'LOYALTY_PROGRAM')).toMatchObject({ source: 'PLAN', soloPorLaGracia: true })
    // Pasados sus 3 días queda la que compró, y sólo esa.
    await enElMomento(Date.now() + 4 * DIA, async () => expect(await funcionesDe(quien.venueId)).toEqual([DEL_PLAN]))
  })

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

  it.each([
    ['PENDIENTE', false],
    ['COBRANDO', false],
    ['FALLO', true],
  ])('con el cobro de su plan guardado (%s): ¿la vende? %s', async (estado, seVende) => {
    const quien = await conPlanLocal('PRUEBA', new Date(Date.now() - HORA))
    const { hybridPublicationIds } = await prisma.planOfferVersion.findUniqueOrThrow({ where: { number: numero } })
    await prisma.cobroAlVencer.create({
      data: {
        venueId: quien.venueId,
        estado,
        planId: 'BASICO_2',
        publicationId: (hybridPublicationIds as Record<string, string>).BASICO_2,
        intervalo: 'MONTHLY',
        importeCents: 57884,
        ofertaNumero: numero,
        stripePaymentMethodId: 'pm_x',
        tarjetaMarca: 'visa',
        tarjetaUltimos4: '4242',
        setupIntentId: `seti_${quien.venueId}`,
        revisionDeTarjeta: 0,
      },
    })
    expect((await enLaCuadricula(quien.venueId)).soloPorLaGracia).toBe(seVende || undefined)
    expect((await yaLasTiene(quien.venueId)).includes(DEL_PLAN)).toBe(!seVende)
    if (seVende) expect(await cotizar(quien)).toMatchObject({ status: 'QUOTED' })
    else await expect(cotizar(quien)).rejects.toMatchObject({ statusCode: 400 })
  })
})
