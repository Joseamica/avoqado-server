/**
 * Planes libres B4 (P5 T4): los informes y listas que decidían el plan de un negocio sólo con la regla clásica, contra Postgres. La
 * foto se siembra directa: que diga lo que dice el lector ya lo prueba `conciliadorDelTier.integration.test.ts`.
 */
import { Prisma, type PlanTier } from '@prisma/client'
import { publishScheduledAnnouncements } from '@/jobs/publishScheduledAnnouncements.job'
import { weeklyNewCustomersReportJob } from '@/jobs/weekly-new-customers-report.job'
import { publishAnnouncement } from '@/services/announcements/announcement.service'
import { resolveAudience } from '@/services/announcements/audience.service'
import { getVenuePlanInfo } from '@/services/access/basePlan.service'
import { entradaDesdeDefinicion, ofertaVigente } from '@/services/billing/planOffer'
import { precioDeLaRanura, vistaPreviaDeLaOferta } from '@/services/billing/planOfferPreview'
import { sinPlanNuevoSql, sinPlanNuevoWhere } from '@/services/crm/clientFacts'
import { crearContratoLocal, terminarContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { FOTO_ILEGIBLE, type Foto } from '@/services/planesLibres/fotoDelPlan'
import * as interruptor from '@/services/billing/planesLibresListos'
import * as nombres from '@/services/billing/nombresDeLosPlanes'
import * as lector from '@/services/planesLibres/planQueManda'
import prisma from '@/utils/prismaClient'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const CLAVE = `informes${Date.now()}`
const MINUTO = 60_000
const DIA = 86_400_000
const OFERTA = 700_000 + (Date.now() % 90_000)
const ids = { org: '', oferta: '', venues: [] as string[], staff: [] as string[], anuncios: [] as string[] }
let n = 0

beforeAll(async () => {
  ids.org = (await prisma.organization.create({ data: { name: `Org ${CLAVE}`, email: `org-${CLAVE}@test.mx`, phone: '5555555555' } })).id
})

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  // Cada borrado va por ids de este archivo: un `where` con un valor indefinido vaciaría la tabla.
  if (ids.anuncios.length) await prisma.platformAnnouncement.deleteMany({ where: { id: { in: ids.anuncios } } })
  if (ids.venues.length) {
    const deEstos = { venueId: { in: ids.venues } }
    await prisma.activityLog.deleteMany({ where: deEstos })
    await prisma.capabilityGrant.deleteMany({ where: deEstos })
    await prisma.contratoLocal.deleteMany({ where: deEstos })
    await prisma.staffVenue.deleteMany({ where: deEstos })
    // La compra es inmutable por trigger: se borra con los triggers apagados SÓLO aquí y SÓLO lo sembrado.
    await prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.hybridPurchase.deleteMany({ where: deEstos })
    })
    await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  }
  if (ids.staff.length) await prisma.staff.deleteMany({ where: { id: { in: ids.staff } } })
  if (ids.oferta) await prisma.planOfferVersion.deleteMany({ where: { id: ids.oferta } })
  if (ids.org) await prisma.organization.deleteMany({ where: { id: ids.org } })
})

/** Legible y vacía: manda su plan clásico, o nada. */
const NADA: Foto = { ...FOTO_ILEGIBLE, legible: true }

