// D2: el barrido de los 3 días contra Postgres de verdad. Una prueba cuya gracia terminó hace 1 min pasa a Gratis (contrato cerrado en su
// fin + 3 días, `Venue.planTier` en GRATIS para las apps viejas, UNA fila PLAN_PASO_A_GRATIS y el aviso PENDIENTE, que el barrido no manda:
// sale por `mandarAviso`); a los 2 días y 23 h no cambia nada; con un prepago que sigue, sólo se cierra la prueba; con un plan que empezó
// después de arrancar la pasada, tampoco pasa a Gratis; dos barridos a la vez cortan una sola vez; y una PRORROGA se cierra en su fin
// exacto, sin los 3 días. Los contratos se siembran con el escritor real bajo los candados del plan. Sólo se simula el envío del correo.
import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { diaLocal, mandarAviso } from '@/services/planesLibres/avisosDelPlan.service'
import { barrerNegocio, barrerVencidos } from '@/services/planesLibres/barrido.service'
import { crearContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { tomarCandadosDelPlan } from '@/services/planesLibres/planQueManda'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const stamp = `${Date.now()}${process.pid}`
const MIN = 60_000
const HORA = 60 * MIN
const DIA = 24 * HORA
const ZONA = 'America/Mexico_City'
const OFERTA = 700_000 + (Date.now() % 90_000)
let n = 0
const unico = (p: string) => `${p}-d2${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], oferta: '' }
let envio: jest.SpyInstance

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'd2-test' },
  })
  ids.oferta = v.id
})

beforeEach(() => {
  envio = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
})

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  if (ids.venues.length) {
    const deEstos = { venueId: { in: ids.venues } }
    await prisma.avisoDelPlan.deleteMany({ where: deEstos })
    await prisma.activityLog.deleteMany({ where: deEstos })
    await prisma.capabilityGrant.deleteMany({ where: deEstos })
    await prisma.contratoLocal.deleteMany({ where: deEstos })
    await prisma.venueFeature.deleteMany({ where: deEstos })
    await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  }
  if (ids.orgs.length) await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  if (ids.oferta) await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  await prisma.$disconnect()
})

/** Un negocio con correo de organización (a quien le llega el aviso). */
async function negocio() {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, timezone: ZONA } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue.id
}

/** Un Pro local (prueba por defecto) que terminó o termina en `endsAt`, creado por el escritor real bajo los candados del plan. */
const sembrar = (venueId: string, o: Partial<NuevoContratoLocal> & { endsAt: Date }) =>
  prisma.$transaction(async tx => {
    await tomarCandadosDelPlan(tx, venueId, { esperar: true })
    return crearContratoLocal(tx, {
      venueId,
      tipo: 'PRUEBA',
      planId: 'PRO',
      ofertaNumero: OFERTA,
      featureCodes: [...REPARTO_V1.PRO],
      seatCap: null,
      startsAt: new Date(o.endsAt.getTime() - 30 * DIA),
      ...o,
    })
  })

/** Lo que las apps viejas vieron mientras el plan vivía (crearlo ya vencido lo sincroniza a Gratis en el acto). */
const conTierDeAntes = (venueId: string) => prisma.venue.update({ where: { id: venueId }, data: { planTier: 'PRO' } })

const tier = async (venueId: string) => (await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).planTier
const fila = (id: string) => prisma.contratoLocal.findUniqueOrThrow({ where: { id } })
const pasosAGratis = (venueId: string) => prisma.activityLog.findMany({ where: { venueId, action: 'PLAN_PASO_A_GRATIS' }, take: 10 })
const avisos = (venueId: string) => prisma.avisoDelPlan.findMany({ where: { venueId }, take: 10 })

describe('D2 · el barrido de los 3 días (Postgres de verdad)', () => {
  it('una prueba terminada hace 3 días y 1 min → Gratis: cerrada en su fin + 3 días, tier GRATIS, una fila de auditoría y el aviso PENDIENTE', async () => {
    const venueId = await negocio()
    const prueba = await sembrar(venueId, { endsAt: new Date(Date.now() - 3 * DIA - MIN) })
    await conTierDeAntes(venueId)
    const fin = new Date(prueba.endsAt.getTime() + 3 * DIA)

    expect(await barrerNegocio(venueId, new Date())).toBe('A_GRATIS')

    expect((await fila(prueba.id)).endedAt).toEqual(fin)
    expect(await tier(venueId)).toBe('GRATIS')
    const auditoria = await pasosAGratis(venueId)
    expect(auditoria).toHaveLength(1)
    expect(auditoria[0]).toMatchObject({ entity: 'Venue', entityId: venueId, staffId: null })
    expect(auditoria[0].data).toMatchObject({ contratos: [prueba.id], fin: fin.toISOString() })
    // El barrido no manda el correo (Codex b1d r1 #2): deja la fila PENDIENTE y la manda el reintento del trabajo.
    expect(envio).not.toHaveBeenCalled()
    const paraFecha = diaLocal(fin, ZONA)
    expect(await avisos(venueId)).toEqual([expect.objectContaining({ tipo: 'PASO_A_GRATIS', paraFecha, estado: 'PENDIENTE', intentos: 0 })])

    // Repetirlo no hace nada: ya no queda nada vencido.
    expect(await barrerNegocio(venueId, new Date())).toBe('SIGUE')
    expect(await pasosAGratis(venueId)).toHaveLength(1)

    // Lo que hace el reintento con esa fila: el correo sale una vez.
    expect(await mandarAviso(venueId, 'PASO_A_GRATIS', paraFecha)).toBe(true)
    expect(envio).toHaveBeenCalledTimes(1)
    expect(envio.mock.calls[0][0]).toMatchObject({ subject: 'Tu negocio pasó a Gratis' })
    expect(await avisos(venueId)).toEqual([expect.objectContaining({ tipo: 'PASO_A_GRATIS', paraFecha, estado: 'ENVIADO' })])
  }, 30_000)

  it('a los 2 días y 23 h de terminar no corta (ni endedAt, ni tier, ni auditoría); la pasada completa sólo toma al vencido', async () => {
    const vigente = await negocio()
    const prueba = await sembrar(vigente, { endsAt: new Date(Date.now() - 2 * DIA - 23 * HORA) })
    const tierAntes = await tier(vigente)
    expect(tierAntes).toBe('PRO')
    const vencido = await negocio()
    await sembrar(vencido, { endsAt: new Date(Date.now() - 4 * DIA) })

    const r = await barrerVencidos(new Date())

    expect(r.aGratis).toContain(vencido)
    expect(r.aGratis).not.toContain(vigente)
    expect((await fila(prueba.id)).endedAt).toBeNull()
    expect(await tier(vigente)).toBe(tierAntes)
    expect(await pasosAGratis(vigente)).toHaveLength(0)
    expect(await barrerNegocio(vigente, new Date())).toBe('SIGUE')
    expect((await fila(prueba.id)).endedAt).toBeNull()
  }, 30_000)

  it('con un prepago vigente que empieza al terminar la prueba → SIGUE: la prueba queda cerrada, el tier sigue en el del prepago, sin correo', async () => {
    const venueId = await negocio()
    const prueba = await sembrar(venueId, { endsAt: new Date(Date.now() - 3 * DIA - MIN) })
    const prepago = await sembrar(venueId, {
      tipo: 'PREPAGO',
      startsAt: prueba.endsAt,
      endsAt: new Date(prueba.endsAt.getTime() + 30 * DIA),
    })
    expect(await tier(venueId)).toBe('PRO')

    expect(await barrerNegocio(venueId, new Date())).toBe('SIGUE')

    expect((await fila(prueba.id)).endedAt).toEqual(new Date(prueba.endsAt.getTime() + 3 * DIA))
    expect((await fila(prepago.id)).endedAt).toBeNull()
    expect(await tier(venueId)).toBe('PRO')
    expect(await pasosAGratis(venueId)).toHaveLength(0)
    expect(await avisos(venueId)).toHaveLength(0)
    expect(envio).not.toHaveBeenCalled()
  }, 30_000)

  it('la pasada empezó hace 1 min y un plan nuevo empezó hace 1 s: SIGUE, sin paso a Gratis ni aviso, y el tier es el del plan nuevo (Codex b1d r1 #1)', async () => {
    const venueId = await negocio()
    const prueba = await sembrar(venueId, { endsAt: new Date(Date.now() - 3 * DIA - 2 * MIN) })
    // Un Pro que empezó DESPUÉS del `ahora` de la pasada.
    await sembrar(venueId, { tipo: 'CORTESIA', startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 30 * DIA) })

    expect(await barrerNegocio(venueId, new Date(Date.now() - MIN))).toBe('SIGUE')

    expect((await fila(prueba.id)).endedAt).toEqual(new Date(prueba.endsAt.getTime() + 3 * DIA))
    expect(await pasosAGratis(venueId)).toHaveLength(0)
    expect(await avisos(venueId)).toHaveLength(0)
    expect(await tier(venueId)).toBe('PRO')
  }, 30_000)

  it('dos barridos a la vez sobre el mismo negocio: uno corta y el otro sale con CANDADO o lo encuentra terminado; UNA fila y UN aviso', async () => {
    const venueId = await negocio()
    await sembrar(venueId, { endsAt: new Date(Date.now() - 5 * DIA) })
    await conTierDeAntes(venueId)

    const resultados = await Promise.all([barrerNegocio(venueId, new Date()), barrerNegocio(venueId, new Date())])

    expect(resultados.filter(x => x === 'A_GRATIS')).toHaveLength(1)
    expect(resultados.filter(x => x !== 'A_GRATIS')).toEqual([expect.stringMatching(/^(CANDADO|SIGUE)$/)])
    expect(await pasosAGratis(venueId)).toHaveLength(1)
    expect(await avisos(venueId)).toEqual([expect.objectContaining({ tipo: 'PASO_A_GRATIS', estado: 'PENDIENTE' })])
    expect(envio).not.toHaveBeenCalled()
    expect(await tier(venueId)).toBe('GRATIS')
  }, 30_000)

  it('una PRORROGA vencida se cierra en su endsAt exacto, sin los 3 días; el aviso queda PENDIENTE para el reintento', async () => {
    const venueId = await negocio()
    const prueba = await sembrar(venueId, { endsAt: new Date(Date.now() - 10 * DIA) })
    // Hace 1 h: un contrato de otro tipo con ese fin seguiría en su gracia y no sería candidato.
    const prorroga = await sembrar(venueId, {
      tipo: 'PRORROGA',
      prorrogaDe: prueba.id,
      startsAt: new Date(Date.now() - 2 * DIA),
      endsAt: new Date(Date.now() - HORA),
    })

    expect(await barrerNegocio(venueId, new Date())).toBe('A_GRATIS')

    expect((await fila(prorroga.id)).endedAt).toEqual(prorroga.endsAt)
    expect((await fila(prueba.id)).endedAt).toEqual(new Date(prueba.endsAt.getTime() + 3 * DIA))
    const [auditoria] = await pasosAGratis(venueId)
    expect(auditoria.data).toMatchObject({ fin: prorroga.endsAt.toISOString() })
    expect((auditoria.data as { contratos: string[] }).contratos.sort()).toEqual([prueba.id, prorroga.id].sort())
    expect(envio).not.toHaveBeenCalled()
    expect(await avisos(venueId)).toEqual([
      expect.objectContaining({ tipo: 'PASO_A_GRATIS', paraFecha: diaLocal(prorroga.endsAt, ZONA), estado: 'PENDIENTE', intentos: 0 }),
    ])
  }, 30_000)
})
