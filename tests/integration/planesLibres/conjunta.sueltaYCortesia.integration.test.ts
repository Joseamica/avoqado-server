/**
 * Planes libres B4 (P6) · La prueba conjunta, escenario b: Básico, una función suelta que el Básico no trae y Premium sí, y una cortesía
 * Premium encima. Mientras la cortesía da la misma función que ella paga aparte, se le siguen cobrando las dos cosas que contrató y nadie
 * marca la suelta como «pagada aparte» (así se le cancelaría); al terminar la cortesía vuelve a lo suyo, con su suelta. Lo esperado está
 * escrito a mano.
 *
 * Son dos negocios. A va en el orden del encargo: paga su Básico y su suelta, y luego recibe la cortesía; esa cortesía la siembra el escritor
 * de los contratos locales, porque `darCortesia` se niega mientras Stripe le cobra un plan (se comprueba abajo). B llega al mismo estado por
 * el camino que hoy sí existe: ya pagaba su suelta, recibe la cortesía y con ella encima compra el Básico.
 */
import prisma from '@/utils/prismaClient'
import { inventarioDeObligaciones } from '@/services/access/inventarioDeObligaciones'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { detectarPagadaAparte } from '@/services/billing/pagadaAparteQueElPlanDa'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { barrerNegocio } from '@/services/planesLibres/barrido.service'
import { crearContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { darCortesia } from '@/services/planesLibres/cortesia.service'
import { entradaV2Valida } from '../../__helpers__/planOfferFixtures'
import {
  abrir,
  comprar,
  comprarPublicacion,
  DIA,
  enElMomento,
  finDe,
  funcionesDe,
  limpiar,
  negocio,
  ponerEnLista,
  publicar,
  type Negocio,
} from './conjunta.fixture'
import { bot, fecha, renglon, tuPlan } from './pantallas.fixture'

jest.mock('stripe', () => jest.fn(() => jest.requireActual('./conjunta.stripe').stripe))
jest.mock('@/services/billing/planesLibresListos', () => ({ PLANES_LIBRES_LISTOS: true }))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_, p) => (p === 'then' ? undefined : async () => true) }),
}))

jest.setTimeout(120_000)

/** Todo pasó en las últimas dos semanas: hoy ya terminaron la cortesía y sus 3 días, y el Básico sigue en su primer mes. */
const T0 = Date.now() - 14 * DIA
const LA_CORTESIA = T0 + DIA
const FIN_DE_LA_CORTESIA = new Date(T0 + 10 * DIA)

const MENSUAL = { planId: 'BASICO_2', intervalo: 'MONTHLY' as const }
const SUELTA = 'CFDI'
const DEL_BASICO_Y_LA_SUELTA = [SUELTA, 'LOYALTY_PROGRAM', 'RESERVATIONS']
const TODAS_LAS_DE_PREMIUM = [...REPARTO_V1.PREMIUM].sort()

let oferta: PlanOfferDefinitionV2
let numero: number
let cfdi: string

beforeAll(abrir)
afterAll(limpiar)

interface Paga extends Negocio {
  basico: string
  suelta: string
}

/** Todo lo que se compara de un negocio en un momento. */
async function loQueSeVe({ venueId }: Negocio) {
  const { vivas, detalle } = await inventarioDeObligaciones(venueId)
  return {
    tuPlan: (await tuPlan(venueId)).planName,
    funciones: await funcionesDe(venueId),
    // Lo que Stripe le va a seguir cobrando: cada suscripción viva y cuándo termina (`null` = se renueva sola).
    leCobran: Object.fromEntries(vivas.map(v => [v.subscriptionId, detalle[v.subscriptionId].terminaEn])),
    pagadaAparte: await detectarPagadaAparte(venueId),
    avisos: await prisma.billingObligationConflict.count({ where: { venueId } }),
    pantallas: await renglon(venueId, oferta),
    bot: await bot(venueId),
  }
}

