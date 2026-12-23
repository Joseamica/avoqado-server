// Planes libres D4 (revisión): un correo del plan sale UNA vez contra Postgres de verdad. Dos llamadas a la vez para el mismo aviso
// mandan uno; un apartado de hace 1 min se respeta y uno de hace 6 min se retoma (el apartado mide el reloj real, no el `ahora` de la
// pasada); un aviso que ya no aplica queda DESCARTADO sin mandar; y con un Pro clásico que sigue después de una cortesía Premium local
// no hay «vence» (Codex b1d r2 #5). Codex b1d r4 #2: un prepago que empieza dentro de la gracia de la cortesía (hueco de 2 días) no recibe
// «vence»; con un hueco de 4 días, sí. Codex b1d r5 #2: corregir el fin fuera de la pasada (p. ej. a las 21:00) para que termine hoy deja el
// VENCE_HOY PENDIENTE al momento y el reintento de 5 min lo manda; a una fecha lejana, nada. Codex P5 r2 #1: a quien está comprando un plan
// no le llega «Regresa a…». Sólo se simulan el envío a Resend, la destinataria y la oferta vigente.
import type { VenueStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ofertaVigente } from '@/services/billing/planOffer'
import emailService from '@/services/email.service'
import { crearContratoLocal, terminarContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { diaLocal, mandarAviso, registrarAvisoDelDia, reintentarAvisosPendientes } from '@/services/planesLibres/avisosDelPlan.service'
import { corregirFin } from '@/services/planesLibres/cortesia.service'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaVigente: jest.fn(),
}))
jest.mock('@/services/access/planNotification.service', () => ({
  ...jest.requireActual('@/services/access/planNotification.service'),
  resolvePlanNotificationTarget: jest.fn(),
}))

const stamp = `${Date.now()}${process.pid}`
const MIN = 60_000
const DIA = 86_400_000
const ZONA = 'America/Mexico_City'
const OFERTA = 900_000 + (Date.now() % 90_000)
let n = 0
const ids = { orgs: [] as string[], venues: [] as string[], oferta: '', features: [] as string[], staff: '' }
let envio: jest.SpyInstance

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'd4-test' },
  })
  ids.oferta = v.id
  ids.staff = (await prisma.staff.create({ data: { email: `su-d4${stamp}@example.test`, firstName: 'Su', lastName: 'Per' } })).id
})

beforeEach(() => {
  ;(ofertaVigente as jest.Mock).mockResolvedValue({
    number: OFERTA,
    versionId: ids.oferta,
    definition: definicionV2DePrueba(),
    respaldo: false,
  })
  ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({
    email: 'duena@example.test',
    locale: 'es',
    venueName: 'Negocio de prueba',
    ownerName: null,
  })
  // Resend tarda un poco: así las dos llamadas de (a) están en vuelo a la vez.
  envio = jest
    .spyOn(emailService, 'sendEmail')
    .mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(true), 300)) as Promise<boolean>)
})

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  if (ids.venues.length) {
    const deEstos = { venueId: { in: ids.venues } }
    await prisma.avisoDelPlan.deleteMany({ where: deEstos })
    await prisma.toqueDeFuncionCerrada.deleteMany({ where: deEstos })
    await prisma.activityLog.deleteMany({ where: deEstos })
    await prisma.capabilityGrant.deleteMany({ where: deEstos })
    await prisma.cobroAlVencer.deleteMany({ where: deEstos })
    await prisma.contratoLocal.deleteMany({ where: deEstos })
    await prisma.venueFeature.deleteMany({ where: deEstos })
    // La compra es inmutable por trigger: se borra con los triggers apagados SÓLO aquí y SÓLO lo sembrado.
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.hybridPurchase.deleteMany({ where: deEstos })
    })
    await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  }
  if (ids.orgs.length) await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  if (ids.features.length) await prisma.feature.deleteMany({ where: { id: { in: ids.features } } })
  if (ids.oferta) await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  if (ids.staff) await prisma.staff.delete({ where: { id: ids.staff } })
  await prisma.$disconnect()
})

