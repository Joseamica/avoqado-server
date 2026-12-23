/**
 * Planes libres B4 (P6), la prueba conjunta a): un plan de 3 usuarios pasa a 5 (otro nombre, otro precio y una función más) y se retira.
 * Quien ya lo tenía conserva SU versión (usuarios, funciones, precio y el nombre de lo que se le cobra) y renueva aunque esté retirado;
 * quien lo compra después se lleva la nueva; quien sólo lo había cotizado ya no lo puede comprar. Lo esperado se escribió antes de correr.
 */
import prisma from '@/utils/prismaClient'
import { SEAT_CAP_REACHED_CODE, topeDeUsuarios } from '@/services/access/seatCap.service'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { versionesConResultados } from '@/services/billing/planOfferVersionsReport'
import type { EntradaDelPlanV2 } from '@/services/billing/problemasDeLaOfertaV2'
import { inviteTeamMember } from '@/services/dashboard/team.dashboard.service'
import { cotizarPlan } from '@/services/planesLibres/compraDePlan.service'
import { entradaV2Valida } from '../../__helpers__/planOfferFixtures'
import {
  abrir,
  aceptar,
  avisar,
  comprar,
  enElMomento,
  finDe,
  funcionesDe,
  limpiar,
  MINUTO,
  negocio,
  publicar,
  TARJETA,
  unico,
  type Negocio,
} from './conjunta.fixture'
import { cargos, cobrar, facturas, otroCiclo, suscripciones } from './conjunta.stripe'
import { bot, fecha, renglon, tuPlan } from './pantallas.fixture'

jest.mock('stripe', () => jest.fn(() => jest.requireActual('./conjunta.stripe').stripe))
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  PLANES_LIBRES_LISTOS: true,
}))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendInvitationEmail: jest.fn().mockResolvedValue(true), sendTeamInvitation: jest.fn().mockResolvedValue(true) },
}))

const MENSUAL = { planId: 'BASICO_2', intervalo: 'MONTHLY' } as const
/** La oferta con su Básico cambiado: la versión 1, tal cual. */
const conBasico = (cambio: Partial<EntradaDelPlanV2> = {}) => {
  const entrada = entradaV2Valida()
  return { ...entrada, planes: entrada.planes.map(p => (p.id === 'BASICO_2' ? { ...p, ...cambio } : p)) }
}
const DE_5 = {
  displayName: 'Básico Más',
  usuarios: 5,
  features: ['LOYALTY_PROGRAM', 'PROMOTIONS', 'RESERVATIONS'],
  monthlyNetCents: 59900,
  annualNetCents: 599000,
}

const invitarAlCuarto = ({ venueId, duena }: Negocio) =>
  inviteTeamMember(venueId, duena, { email: `${unico('cuarto')}@correo.mx`, firstName: 'Cuarto', lastName: 'X', role: 'WAITER' })
const noCabe = (plan: string) => ({
  code: SEAT_CAP_REACHED_CODE,
  message: expect.stringContaining(`Llegaste al límite de 3 usuarios de tu plan ${plan} (`),
})
const loQueUsa = async ({ venueId }: Negocio) => {
  const { planName, obligacion } = await tuPlan(venueId)
  return {
    planName,
    cobra: obligacion ? [obligacion.planName, obligacion.importeCents, obligacion.estado] : null,
    usuarios: await topeDeUsuarios(venueId, new Date()),
    funciones: await funcionesDe(venueId),
  }
}
/** Las cuatro lecturas de quien paga el plan. Usa el nombre de hoy; se le cobra el que contrató, a su precio. */
const pagando = (contratado: string, importe: number, el: Date) => ({
  usa: { planId: 'BASICO_2', planName: 'Básico Más', origen: 'SUSCRIPCION' },
  cobro: {
    tipo: 'SUSCRIPCION',
    planId: 'BASICO_2',
    planName: contratado,
    importe,
    estado: 'AL_DIA',
    el: el.toISOString(),
  },
  fin: el.toISOString(),
  ingreso: importe,
  clientes: ['OTRO', 'PAGADO', 'OTRO'],
  versiones: 'PAGA_PLAN:BASICO_2',
})
const DE_LA_1 = ['LOYALTY_PROGRAM', 'RESERVATIONS']
const DE_LA_2 = ['LOYALTY_PROGRAM', 'PROMOTIONS', 'RESERVATIONS']

let a: Negocio, b: Negocio, c: Negocio, d: Negocio
let deA: string, deB: string
let vistaEnLa1: Awaited<ReturnType<typeof cotizarPlan>>, vistaEnLa2: typeof vistaEnLa1
let vigente: PlanOfferDefinitionV2

beforeAll(abrir)
afterAll(limpiar)

it('rige la 1 (3 usuarios): A lo compra y su cuarta persona no cabe; C sólo lo cotiza', async () => {
  await publicar(conBasico())
  a = await negocio()
  deA = await comprar(a, MENSUAL)
  c = await negocio(['OWNER'])
  vistaEnLa1 = await cotizarPlan(c.venueId, c.duena, MENSUAL)
  expect(vistaEnLa1.quote).toMatchObject({ dueNow: '578.84' })

  await expect(invitarAlCuarto(a)).rejects.toMatchObject(noCabe('Básico'))
  expect(await loQueUsa(a)).toEqual({ planName: 'Básico', cobra: ['Básico', 57884, 'AL_DIA'], usuarios: 3, funciones: DE_LA_1 })
  expect(await loQueUsa(c)).toEqual({ planName: 'Gratis', cobra: null, usuarios: 2, funciones: [] })
})

