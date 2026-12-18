// D2: el barrido de los 3 días contra Postgres de verdad. Una prueba cuya gracia terminó hace 1 min pasa a Gratis (contrato cerrado en su
// fin + 3 días, `Venue.planTier` en GRATIS para las apps viejas, UNA fila PLAN_PASO_A_GRATIS y el aviso PENDIENTE, que el barrido no manda:
// sale por `mandarAviso`); a los 2 días y 23 h no cambia nada; con un prepago que sigue, sólo se cierra la prueba; con un plan que empezó
// después de arrancar la pasada, tampoco pasa a Gratis; dos barridos a la vez cortan una sola vez; y una PRORROGA se cierra en su fin
// exacto, sin los 3 días. Los contratos se siembran con el escritor real bajo los candados del plan. Sólo se simulan el envío del correo y
// la oferta vigente (la de prueba, la misma de los contratos).
// Codex b1d r2: el aviso guarda el plan que terminó en ESE corte (#2) y un solo reloj bajo el candado elige y decide (#4). Codex b1d r3 #2:
// ese plan es el que MANDABA justo antes del corte (regla de rango), no el último contrato por id. Codex b1d r4 #3: un prepago futuro que
// empieza tras un hueco de más de 3 días devuelve el tier en la primera pasada tras su inicio (un INICIO, nunca una baja); uno terminado
// antes de empezar no revive. M3 (revisión de r4): uno acortado sin terminarse no da acceso antes de su inicio ni se procesa antes.
import prisma from '@/utils/prismaClient'
import { ofertaVigente } from '@/services/billing/planOffer'
import emailService from '@/services/email.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { diaLocal, mandarAviso } from '@/services/planesLibres/avisosDelPlan.service'
import { barrerNegocio, barrerVencidos } from '@/services/planesLibres/barrido.service'
import {
  crearContratoLocal,
  moverFinDelContratoLocal,
  terminarContratoLocal,
  type NuevoContratoLocal,
} from '@/services/planesLibres/contratoLocal.service'
import { tomarCandadosDelPlan } from '@/services/planesLibres/planQueManda'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaVigente: jest.fn(),
}))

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
  ;(ofertaVigente as jest.Mock).mockResolvedValue({
    number: OFERTA,
    versionId: ids.oferta,
    definition: definicionV2DePrueba(),
    respaldo: false,
  })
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
const espera = (ms: number) => new Promise(r => setTimeout(r, ms))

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
    expect(await avisos(venueId)).toEqual([
      expect.objectContaining({ tipo: 'PASO_A_GRATIS', paraFecha, planId: 'PRO', estado: 'PENDIENTE', intentos: 0 }),
    ])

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

  it('el corte guarda en su aviso el plan que terminó: si ese mismo día el SUPERADMIN termina otro plan, el correo nombra el del corte (Codex b1d r2 #2)', async () => {
    const venueId = await negocio()
    await sembrar(venueId, { endsAt: new Date(Date.now() - 3 * DIA - MIN) })
    expect(await barrerNegocio(venueId, new Date())).toBe('A_GRATIS')
    const [corte] = await avisos(venueId)
    expect(corte).toMatchObject({ tipo: 'PASO_A_GRATIS', planId: 'PRO' })

    // Minutos después, el SUPERADMIN da un Premium por error y lo termina: es el último contrato terminado ese día.
    const premium = await sembrar(venueId, {
      tipo: 'CORTESIA',
      planId: 'PREMIUM',
      featureCodes: [...REPARTO_V1.PREMIUM],
      startsAt: new Date(Date.now() - MIN),
      endsAt: new Date(Date.now() + 30 * DIA),
    })
    await prisma.$transaction(async tx => {
      await tomarCandadosDelPlan(tx, venueId, { esperar: true })
      await terminarContratoLocal(tx, premium.id, new Date())
    })

    expect(await mandarAviso(venueId, 'PASO_A_GRATIS', corte.paraFecha)).toBe(true)
    const { text } = envio.mock.calls[0][0] as { text: string }
    expect(text).toContain('Tu plan Pro terminó y tu negocio pasó a Gratis.')
    expect(text).toContain('Regresa a Pro:')
    expect(text).not.toContain('Premium')
  }, 30_000)

  it('Premium y Pro con el mismo fin: el aviso guarda Premium (el que mandaba), aunque el Pro vaya después por id, y el correo dice «Regresa a Premium» (Codex b1d r3 #2)', async () => {
    const venueId = await negocio()
    const endsAt = new Date(Date.now() - 3 * DIA - MIN)
    const premium = await sembrar(venueId, { tipo: 'CORTESIA', planId: 'PREMIUM', featureCodes: [...REPARTO_V1.PREMIUM], endsAt })
    const pro = await sembrar(venueId, { tipo: 'CORTESIA', planId: 'PRO', endsAt })
    // El orden que antes decidía (endsAt, id): el Pro va después.
    expect(pro.id > premium.id).toBe(true)

    expect(await barrerNegocio(venueId, new Date())).toBe('A_GRATIS')
    const [corte] = await avisos(venueId)
    expect(corte).toMatchObject({ tipo: 'PASO_A_GRATIS', planId: 'PREMIUM' })

    expect(await mandarAviso(venueId, 'PASO_A_GRATIS', corte.paraFecha)).toBe(true)
    const { text } = envio.mock.calls[0][0] as { text: string }
    expect(text).toContain('Tu plan Premium terminó y tu negocio pasó a Gratis.')
    expect(text).toContain('Regresa a Premium:')
  }, 30_000)

  it('un hueco de 72 h y un poco entre una cortesía y un prepago (su gracia terminó hace 1 min y el prepago empieza en 1.5 s): Gratis en el hueco y el tier vuelve al plan pagado en la primera pasada tras su inicio, sin otra baja ni aviso (Codex b1d r4 #3)', async () => {
    const venueId = await negocio()
    // Una cortesía cuya gracia terminó hace 1 min y un prepago Pro ya confirmado que empieza dentro de 1.5 s.
    const cortesia = await sembrar(venueId, { tipo: 'CORTESIA', endsAt: new Date(Date.now() - 3 * DIA - MIN) })
    const inicio = new Date(Date.now() + 1500)
    const prepago = await sembrar(venueId, { tipo: 'PREPAGO', startsAt: inicio, endsAt: new Date(inicio.getTime() + 30 * DIA) })
    expect((await fila(prepago.id)).inicioProcesadoEn).toBeNull()
    await conTierDeAntes(venueId)

    // En el hueco: la baja de siempre; el inicio todavía no llega y no se marca.
    expect(await barrerNegocio(venueId, new Date())).toBe('A_GRATIS')
    expect(await tier(venueId)).toBe('GRATIS')
    expect((await fila(cortesia.id)).endedAt).not.toBeNull()
    expect((await fila(prepago.id)).inicioProcesadoEn).toBeNull()

    // Llega el inicio: la siguiente pasada lo toma (aunque no haya nada vencido), lo marca y devuelve el tier.
    await espera(Math.max(0, inicio.getTime() - Date.now()) + 200)
    const r = await barrerVencidos(new Date())
    expect(r.inicios).toContain(venueId)
    expect(r.aGratis).not.toContain(venueId)
    expect(await tier(venueId)).toBe('PRO')
    expect((await fila(prepago.id)).inicioProcesadoEn).not.toBeNull()
    expect((await fila(prepago.id)).endedAt).toBeNull()
    expect(await pasosAGratis(venueId)).toHaveLength(1)
    expect(await avisos(venueId)).toHaveLength(1)

    // Ya procesado: la siguiente vuelta no vuelve a tomarlo.
    expect(await barrerNegocio(venueId, new Date())).toBe('SIGUE')
  }, 30_000)

  it('un prepago futuro terminado antes de empezar nunca da acceso ni revive cuando llega su fecha (Codex b1d r4 #3)', async () => {
    const venueId = await negocio()
    const inicio = new Date(Date.now() + 1500)
    const prepago = await sembrar(venueId, { tipo: 'PREPAGO', startsAt: inicio, endsAt: new Date(inicio.getTime() + 30 * DIA) })
    await prisma.$transaction(async tx => {
      await tomarCandadosDelPlan(tx, venueId, { esperar: true })
      await terminarContratoLocal(tx, prepago.id, new Date())
    })
    expect(await tier(venueId)).toBe('GRATIS')

    await espera(Math.max(0, inicio.getTime() - Date.now()) + 200)
    const r = await barrerVencidos(new Date())
    expect(r.inicios).not.toContain(venueId)
    expect(await barrerNegocio(venueId, new Date())).toBe('SIGUE')
    expect(await tier(venueId)).toBe('GRATIS')
    expect((await fila(prepago.id)).inicioProcesadoEn).toBeNull()
  }, 30_000)

  it('un prepago futuro ACORTADO (no terminado): sin acceso antes de su inicio, y su inicio se procesa una sola vez y no antes de llegar (M3 de la revisión de r4)', async () => {
    const venueId = await negocio()
    const inicio = new Date(Date.now() + 2500)
    const prepago = await sembrar(venueId, { tipo: 'PREPAGO', startsAt: inicio, endsAt: new Date(inicio.getTime() + 30 * DIA) })
    await prisma.$transaction(async tx => {
      await tomarCandadosDelPlan(tx, venueId, { esperar: true })
      await moverFinDelContratoLocal(tx, prepago.id, new Date(inicio.getTime() + 10 * DIA), prepago.revision)
    })
    expect(await fila(prepago.id)).toMatchObject({ endsAt: new Date(inicio.getTime() + 10 * DIA), endedAt: null, inicioProcesadoEn: null })

    // Antes de su inicio: sin acceso y el barrido no lo toma.
    expect(await barrerNegocio(venueId, new Date())).toBe('SIGUE')
    expect(await tier(venueId)).toBe('GRATIS')
    expect((await fila(prepago.id)).inicioProcesadoEn).toBeNull()

    await espera(Math.max(0, inicio.getTime() - Date.now()) + 200)
    const r = await barrerVencidos(new Date())
    expect(r.inicios).toContain(venueId)
    expect(await tier(venueId)).toBe('PRO')
    const procesado = (await fila(prepago.id)).inicioProcesadoEn
    expect(procesado!.getTime()).toBeGreaterThanOrEqual(inicio.getTime())
    expect(await barrerNegocio(venueId, new Date())).toBe('SIGUE')
    expect((await fila(prepago.id)).inicioProcesadoEn).toEqual(procesado)
  }, 30_000)

  it('(ola 7, Codex b1d r7 #2) un prepago futuro que empieza y termina el mismo día: al procesar su inicio, el barrido deja su «vence» del día PENDIENTE en la misma vuelta', async () => {
    const venueId = await negocio()
    const inicio = new Date(Date.now() + 2500)
    const fin = new Date(inicio.getTime() + 2 * MIN)
    await sembrar(venueId, { tipo: 'PREPAGO', startsAt: inicio, endsAt: fin })
    // Al crearlo todavía no manda (empieza después): ni tier ni aviso; la pasada del día de hoy ya pudo haber corrido.
    expect(await avisos(venueId)).toEqual([])

    await espera(Math.max(0, inicio.getTime() - Date.now()) + 200)
    expect(await barrerNegocio(venueId, new Date())).toBe('INICIO')

    expect(await tier(venueId)).toBe('PRO')
    const tipo = diaLocal(fin, ZONA).getTime() === diaLocal(new Date(), ZONA).getTime() ? 'VENCE_HOY' : 'VENCE_1D'
    expect(await avisos(venueId)).toEqual([expect.objectContaining({ tipo, paraFecha: diaLocal(fin, ZONA), estado: 'PENDIENTE' })])
  }, 30_000)

  it('un solo reloj bajo el candado: un prepago pegado cuya gracia vence entre el `ahora` de la pasada y este momento se cierra en la MISMA vuelta, con UNA auditoría y su `fin` (Codex b1d r2 #4)', async () => {
    const venueId = await negocio()
    // La gracia de la prueba terminó hace 2 min y la del prepago pegado hace 30 s; la pasada arrancó hace 1 min.
    const prueba = await sembrar(venueId, { endsAt: new Date(Date.now() - 3 * DIA - 2 * MIN) })
    const prepago = await sembrar(venueId, {
      tipo: 'PREPAGO',
      planId: 'BASICO_2',
      featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
      seatCap: 3,
      startsAt: prueba.endsAt,
      endsAt: new Date(prueba.endsAt.getTime() + 90 * 1000),
    })
    await conTierDeAntes(venueId)
    const fin = new Date(prepago.endsAt.getTime() + 3 * DIA)

    expect(await barrerNegocio(venueId, new Date(Date.now() - MIN))).toBe('A_GRATIS')

    expect((await fila(prueba.id)).endedAt).toEqual(new Date(prueba.endsAt.getTime() + 3 * DIA))
    expect((await fila(prepago.id)).endedAt).toEqual(fin)
    const auditoria = await pasosAGratis(venueId)
    expect(auditoria).toHaveLength(1)
    expect(auditoria[0].data).toMatchObject({ fin: fin.toISOString() })
    expect(await avisos(venueId)).toEqual([
      expect.objectContaining({ tipo: 'PASO_A_GRATIS', paraFecha: diaLocal(fin, ZONA), planId: 'BASICO_2', estado: 'PENDIENTE' }),
    ])
    // La siguiente vuelta ya no encuentra nada: no hay un segundo paso a Gratis.
    expect(await barrerNegocio(venueId, new Date())).toBe('SIGUE')
    expect(await pasosAGratis(venueId)).toHaveLength(1)
  }, 30_000)
})

