// C1 (r10 #4 y la prueba decisiva de Astra, familia D): los días vendidos se protegen en el escritor. Un tramo nuevo de una PRUEBA (al
// crear y al alargarla: sólo lo que se agrega) o de un PREPAGO (al crear: todo su periodo; no se alarga, Codex C r5) no pisa otro
// PREPAGO vivo del negocio; tocarse en el límite sí se puede, y una CORTESIA encima de un prepago se permite (B la admite a propósito).
// Contra Postgres de verdad.
//
// «Vender» es crear el PREPAGO bajo el candado de obligaciones (el que toman Confirmar, en C6, y `cambiarElPlan`); «corregir» es mover
// el fin bajo ese mismo candado.
import type { ContratoLocal } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { crearContratoLocal, moverFinDelContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { tomarCandadoDeObligaciones } from '@/services/planesLibres/planQueManda'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const HORA = 3_600_000
const OFERTA = 800_000 + ((Date.now() + 45_000) % 90_000)
let n = 0
const unico = (p: string) => `${p}-dv${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], oferta: '' }

/** Medianoche del negocio (America/Mexico_City, sin horario de verano desde 2022) de ese día. */
const dia = (yyyyMmDd: string) => new Date(`${yyyyMmDd}T06:00:00.000Z`)

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'c1-test' },
  })
  ids.oferta = v.id
})

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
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

const contrato = (venueId: string, o: Partial<NuevoContratoLocal>): NuevoContratoLocal => ({
  venueId,
  tipo: 'PREPAGO',
  planId: 'PRO',
  ofertaNumero: OFERTA,
  featureCodes: ['LOYALTY_PROGRAM', 'INVENTORY_TRACKING'],
  seatCap: null,
  startsAt: dia('2027-05-01'),
  endsAt: dia('2027-06-01'),
  ...o,
})
const prueba = (venueId: string) =>
  contrato(venueId, { tipo: 'PRUEBA', planId: 'BASICO_2', seatCap: 3, startsAt: dia('2027-04-01'), endsAt: dia('2027-04-20') })

const crear = (c: NuevoContratoLocal) => prisma.$transaction(tx => crearContratoLocal(tx, c))
const vender = (c: NuevoContratoLocal) =>
  prisma.$transaction(async tx => {
    await tomarCandadoDeObligaciones(tx, c.venueId, { esperar: true })
    return crearContratoLocal(tx, c)
  })
const corregir = (venueId: string, id: string, endsAt: Date) =>
  prisma.$transaction(async tx => {
    await tomarCandadoDeObligaciones(tx, venueId, { esperar: true })
    const c = await tx.contratoLocal.findUniqueOrThrow({ where: { id } })
    return moverFinDelContratoLocal(tx, id, endsAt, c.revision)
  })

const yaVendidos = (desde: string) => ({ statusCode: 409, code: 'DIAS_YA_VENDIDOS', message: `Ya hay un periodo pagado desde el ${desde}` })
const fila = (id: string) => prisma.contratoLocal.findUniqueOrThrow({ where: { id } })
const concesiones = (contratoId: string) =>
  prisma.capabilityGrant.findMany({
    where: { localContractId: contratoId },
    select: { featureCode: true, startsAt: true, endsAt: true, revokedAt: true },
    orderBy: { featureCode: 'asc' },
  })
/** El prepago sigue con sus días: mismas fechas, sin terminar, y sus concesiones intactas. */
async function conservaSusDias(p: ContratoLocal) {
  expect(await fila(p.id)).toMatchObject({ startsAt: p.startsAt, endsAt: p.endsAt, endedAt: null })
  for (const g of await concesiones(p.id)) expect(g).toMatchObject({ startsAt: p.startsAt, revokedAt: null })
}

describe('C1 · los días vendidos se protegen en el escritor', () => {
  it('🔴 (r10 #4) alargar la prueba de abril sobre un mayo vendido: 409 «desde el 1-may», sin tocar nada; hasta el 1-may exacto, pasa', async () => {
    const v = await negocio()
    const p = await crear(prueba(v))
    const mayo = await vender(contrato(v, {}))
    const antes = { prueba: await fila(p.id), concesiones: await concesiones(p.id) }

    await expect(corregir(v, p.id, dia('2027-05-05'))).rejects.toMatchObject(yaVendidos('1-may'))
    expect(await fila(p.id)).toMatchObject({ endsAt: antes.prueba.endsAt, revision: antes.prueba.revision })
    expect(await concesiones(p.id)).toEqual(antes.concesiones)
    await conservaSusDias(mayo)

    await expect(corregir(v, p.id, dia('2027-05-01'))).resolves.toMatchObject({ endsAt: dia('2027-05-01') })
    await conservaSusDias(mayo)
  }, 30_000)

  describe('🔴 prueba decisiva de Astra: corregir y vender, en los dos órdenes y a la vez', () => {
    it('corregir y luego vender: la venta entra con sus días (el escritor sólo cuida los prepagos)', async () => {
      const v = await negocio()
      const p = await crear(prueba(v))
      await corregir(v, p.id, dia('2027-05-10'))
      await conservaSusDias(await vender(contrato(v, {})))
    }, 30_000)

    it('vender y luego corregir: la corrección se niega y mayo queda vendido', async () => {
      const v = await negocio()
      const p = await crear(prueba(v))
      const mayo = await vender(contrato(v, {}))
      await expect(corregir(v, p.id, dia('2027-05-10'))).rejects.toMatchObject(yaVendidos('1-may'))
      await conservaSusDias(mayo)
    }, 30_000)

    it('las dos a la vez (dos conexiones): quedan en uno de los dos órdenes y mayo conserva sus días', async () => {
      const v = await negocio()
      const p = await crear(prueba(v))
      const [venta, correccion] = await Promise.allSettled([vender(contrato(v, {})), corregir(v, p.id, dia('2027-05-10'))])
      expect(venta.status).toBe('fulfilled')
      await conservaSusDias((venta as PromiseFulfilledResult<ContratoLocal>).value)
      // Corregir primero: pasa. Vender primero: la corrección ve mayo vendido.
      if (correccion.status === 'rejected') expect(correccion.reason).toMatchObject(yaVendidos('1-may'))
      else expect(correccion.value.endsAt).toEqual(dia('2027-05-10'))
    }, 30_000)

    it('52 renovaciones seguidas se venden tocándose; alargar la 10.ª se niega (un PREPAGO no se alarga, Codex C r5); una prueba que toca la 1.ª no entra en ella', async () => {
      const v = await negocio()
      const inicio = dia('2028-01-03')
      const semanas: ContratoLocal[] = []
      for (let i = 0; i < 52; i++)
        semanas.push(
          await vender(
            contrato(v, { startsAt: new Date(inicio.getTime() + i * 7 * DIA), endsAt: new Date(inicio.getTime() + (i + 1) * 7 * DIA) }),
          ),
        )
      expect(await prisma.contratoLocal.count({ where: { venueId: v, tipo: 'PREPAGO', endedAt: null } })).toBe(52)
      // La 10.ª (índice 9) termina donde empieza la 11.ª: el 13-mar de 2028. Antes se negaba con DIAS_YA_VENDIDOS; ya ni se revisa.
      await expect(corregir(v, semanas[9].id, new Date(semanas[9].endsAt.getTime() + HORA))).rejects.toMatchObject({
        statusCode: 409,
        code: 'PREPAGO_NO_SE_ALARGA',
      })
      for (const s of semanas.slice(9, 11)) await conservaSusDias(s)
      // Lo que esta prueba cuidaba sigue vivo con una PRUEBA: la que termina donde empieza la 1.ª se niega con la fecha de la 1.ª.
      const p = await crear(contrato(v, { tipo: 'PRUEBA', planId: 'BASICO_2', seatCap: 3, startsAt: dia('2027-12-20'), endsAt: inicio }))
      await expect(corregir(v, p.id, new Date(inicio.getTime() + HORA))).rejects.toMatchObject({
        ...yaVendidos('3-ene'),
        message: expect.stringMatching(/^Ya hay un periodo pagado desde el 3-ene(-2028)?$/), // Con su año mientras falten más de 6 meses.
      })
      await conservaSusDias(semanas[0])
    }, 120_000)

    it('una cortesía encima de un prepago se permite (B la admite) y el prepago conserva sus días', async () => {
      const v = await negocio()
      const mayo = await vender(contrato(v, {}))
      await expect(
        crear(contrato(v, { tipo: 'CORTESIA', planId: 'PREMIUM', startsAt: dia('2027-05-10'), endsAt: dia('2027-07-01') })),
      ).resolves.toMatchObject({ tipo: 'CORTESIA' })
      await conservaSusDias(mayo)
    }, 30_000)
  })
})