it('rige la 2 («Básico Más», 5 usuarios, Promociones y $694.84): A sigue con lo suyo; B compra la nueva y su cuarta persona cabe', async () => {
  await publicar(conBasico(DE_5))
  b = await negocio()
  deB = await comprar(b, MENSUAL)
  d = await negocio(['OWNER'])
  vistaEnLa2 = await cotizarPlan(d.venueId, d.duena, MENSUAL)
  expect(vistaEnLa2.quote).toMatchObject({ dueNow: '694.84' })

  await invitarAlCuarto(b)
  expect(await loQueUsa(b)).toEqual({ planName: 'Básico Más', cobra: ['Básico Más', 69484, 'AL_DIA'], usuarios: 5, funciones: DE_LA_2 })
  expect(await loQueUsa(a)).toEqual({ planName: 'Básico Más', cobra: ['Básico', 57884, 'AL_DIA'], usuarios: 3, funciones: DE_LA_1 })
  await expect(invitarAlCuarto(a)).rejects.toMatchObject(noCabe('Básico Más'))
})

it('rige la 3 (retirado): ni la cotización de antes ni una nueva se pueden comprar, y no queda nada cobrado', async () => {
  vigente = (await publicar(conBasico({ ...DE_5, estado: 'RETIRADO' }))).oferta
  // La de la 1: la versión 2 ya le había cambiado sus condiciones. La de la 2: es la misma publicación, pero el plan ya no se vende.
  await expect(aceptar(c, vistaEnLa1)).rejects.toMatchObject({ statusCode: 409, code: 'HYBRID_OFFER_UNAVAILABLE' })
  await expect(aceptar(d, vistaEnLa2)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_FUERA_DE_VENTA' })
  await expect(cotizarPlan(c.venueId, c.duena, MENSUAL)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_FUERA_DE_VENTA' })

  const venueId = { in: [c.venueId, d.venueId] }
  expect(await prisma.hybridPurchase.findMany({ where: { venueId }, select: { status: true }, take: 5 })).toEqual([
    { status: 'QUOTED' },
    { status: 'QUOTED' },
  ])
  expect(await prisma.hybridContract.count({ where: { venueId } })).toBe(0)
  expect(await prisma.hybridPaymentPeriod.count({ where: { venueId } })).toBe(0)
  expect([suscripciones.size, facturas.size, cargos.length]).toEqual([2, 2, 2]) // sólo A y B

  expect(await loQueUsa(c)).toEqual({ planName: 'Gratis', cobra: null, usuarios: 2, funciones: [] })
  expect(await bot(c.venueId)).toBe('Negocio de prueba: Tu negocio está en el plan Gratis.')
  expect(await renglon(c.venueId, vigente)).toEqual({
    usa: null,
    cobro: null,
    fin: null,
    ingreso: 0,
    clientes: ['FREE', 'GRATIS', null],
    versiones: 'RESTO',
  })
})

it('rige la 3: B sigue en 5 y paga la suya; «Versiones» cuenta a cada quien en la versión con la que llegó', async () => {
  const el = finDe(deB)
  expect(await loQueUsa(b)).toEqual({ planName: 'Básico Más', cobra: ['Básico Más', 69484, 'AL_DIA'], usuarios: 5, funciones: DE_LA_2 })
  expect(await renglon(b.venueId, vigente)).toEqual(pagando('Básico Más', 694.84, el))
  expect(await bot(b.venueId)).toBe(`Plan de Negocio de prueba: Básico Más. Se renueva el ${fecha(el)}.`)

  // La 3 rige sin fin: ahí caen también las altas con fecha futura que otra suite deje en esta base, así que su cuenta no dice nada de
  // esta prueba. Las cuatro de aquí salen completas en la 2 y en la 1.
  const { versiones } = await versionesConResultados({ page: 1 })
  expect(versiones[0].vigente).toBe(true)
  expect(versiones.slice(1, 3).map(v => [v.vigente, v.registros, v.pagan.porPlan])).toEqual([
    [false, 2, { BASICO_2: 1 }], // la 2: B y D
    [false, 2, { BASICO_2: 1 }], // la 1: A y C
  ])
})

it('rige la 3: A renueva el plan retirado con lo suyo: otro periodo de $578.84, 3 usuarios y sin la función nueva', async () => {
  const antes = finDe(deA)
  await enElMomento(antes.getTime() + MINUTO, async () => {
    await avisar('invoice.paid', cobrar(otroCiclo(deA).id, TARJETA))
    const el = finDe(deA)
    expect(cargos.map(x => x.centavos)).toEqual([57884, 69484, 57884])
    expect(
      await prisma.hybridPaymentPeriod.findMany({
        where: { venueId: a.venueId },
        select: { startsAt: true, endsAt: true },
        orderBy: { startsAt: 'asc' },
        take: 5,
      }),
    ).toEqual([
      { startsAt: expect.any(Date), endsAt: antes },
      { startsAt: antes, endsAt: el },
    ])
    expect(await loQueUsa(a)).toEqual({ planName: 'Básico Más', cobra: ['Básico', 57884, 'AL_DIA'], usuarios: 3, funciones: DE_LA_1 })
    await expect(invitarAlCuarto(a)).rejects.toMatchObject(noCabe('Básico Más'))
    expect(await renglon(a.venueId, vigente)).toEqual(pagando('Básico', 578.84, el))
    expect(await bot(a.venueId)).toBe(`Plan de Negocio de prueba: Básico Más. Se renueva el ${fecha(el)}.`)
  })
})