// Ola 11 (Codex b1d r11 #2): con un contrato vivo cuya versión no se puede leer, el barrido no corta ni escribe el tier ni el aviso: ese
// negocio queda pospuesto para la siguiente pasada (se registra) y los demás de la pasada sí se atienden.
describe('ola 11 · una lectura incompleta pospone al negocio', () => {
  const SIN_VERSION = 2_000_000_000 - (Number(stamp.slice(-6)) % 1_000_000)
  /** Una cortesía Pro viva que nombra una versión que no existe (directo en la tabla: el escritor ya no la deja nacer). */
  const cortesiaIlegible = (venueId: string) =>
    prisma.contratoLocal.create({
      data: {
        venueId,
        tipo: 'CORTESIA',
        planId: 'PRO',
        ofertaNumero: SIN_VERSION,
        featureCodes: [...REPARTO_V1.PRO],
        seatCap: null,
        startsAt: new Date(Date.now() - DIA),
        endsAt: new Date(Date.now() + 5 * DIA),
        inicioProcesadoEn: new Date(),
      },
    })

  it('un vencimiento: no corta, ni tier, ni auditoría, ni aviso; queda pospuesto y el otro negocio sí pasa a Gratis', async () => {
    const roto = await negocio()
    const prueba = await sembrar(roto, { endsAt: new Date(Date.now() - 3 * DIA - MIN) })
    await cortesiaIlegible(roto)
    await conTierDeAntes(roto)
    const sano = await negocio()
    await sembrar(sano, { endsAt: new Date(Date.now() - 3 * DIA - MIN) })
    await conTierDeAntes(sano)

    const r = await barrerVencidos(new Date())

    expect(r.pospuestos).toContainEqual({ venueId: roto, motivo: 'LECTURA_INCOMPLETA' })
    expect(r.aGratis).not.toContain(roto)
    expect((await fila(prueba.id)).endedAt).toBeNull()
    expect(await tier(roto)).toBe('PRO')
    expect(await pasosAGratis(roto)).toHaveLength(0)
    expect(await avisos(roto)).toHaveLength(0)
    expect(r.aGratis).toContain(sano)
    expect(await tier(sano)).toBe('GRATIS')
  })

  it('un inicio: no lo marca ni escribe el tier; queda pospuesto', async () => {
    const venueId = await negocio()
    const inicio = new Date(Date.now() + 1500)
    const prepago = await sembrar(venueId, { tipo: 'PREPAGO', startsAt: inicio, endsAt: new Date(inicio.getTime() + 30 * DIA) })
    await cortesiaIlegible(venueId)
    const antes = await tier(venueId)
    await espera(Math.max(0, inicio.getTime() - Date.now()) + 200)

    expect(await barrerNegocio(venueId, new Date())).toBe('LECTURA_INCOMPLETA')

    expect((await fila(prepago.id)).inicioProcesadoEn).toBeNull()
    expect(await tier(venueId)).toBe(antes)
    expect(await avisos(venueId)).toHaveLength(0)
  }, 30_000)
})