/** Una sucursal con la marca y su foto (`null` = todavía sin fila); sin `foto`, una clásica. `compra`: el estado de su compra con tarjeta. */
async function sucursal(
  o: { foto?: Partial<Foto> | null; hace?: number; planTier?: PlanTier | null; onboardingCompletedAt?: Date; compra?: string } = {},
): Promise<string> {
  const key = `${CLAVE}-${++n}`
  const { id } = await prisma.venue.create({
    data: {
      organizationId: ids.org,
      name: `Negocio ${key}`,
      slug: `v-${key}`,
      status: 'ACTIVE',
      planTier: o.planTier ?? 'GRATIS',
      conContratosNuevos: o.foto !== undefined,
      onboardingCompletedAt: o.onboardingCompletedAt,
    },
  })
  ids.venues.push(id)
  if (o.foto)
    await prisma.fotoDelPlan.create({ data: { venueId: id, leidaEn: new Date(Date.now() - (o.hace ?? MINUTO)), ...NADA, ...o.foto } })
  if (o.compra)
    await prisma.hybridPurchase.create({
      data: { venueId: id, quotedById: CLAVE, quote: {}, quoteHash: CLAVE, quoteExpiresAt: hoyMas(1), status: o.compra },
    })
  return id
}
const usa = (nivel: Foto['nivel'], nombre: string, condicion: Foto['condicion']) => ({ nivel, planId: nombre, nombre, condicion })
const hoyMas = (dias: number) => new Date(Date.now() + dias * DIA)
/** Un contrato local de la versión `OFERTA`; sin decir más, una cortesía de Básico. */
async function contratar(venueId: string, o: Pick<NuevoContratoLocal, 'startsAt' | 'endsAt'> & Partial<NuevoContratoLocal>) {
  ids.oferta ||= (
    await prisma.planOfferVersion.create({
      data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: CLAVE },
    })
  ).id
  return prisma.$transaction(tx =>
    crearContratoLocal(tx, {
      venueId,
      tipo: 'CORTESIA',
      ofertaNumero: OFERTA,
      planId: 'BASICO_2',
      featureCodes: ['LOYALTY_PROGRAM'],
      seatCap: null,
      ...o,
    }),
  )
}

describe('correo semanal de altas', () => {
  it('trae las sucursales de paga y las que tienen la marca, cada una con SU plan aunque sean de la misma dueña', async () => {
    const onboardingCompletedAt = new Date(Date.now() - 7 * DIA) // hace una semana exacta: siempre cae en la semana cerrada
    const alta = (o: Parameters<typeof sucursal>[0]) => sucursal({ ...o, onboardingCompletedAt })
    const pro = await alta({ planTier: 'PRO' })
    const gratis = await alta({})
    const basico = await alta({ foto: usa('OTRO', 'Básico', 'PAGADO') })
    const prueba = await alta({ foto: usa('PRO', 'Pro', 'PRUEBA_SIN_TARJETA'), planTier: 'PRO' })
    const sinFila = await alta({ foto: null })
    const termino = await alta({ foto: {} })

    const { customers } = await weeklyNewCustomersReportJob.runNow({ previewOnly: true })

    const deEstos = new Map(customers.filter(c => ids.venues.includes(c.venueId)).map(c => [c.venueId, [c.plan, c.comoVa]]))
    expect(deEstos).toEqual(
      new Map([
        [pro, [undefined, undefined]],
        [basico, ['Básico', 'Pagado']],
        [prueba, ['Pro', 'En prueba, sin tarjeta']],
        [sinFila, [null, 'Plan por confirmar']],
        [termino, [null, 'Sin plan']],
      ]),
    )
    expect(deEstos.has(gratis)).toBe(false)
  })
})

