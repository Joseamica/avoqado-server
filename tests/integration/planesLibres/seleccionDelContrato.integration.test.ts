// C1 (r7 #10, r9 #6, r26 #1): «Quién se queda» viaja en el contrato que la usa. Contra Postgres de verdad:
// - el recorte del vigilante (y el de un cambio inmediato) aplica la selección del contrato LOCAL que dio el tope, UNA vez, y la marca
//   usada en la misma transacción; la siguiente pasada vuelve a la regla automática y nunca prende a nadie;
// - «Publicar» cambia qué contrato manda: antes de la pasada (nadie se recorta), después (el recorte de A con su selección) o entre la
//   lectura del tope y la del contrato que manda (esa pasada no suspende a nadie y la siguiente recalcula). Los tres órdenes se fijan
//   aquí uno por uno (la vigente es un doble de `ofertaVigente`, como en cortesia.integration; el del medio, metido entre las dos
//   lecturas), en vez de dejarlos a la suerte de dos conexiones.
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ofertaVigente } from '@/services/billing/planOffer'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import { crearContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { cambiarElPlan } from '@/services/planesLibres/cortesia.service'
import * as planQueManda from '@/services/planesLibres/planQueManda'
import { vigilarNegocio } from '@/services/planesLibres/vigilante.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaVigente: jest.fn(),
}))