/** Un negocio sin plan (Gratis). */
async function negocio(): Promise<string> {
  const id = `neg-d4${stamp}-${++n}`
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, timezone: ZONA } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue.id
}

/** Un negocio con un plan local (Básico, si no se dice otro) que termina dentro de `diasParaElFin` días (a esta misma hora). */
async function negocioConPlan(
  diasParaElFin: number,
  plan: { planId: string; featureCodes: string[]; tipo?: 'PREPAGO' } = { planId: 'BASICO_2', featureCodes: ['LOYALTY_PROGRAM'] },
) {
  const venueId = await negocio()
  const endsAt = new Date(Date.now() + diasParaElFin * DIA)
  const contrato = await prisma.$transaction(tx =>
    crearContratoLocal(tx, {
      venueId,
      tipo: 'CORTESIA',
      ofertaNumero: OFERTA,
      ...plan,
      seatCap: 3,
      startsAt: new Date(Date.now() - DIA),
      endsAt,
    }),
  )
  return { venueId, endsAt, contrato }
}

const filas = (venueId: string) => prisma.avisoDelPlan.findMany({ where: { venueId }, take: 10 })

describe('D4 · el correo del plan sale una vez (Postgres de verdad)', () => {
  it('(a) dos llamadas a la vez para el mismo aviso: un solo envío y una fila ENVIADO', async () => {
    const { venueId, endsAt } = await negocioConPlan(7)
    const paraFecha = diaLocal(endsAt, ZONA)

    const resultados = await Promise.all([mandarAviso(venueId, 'VENCE_7D', paraFecha), mandarAviso(venueId, 'VENCE_7D', paraFecha)])

    expect(resultados.sort()).toEqual([false, true])
    expect(envio).toHaveBeenCalledTimes(1)
    const todas = await filas(venueId)
    expect(todas).toHaveLength(1)
    const [fila] = todas
    expect(fila).toMatchObject({ tipo: 'VENCE_7D', paraFecha, estado: 'ENVIADO', intentos: 0 })
    expect(envio.mock.calls[0][0]).toMatchObject({ idempotencyKey: `aviso-${fila.id}` })
  }, 30_000)

  it('(b) un apartado de hace 1 min no se retoma; uno de hace 6 min sí, y con la misma llave', async () => {
    const { venueId, endsAt } = await negocioConPlan(7)
    const paraFecha = diaLocal(endsAt, ZONA)
    // Ola 6: el escritor del plan ya registró este aviso al crearlo (en su transacción); aquí sólo se aparta hace 1 min.
    const fila = await prisma.avisoDelPlan.upsert({
      where: { venueId_tipo_paraFecha: { venueId, tipo: 'VENCE_7D', paraFecha } },
      create: { venueId, tipo: 'VENCE_7D', paraFecha, reclamadoEn: new Date(Date.now() - 1 * MIN) },
      update: { reclamadoEn: new Date(Date.now() - 1 * MIN) },
    })

    expect(await mandarAviso(venueId, 'VENCE_7D', paraFecha)).toBe(false)
    expect(envio).not.toHaveBeenCalled()
    expect(await prisma.avisoDelPlan.findUniqueOrThrow({ where: { id: fila.id } })).toMatchObject({
      estado: 'PENDIENTE',
      reclamadoEn: fila.reclamadoEn,
    })

    await prisma.avisoDelPlan.update({ where: { id: fila.id }, data: { reclamadoEn: new Date(Date.now() - 6 * MIN) } })
    const antes = Date.now()
    expect(await mandarAviso(venueId, 'VENCE_7D', paraFecha)).toBe(true)
    expect(envio).toHaveBeenCalledTimes(1)
    expect(envio.mock.calls[0][0]).toMatchObject({ idempotencyKey: `aviso-${fila.id}` })
    const despues = await prisma.avisoDelPlan.findUniqueOrThrow({ where: { id: fila.id } })
    expect(despues.estado).toBe('ENVIADO')
    // Lo apartó con el reloj de ese momento.
    expect(despues.reclamadoEn!.getTime()).toBeGreaterThanOrEqual(antes - 1000)
  }, 30_000)

  it('(c) un aviso que ya no aplica (el plan ya se pagó y termina en 37 días) queda DESCARTADO sin mandar', async () => {
    const { venueId, endsAt } = await negocioConPlan(37)
    // El aviso de «vence en 7 días» que se registró cuando el plan terminaba 30 días antes.
    const paraFecha = diaLocal(new Date(endsAt.getTime() - 30 * DIA), ZONA)

    expect(await mandarAviso(venueId, 'VENCE_7D', paraFecha)).toBe(false)
    expect(envio).not.toHaveBeenCalled()
    expect(await filas(venueId)).toEqual([expect.objectContaining({ tipo: 'VENCE_7D', paraFecha, estado: 'DESCARTADO', intentos: 0 })])
  }, 30_000)

  it('(d) una cortesía Premium local que termina en 7 días sobre un Pro clásico (fila PLAN_PRO): no hay «vence», queda DESCARTADO (Codex b1d r2 #5)', async () => {
    const { venueId, endsAt } = await negocioConPlan(7, { planId: 'PREMIUM', featureCodes: [...REPARTO_V1.PREMIUM] })
    let pro = await prisma.feature.findUnique({ where: { code: 'PLAN_PRO' } })
    if (!pro) {
      pro = await prisma.feature.create({ data: { code: 'PLAN_PRO', name: 'PLAN_PRO', category: 'OPERATIONS', monthlyPrice: 999 } })
      ids.features.push(pro.id)
    }
    await prisma.venueFeature.create({
      data: { venueId, featureId: pro.id, active: true, monthlyPrice: 0, startDate: new Date(Date.now() - DIA) },
    })
    const paraFecha = diaLocal(endsAt, ZONA)

    expect(await mandarAviso(venueId, 'VENCE_7D', paraFecha)).toBe(false)
    expect(envio).not.toHaveBeenCalled()
    expect(await filas(venueId)).toEqual([expect.objectContaining({ tipo: 'VENCE_7D', paraFecha, estado: 'DESCARTADO' })])
  }, 30_000)

  it.each([
    [2, false],
    [4, true],
  ])(
    '(e) la cortesía termina en 7 días y un prepago ya pagado empieza %i días después: VENCE_7D sale = %s (Codex b1d r4 #2)',
    async (hueco, sale) => {
      const { venueId, endsAt } = await negocioConPlan(7)
      const inicio = new Date(endsAt.getTime() + hueco * DIA)
      await prisma.$transaction(tx =>
        crearContratoLocal(tx, {
          venueId,
          tipo: 'PREPAGO',
          planId: 'BASICO_2',
          ofertaNumero: OFERTA,
          featureCodes: ['LOYALTY_PROGRAM'],
          seatCap: 3,
          startsAt: inicio,
          endsAt: new Date(inicio.getTime() + 30 * DIA),
        }),
      )
      const paraFecha = diaLocal(endsAt, ZONA)

      expect(await mandarAviso(venueId, 'VENCE_7D', paraFecha)).toBe(sale)
      expect(envio).toHaveBeenCalledTimes(sale ? 1 : 0)
      expect(await filas(venueId)).toEqual([
        expect.objectContaining({ tipo: 'VENCE_7D', paraFecha, estado: sale ? 'ENVIADO' : 'DESCARTADO' }),
      ])
    },
    30_000,
  )

  it('(f) corregir el fin fuera de la pasada (p. ej. a las 21:00) para que termine hoy: el VENCE_HOY queda PENDIENTE al momento y el reintento de 5 min lo manda (Codex b1d r5 #2)', async () => {
    const { venueId, contrato } = await negocioConPlan(30)
    const hasta = new Date(Date.now() + 2 * MIN)
    // A dos minutos de la medianoche de la zona, «termina hoy» cae mañana: entonces el que toca es el de 1 día.
    const tipo = diaLocal(hasta, ZONA).getTime() === diaLocal(new Date(), ZONA).getTime() ? 'VENCE_HOY' : 'VENCE_1D'

    await corregirFin(contrato.id, ids.staff, { hasta, revision: contrato.revision, motivo: 'se acordó terminar hoy' })

    expect(envio).not.toHaveBeenCalled()
    expect(await filas(venueId)).toEqual([expect.objectContaining({ tipo, paraFecha: diaLocal(hasta, ZONA), estado: 'PENDIENTE' })])

    expect(await reintentarAvisosPendientes(new Date())).toBeGreaterThanOrEqual(1)
    const [fila] = await filas(venueId)
    expect(fila).toMatchObject({ tipo, estado: 'ENVIADO' })
    expect(envio).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: `aviso-${fila.id}` }))
  }, 30_000)

  it('(g) corregir el fin a una fecha lejana (20 días): ningún aviso (Codex b1d r5 #2)', async () => {
    const { venueId, contrato } = await negocioConPlan(30)

    await corregirFin(contrato.id, ids.staff, { hasta: new Date(Date.now() + 20 * DIA), revision: contrato.revision, motivo: 'otra fecha' })

    expect(await filas(venueId)).toEqual([])
    expect(envio).not.toHaveBeenCalled()
  }, 30_000)
})