// Ola 12 (Codex b1d r12 #2, regresión de la ola 11): el plan que TERMINÓ sólo da el nombre del aviso y de la auditoría. Si su versión
// (histórica) no se puede leer, el corte sigue con el texto genérico («Tu plan terminó…», `planId` null); la cobertura de AHORA sigue
// siendo estricta (el describe de la ola 11, arriba).
describe('ola 12 · una versión histórica ilegible no frena el corte', () => {
  const SIN_VERSION = 2_000_000_000 - (Number(stamp.slice(-6)) % 1_000_000) - 7

  it('una prueba vencida cuya versión no se lee: se corta, tier GRATIS, auditoría y aviso con el nombre genérico; el correo dice «Tu plan»', async () => {
    const venueId = await negocio()
    // Directo en la tabla (el escritor ya no la deja nacer con una versión que no existe), con la marca que pondría su escritor.
    const endsAt = new Date(Date.now() - 3 * DIA - MIN)
    const prueba = await prisma.contratoLocal.create({
      data: {
        venueId,
        tipo: 'PRUEBA',
        planId: 'PRO',
        ofertaNumero: SIN_VERSION,
        featureCodes: [...REPARTO_V1.PRO],
        seatCap: null,
        startsAt: new Date(endsAt.getTime() - 30 * DIA),
        endsAt,
        inicioProcesadoEn: new Date(endsAt.getTime() - 30 * DIA),
      },
    })
    await prisma.venue.update({ where: { id: venueId }, data: { conContratosNuevos: true, planTier: 'PRO' } })
    const fin = new Date(endsAt.getTime() + 3 * DIA)

    expect(await barrerNegocio(venueId, new Date())).toBe('A_GRATIS')

    expect((await fila(prueba.id)).endedAt).toEqual(fin)
    expect(await tier(venueId)).toBe('GRATIS')
    const auditoria = await pasosAGratis(venueId)
    expect(auditoria).toHaveLength(1)
    expect(auditoria[0].data).toMatchObject({ contratos: [prueba.id], fin: fin.toISOString(), planId: null })
    const paraFecha = diaLocal(fin, ZONA)
    expect(await avisos(venueId)).toEqual([
      expect.objectContaining({ tipo: 'PASO_A_GRATIS', paraFecha, planId: null, estado: 'PENDIENTE' }),
    ])

    expect(await mandarAviso(venueId, 'PASO_A_GRATIS', paraFecha)).toBe(true)
    expect(envio).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(envio.mock.calls[0][0])).toContain('Tu plan terminó y tu negocio pasó a Gratis.')

    // Repetirlo no hace nada: ya no queda nada vencido.
    expect(await barrerNegocio(venueId, new Date())).toBe('SIGUE')
    expect(await pasosAGratis(venueId)).toHaveLength(1)
  }, 30_000)
})