describe('«Conservan su precio» al publicar otra versión', () => {
  const vistaPrevia = async () => {
    const { definition } = await ofertaVigente()
    if (definition.schemaVersion !== 1) throw new Error('la base de pruebas trae otra oferta')
    return vistaPreviaDeLaOferta(entradaDesdeDefinicion(definition))
  }

  it('suma a quien se le cobra un plan nuevo del mismo plan, periodo e importe con IVA; y dice cuántos no pudo confirmar', async () => {
    const { definition } = await ofertaVigente()
    const mensual = precioDeLaRanura(definition, { planId: 'PRO', periodo: 'monthly' }).grossCents
    const anual = precioDeLaRanura(definition, { planId: 'PRO', periodo: 'annual' }).grossCents
    const cobro = (over: Partial<Foto> = {}): Partial<Foto> => ({
      cobroTipo: 'SUSCRIPCION',
      cobroEstado: 'AL_DIA',
      cobroPlanId: 'PRO',
      cobroNombre: 'Pro',
      cobroNivel: 'PRO',
      cobroIntervalo: 'MONTHLY',
      cobroCents: mensual,
      ...over,
    })
    const antes = await vistaPrevia()

    // Cuentan: al corriente, con el último cobro rechazado, y la tarjeta guardada en una prueba (también a ese precio).
    await sucursal({ foto: cobro() })
    await sucursal({ foto: cobro({ cobroEstado: 'FALLO' }) })
    await sucursal({ foto: { ...usa('PRO', 'Pro', 'PRUEBA_CON_TARJETA'), ...cobro({ cobroTipo: 'APUNTE' }) } })
    await sucursal({ foto: cobro({ cobroIntervalo: 'YEARLY', cobroCents: anual }) })
    // No cuentan: otro importe, otro plan, otro periodo con ese importe, y la prueba sin tarjeta.
    await sucursal({ foto: cobro({ cobroCents: mensual - 1 }) })
    await sucursal({ foto: cobro({ cobroPlanId: 'BASICO_2' }) })
    await sucursal({ foto: cobro({ cobroIntervalo: 'YEARLY' }) })
    await sucursal({ foto: usa('PRO', 'Pro', 'PRUEBA_SIN_TARJETA') })
    const enMedio = await vistaPrevia()
    // Por confirmar: su cobro de ayer no se afirma, y se dice que falta. A los 15 minutos exactos ya no vale.
    await sucursal({ foto: null })
    await sucursal({ foto: FOTO_ILEGIBLE })
    await sucursal({ foto: cobro(), hace: 15 * MINUTO })
    // Y un cobro del que no se supo el importe: pudo ser éste.
    await sucursal({ foto: cobro({ cobroCents: null }) })
    const despues = await vistaPrevia()

    const masQue = (a: Record<string, number>, b: Record<string, number>) => Object.fromEntries(Object.keys(a).map(k => [k, a[k] - b[k]]))
    const CUATRO = { 'PRO:monthly': 3, 'PRO:annual': 1, 'PREMIUM:monthly': 0, 'PREMIUM:annual': 0 }
    expect(masQue(enMedio.conservanSuPrecio, antes.conservanSuPrecio)).toEqual(CUATRO)
    expect(enMedio.negociosPorConfirmar ?? 0).toBe(antes.negociosPorConfirmar ?? 0)
    expect(masQue(despues.conservanSuPrecio, antes.conservanSuPrecio)).toEqual(CUATRO)
    expect((despues.negociosPorConfirmar ?? 0) - (antes.negociosPorConfirmar ?? 0)).toBe(4)
  })
})

