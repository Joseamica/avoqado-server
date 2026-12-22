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
// E7: el corte de un plan v2 pagado con tarjeta, con Stripe simulado (la consulta de candidatos, el diario de pasos, la auditoría, el
// apunte VENCIDO, el tier, el aviso y la PRÓRROGA de la espera, todo contra Postgres); el equipo lo recorta el vigilante 24 h después.
// E9 (spec ~328): «Quitar tarjeta» en sus 3 días cierra la suscripción como el corte (una sola cancelación en Stripe), el plan sigue hasta
// el fin de la gracia, la transferencia ya se puede pagar y el corte después no cancela otra vez.
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ofertaVigente } from '@/services/billing/planOffer'
import emailService from '@/services/email.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { diaLocal, mandarAviso } from '@/services/planesLibres/avisosDelPlan.service'
import { barrerNegocio, barrerVencidos } from '@/services/planesLibres/barrido.service'
import { endLapsedHybridContracts } from '@/services/launchCampaigns/hybridSeats'
import { quitarTarjeta } from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { instruirTransferencia } from '@/services/planesLibres/pagoManual/intentos.service'
import { fechaCorta } from '@/services/depositos/depositos.service'
import {
  crearContratoLocal,
  moverFinDelContratoLocal,
  terminarContratoLocal,
  type NuevoContratoLocal,
} from '@/services/planesLibres/contratoLocal.service'
import { planQueManda, tomarCandadosDelPlan } from '@/services/planesLibres/planQueManda'
import { vigilarNegocio } from '@/services/planesLibres/vigilante.service'
import { hybridHash } from '@/services/launchCampaigns/hybridProvider'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'
import { estreno, habiaEstreno } from '../depositos/depositos.fixture'

/** E7: Stripe en memoria (funciones simples: `restoreAllMocks` no las toca). Una suscripción que no conoce no existe. */
const mockStripe = {
  subs: new Map<string, { id: string; status: string }>(),
  facturas: new Map<string, { id: string; status: string; amount_paid: number }[]>(),
  /** Facturas que Stripe no deja anular (su cobro está en proceso). */
  noSeAnulan: new Set<string>(),
  /** E9: cada `subscriptions.cancel` que llegó a Stripe (la llave del paso no deja cancelar dos veces). */
  cancelaciones: [] as string[],
}
/** E9: el interruptor de planes libres, prendido sólo donde una prueba lo pide (la transferencia lo exige). */
let mockListos: boolean | undefined
jest.mock('@/services/billing/planesLibresListos', () => {
  const real = jest.requireActual('@/services/billing/planesLibresListos')
  return {
    ...real,
    get PLANES_LIBRES_LISTOS() {
      return mockListos ?? real.PLANES_LIBRES_LISTOS
    },
  }
})
jest.mock('@/services/stripe.service', () => {
  const factura = (id: string) => [...mockStripe.facturas.values()].flat().find(f => f.id === id)
  const suscripcion = (id: string) => {
    const s = mockStripe.subs.get(id)
    if (!s) throw Object.assign(new Error('No such subscription'), { type: 'StripeInvalidRequestError', code: 'resource_missing' })
    return s
  }
  return {
    stripe: {
      subscriptions: {
        retrieve: async (id: string) => ({ ...suscripcion(id) }),
        cancel: async (id: string) => {
          mockStripe.cancelaciones.push(id)
          return Object.assign(suscripcion(id), { status: 'canceled' })
        },
      },
      invoices: {
        list: async ({ subscription, limit }: { subscription: string; limit: number }) => {
          const todas = mockStripe.facturas.get(subscription) ?? []
          return { data: todas.slice(0, limit).map(f => ({ ...f })), has_more: todas.length > limit }
        },
        retrieve: async (id: string) => ({ ...factura(id) }),
        voidInvoice: async (id: string) => {
          if (mockStripe.noSeAnulan.has(id)) throw Object.assign(new Error('procesando'), { type: 'StripeInvalidRequestError' })
          return Object.assign(factura(id)!, { status: 'void' })
        },
      },
    },
    STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
    stripeAfirmaQueNoExiste: (e: { code?: string } | null) => e?.code === 'resource_missing',
  }
})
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
const ids = {
  orgs: [] as string[],
  venues: [] as string[],
  oferta: '',
  staff: [] as string[],
  purchases: [] as string[],
  campaign: '',
  publication: '',
}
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
  // E7: la compra, la publicación, el periodo y las concesiones híbridas son inmutables por trigger: se borran con los triggers apagados
  // SÓLO aquí y SÓLO por lo sembrado.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridPaymentPeriod.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridBillingOperation.deleteMany({ where: { purchaseId: { in: ids.purchases } } })
    await tx.hybridContract.deleteMany({ where: { venueId: { in: ids.venues } } })
    await tx.hybridPurchase.deleteMany({ where: { id: { in: ids.purchases } } })
    if (ids.publication) await tx.hybridOfferPublication.deleteMany({ where: { id: ids.publication } })
    if (ids.campaign) await tx.hybridCampaign.deleteMany({ where: { id: ids.campaign } })
  })
  if (ids.venues.length) {
    const deEstos = { venueId: { in: ids.venues } }
    await prisma.moneyAnomaly.deleteMany({ where: deEstos })
    await prisma.intentoDePago.deleteMany({ where: deEstos })
    await prisma.cobroAlVencer.deleteMany({ where: deEstos })
    await prisma.staffVenue.deleteMany({ where: deEstos })
    await prisma.avisoDelPlan.deleteMany({ where: deEstos })
    await prisma.activityLog.deleteMany({ where: deEstos })
    await prisma.capabilityGrant.deleteMany({ where: deEstos })
    await prisma.contratoLocal.deleteMany({ where: deEstos })
    await prisma.venueFeature.deleteMany({ where: deEstos })
    await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  }
  if (ids.orgs.length) await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  if (ids.oferta) await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  if (ids.staff.length) await prisma.staff.deleteMany({ where: { id: { in: ids.staff } } })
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