// Codex P5 r2 #1: la dueña en Gratis volvió a contratar y dejó a medias el pago: ese día no se le pide que regrese.
// B4 P6 (founder, 22-dic): una sucursal suspendida no cobra su plan ni enseña dónde pagarlo: ni se le promete el cobro ni se le pide.
describe('«Tu tarjeta se cobrará…», «Tu plan vence…» y la sucursal suspendida', () => {
  const conTarjeta = async () => {
    const { venueId, endsAt } = await negocioConPlan(7)
    await prisma.cobroAlVencer.create({
      data: {
        venueId,
        planId: 'BASICO_2',
        publicationId: 'pub_d4',
        intervalo: 'MONTHLY',
        importeCents: 57884,
        stripePaymentMethodId: 'pm_d4',
        tarjetaMarca: 'visa',
        tarjetaUltimos4: '4242',
        setupIntentId: `seti-${venueId}`,
        revisionDeTarjeta: 1,
      },
    })
    return { venueId, dia: diaLocal(endsAt, ZONA) }
  }
  const estado = (id: string, status: VenueStatus) => prisma.venue.update({ where: { id }, data: { status } })
  const asuntos = () => envio.mock.calls.map(([c]) => String(c.subject))

  it('operativa: sale', async () => {
    const { venueId, dia } = await conTarjeta()
    await expect(mandarAviso(venueId, 'VENCE_7D', dia)).resolves.toBe(true)
    expect(asuntos()).toEqual([expect.stringMatching(/^Tu tarjeta se cobrará el /)])
  })

  it.each(['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'] as const)(
    '%s después de registrarse: no sale; reactivada ese mismo día, sí',
    async status => {
      const { venueId, dia } = await conTarjeta()
      await estado(venueId, status)
      await expect(mandarAviso(venueId, 'VENCE_7D', dia)).resolves.toBe(false)
      expect(await filas(venueId)).toEqual([expect.objectContaining({ estado: 'DESCARTADO' })])
      expect(asuntos()).toEqual([])

      await estado(venueId, 'ACTIVE')
      await registrarAvisoDelDia(venueId, new Date())
      await expect(mandarAviso(venueId, 'VENCE_7D', dia)).resolves.toBe(true)
      expect(asuntos()).toHaveLength(1)
    },
  )

  it('suspendida: la pasada del día no lo registra', async () => {
    const { venueId } = await conTarjeta()
    await prisma.avisoDelPlan.deleteMany({ where: { venueId } })
    await estado(venueId, 'SUSPENDED')
    await registrarAvisoDelDia(venueId, new Date())
    expect(await filas(venueId)).toEqual([])
  })

  it.each([
    ['VENCE_7D', 7],
    ['VENCE_1D', 1],
    ['VENCE_HOY', 0],
  ] as const)('suspendida y sin tarjeta guardada: «Tu plan vence…» no sale (%s); reactivada ese mismo día, sí', async (tipo, dias) => {
    const { venueId, endsAt } = await negocioConPlan(dias)
    const dia = diaLocal(endsAt, ZONA)
    await estado(venueId, 'SUSPENDED')
    await expect(mandarAviso(venueId, tipo, dia)).resolves.toBe(false)
    expect(await filas(venueId)).toEqual([expect.objectContaining({ tipo, estado: 'DESCARTADO' })])
    expect(asuntos()).toEqual([])

    await estado(venueId, 'ACTIVE')
    await registrarAvisoDelDia(venueId, new Date())
    await expect(mandarAviso(venueId, tipo, dia)).resolves.toBe(true)
    expect(asuntos()).toEqual([expect.stringMatching(/^Tu plan vence /)])
  })
})