describe('anuncios a «Gratis»', () => {
  /** La sucursal con su dueña: a ella le llega el anuncio. */
  async function conDuena(o: Parameters<typeof sucursal>[0] = {}) {
    const venueId = await sucursal(o)
    const { id: staffId } = await prisma.staff.create({
      data: { email: `duena-${CLAVE}-${n}@test.mx`, firstName: 'Dueña', lastName: 'Prueba' },
    })
    ids.staff.push(staffId)
    await prisma.staffVenue.create({ data: { venueId, staffId, role: 'OWNER' } })
    return venueId
  }
  /** Contrata Básico (una cortesía) ahora mismo: su foto no se entera hasta la siguiente pasada. */
  const contratarBasico = (venueId: string) => contratar(venueId, { startsAt: hoyMas(-1), endsAt: hoyMas(30) })
  async function anuncio(venues: string[], targetPlanTiers: PlanTier[], scheduledFor?: Date) {
    const { id } = await prisma.platformAnnouncement.create({
      data: {
        title: `Anuncio ${CLAVE}`,
        body: 'Pásate a Pro',
        createdBy: CLAVE,
        createdByName: 'Prueba',
        audienceRoles: ['OWNER'],
        targetPlanTiers,
        targetVenueIds: venues,
        status: scheduledFor ? 'SCHEDULED' : 'DRAFT',
        scheduledFor,
      },
    })
    ids.anuncios.push(id)
    return id
  }
  const leLlego = async (id: string) =>
    (await prisma.platformAnnouncementDelivery.findMany({ where: { announcementId: id }, select: { venueId: true } })).map(d => d.venueId)
  const estado = async (id: string) => (await prisma.platformAnnouncement.findUniqueOrThrow({ where: { id } })).status

  /** Todo lo que puede decir una sucursal; `gratis`, si «Gratis» le toca. */
  type Caso = [nombre: string, gratis: boolean, o: Parameters<typeof sucursal>[0]]
  const CASOS: Caso[] = [
    ['clásica en Gratis', true, {}],
    ['con la marca y sin nada nuevo', true, { foto: {} }],
    ['usa Básico', false, { foto: usa('OTRO', 'Básico', 'PAGADO') }],
    ['ya lo pagó para después', false, { foto: { yaPago: true } }],
    ['ya no lo usa y se le sigue cobrando', false, { foto: { cobroTipo: 'SUSCRIPCION', cobroEstado: 'AL_DIA', cobroNivel: 'OTRO' } }],
    ['tarjeta guardada', false, { foto: { cobroTipo: 'APUNTE' } }],
    ['sin foto', false, { foto: null }],
    ['foto ilegible', false, { foto: FOTO_ILEGIBLE }],
    ['foto de hace 16 minutos', false, { foto: {}, hace: 16 * MINUTO }],
    // Quien está comprando y todavía no paga cuenta como «Gratis» (22-dic: `docs/audit/2026-12-04-planes-libres/direccion.md` del workspace).
    ['con la marca, compra PAYMENT_PENDING', true, { foto: {}, compra: 'PAYMENT_PENDING' }],
    ['sin la marca, compra PROVISIONING', true, { compra: 'PROVISIONING' }],
  ]

  it('🔴 sólo a quien no usa, no pagó ni se le cobra un plan nuevo; y las dos formas de la condición dicen lo mismo', async () => {
    const casos = new Map<string, [string, boolean]>()
    for (const [nombre, gratis, o] of CASOS) casos.set(await conDuena(o), [nombre, gratis])
    const venues = [...casos.keys()]
    const nombres = (deEstos: string[]) => deEstos.map(id => casos.get(id)![0]).sort()
    const esperados = nombres(venues.filter(id => casos.get(id)![1]))

    const filtros = { audienceRoles: ['OWNER' as const], targetCategories: [], targetVenueIds: venues }
    const a = async (targetPlanTiers: PlanTier[]) => nombres((await resolveAudience({ ...filtros, targetPlanTiers })).map(m => m.venueId))
    expect(await a(['GRATIS'])).toEqual(esperados)
    expect(await a(['GRATIS', 'PREMIUM'])).toEqual(esperados)
    // Sin filtro de plan, a todas; y Pro y Premium siguen por su nivel de siempre.
    expect(await a([])).toHaveLength(CASOS.length)
    // Con la marca, la columna la pone el conciliador.
    const [usaBasico] = venues.filter(id => casos.get(id)![0] === 'usa Básico')
    await prisma.venue.update({ where: { id: usaBasico }, data: { planTier: 'PRO' } })
    expect(await a(['PRO'])).toEqual(['usa Básico'])
    expect(await a(['GRATIS', 'PRO'])).toEqual([...esperados, 'usa Básico'].sort())

    // La de las campañas (SQL) y la de los anuncios (Prisma), también a los 15 minutos exactos de cada foto.
    const [{ leidaEn }] = await prisma.fotoDelPlan.findMany({ where: { venueId: { in: venues } }, orderBy: { leidaEn: 'desc' }, take: 1 })
    for (const ahora of [new Date(), new Date(leidaEn.getTime() + 15 * MINUTO), new Date(leidaEn.getTime() + 15 * MINUTO - 1)]) {
      const sql = await prisma.$queryRaw<{ id: string }[]>`
        SELECT v."id" FROM "Venue" v WHERE v."id" IN (${Prisma.join(venues)}) AND ${sinPlanNuevoSql(ahora)}`
      const where = await prisma.venue.findMany({
        where: { id: { in: venues }, ...sinPlanNuevoWhere(ahora) },
        select: { id: true },
        take: 100,
      })
      expect(nombres(where.map(v => v.id))).toEqual(nombres(sql.map(v => v.id)))
    }
  })

  // hz:126035cb:D12: `planTier` puede estar vacío (Premium regalado) o decir un plan que ya no tiene. Manda el plan que usa hoy.
  it('🔴 lee el plan clásico que el negocio usa hoy, no la columna `planTier`', async () => {
    const plan = async (code: 'PLAN_PRO' | 'PLAN_PREMIUM') =>
      (await prisma.feature.upsert({ where: { code }, update: {}, create: { code, name: code, category: 'OPERATIONS', monthlyPrice: 1 } }))
        .id
    const [pro, premium] = [await plan('PLAN_PRO'), await plan('PLAN_PREMIUM')]
    const con = async (featureId: string | null, planTier: PlanTier | null, endDate: Date | null = null) => {
      const venueId = await conDuena({})
      await prisma.venue.update({ where: { id: venueId }, data: { planTier } })
      if (featureId) await prisma.venueFeature.create({ data: { venueId, featureId, monthlyPrice: 1, active: true, endDate } })
      return venueId
    }
    const casos: Record<string, [string, PlanTier]> = {
      [await con(null, null)]: ['sin plan', 'GRATIS'],
      [await con(premium, null)]: ['Premium regalado, columna vacía', 'PREMIUM'],
      [await con(pro, null, hoyMas(5))]: ['Pro en prueba, columna vacía', 'PRO'],
      [await con(pro, 'PRO', hoyMas(-1))]: ['se le acabó la prueba y la columna sigue en Pro', 'GRATIS'],
      [await con(null, 'PREMIUM')]: ['ya sin plan y la columna sigue en Premium', 'GRATIS'],
      [await con(null, 'ENTERPRISE')]: ['Enterprise', 'ENTERPRISE'],
      [await con(premium, 'ENTERPRISE')]: ['Enterprise con una fila Premium', 'ENTERPRISE'],
    }
    const targetVenueIds = Object.keys(casos)
    for (const tier of ['GRATIS', 'PRO', 'PREMIUM', 'ENTERPRISE'] as const) {
      const les = await resolveAudience({ audienceRoles: ['OWNER'], targetCategories: [], targetVenueIds, targetPlanTiers: [tier] })
      expect({ tier, les: les.map(m => casos[m.venueId][0]).sort() }).toEqual({
        tier,
        les: Object.values(casos)
          .filter(([, suyo]) => suyo === tier)
          .map(([nombre]) => nombre)
          .sort(),
      })
    }
  })

  it('🔴 publicar revisa antes el plan de cada negocio: quien contrató Básico hace un minuto no lo recibe', async () => {
    const gratis = await conDuena({ foto: null })
    const basico = await conDuena({ foto: {} })
    await contratarBasico(basico)
    const id = await anuncio([gratis, basico], ['GRATIS'])
    await expect(publishAnnouncement(id)).resolves.toEqual({ delivered: 1, alreadyPublished: false })
    expect(await leLlego(id)).toEqual([gratis])
  })

  // Codex P5 r4 #1: la pasada leía con la hora en que empezó, y el contrato nuevo empieza después.
  it('🔴 si cambia de un prepago a otro mientras se revisan los planes, tampoco lo recibe', async () => {
    const [gratis, paga] = [await conDuena({ foto: {} }), await conDuena({ foto: {} })]
    const { id: elViejo } = await contratar(paga, { tipo: 'PREPAGO', startsAt: hoyMas(-1), endsAt: hoyMas(10) })
    const id = await anuncio([gratis, paga], ['GRATIS'])
    const negocios = prisma.venue.findMany.bind(prisma.venue)
    jest.spyOn(prisma.venue, 'findMany').mockImplementationOnce((async (q: never) => {
      const pagina = await negocios(q)
      await prisma.$transaction(tx => terminarContratoLocal(tx, elViejo, new Date()))
      await new Promise(r => setTimeout(r, 5))
      await contratar(paga, { tipo: 'PREPAGO', startsAt: new Date(), endsAt: hoyMas(30) })
      return pagina
    }) as never)
    await expect(publishAnnouncement(id)).resolves.toEqual({ delivered: 1, alreadyPublished: false })
    expect(await leLlego(id)).toEqual([gratis])
  })

  it.each<[string, () => unknown]>([
    [
      'la base no contesta',
      () => {
        // Ni la foto de la página ni su segunda lectura, sin transacción.
        const caida = new Error('base caída')
        jest.spyOn(lector, 'estadosDelPlanPorLote').mockRejectedValueOnce(caida).mockRejectedValueOnce(caida)
      },
    ],
    [
      'una foto no se pudo guardar',
      () => jest.spyOn(prisma, '$executeRaw').mockImplementationOnce((() => Promise.reject(new Error('base caída'))) as never),
    ],
  ])('🔴 si %s, no se publica (503) y se puede intentar otra vez; uno programado lo repite solo', async (_nombre, falla) => {
    const venue = await conDuena({ foto: {} })
    const id = await anuncio([venue], ['GRATIS'])
    falla()
    await expect(publishAnnouncement(id)).rejects.toMatchObject({ statusCode: 503, code: 'PLANES_SIN_REVISAR' })
    expect([await estado(id), await leLlego(id)]).toEqual(['DRAFT', []])
    await expect(publishAnnouncement(id)).resolves.toMatchObject({ delivered: 1 })

    const programado = await anuncio([venue], ['GRATIS'], new Date(Date.now() - MINUTO))
    falla()
    await publishScheduledAnnouncements()
    expect([await estado(programado), await leLlego(programado)]).toEqual(['SCHEDULED', []])
    await publishScheduledAnnouncements()
    expect([await estado(programado), await leLlego(programado)]).toEqual(['PUBLISHED', [venue]])
  })

  it('sin «Gratis» no revisa nada, y volver a publicar uno ya repartido tampoco', async () => {
    const venue = await conDuena({ planTier: 'PRO', foto: {} })
    const pasada = jest.spyOn(lector, 'estadosDelPlanPorLote')
    await expect(publishAnnouncement(await anuncio([venue], ['PRO']))).resolves.toMatchObject({ delivered: 1 })
    await expect(publishAnnouncement(await anuncio([venue], []))).resolves.toMatchObject({ delivered: 1 })
    expect(pasada).not.toHaveBeenCalled()

    const id = await anuncio([await conDuena()], ['GRATIS'])
    await publishAnnouncement(id)
    pasada.mockClear()
    await expect(publishAnnouncement(id)).resolves.toMatchObject({ alreadyPublished: true })
    expect(pasada).not.toHaveBeenCalled()
  })
})

