/**
 * Aviso de que se acaba una prueba REGALADA del plan (D2, 5-nov-2026) contra Postgres REAL. Las de unit no pueden probar
 * lo que sólo contesta la base: que la comparación columna contra columna (`freeTrialNoticeFor` ≠ `endDate`) deja fuera a
 * las ya avisadas, que `getPlanState` ve esta prueba como cortesía, que el sello es la FECHA anunciada y que alargar la
 * prueba vuelve a avisar.
 *
 * La base puede traer pruebas de otras suites: todo se lee por el correo de ESTE archivo.
 *
 * Correr (base desechable; nunca av-db-25):
 *   TEST_DATABASE_URL='postgresql://<user>:<password>@localhost:5432/<base desechable>' \
 *     npx jest --selectProjects=integration --runTestsByPath tests/integration/jobs/aviso-prueba-regalada.integration.test.ts --ci
 */
import { VenueStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import { PlanRenewalReminderJob } from '@/jobs/plan-renewal-reminder.job'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { diaLocal, registrarAvisoDelDia } from '@/services/planesLibres/avisosDelPlan.service'
import { planQueManda } from '@/services/planesLibres/planQueManda'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const suffix = `prg${Date.now()}`
const DIA = 86400000
const organizationIds: string[] = []
const venueIds: string[] = []
let planProId: string
let n = 0

const enviados: { to: string; subject: string }[] = []
let sendSpy: jest.SpyInstance

const job = new PlanRenewalReminderJob() as unknown as { avisarPruebasSinTarjeta(): Promise<void> }
const correosA = (to: string) => enviados.filter(e => e.to === to)

async function negocioConPrueba(status: VenueStatus, finEnDias: number) {
  const key = `${suffix}${++n}`
  const org = await prisma.organization.create({ data: { name: `Org ${key}`, email: `org-${key}@test.mx`, phone: '5555555555' } })
  organizationIds.push(org.id)
  const email = `dueno-${key}@test.mx`
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: `Taqueria ${key}`, slug: `prg-${key}`, status, email, timezone: 'America/Mexico_City' },
  })
  venueIds.push(venue.id)
  const fin = new Date(Date.now() + finEnDias * DIA)
  const vf = await prisma.venueFeature.create({
    data: {
      venueId: venue.id,
      featureId: planProId,
      monthlyPrice: 999,
      active: true,
      startDate: new Date(Date.now() - 22 * DIA),
      endDate: fin,
    },
    select: { id: true },
  })
  return { email, fin, vfId: vf.id, venueId: venue.id }
}

const sello = async (vfId: string) =>
  (await prisma.venueFeature.findUniqueOrThrow({ where: { id: vfId }, select: { freeTrialNoticeFor: true } })).freeTrialNoticeFor

beforeAll(async () => {
  planProId = (
    await prisma.feature.upsert({
      where: { code: 'PLAN_PRO' },
      update: {},
      create: { code: 'PLAN_PRO', name: 'Plan Pro', category: 'OPERATIONS', monthlyPrice: 999 },
    })
  ).id
  sendSpy = jest.spyOn(emailService, 'sendEmail').mockImplementation(async o => {
    enviados.push({ to: String(o.to), subject: o.subject })
    return true
  })
})

afterAll(async () => {
  sendSpy.mockRestore()
  // Todo borrado va por ids de ESTE archivo: un `where` con un valor undefined vaciaría la tabla.
  if (venueIds.length) {
    await prisma.venueFeature.deleteMany({ where: { venueId: { in: venueIds } } })
    await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
  }
  if (organizationIds.length) await prisma.organization.deleteMany({ where: { id: { in: organizationIds }, venues: { none: {} } } })
})

describe('aviso de prueba regalada contra Postgres', () => {
  it('avisa una vez, sella la fecha anunciada, no repite y vuelve a avisar si se alarga', async () => {
    const { email, fin, vfId } = await negocioConPrueba(VenueStatus.ACTIVE, 8)

    await job.avisarPruebasSinTarjeta()
    expect(correosA(email)).toHaveLength(1)
    expect(correosA(email)[0].subject).toMatch(/^Tu prueba gratis de Avoqado Pro termina el /)
    expect((await sello(vfId))?.getTime()).toBe(fin.getTime())

    // Ya avisada: la consulta (columna contra columna) la deja fuera.
    await job.avisarPruebasSinTarjeta()
    expect(correosA(email)).toHaveLength(1)

    // El SUPERADMIN la alarga medio día (una prueba corta ya avisada): la fecha anunciada ya no es la de la prueba → aviso nuevo con la fecha nueva.
    const nuevoFin = new Date(fin.getTime() + 0.5 * DIA)
    await prisma.venueFeature.update({ where: { id: vfId }, data: { endDate: nuevoFin } })
    await job.avisarPruebasSinTarjeta()
    expect(correosA(email)).toHaveLength(2)
    expect((await sello(vfId))?.getTime()).toBe(nuevoFin.getTime())
  })

  it('un negocio cerrado no recibe «sigue funcionando con el plan Gratis»', async () => {
    const { email, vfId } = await negocioConPrueba(VenueStatus.CLOSED, 8)
    await job.avisarPruebasSinTarjeta()
    expect(correosA(email)).toHaveLength(0)
    expect(await sello(vfId)).toBeNull()
  })

  it('una prueba que vence en más de 9 días no se avisa todavía', async () => {
    const { email } = await negocioConPrueba(VenueStatus.ACTIVE, 12)
    await job.avisarPruebasSinTarjeta()
    expect(correosA(email)).toHaveLength(0)
  })
})