describe('🔴 GRATIS_7D: qué compra cuenta como «está comprando», con filas de verdad', () => {
  it.each([
    ['su compra ACCEPTED', 'DESCARTADO'],
    ['su compra EXPIRED (no terminó de pagar)', 'ENVIADO'],
    ['la compra ACCEPTED de otro negocio', 'ENVIADO'],
  ])(
    '%s: %s',
    async (cual, estado) => {
      const venueId = await negocio()
      await prisma.hybridPurchase.create({
        data: {
          venueId: cual.startsWith('su compra') ? venueId : await negocio(),
          quotedById: stamp,
          quote: {},
          quoteHash: stamp,
          quoteExpiresAt: new Date(Date.now() + DIA),
          status: cual.includes('EXPIRED') ? 'EXPIRED' : 'ACCEPTED',
        },
      })
      const paraFecha = diaLocal(new Date(Date.now() - 7 * DIA), ZONA)
      await prisma.avisoDelPlan.create({ data: { venueId, tipo: 'PASO_A_GRATIS', paraFecha, planId: 'BASICO_2', estado: 'ENVIADO' } })

      expect(await mandarAviso(venueId, 'GRATIS_7D', paraFecha)).toBe(estado === 'ENVIADO')

      expect(envio).toHaveBeenCalledTimes(estado === 'ENVIADO' ? 1 : 0)
      expect((await filas(venueId)).find(f => f.tipo === 'GRATIS_7D')).toMatchObject({ estado, intentos: 0 })
    },
    30_000,
  )
})

