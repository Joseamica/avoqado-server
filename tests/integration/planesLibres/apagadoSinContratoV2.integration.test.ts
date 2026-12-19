/**
 * Planes libres, ola r11 (A): con el interruptor apagado no nace ningún contrato v2. La garantía con la que se une el bloque E a
 * `develop` (dirección «Parada tras la r9»): lo que necesita un contrato v2 vivo sólo puede pasar si alguno nació, y con el interruptor
 * apagado ninguna puerta lo deja nacer.
 *
 * Una fila por cada puerta que DECIDE un contrato v2 nuevo, contra Postgres, con una v2 vigente (simulada, como si se hubiera publicado
 * antes) y el registro de depósitos estrenado, para que el único candado en juego sea el interruptor. Después de cada una: sin
 * `ContratoLocal`, sin `HybridContract`, sin apunte de cobro y con `Venue.conContratosNuevos` en «no». Los escritores que sólo ENTREGAN
 * lo que una de estas puertas ya decidió (confirmar una transferencia, aprovisionar una compra, la prórroga del barrido) y la lista
 * completa de quién escribe están en `tests/unit/architecture/escritoresDeContratosV2.guard.test.ts`.
 */
import prisma from '@/utils/prismaClient'
import { ofertaVigente } from '@/services/billing/planOffer'
import { exigirCompraNuevaPermitida } from '@/services/billing/cotizacionDeLaOferta'
import { prepararTarjeta } from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { cotizarPlan } from '@/services/planesLibres/compraDePlan.service'
import { darCortesia } from '@/services/planesLibres/cortesia.service'
import { elegirOferta } from '@/services/planesLibres/pagoManual/avisosDePago.service'
import { instruirTransferencia, MENSAJE_TRANSFERENCIA_APAGADA } from '@/services/planesLibres/pagoManual/intentos.service'
import { empezarPruebaLocal } from '@/services/planesLibres/pruebaLocal.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'
import { estreno, habiaEstreno } from '../depositos/depositos.fixture'

jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return false
  },
}))
jest.mock('@/services/billing/planOffer', () => ({ ...jest.requireActual('@/services/billing/planOffer'), ofertaVigente: jest.fn() }))