// Ola 13 (Codex b1d r13 #2): `getPlanState` ve el contrato nuevo de un negocio marcado, pero su `origin` sigue siendo la prueba clásica.
// «Pasas a Gratis» sólo si al terminar la prueba no manda otro plan, según el lector estricto. Sin la marca, las pruebas de arriba.
describe('ola 13 · prueba regalada en un negocio con contratos nuevos', () => {
  const OFERTA = 500_000 + (Date.now() % 90_000)
  const SIN_VERSION = 2_000_000_000 - (Date.now() % 1_000_000) - 13
  let versionId = ''

  beforeAll(async () => {
    versionId = (
      await prisma.planOfferVersion.create({
        data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'r13-test' },
      })
    ).id
  })
  afterAll(async () => {
    if (venueIds.length) await prisma.contratoLocal.deleteMany({ where: { venueId: { in: venueIds } } })
    if (versionId) await prisma.planOfferVersion.delete({ where: { id: versionId } })
  })

  /** La prueba Pro clásica de siempre, en un negocio con la marca que pone el escritor de los contratos nuevos. */
  async function marcadoConPrueba() {
    const negocio = await negocioConPrueba(VenueStatus.ACTIVE, 8)
    await prisma.venue.update({ where: { id: negocio.venueId }, data: { conContratosNuevos: true } })
    return negocio
  }
  /** Directo en la tabla (así lo deja el SUPERADMIN): una cortesía con su versión. */
  const cortesia = (venueId: string, o: { planId: 'PRO' | 'PREMIUM'; ofertaNumero: number; startsAt: Date; endsAt: Date }) =>
    prisma.contratoLocal.create({
      data: { venueId, tipo: 'CORTESIA', featureCodes: [...REPARTO_V1[o.planId]], seatCap: null, inicioProcesadoEn: new Date(), ...o },
    })

  it('una cortesía Premium hasta después de la prueba Pro: no se le dice que pasa a Gratis, ni se sella', async () => {
    const { email, fin, vfId, venueId } = await marcadoConPrueba()
    await cortesia(venueId, {
      planId: 'PREMIUM',
      ofertaNumero: OFERTA,
      startsAt: new Date(Date.now() - DIA),
      endsAt: new Date(fin.getTime() + 20 * DIA),
    })
    await job.avisarPruebasSinTarjeta()
    expect(correosA(email)).toHaveLength(0)
    expect(await sello(vfId)).toBeNull()
  })

  it('la prueba sola, con la marca: el mismo correo de siempre, y se sella', async () => {
    const { email, fin, vfId } = await marcadoConPrueba()
    await job.avisarPruebasSinTarjeta()
    expect(correosA(email)).toHaveLength(1)
    expect(correosA(email)[0].subject).toMatch(/^Tu prueba gratis de Avoqado Pro termina el /)
    expect((await sello(vfId))?.getTime()).toBe(fin.getTime())
  })

  it('un contrato que empieza antes del fin y cuya versión no se lee: la lectura no sale completa → sin correo ni sello', async () => {
    const { email, fin, vfId, venueId } = await marcadoConPrueba()
    // Empieza después de hoy: «Tu plan» de hoy no lo ve (sigue la prueba clásica); al terminar la prueba sí contaría.
    await cortesia(venueId, {
      planId: 'PRO',
      ofertaNumero: SIN_VERSION,
      startsAt: new Date(fin.getTime() - DIA),
      endsAt: new Date(fin.getTime() + 20 * DIA),
    })
    await job.avisarPruebasSinTarjeta()
    expect(correosA(email)).toHaveLength(0)
    expect(await sello(vfId)).toBeNull()
  })

  // Ola 14 (Codex b1d r14 #1): «avisa el que termina al último». Una prueba Pro clásica y una cortesía local; la cortesía da acceso hasta su
  // fin + 3 días (G). Cada sistema pregunta al lector si, al perder SU acceso, manda otro plan: la prueba en su fin + 1 ms, la cortesía en G.
  // Corren los dos trabajos de verdad (el de la prueba y el registro del «vence» de la cortesía, 7 días antes de su fin), y en cada fila
  // avisa exactamente UNO: el que pierde el acceso al último (en un empate exacto, la prueba).
  describe('ola 14 · de una prueba clásica y un contrato nuevo, avisa sólo el que termina al último', () => {
    type Quien = 'PRUEBA' | 'CONTRATO'
    const G = 3 * DIA
    // [caso, plan de la cortesía, días de la prueba, fin de la cortesía a partir del fin de la prueba (ms), quién avisa]
    const tabla: [string, 'PRO' | 'PREMIUM', number, (finPrueba: number) => number, Quien][] = [
      ['la prueba termina antes que la cortesía', 'PREMIUM', 8, f => f + 5 * DIA, 'CONTRATO'],
      ['la prueba termina dentro de la gracia de la cortesía (r14)', 'PREMIUM', 8, f => f - DIA, 'CONTRATO'],
      ['la prueba termina después de la gracia de la cortesía', 'PREMIUM', 8, f => f - 5 * DIA, 'PRUEBA'],
      ['empate: las dos terminan en el mismo instante', 'PREMIUM', 8, f => f, 'CONTRATO'],
      ['empate: la prueba termina justo cuando acaba la gracia', 'PREMIUM', 8, f => f - G, 'PRUEBA'],
      [
        'empate: las dos pierden el acceso en el mismo instante (la prueba, 1 ms antes del fin de la gracia)',
        'PREMIUM',
        8,
        f => f - G + 1,
        'PRUEBA',
      ],
      ['la prueba termina 2 ms antes del fin de la gracia', 'PREMIUM', 8, f => f - G + 2, 'CONTRATO'],
      ['M1: la cortesía ya terminó, 2 días antes que la prueba (sigue en su gracia)', 'PREMIUM', 1, f => f - 2 * DIA, 'CONTRATO'],
      ['cortesía Pro (hoy manda la prueba: empatan en rango) que termina después', 'PRO', 8, f => f + 5 * DIA, 'CONTRATO'],
      ['cortesía Pro que termina un día antes que la prueba', 'PRO', 8, f => f - DIA, 'CONTRATO'],
      ['cortesía Pro que termina 5 días antes que la prueba', 'PRO', 8, f => f - 5 * DIA, 'PRUEBA'],
    ]
    const casos: { email: string; venueId: string; finPrueba: Date; finCortesia: Date }[] = []

    beforeAll(async () => {
      for (const [, planId, diasDePrueba, finDeLaCortesia] of tabla) {
        const negocio = await negocioConPrueba(VenueStatus.ACTIVE, diasDePrueba)
        await prisma.venue.update({ where: { id: negocio.venueId }, data: { conContratosNuevos: true } })
        const finCortesia = new Date(finDeLaCortesia(negocio.fin.getTime()))
        await cortesia(negocio.venueId, {
          planId,
          ofertaNumero: OFERTA,
          startsAt: new Date(finCortesia.getTime() - 30 * DIA),
          endsAt: finCortesia,
        })
        casos.push({ email: negocio.email, venueId: negocio.venueId, finPrueba: negocio.fin, finCortesia })
      }
      // Los dos trabajos: el de la prueba (hoy) y el «vence» de la cortesía el día que le toca (7 días antes de su fin).
      await job.avisarPruebasSinTarjeta()
      for (const c of casos) await registrarAvisoDelDia(c.venueId, new Date(c.finCortesia.getTime() - 7 * DIA))
    })
    afterAll(async () => {
      if (venueIds.length) await prisma.avisoDelPlan.deleteMany({ where: { venueId: { in: venueIds } } })
    })

    it.each(tabla.map((fila, i) => [fila[0], fila[4], i] as const))('%s → avisa %s, y sólo él', async (_caso, quien, i) => {
      const { email, venueId, finPrueba, finCortesia } = casos[i]
      const avisosDelContrato = await prisma.avisoDelPlan.findMany({ where: { venueId }, select: { tipo: true, paraFecha: true }, take: 5 })
      const avisos = { PRUEBA: correosA(email).length, CONTRATO: avisosDelContrato.length }
      expect(avisos).toEqual(quien === 'PRUEBA' ? { PRUEBA: 1, CONTRATO: 0 } : { PRUEBA: 0, CONTRATO: 1 })
      if (quien === 'CONTRATO')
        expect(avisosDelContrato).toEqual([{ tipo: 'VENCE_7D', paraFecha: diaLocal(finCortesia, 'America/Mexico_City') }])
      // Por qué: al terminar la prueba, el lector ve la cortesía (o su gracia) sólo cuando la cortesía termina al último.
      const trasLaPrueba = await planQueManda(venueId, new Date(finPrueba.getTime() + 1))
      expect(trasLaPrueba.fuente).toBe(quien === 'PRUEBA' ? 'NINGUNO' : 'LOCAL')
    })
  })
})