// Codex P5 r5 #2 B: el plan se leía con la hora de cuando se apartó el correo; un cambio de plan entre medio (la pasada le pregunta a Stripe
// antes) dejaba fuera al viejo, ya terminado, y al nuevo, que empieza después de esa hora: «Regresa a…» a quien nunca dejó de tener plan.
it('🔴 GRATIS_7D: cambia de un prepago a otro después de apartar el correo y antes de armarlo: DESCARTADO', async () => {
  const { venueId, contrato } = await negocioConPlan(30, { planId: 'BASICO_2', featureCodes: ['LOYALTY_PROGRAM'], tipo: 'PREPAGO' })
  const paraFecha = diaLocal(new Date(Date.now() - 7 * DIA), ZONA)
  await prisma.avisoDelPlan.create({ data: { venueId, tipo: 'PASO_A_GRATIS', paraFecha, planId: 'BASICO_2', estado: 'ENVIADO' } })
  const deVerdad = prisma.hybridPurchase.findFirst.bind(prisma.hybridPurchase)
  const primeraLectura = jest.spyOn(prisma.hybridPurchase, 'findFirst').mockImplementationOnce((async (q: never) => {
    await prisma.$transaction(tx => terminarContratoLocal(tx, contrato.id, new Date()))
    await new Promise(r => setTimeout(r, 5)) // el nuevo empieza, sin duda, después de cualquier hora tomada antes del cambio
    await prisma.$transaction(tx =>
      crearContratoLocal(tx, {
        venueId,
        tipo: 'PREPAGO',
        planId: 'PRO',
        ofertaNumero: OFERTA,
        featureCodes: [...REPARTO_V1.PRO],
        seatCap: null,
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 30 * DIA),
      }),
    )
    return deVerdad(q)
  }) as never)

  expect(await mandarAviso(venueId, 'GRATIS_7D', paraFecha)).toBe(false)

  expect(primeraLectura).toHaveBeenCalled()
  expect(envio).not.toHaveBeenCalled()
  expect((await filas(venueId)).find(f => f.tipo === 'GRATIS_7D')).toMatchObject({ estado: 'DESCARTADO', intentos: 0 })
}, 30_000)