jest.setTimeout(120_000)

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const OFERTA = 900_000 + (Date.now() % 90_000)
let n = 0
const unico = (p: string) => `${p}-r11${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], staff: '', oferta: '' }
let estrenoAntes = false

beforeAll(async () => {
  estrenoAntes = await habiaEstreno()
  await estreno(true)
  ids.oferta = (
    await prisma.planOfferVersion.create({
      data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'r11-test' },
    })
  ).id
  ids.staff = (await prisma.staff.create({ data: { email: `${unico('su')}@test.mx`, firstName: 'Su', lastName: 'Per' } })).id
})

beforeEach(() => {
  ;(ofertaVigente as jest.Mock).mockResolvedValue({
    number: OFERTA,
    versionId: ids.oferta,
    definition: definicionV2DePrueba(),
    respaldo: false,
  })
})

afterAll(async () => {
  const venueId = { in: ids.venues }
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.intentoDePago.deleteMany({ where: { venueId } })
  await prisma.contratoLocal.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.staff.deleteMany({ where: { id: ids.staff } })
  await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  await estreno(estrenoAntes)
  await prisma.$disconnect()
})

async function negocio() {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return { venueId: venue.id, organizationId: org.id }
}

/** «Ya te pagué» sin instrucción: el aviso donde el founder elige qué aplicar. */
const avisoSinInstruccion = (venueId: string) =>
  prisma.intentoDePago.create({
    data: {
      venueId,
      folio: `AVQ-${stamp.slice(-6)}${++n}`.slice(0, 20),
      motivo: 'SIN_INSTRUCCION',
      estado: 'AVISADO',
      creadoPorId: ids.staff,
    },
  })

type Negocio = Awaited<ReturnType<typeof negocio>>
const PUERTAS: [string, (x: Negocio) => Promise<unknown>, { code: string; message?: string }][] = [
  [
    'la prueba local del alta',
    x => empezarPruebaLocal(x.organizationId, ids.staff, { planId: 'BASICO_2', clientKey: unico('k') }),
    { code: 'PLANES_LIBRES_APAGADO' },
  ],
  [
    'la cortesía del SUPERADMIN',
    x => darCortesia(x.venueId, ids.staff, { planId: 'BASICO_2', hasta: new Date(Date.now() + 30 * DIA) }),
    { code: 'PLANES_LIBRES_APAGADO' },
  ],
  [
    'la compra con tarjeta de «Tu plan»',
    x => cotizarPlan(x.venueId, ids.staff, { planId: 'BASICO_2', intervalo: 'MONTHLY' }),
    { code: 'PLANES_LIBRES_APAGADO' },
  ],
  [
    'la compra híbrida con una línea de plan v2 (cotizar y aceptar, también por el MCP)',
    x => exigirCompraNuevaPermitida(prisma, { venueId: x.venueId, tier: null, planId: 'BASICO_2', basico: false, derecho: null }),
    { code: 'PLAN_FUERA_DE_VENTA' },
  ],
  [
    'la misma compra como titular',
    x => exigirCompraNuevaPermitida(prisma, { venueId: x.venueId, tier: null, planId: 'BASICO_2', basico: false, derecho: 'TITULAR' }),
    { code: 'PLAN_FUERA_DE_VENTA' },
  ],
  [
    'la tarjeta para cobrar al vencer (el apunte)',
    x => prepararTarjeta(x.venueId, ids.staff, { planId: 'BASICO_2', intervalo: 'MONTHLY' }),
    { code: 'PLANES_LIBRES_APAGADO' },
  ],
  [
    'la transferencia con instrucciones',
    x => instruirTransferencia(x.venueId, ids.staff, { motivo: 'NUEVO', planId: 'BASICO_2', opcion: 'MES' }),
    { code: 'PLANES_LIBRES_APAGADO', message: MENSAJE_TRANSFERENCIA_APAGADA },
  ],
  [
    'elegir un plan nuevo para un aviso sin instrucción (después se confirma)',
    async x => {
      const a = await avisoSinInstruccion(x.venueId)
      return elegirOferta(a.id, ids.staff, { revision: a.revision, motivo: 'NUEVO', planId: 'BASICO_2', opcion: 'MES' })
    },
    { code: 'PLANES_LIBRES_APAGADO', message: MENSAJE_TRANSFERENCIA_APAGADA },
  ],
  [
    'renovar por un aviso sin instrucción pide un contrato v2 que ya exista',
    async x => {
      const a = await avisoSinInstruccion(x.venueId)
      return elegirOferta(a.id, ids.staff, { revision: a.revision, motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' })
    },
    { code: 'SIN_DERECHO_DE_TITULAR' },
  ],
]

describe('(ola r11, A) con el interruptor apagado no nace ningún contrato v2', () => {
  it.each(PUERTAS)('%s: se niega y el negocio sigue sin contrato v2', async (_nombre, intenta, rechazo) => {
    const x = await negocio()
    await expect(intenta(x)).rejects.toMatchObject(rechazo)
    expect(await prisma.contratoLocal.count({ where: { venueId: x.venueId } })).toBe(0)
    expect(await prisma.hybridContract.count({ where: { venueId: x.venueId } })).toBe(0)
    expect(await prisma.cobroAlVencer.count({ where: { venueId: x.venueId } })).toBe(0)
    const intentos = await prisma.intentoDePago.findMany({ where: { venueId: x.venueId }, select: { cotizacion: true }, take: 5 })
    expect(intentos.map(i => i.cotizacion)).toEqual(intentos.map(() => null))
    expect(await prisma.venue.findUniqueOrThrow({ where: { id: x.venueId }, select: { conContratosNuevos: true } })).toEqual({
      conContratosNuevos: false,
    })
  })
})