// Ola 13 (Codex b1d r13 #1): la vigente sólo hace falta para ordenar y nombrar a los candidatos. Un negocio al que ya no lo cubre nada
// (lo dicen las consultas) se corta aunque el catálogo vigente no se pueda leer; uno con algo que todavía lo cubre sigue esperando.
describe('ola 13 · el catálogo vigente roto no frena un corte sin cobertura', () => {
  const vigenteRota = () => (ofertaVigente as jest.Mock).mockRejectedValue(new Error('vigente rota'))

  it('nada vivo y la vigente rota: se corta, tier GRATIS, auditoría y aviso con el texto genérico', async () => {
    const venueId = await negocio()
    const prueba = await sembrar(venueId, { endsAt: new Date(Date.now() - 3 * DIA - MIN) })
    await conTierDeAntes(venueId)
    const fin = new Date(prueba.endsAt.getTime() + 3 * DIA)
    vigenteRota()

    expect(await barrerNegocio(venueId, new Date())).toBe('A_GRATIS')

    expect((await fila(prueba.id)).endedAt).toEqual(fin)
    expect(await tier(venueId)).toBe('GRATIS')
    const auditoria = await pasosAGratis(venueId)
    expect(auditoria).toHaveLength(1)
    // El nombre del plan que terminó se ordena con la vigente: sin ella, el genérico (ola 12).
    expect(auditoria[0].data).toMatchObject({ contratos: [prueba.id], fin: fin.toISOString(), planId: null })
    expect(await avisos(venueId)).toEqual([expect.objectContaining({ tipo: 'PASO_A_GRATIS', planId: null, estado: 'PENDIENTE' })])
  }, 30_000)

  it('algo que todavía lo cubre y la vigente rota: no se decide nada (LECTURA_INCOMPLETA) y la siguiente pasada lo repite', async () => {
    const venueId = await negocio()
    const prueba = await sembrar(venueId, { endsAt: new Date(Date.now() - 3 * DIA - MIN) })
    await sembrar(venueId, { tipo: 'CORTESIA', startsAt: new Date(Date.now() - DIA), endsAt: new Date(Date.now() + 20 * DIA) })
    vigenteRota()

    expect(await barrerNegocio(venueId, new Date())).toBe('LECTURA_INCOMPLETA')
    expect((await fila(prueba.id)).endedAt).toBeNull()
    expect(await pasosAGratis(venueId)).toHaveLength(0)
    expect(await avisos(venueId)).toHaveLength(0)
  }, 30_000)
})