/** Lo que nunca cambia: se le cobran las dos, sin fecha de fin y sin aviso, y el ingreso es el de su Básico. */
const seLeCobranLasDos = ({ basico, suelta }: Paga) => ({ leCobran: { [basico]: null, [suelta]: null }, pagadaAparte: [], avisos: 0 })
const cobroDelBasico = (basico: string) => ({
  cobro: {
    tipo: 'SUSCRIPCION',
    planId: 'BASICO_2',
    planName: 'Básico',
    importe: 578.84,
    estado: 'AL_DIA',
    el: finDe(basico).toISOString(),
  },
  fin: finDe(basico).toISOString(),
  ingreso: 578.84,
  versiones: 'PAGA_PLAN:BASICO_2',
})
const conSuBasico = (p: Paga) => ({
  ...seLeCobranLasDos(p),
  tuPlan: 'Básico',
  funciones: DEL_BASICO_Y_LA_SUELTA,
  pantallas: {
    ...cobroDelBasico(p.basico),
    usa: { planId: 'BASICO_2', planName: 'Básico', origen: 'SUSCRIPCION' },
    clientes: ['OTRO', 'PAGADO', 'OTRO'],
  },
  bot: `Plan de Negocio de prueba: Básico. Se renueva el ${fecha(finDe(p.basico))}.`,
})
const conLaCortesia = (p: Paga) => ({
  ...seLeCobranLasDos(p),
  tuPlan: 'Premium',
  funciones: TODAS_LAS_DE_PREMIUM,
  pantallas: {
    ...cobroDelBasico(p.basico),
    usa: { planId: 'PREMIUM', planName: 'Premium', origen: 'CORTESIA' },
    clientes: ['PREMIUM', 'CORTESIA', 'OTRO'],
  },
  bot:
    `Plan de Negocio de prueba: Premium. Tu plan Premium es de cortesía hasta el ${fecha(FIN_DE_LA_CORTESIA)}. ` +
    `Tu tarjeta paga tu plan Básico el ${fecha(finDe(p.basico))}.`,
})

let a: Paga
let b: Paga

it('antes: usa Básico con su suelta, y se le cobran las dos', async () => {
  await enElMomento(T0, async () => {
    ;({ oferta, numero } = await publicar(entradaV2Valida()))
    cfdi = await ponerEnLista(SUELTA, 199)
    const quien = await negocio()
    a = { ...quien, basico: await comprar(quien, MENSUAL), suelta: await comprarPublicacion(quien, cfdi) }
    expect(await loQueSeVe(a)).toEqual(conSuBasico(a))
  })
})

it('durante la cortesía: usa Premium entero, y se le siguen cobrando las mismas dos, sin aviso de «pagada aparte»', async () => {
  await enElMomento(LA_CORTESIA, async () => {
    const cortesia = { planId: 'PREMIUM', hasta: FIN_DE_LA_CORTESIA }
    await expect(darCortesia(a.venueId, a.duena, cortesia)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_CLASICO_CON_TARJETA' })
    const premium = oferta.planes.find(p => p.id === 'PREMIUM')!
    await prisma.$transaction(tx =>
      crearContratoLocal(tx, {
        venueId: a.venueId,
        tipo: 'CORTESIA',
        planId: premium.id,
        ofertaNumero: numero,
        featureCodes: premium.features,
        seatCap: premium.usuarios,
        startsAt: new Date(),
        endsAt: FIN_DE_LA_CORTESIA,
      }),
    )
    const quien = await negocio()
    const suelta = await comprarPublicacion(quien, cfdi)
    await darCortesia(quien.venueId, quien.duena, cortesia)
    b = { ...quien, suelta, basico: await comprar(quien, MENSUAL) }
  })
  await enElMomento(LA_CORTESIA + DIA, async () => {
    expect(await loQueSeVe(a)).toEqual(conLaCortesia(a))
    expect(await loQueSeVe(b)).toEqual(conLaCortesia(b))
  })
})

it('al terminar la cortesía (y sus 3 días): otra vez Básico con su suelta, sin ninguna otra de Premium, y las mismas dos', async () => {
  for (const p of [a, b]) {
    expect(await barrerNegocio(p.venueId, new Date())).toBe('SIGUE')
    expect(await loQueSeVe(p)).toEqual(conSuBasico(p))
  }
})