// Coherencia r8 #3: la recomendación («qué plan trae esta función») y la escalera salían de listas distintas.
describe('`data.plan` con un plan que ya no se vende', () => {
  it('quien ya pagó Pro para después, con Pro oculto en la vigente: todo plan que se le recomienda está en su escalera, con su nombre', async () => {
    const venue = await sucursal({ foto: {} })
    await contratar(venue, { startsAt: hoyMas(-1), endsAt: hoyMas(10) })
    const pro = definicionV2DePrueba().planes.find(p => p.id === 'PRO')!
    await contratar(venue, { tipo: 'PREPAGO', planId: 'PRO', featureCodes: pro.features, startsAt: hoyMas(10), endsAt: hoyMas(40) })
    const definition = definicionV2DePrueba()
    Object.assign(definition.planes.find(p => p.id === 'PRO')!, { estado: 'OCULTO', displayName: 'Pro renombrado' })
    jest.replaceProperty(interruptor, 'PLANES_LIBRES_LISTOS', true)
    jest.spyOn(nombres, 'nombresYVigenteV2').mockResolvedValue({
      nombres: { FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' },
      v2: { number: OFERTA + 1, versionId: 'vigente', respaldo: false, definition },
    })

    const info = await getVenuePlanInfo(venue)

    expect(info).toMatchObject({ planId: 'BASICO_2', planName: 'Básico' })
    const recomendados = new Set(Object.values(info.planFeaturePlans!).filter(id => id !== 'NONE'))
    expect(recomendados).toContain('PRO')
    // El nombre es el de la versión que pagó, no el de la vigente.
    expect(info.planLadder).toContainEqual({ id: 'PRO', nombre: 'Pro', rango: pro.rango })
    expect([...recomendados].filter(id => !info.planLadder!.some(p => p.id === id))).toEqual([])
  })
})