const stamp = `${Date.now()}${process.pid}`
const MIN = 60_000
const DIA = 86_400_000
const OFERTA = 800_000 + (Date.now() % 90_000)
let n = 0
const unico = (p: string) => `${p}-sel${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], staff: [] as string[], oferta: '' }

/** La vigente antes de «Publicar»: PRO (rango 2) gana a BASICO_2 (rango 1). */
const antes = (): PlanOfferDefinitionV2 => definicionV2DePrueba()
/** La que publica «Publicar»: BASICO_2 sube a rango 5 y gana. */
const despues = (): PlanOfferDefinitionV2 => {
  const d = definicionV2DePrueba()
  return { ...d, planes: d.planes.map(p => (p.id === 'BASICO_2' ? { ...p, rango: 5 } : p)) }
}
const vigente = (definition: PlanOfferDefinitionV2) =>
  (ofertaVigente as jest.Mock).mockResolvedValue({ number: OFERTA, versionId: ids.oferta, definition, respaldo: false })
const publicar = () => vigente(despues())

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: antes() as object, createdById: 'c1-test' },
  })
  ids.oferta = v.id
})

beforeEach(() => vigente(antes()))

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.moneyAnomaly.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.invitation.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.staff.deleteMany({ where: { id: { in: ids.staff } } })
  await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  await prisma.$disconnect()
})

async function negocio() {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue.id
}

/**
 * La dueña y tres cajeras del mismo puesto (la regla automática decide sólo por la última entrada): c1 lleva más sin entrar (la
 * primera que apagaría), luego c2 y c3.
 */
async function equipo(venueId: string) {
  const fila = async (role: StaffRole, haceMin: number) => {
    const s = await prisma.staff.create({
      data: { email: `${unico('p')}@test.mx`, firstName: 'P', lastName: 'X', lastLoginAt: new Date(Date.now() - haceMin * MIN) },
    })
    ids.staff.push(s.id)
    return (await prisma.staffVenue.create({ data: { staffId: s.id, venueId, role, active: true } })).id
  }
  return {
    duena: await fila(StaffRole.OWNER, 10),
    c1: await fila(StaffRole.CASHIER, 9),
    c2: await fila(StaffRole.CASHIER, 8),
    c3: await fila(StaffRole.CASHIER, 7),
  }
}
const activa = async (staffVenueId: string) => (await prisma.staffVenue.findUniqueOrThrow({ where: { id: staffVenueId } })).active
const activos = (venueId: string) => prisma.staffVenue.count({ where: { venueId, active: true, role: { not: StaffRole.SUPERADMIN } } })
const usadaEn = async (contratoId: string) => (await prisma.contratoLocal.findUniqueOrThrow({ where: { id: contratoId } })).seleccionUsadaEn

const contrato = (venueId: string, o: Partial<NuevoContratoLocal>): NuevoContratoLocal => ({
  venueId,
  tipo: 'CORTESIA',
  planId: 'BASICO_2',
  ofertaNumero: OFERTA,
  featureCodes: ['LOYALTY_PROGRAM'],
  seatCap: 3,
  startsAt: new Date(Date.now() - DIA),
  endsAt: new Date(Date.now() + 29 * DIA),
  ...o,
})
const crear = (c: NuevoContratoLocal) => prisma.$transaction(tx => crearContratoLocal(tx, c))

describe('C1 · la selección del contrato se aplica una vez, en el recorte que usa su tope', () => {
  // Un prepago comprado con su «Quién se queda» bajo una cortesía sin límite; la cortesía terminó hace días (sus 24 h ya pasaron).
  async function prepagoTrasLaCortesia() {
    const v = await negocio()
    const e = await equipo(v)
    await crear(contrato(v, { seatCap: null, startsAt: new Date(Date.now() - 40 * DIA), endsAt: new Date(Date.now() - 10 * DIA) }))
    const prepago = await crear(
      contrato(v, {
        tipo: 'PREPAGO',
        seatCap: 2,
        startsAt: new Date(Date.now() - 10 * DIA),
        endsAt: new Date(Date.now() + 20 * DIA),
        keepStaffVenueIds: [e.duena, e.c1],
      }),
    )
    return { v, e, prepago }
  }

  it('🔴 el vigilante deja a los que eligió la dueña (aunque la regla automática apagaría a c1) y marca seleccionUsadaEn', async () => {
    const { v, e, prepago } = await prepagoTrasLaCortesia()
    expect(await usadaEn(prepago.id)).toBeNull()
    expect(await vigilarNegocio(v)).toBe(true)
    expect(await activos(v)).toBe(2)
    expect(await activa(e.c1)).toBe(true)
    expect([await activa(e.c2), await activa(e.c3)]).toEqual([false, false])
    expect(await usadaEn(prepago.id)).toBeInstanceOf(Date)
  }, 30_000)

  it('🔴 una segunda pasada no vuelve a aplicar la selección ni prende a nadie', async () => {
    const { v, e, prepago } = await prepagoTrasLaCortesia()
    await vigilarNegocio(v)
    const marcada = await usadaEn(prepago.id)
    // La dueña regresa a c2 a mano y c2 entra hoy: ya son 3 en un tope de 2.
    const c2 = await prisma.staffVenue.update({ where: { id: e.c2 }, data: { active: true, deactivatedBySeatCap: false } })
    await prisma.staff.update({ where: { id: c2.staffId }, data: { lastLoginAt: new Date() } })
    expect(await vigilarNegocio(v)).toBe(true)
    // La regla automática (no la selección, que ya se usó): apaga a quien lleva más sin entrar, c1, y deja a c2.
    expect(await activa(e.c1)).toBe(false)
    expect(await activa(e.c2)).toBe(true)
    expect(await activa(e.c3)).toBe(false) // nadie se prende
    expect(await usadaEn(prepago.id)).toEqual(marcada)
  }, 30_000)

  it('🔴 un cambio inmediato que baja el tope recorta con la selección del contrato nuevo y la marca', async () => {
    const v = await negocio()
    const e = await equipo(v)
    await crear(contrato(v, { seatCap: null, endsAt: new Date(Date.now() + 10 * DIA) })) // cortesía sin límite, BASICO_2
    const prepago = await cambiarElPlan(
      v,
      async () => ({ daCobertura: true }),
      async tx => ({
        resultado: await crearContratoLocal(
          tx,
          contrato(v, {
            tipo: 'PREPAGO',
            planId: 'PRO', // rango 2: manda sobre la cortesía
            seatCap: 2,
            startsAt: new Date(Date.now() - MIN),
            endsAt: new Date(Date.now() + 30 * DIA),
            keepStaffVenueIds: [e.duena, e.c1],
          }),
        ),
        auditar: async () => undefined,
      }),
    )
    expect(await activos(v)).toBe(2)
    expect(await activa(e.c1)).toBe(true)
    expect(await usadaEn(prepago.id)).toBeInstanceOf(Date)
  }, 30_000)
})

describe('C1 · «Publicar» cambia qué contrato manda a media pasada (r9 #6, r26 #1)', () => {
  // A: PREPAGO de PRO con 2 lugares y la dueña eligió a c1. B: CORTESIA de BASICO_2 con 4 lugares. Antes de publicar manda A.
  async function aYB() {
    const v = await negocio()
    const e = await equipo(v)
    const a = await crear(contrato(v, { tipo: 'PREPAGO', planId: 'PRO', seatCap: 2, keepStaffVenueIds: [e.duena, e.c1] }))
    await crear(contrato(v, { seatCap: 4 }))
    return { v, e, a }
  }

  it('(r9 #6) «Publicar» antes de la pasada: manda B (4 lugares) y nadie se recorta', async () => {
    const { v, a } = await aYB()
    publicar()
    expect(await vigilarNegocio(v)).toBe(false)
    expect(await activos(v)).toBe(4)
    expect(await usadaEn(a.id)).toBeNull()
  }, 30_000)

  it('(r9 #6) la pasada antes de «Publicar»: el recorte de A con su selección (c1 sigue); después, nadie se prende', async () => {
    const { v, e, a } = await aYB()
    expect(await vigilarNegocio(v)).toBe(true)
    expect(await activos(v)).toBe(2)
    expect(await activa(e.c1)).toBe(true)
    expect(await usadaEn(a.id)).toBeInstanceOf(Date)
    publicar()
    expect(await vigilarNegocio(v)).toBe(false)
    expect(await activos(v)).toBe(2)
  }, 30_000)

  it('🔴 (r26 #1) «Publicar» entre la lectura del tope (2) y la del contrato que manda (4): nadie suspendido; la siguiente deja a las cuatro', async () => {
    const { v, e, a } = await aYB()
    const real = planQueManda.contratosNuevosQueMandan
    let llamadas = 0
    // 1.ª lectura: el tope sin candados; 2.ª: el tope bajo los candados (2, el de A); 3.ª: el contrato que manda.
    // La publicación se confirma justo entre la 2.ª y la 3.ª, así la 3.ª ya ve a B (4).
    jest.spyOn(planQueManda, 'contratosNuevosQueMandan').mockImplementation(async (...args) => {
      if (++llamadas === 3) publicar()
      return real(...args)
    })
    expect(await executeSeatReconciliation(v)).toBe(0)
    expect(llamadas).toBe(3)
    expect(await activos(v)).toBe(4)
    expect(await activa(e.c1)).toBe(true)
    expect(await usadaEn(a.id)).toBeNull() // la selección sigue sin usar

    jest.restoreAllMocks()
    publicar()
    expect(await vigilarNegocio(v)).toBe(false) // la siguiente: el tope de B, y caben las cuatro
    expect(await activos(v)).toBe(4)
  }, 30_000)
})