// Ola 11 (Codex b1d r11 #2): con un contrato vivo cuya versión no se puede leer, ningún correo del plan se decide con esa lectura: no se
// registra uno nuevo y uno PENDIENTE no sale (sigue PENDIENTE para el reintento de 5 min, sin quedar DESCARTADO).
describe('ola 11 · ningún correo con una lectura incompleta', () => {
  const SIN_VERSION = 2_000_000_000 - 3 - (Number(stamp.slice(-6)) % 1_000_000)
  /** Un PREPAGO que sigue a la cobertura de hoy (la renovación) y nombra una versión que no existe. */
  const renovacionIlegible = (venueId: string, desde: Date) =>
    prisma.contratoLocal.create({
      data: {
        venueId,
        tipo: 'PREPAGO',
        planId: 'BASICO_2',
        ofertaNumero: SIN_VERSION,
        featureCodes: ['LOYALTY_PROGRAM'],
        seatCap: 3,
        startsAt: desde,
        endsAt: new Date(desde.getTime() + 30 * DIA),
      },
    })

  it('un VENCE_7D PENDIENTE cuya renovación no se puede leer no sale: sigue PENDIENTE con un intento más', async () => {
    const { venueId, endsAt } = await negocioConPlan(7)
    const [vence] = await filas(venueId)
    expect(vence).toMatchObject({ tipo: 'VENCE_7D', estado: 'PENDIENTE' })
    await renovacionIlegible(venueId, endsAt)

    expect(await mandarAviso(venueId, 'VENCE_7D', vence.paraFecha)).toBe(false)

    expect(envio).not.toHaveBeenCalled()
    expect(await filas(venueId)).toEqual([expect.objectContaining({ id: vence.id, estado: 'PENDIENTE', intentos: 1, reclamadoEn: null })])
  }, 30_000)

  it('«pasó a Gratis» con un plan vivo que no se puede leer no sale: sigue PENDIENTE', async () => {
    const { venueId } = await negocioConPlan(30)
    await prisma.contratoLocal.updateMany({ where: { venueId }, data: { ofertaNumero: SIN_VERSION } })
    const hoy = diaLocal(new Date(), ZONA)
    await prisma.avisoDelPlan.create({ data: { venueId, tipo: 'PASO_A_GRATIS', paraFecha: hoy, planId: 'PRO' } })

    expect(await mandarAviso(venueId, 'PASO_A_GRATIS', hoy)).toBe(false)

    expect(envio).not.toHaveBeenCalled()
    expect((await filas(venueId)).find(f => f.tipo === 'PASO_A_GRATIS')).toMatchObject({ estado: 'PENDIENTE', intentos: 1 })
  }, 30_000)

  it('registrar el «vence» del día lanza y no registra nada', async () => {
    const { venueId } = await negocioConPlan(30)
    await prisma.avisoDelPlan.deleteMany({ where: { venueId } })
    await prisma.contratoLocal.updateMany({ where: { venueId }, data: { endsAt: new Date(Date.now() + 7 * DIA) } })
    await renovacionIlegible(venueId, new Date(Date.now() + 7 * DIA))

    await expect(registrarAvisoDelDia(venueId, new Date())).rejects.toMatchObject({ code: 'LECTURA_INCOMPLETA' })
    expect(await filas(venueId)).toEqual([])
  }, 30_000)
})