describe('E7 · el corte de un plan v2 pagado con tarjeta (Postgres de verdad, Stripe simulado)', () => {
  let quien: string
  beforeAll(async () => {
    quien = (await prisma.staff.create({ data: { email: `${unico('qa')}@example.test`, firstName: 'QA', lastName: 'E7' } })).id
    ids.staff.push(quien)
    const key = unico('pub').replace(/-/g, '')
    const definition = { schemaVersion: 1, kind: 'PLAN', planId: 'PRO' }
    const campaign = await prisma.hybridCampaign.create({
      data: {
        code: key,
        slug: key,
        name: key,
        draftDefinition: definition,
        startsAt: new Date(Date.now() - 90 * DIA),
        endsAt: new Date(Date.now() + 90 * DIA),
        capacity: 50,
        audience: 'ALL',
        createdById: quien,
      },
    })
    ids.campaign = campaign.id
    const publication = await prisma.hybridOfferPublication.create({
      data: {
        campaignId: campaign.id,
        version: 1,
        name: key,
        definition,
        definitionHash: 'e'.repeat(64),
        includedFeatureCodes: [...REPARTO_V1.PRO],
        createdById: quien,
        stripePriceId: `price_${key}`,
        stripeProductId: `prod_${key}`,
      },
    })
    ids.publication = publication.id
  })

  /**
   * Un negocio con un Pro v2 pagado con tarjeta, como lo deja la entrega: la compra, el contrato y (si `finDelPeriodo`) su último periodo
   * entregado (`in_vieja`), más la renovación que Stripe no pudo cobrar (`in_abierta`). `Venue.planTier` en PRO.
   */
  async function negocioV2(finDelPeriodo: Date | null) {
    const venueId = await negocio()
    await prisma.venue.update({ where: { id: venueId }, data: { planTier: 'PRO', conContratosNuevos: true } })
    const key = unico('v2').replace(/-/g, '')
    const sub = `sub_${key}`
    const compra = await prisma.hybridPurchase.create({
      data: {
        venueId,
        quotedById: quien,
        quote: { schemaVersion: 1, featureCodes: [] },
        quoteHash: key,
        quoteExpiresAt: new Date(Date.now() + DIA),
        status: 'COMPLETED',
        stripeSubscriptionId: sub,
        stripeCustomerId: `cus_${key}`,
      },
    })
    ids.purchases.push(compra.id)
    const contrato = await prisma.hybridContract.create({
      data: {
        venueId,
        purchaseId: compra.id,
        publicationId: ids.publication,
        stripeSubscriptionId: sub,
        stripeItemId: `si_${key}`,
        featureCodes: [...REPARTO_V1.PRO],
        planId: 'PRO',
        ofertaNumero: OFERTA,
        startsAt: new Date(Date.now() - 60 * DIA),
        paidThrough: finDelPeriodo,
      },
    })
    mockStripe.subs.set(sub, { id: sub, status: 'past_due' })
    mockStripe.facturas.set(sub, [
      { id: `in_vieja_${key}`, status: 'paid', amount_paid: 99900 },
      { id: `in_abierta_${key}`, status: 'open', amount_paid: 0 },
    ])
    if (finDelPeriodo)
      await prisma.hybridPaymentPeriod.create({
        data: {
          venueId,
          stripeSubscriptionId: sub,
          stripeInvoiceId: `in_vieja_${key}`,
          startsAt: new Date(finDelPeriodo.getTime() - 30 * DIA),
          endsAt: finDelPeriodo,
          fundedAmount: '999.00',
          composition: [{ contractId: contrato.id, itemId: `si_${key}`, featureCodes: [], amount: '999.00' }],
        },
      })
    return { venueId, compraId: compra.id, contratoId: contrato.id, sub, abierta: `in_abierta_${key}` }
  }

  /** El apunte de cobro al vencer del plan (PENDIENTE: la tarjeta se cobraría al vencer). */
  const apunte = (venueId: string) =>
    prisma.cobroAlVencer.create({
      data: {
        venueId,
        estado: 'PENDIENTE',
        planId: 'PRO',
        publicationId: ids.publication,
        intervalo: 'MONTHLY',
        importeCents: 99900,
        stripePaymentMethodId: 'pm_test',
        tarjetaMarca: 'visa',
        tarjetaUltimos4: '4242',
        setupIntentId: unico('seti'),
        revisionDeTarjeta: 0,
      },
    })

  /** Una dueña y tres meseros activos: uno más de los dos que caben en Gratis. */
  async function equipo(venueId: string) {
    for (const [i, role] of [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER].entries()) {
      const s = await prisma.staff.create({
        data: {
          email: `${unico('p')}@example.test`,
          firstName: `P${i}`,
          lastName: 'E7',
          lastLoginAt: new Date(Date.now() - (10 - i) * MIN),
        },
      })
      ids.staff.push(s.id)
      await prisma.staffVenue.create({ data: { staffId: s.id, venueId, role, active: true } })
    }
  }
  const activos = (venueId: string) => prisma.staffVenue.count({ where: { venueId, active: true, role: { not: StaffRole.SUPERADMIN } } })
  const contratoV2 = (id: string) => prisma.hybridContract.findUniqueOrThrow({ where: { id } })
  const paso = (purchaseId: string, step: string) =>
    prisma.hybridBillingOperation.findUnique({ where: { purchaseId_step: { purchaseId, step } } })
  const acciones = async (venueId: string) =>
    (await prisma.activityLog.findMany({ where: { venueId }, select: { action: true }, take: 50 })).map(a => a.action)

  it('A (su periodo acabó hace 4 días) se corta; B (hace 2 días) y C (sin periodo) no se tocan; el vigilante recorta a A una sola vez', async () => {
    const t0 = Date.now()
    const a = await negocioV2(new Date(t0 - 4 * DIA))
    const b = await negocioV2(new Date(t0 - 2 * DIA))
    const c = await negocioV2(null)
    const apunteA = await apunte(a.venueId)
    await equipo(a.venueId)

    const r = await barrerVencidos(new Date())

    expect(r.aGratis).toContain(a.venueId)
    for (const otro of [b, c]) {
      expect(r.aGratis).not.toContain(otro.venueId)
      expect(r.inicios).not.toContain(otro.venueId)
      expect(r.pospuestos.map(p => p.venueId)).not.toContain(otro.venueId)
      expect((await contratoV2(otro.contratoId)).endedAt).toBeNull()
      expect(await paso(otro.compraId, 'CANCEL_AT_CUT')).toBeNull()
      expect(mockStripe.subs.get(otro.sub)!.status).toBe('past_due')
      expect(await tier(otro.venueId)).toBe('PRO')
    }

    // A: cortado en el fin de su gracia, con la renovación anulada y la suscripción cancelada (anotado en el diario).
    expect((await contratoV2(a.contratoId)).endedAt).toEqual(new Date(t0 - DIA))
    expect(await paso(a.compraId, 'CANCEL_AT_CUT')).toMatchObject({ status: 'OBSERVED', providerId: a.sub })
    expect(mockStripe.subs.get(a.sub)!.status).toBe('canceled')
    expect(mockStripe.facturas.get(a.sub)!.find(f => f.id === a.abierta)!.status).toBe('void')
    expect(await acciones(a.venueId)).toEqual(expect.arrayContaining(['HYBRID_ACCESS_ENDED', 'PLAN_PASO_A_GRATIS']))
    expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: apunteA.id } })).toMatchObject({ estado: 'VENCIDO' })
    expect(await tier(a.venueId)).toBe('GRATIS')
    expect(await avisos(a.venueId)).toEqual([expect.objectContaining({ tipo: 'PASO_A_GRATIS', planId: 'PRO', estado: 'PENDIENTE' })])
    // El barrido no recorta (decisión 3 de D): lo hace el vigilante. La gracia acabó hace un día: recorta al tope de Gratis, una vez.
    expect(await activos(a.venueId)).toBe(4)
    expect(await vigilarNegocio(a.venueId)).toBe(true)
    expect(await activos(a.venueId)).toBe(2)
    expect(await vigilarNegocio(a.venueId)).toBe(false)
    expect(await activos(a.venueId)).toBe(2)

    // Otra pasada no vuelve a cortar ni a cancelar.
    await barrerVencidos(new Date())
    expect(await pasosAGratis(a.venueId)).toHaveLength(1)
  }, 60_000)

  // Codex P5 r5 #3: mientras el barrido no la corta, Stripe todavía puede cobrar la renovación: ni «Pasó a Gratis» ni «Regresa a…».
  it.each(['PASO_A_GRATIS', 'GRATIS_7D'] as const)(
    '🔴 %s: con su suscripción por cortar queda DESCARTADO; ya cortada, el de su corte sale',
    async tipo => {
      const a = await negocioV2(new Date(Date.now() - 4 * DIA))
      const antes = diaLocal(new Date(Date.now() - 9 * DIA), ZONA)
      await prisma.avisoDelPlan.create({ data: { venueId: a.venueId, tipo: 'PASO_A_GRATIS', paraFecha: antes, planId: 'PRO' } })
      expect(await mandarAviso(a.venueId, tipo, antes)).toBe(false)
      expect(envio).not.toHaveBeenCalled()
      expect((await avisos(a.venueId)).find(f => f.tipo === tipo)).toMatchObject({ estado: 'DESCARTADO', intentos: 0 })

      expect(await barrerNegocio(a.venueId, new Date())).toBe('A_GRATIS')
      expect(await mandarAviso(a.venueId, tipo, diaLocal(new Date(Date.now() - DIA), ZONA))).toBe(true)
      expect(envio).toHaveBeenCalledTimes(1)
    },
    60_000,
  )

  // Codex P5 r5 #3: el corte de un plan local se adelantaba a la suscripción que vencía mientras tanto, sin cerrarla en Stripe.
  it('🔴 la suscripción vence entre la primera lectura y el candado: no se corta nada; la siguiente pasada la cierra y corta todo, con UN aviso', async () => {
    const a = await negocioV2(new Date(Date.now() - 3 * DIA + HORA))
    const cortesia = await sembrar(a.venueId, { tipo: 'CORTESIA', endsAt: new Date(Date.now() - 3 * DIA - MIN) })
    const cobro = await apunte(a.venueId)
    // Es lo último que lee antes de pedir los candados: ahí se le acaba la gracia (el reloj salta 2 h).
    const deVerdad = prisma.contratoLocal.findFirst.bind(prisma.contratoLocal)
    jest.spyOn(prisma.contratoLocal, 'findFirst').mockImplementationOnce((async (q: never) => {
      const local = await deVerdad(q)
      const reloj = Date.now.bind(Date)
      jest.spyOn(Date, 'now').mockImplementation(() => reloj() + 2 * HORA)
      return local
    }) as never)

    expect(await barrerNegocio(a.venueId, new Date())).toBe('LECTURA_INCOMPLETA')

    expect((await fila(cortesia.id)).endedAt).toBeNull()
    expect((await contratoV2(a.contratoId)).endedAt).toBeNull()
    expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: cobro.id } })).toMatchObject({ estado: 'PENDIENTE' })
    expect(await pasosAGratis(a.venueId)).toEqual([])
    expect(await avisos(a.venueId)).toEqual([])
    expect(mockStripe.subs.get(a.sub)!.status).toBe('past_due')

    expect(await barrerNegocio(a.venueId, new Date())).toBe('A_GRATIS')

    expect(mockStripe.subs.get(a.sub)!.status).toBe('canceled')
    expect((await fila(cortesia.id)).endedAt).not.toBeNull()
    expect((await contratoV2(a.contratoId)).endedAt).not.toBeNull()
    expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: cobro.id } })).toMatchObject({ estado: 'VENCIDO' })
    expect(await pasosAGratis(a.venueId)).toHaveLength(1)
    expect(await avisos(a.venueId)).toEqual([expect.objectContaining({ tipo: 'PASO_A_GRATIS', estado: 'PENDIENTE' })])
  }, 60_000)

  // Codex P5 r6 #1: la historia no cabe en la página de Stripe ni en la lectura de periodos; se cruzan las más nuevas de cada lado.
  it('🔴 102 facturas (la más nueva sin pagar, 101 entregadas) → se anula sólo la pendiente, se cancela UNA vez y se corta', async () => {
    const a = await negocioV2(new Date(Date.now() - 4 * DIA))
    const ultimo = await prisma.hybridPaymentPeriod.findFirstOrThrow({ where: { venueId: a.venueId } })
    const [vieja, abierta] = mockStripe.facturas.get(a.sub)!
    const antes = Array.from({ length: 100 }, (_, i) => ({ id: `${vieja.id}_${i + 1}`, status: 'paid', amount_paid: 99900 }))
    mockStripe.facturas.set(a.sub, [abierta, vieja, ...antes])
    // Se escriben de la más vieja a la más nueva, y la última al final, como en la vida real.
    await prisma.hybridPaymentPeriod.delete({ where: { id: ultimo.id } })
    await prisma.hybridPaymentPeriod.createMany({
      data: [...antes.map((f, i) => ({ f, meses: i + 1 })).reverse(), { f: vieja, meses: 0 }].map(({ f, meses }) => ({
        ...ultimo,
        id: undefined,
        composition: ultimo.composition as object,
        stripeInvoiceId: f.id,
        startsAt: new Date(ultimo.startsAt.getTime() - meses * 30 * DIA),
        endsAt: new Date(ultimo.endsAt.getTime() - meses * 30 * DIA),
      })),
    })

    expect(await barrerNegocio(a.venueId, new Date())).toBe('A_GRATIS')

    expect(mockStripe.facturas.get(a.sub)!.filter(f => f.status === 'void')).toEqual([expect.objectContaining({ id: a.abierta })])
    expect(mockStripe.cancelaciones.filter(id => id === a.sub)).toHaveLength(1)
    expect((await contratoV2(a.contratoId)).endedAt).not.toBeNull()
    expect(await pasosAGratis(a.venueId)).toHaveLength(1)
  }, 60_000)

  // Ola r3 #5 (Codex b1e r2 #7): un solo escritor cierra un plan v2 al terminar su gracia. Antes, el conciliador de la compra lo cerraba
  // en su cancelAt + 3 días y el barrido ya no lo veía: sin «pasó a Gratis», sin VENCIDO del apunte y sin el tier.
  it('(ola r3 #5) con su cancelación ya en el contrato y la gracia vencida, el conciliador no lo cierra: lo corta el barrido, con su aviso', async () => {
    const t0 = Date.now()
    const a = await negocioV2(new Date(t0 - 4 * DIA))
    await prisma.hybridContract.update({ where: { id: a.contratoId }, data: { cancelAt: new Date(t0 - 4 * DIA) } })

    expect(await endLapsedHybridContracts(a.venueId, a.compraId)).toBe(0)
    expect((await contratoV2(a.contratoId)).endedAt).toBeNull()

    expect(await barrerNegocio(a.venueId, new Date())).toBe('A_GRATIS')
    expect((await contratoV2(a.contratoId)).endedAt).toEqual(new Date(t0 - DIA))
    expect(await tier(a.venueId)).toBe('GRATIS')
    expect(await acciones(a.venueId)).toEqual(expect.arrayContaining(['HYBRID_ACCESS_ENDED', 'PLAN_PASO_A_GRATIS']))
    expect(await avisos(a.venueId)).toEqual([expect.objectContaining({ tipo: 'PASO_A_GRATIS', planId: 'PRO', estado: 'PENDIENTE' })])
  }, 60_000)

  // Seguimiento r6 (punto 3, recorrido con Stripe TEST): la tarjeta del apunte se rechazó al vencer, la dueña no pagó en sus 3 días y
  // Stripe dejó la suscripción `incomplete_expired` con la factura anulada. Ese cobro YA tuvo desenlace: el corte lo cierra como a una
  // compra sin cobro anotado, sin caso de dinero. Sólo un cobro sin resultado (`UNKNOWN` o `PENDING`) sigue abriendo su caso.
  async function apunteRechazadoSinPagar(estadoDelCobro: 'OBSERVED' | 'UNKNOWN') {
    const venueId = await negocio()
    await prisma.venue.update({ where: { id: venueId }, data: { planTier: 'PRO', conContratosNuevos: true } })
    const t0 = Date.now()
    await sembrar(venueId, { endsAt: new Date(t0 - 3 * DIA - MIN) })
    const key = unico('rz').replace(/-/g, '')
    const [sub, cus, factura] = [`sub_${key}`, `cus_${key}`, `in_${key}`]
    const cobro = await apunte(venueId)
    const compra = await prisma.hybridPurchase.create({
      data: {
        venueId,
        quotedById: quien,
        quote: { schemaVersion: 1, featureCodes: [] },
        quoteHash: key,
        quoteExpiresAt: new Date(t0 - 2 * DIA),
        status: 'PAYMENT_PENDING',
        acceptedAt: new Date(t0 - 3 * DIA),
        paymentExpiresAt: new Date(t0 - 3 * DIA + 23 * HORA),
        stripeSubscriptionId: sub,
        stripeCustomerId: cus,
        cobroAlVencerId: cobro.id,
        cobroSinLaDuena: true,
        importeMaximoCents: 99900,
      },
    })
    ids.purchases.push(compra.id)
    await prisma.cobroAlVencer.update({ where: { id: cobro.id }, data: { estado: 'FALLO', purchaseId: compra.id } })
    const contrato = await prisma.hybridContract.create({
      data: {
        venueId,
        purchaseId: compra.id,
        publicationId: ids.publication,
        stripeSubscriptionId: sub,
        stripeItemId: `si_${key}`,
        featureCodes: [...REPARTO_V1.PRO],
        planId: 'PRO',
        ofertaNumero: OFERTA,
        startsAt: new Date(t0 - 3 * DIA),
      },
    })
    const pedido = { invoice: factura, payment_method: 'pm_test', off_session: true }
    await prisma.hybridBillingOperation.create({
      data: {
        purchaseId: compra.id,
        step: 'PAY_INVOICE',
        request: pedido,
        requestHash: hybridHash(pedido),
        status: estadoDelCobro,
        providerId: estadoDelCobro === 'OBSERVED' ? factura : null,
      },
    })
    mockStripe.subs.set(sub, {
      id: sub,
      status: 'incomplete_expired',
      customer: cus,
      metadata: { hybridPurchaseId: compra.id, venueId },
    } as { id: string; status: string })
    mockStripe.facturas.set(sub, [{ id: factura, status: 'void', amount_paid: 0 }])
    return { venueId, compraId: compra.id, contratoId: contrato.id, apunteId: cobro.id, sub }
  }
  const casosDelCobro = (compraId: string) =>
    prisma.moneyAnomaly.count({ where: { stripeEventId: `prorroga-sin-fin:${compraId}`, category: 'PLAN_COBRO_SIN_DESENLACE' } })

  it('(seguimiento r6) rechazada, sin pagar en sus 3 días y anulada por Stripe → Gratis con la compra cerrada, sin caso de dinero', async () => {
    const a = await apunteRechazadoSinPagar('OBSERVED')

    expect(await barrerNegocio(a.venueId, new Date())).toBe('A_GRATIS')

    expect(await casosDelCobro(a.compraId)).toBe(0)
    expect(await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: a.compraId } })).toMatchObject({ status: 'CANCELLED' })
    expect((await contratoV2(a.contratoId)).endedAt).not.toBeNull()
    expect(await paso(a.compraId, 'CANCEL_UNPAID_SUBSCRIPTION')).toMatchObject({ status: 'OBSERVED', providerId: a.sub })
    // Stripe ya la había cerrado: no se le manda otra cancelación.
    expect(mockStripe.cancelaciones).not.toContain(a.sub)
    expect(await prisma.cobroAlVencer.findUniqueOrThrow({ where: { id: a.apunteId } })).toMatchObject({ estado: 'VENCIDO' })
    expect(await tier(a.venueId)).toBe('GRATIS')
    expect(await acciones(a.venueId)).toEqual(expect.arrayContaining(['HYBRID_PURCHASE_CANCELLED', 'PLAN_PASO_A_GRATIS']))
  }, 60_000)

  it('(seguimiento r6, regresión) el mismo cobro SIN resultado anotado (UNKNOWN) pasado su plazo → caso de dinero y el corte, sin cerrar la compra', async () => {
    const a = await apunteRechazadoSinPagar('UNKNOWN')

    expect(await barrerNegocio(a.venueId, new Date())).toBe('A_GRATIS')

    expect(await casosDelCobro(a.compraId)).toBe(1)
    expect(await prisma.hybridPurchase.findUniqueOrThrow({ where: { id: a.compraId } })).toMatchObject({ status: 'PAYMENT_PENDING' })
    expect(await paso(a.compraId, 'CANCEL_UNPAID_SUBSCRIPTION')).toBeNull()
    expect(await tier(a.venueId)).toBe('GRATIS')
  }, 60_000)

  describe('E9 · «Quitar tarjeta» en sus 3 días (spec ~328)', () => {
    const SPEI = ['SPEI_RECIPIENT_BENEFICIARY', 'SPEI_RECIPIENT_CLABE', 'SPEI_RECIPIENT_RFC', 'SPEI_RECIPIENT_BANK'] as const
    const antes: Partial<Record<(typeof SPEI)[number], string | undefined>> = {}
    beforeEach(() => {
      mockStripe.cancelaciones.length = 0
      for (const k of SPEI) antes[k] = process.env[k]
    })
    afterEach(() => {
      mockListos = undefined
      for (const k of SPEI)
        if (antes[k] === undefined) delete process.env[k]
        else process.env[k] = antes[k]
    })

    it('anula la renovación y cancela UNA vez; el plan sigue hasta el fin de la gracia; el corte después no cancela otra vez', async () => {
      const finDelPeriodo = new Date(Date.now() - 2 * DIA)
      const finDeLaGracia = new Date(finDelPeriodo.getTime() + 3 * DIA)
      const a = await negocioV2(finDelPeriodo)

      const r = await quitarTarjeta(a.venueId, quien)

      expect(r.mensaje).toBe(`Listo. No volveremos a intentar el cobro. Tu plan sigue hasta el ${fechaCorta(finDeLaGracia, ZONA)}`)
      expect(mockStripe.facturas.get(a.sub)!.find(f => f.id === a.abierta)!.status).toBe('void')
      expect(mockStripe.subs.get(a.sub)!.status).toBe('canceled')
      expect(mockStripe.cancelaciones).toEqual([a.sub])
      // Con la llave del corte: el barrido la va a encontrar ya hecha.
      expect(await paso(a.compraId, 'CANCEL_AT_CUT')).toMatchObject({ status: 'OBSERVED', providerId: a.sub })
      expect(await acciones(a.venueId)).toContain('TARJETA_DEL_PLAN_QUITADA')
      // El plan sigue: el contrato abierto, el tier y lo que manda, hasta el último minuto de la gracia.
      expect((await contratoV2(a.contratoId)).endedAt).toBeNull()
      expect(await tier(a.venueId)).toBe('PRO')
      for (const cuando of [new Date(), new Date(finDeLaGracia.getTime() - MIN)])
        expect(await planQueManda(a.venueId, cuando)).toMatchObject({ fuente: 'HIBRIDO', planId: 'PRO', contratoId: a.contratoId })
      // Una pasada antes del fin de la gracia no corta nada.
      expect(await barrerNegocio(a.venueId, new Date())).toBe('SIGUE')
      expect((await contratoV2(a.contratoId)).endedAt).toBeNull()

      // En el fin de la gracia, el corte: sin otra cancelación en Stripe.
      expect(await barrerNegocio(a.venueId, new Date(finDeLaGracia.getTime() + MIN))).toBe('A_GRATIS')
      expect(mockStripe.cancelaciones).toEqual([a.sub])
      expect((await contratoV2(a.contratoId)).endedAt).toEqual(finDeLaGracia)
      expect(await tier(a.venueId)).toBe('GRATIS')
      expect(await acciones(a.venueId)).toEqual(expect.arrayContaining(['HYBRID_ACCESS_ENDED', 'PLAN_PASO_A_GRATIS']))
    }, 60_000)

    it('después de quitarla, la transferencia ya se puede pagar (Stripe ya no cobra el plan)', async () => {
      const a = await negocioV2(new Date(Date.now() - 2 * DIA))
      await quitarTarjeta(a.venueId, quien)
      mockListos = true
      Object.assign(process.env, {
        SPEI_RECIPIENT_BENEFICIARY: 'Beneficiario de prueba',
        SPEI_RECIPIENT_CLABE: '000000000000000000',
        SPEI_RECIPIENT_RFC: 'XAXX010101000',
        SPEI_RECIPIENT_BANK: 'Banco de prueba',
      })

      // B (founder, 20-dic): la transferencia sólo existe con el registro de depósitos estrenado (fila global: se pone y se regresa).
      const habia = await habiaEstreno()
      await estreno(true)
      try {
        const r = await instruirTransferencia(a.venueId, quien, { motivo: 'RENOVAR', planId: 'PRO', opcion: 'MES' })

        expect(r.intento).toMatchObject({ venueId: a.venueId, motivo: 'RENOVAR', estado: 'INSTRUIDO' })
        expect(await acciones(a.venueId)).toContain('PLAN_TRANSFERENCIA_INSTRUIDA')
      } finally {
        await estreno(habia)
      }
    }, 60_000)

    it('con el cobro de la renovación en proceso: 409 COBRO_EN_CURSO y no se cancela nada', async () => {
      const a = await negocioV2(new Date(Date.now() - 2 * DIA))
      mockStripe.noSeAnulan.add(a.abierta)
      try {
        await expect(quitarTarjeta(a.venueId, quien)).rejects.toMatchObject({
          statusCode: 409,
          code: 'COBRO_EN_CURSO',
          message: 'Estamos cobrando tu plan: espera un momento y vuelve a intentarlo.',
        })
      } finally {
        mockStripe.noSeAnulan.delete(a.abierta)
      }
      expect(mockStripe.subs.get(a.sub)!.status).toBe('past_due')
      expect(mockStripe.cancelaciones).toEqual([])
      expect(await paso(a.compraId, 'CANCEL_AT_CUT')).toBeNull()
      expect((await contratoV2(a.contratoId)).endedAt).toBeNull()
    }, 60_000)
  })

  it('🔴 la dueña paga dentro de las 24 h del corte → el vigilante nunca recorta', async () => {
    const t0 = Date.now()
    // La gracia acabó hace 2 h: el corte es de hace 2 h.
    const d = await negocioV2(new Date(t0 - 3 * DIA - 2 * HORA))
    await equipo(d.venueId)
    expect(await barrerNegocio(d.venueId, new Date())).toBe('A_GRATIS')
    expect(await vigilarNegocio(d.venueId)).toBe(false)
    expect(await activos(d.venueId)).toBe(4)
    // Paga un plan sin límite de usuarios antes de que pasen las 24 h; un día después, el vigilante no toca a nadie.
    await sembrar(d.venueId, { tipo: 'PREPAGO', startsAt: new Date(), endsAt: new Date(Date.now() + 30 * DIA) })
    expect(await vigilarNegocio(d.venueId, new Date(t0 + 30 * HORA))).toBe(false)
    expect(await activos(d.venueId)).toBe(4)
  }, 60_000)

  it('Stripe no deja anular la renovación (su cobro está en proceso) → COBRO_EN_PROCESO con una PRÓRROGA de verdad: pasa sus CHECK, nombra su origen y trae sus concesiones', async () => {
    const e = await negocioV2(new Date(Date.now() - 4 * DIA))
    mockStripe.noSeAnulan.add(e.abierta)

    expect(await barrerNegocio(e.venueId, new Date())).toBe('COBRO_EN_PROCESO')

    expect(mockStripe.subs.get(e.sub)!.status).toBe('past_due')
    expect((await contratoV2(e.contratoId)).endedAt).toBeNull()
    const prorroga = await prisma.contratoLocal.findFirstOrThrow({ where: { venueId: e.venueId, tipo: 'PRORROGA' } })
    expect(prorroga).toMatchObject({ prorrogaDe: e.contratoId, planId: 'PRO', ofertaNumero: OFERTA, endedAt: null })
    expect(prorroga.endsAt.getTime() - prorroga.startsAt.getTime()).toBe(2 * HORA)
    const concesiones = await prisma.capabilityGrant.findMany({ where: { localContractId: prorroga.id }, take: 50 })
    expect(concesiones.length).toBeGreaterThan(0)
    expect(concesiones.map(g => g.featureCode).sort()).toEqual([...new Set(prorroga.featureCodes)].sort())
    expect(await tier(e.venueId)).toBe('PRO')
  }, 60_000)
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
