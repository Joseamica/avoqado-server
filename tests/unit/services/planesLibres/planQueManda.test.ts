import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'
import {
  GRACIA_DIAS,
  contratosNuevosQueMandan,
  finDeCobertura,
  hayObligacionLocal,
  planQueManda,
  sigueEnSuPlan,
  tomarCandadoDeObligaciones,
  tomarCandadosDelPlan,
} from '@/services/planesLibres/planQueManda'
import { definicionV2DePrueba, punteroA } from '@tests/__helpers__/planOfferFixtures'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'

// Medianoche de la Ciudad de México (America/Mexico_City, sin horario de verano) = 06:00 UTC.
const D = (iso: string) => new Date(iso)
const DIC_1 = D('2026-12-01T06:00:00.000Z')
const DIC_31 = D('2026-12-31T06:00:00.000Z')
const ENE_1 = D('2027-01-01T06:00:00.000Z')
const MAR_31 = D('2027-03-31T06:00:00.000Z')
const ahora = D('2026-12-15T12:00:00.000Z')
const v = 'cvenue000000000000000000a'

const prueba = (o: Record<string, unknown> = {}) => ({
  id: 'clocal00000000000000prueba',
  venueId: v,
  tipo: 'PRUEBA',
  prorrogaDe: null,
  planId: 'BASICO_2',
  ofertaNumero: 2,
  featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
  seatCap: 3,
  startsAt: DIC_1,
  endsAt: DIC_31,
  endedAt: null,
  ...o,
})

const hibrido = (o: Record<string, unknown> = {}) => ({
  id: 'chybrid0000000000000000001',
  stripeSubscriptionId: 'sub_1',
  planId: 'BASICO_2',
  ofertaNumero: 2,
  planTier: null,
  featureCodes: [] as string[],
  seatCap: 3,
  endedAt: null,
  paidThrough: D('2027-06-01T06:00:00.000Z'),
  grants: [] as { id: string }[],
  ...o,
})

const periodo = (o: Record<string, unknown> = {}) => ({
  id: 'cperiod0000000000000000001',
  stripeSubscriptionId: 'sub_1',
  startsAt: DIC_1,
  endsAt: ENE_1,
  composition: [{ contractId: 'chybrid0000000000000000001', itemId: 'si_1', featureCodes: [], priceId: 'price_x', amount: '578.84' }],
  revertidoAt: null,
  ...o,
})

const sqlDe = (llamada: unknown[]) => (llamada[0] as string[]).join('?')

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.contratoLocal.findMany.mockReset().mockResolvedValue([])
  prismaMock.hybridContract.findMany.mockReset().mockResolvedValue([])
  prismaMock.hybridPaymentPeriod.findMany.mockReset().mockResolvedValue([])
  prismaMock.venueFeature.findMany.mockReset().mockResolvedValue([])
  prismaMock.venue.findMany.mockReset().mockResolvedValue([])
  prismaMock.planOfferPointer.findUnique.mockReset().mockResolvedValue(punteroA('cv2', 2, definicionV2DePrueba()) as never)
  prismaMock.planOfferVersion.findFirst
    .mockReset()
    .mockResolvedValue({ id: 'cv2', number: 2, status: 'PUBLISHED', definition: definicionV2DePrueba() } as never)
})

describe('planQueManda', () => {
  it('sin nada, manda Gratis', async () => {
    const p = await planQueManda(v, ahora)
    expect(p).toMatchObject({ fuente: 'NINGUNO', tipo: null, contratoId: null, planId: 'FREE', planName: 'Gratis', baseTier: 'FREE' })
    expect([p.rango, p.finDeCobertura, p.finDeGracia]).toEqual([0, null, null])
    // Sólo afirma lo suyo: las funciones y el tope de Gratis los deciden `elPlanIncluye` y `getVenueSeatCap`.
    expect([p.featureCodes, p.seatCap]).toEqual([null, null])
  })

  it('prueba BASICO_2 del 1-dic al 31-dic: cobertura 31-dic, gracia 3-ene', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.tipo, p.planId, p.seatCap]).toEqual(['LOCAL', 'PRUEBA', 'BASICO_2', 3])
    expect(p).toMatchObject({ contratoId: 'clocal00000000000000prueba', planName: 'Básico', rango: 1, baseTier: 'FREE' })
    expect(p.featureCodes).toEqual(['LOYALTY_PROGRAM', 'RESERVATIONS'])
    expect(p.finDeCobertura!.toISOString()).toBe('2026-12-31T06:00:00.000Z')
    expect(p.finDeGracia!.toISOString()).toBe('2027-01-03T06:00:00.000Z')
    expect(GRACIA_DIAS).toBe(3)
  })

  it('un prepago que empieza donde termina la prueba alarga la cobertura', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba(),
      prueba({ id: 'clocal0000000000000prepago', tipo: 'PREPAGO', startsAt: DIC_31, endsAt: MAR_31 }),
    ])
    const p = await planQueManda(v, ahora)
    expect([p.tipo, p.contratoId]).toEqual(['PRUEBA', 'clocal00000000000000prueba'])
    expect(p.finDeCobertura!.toISOString()).toBe('2027-03-31T06:00:00.000Z')
    expect((await finDeCobertura(v, ahora))!.toISOString()).toBe('2027-03-31T06:00:00.000Z')
  })

  it('un prepago que empieza un día después NO la alarga', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba(),
      prueba({ id: 'clocal0000000000000prepago', tipo: 'PREPAGO', startsAt: ENE_1, endsAt: MAR_31 }),
    ])
    expect((await finDeCobertura(v, ahora))!.toISOString()).toBe('2026-12-31T06:00:00.000Z')
  })

  it('en la gracia sigue en su plan; un minuto después del fin de la gracia, no', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()])
    const enLaGracia = D('2027-01-03T05:59:00.000Z')
    expect(await sigueEnSuPlan(v, enLaGracia)).toBe(true)
    expect((await planQueManda(v, enLaGracia)).planId).toBe('BASICO_2')
    const despues = D('2027-01-03T06:01:00.000Z')
    expect(await sigueEnSuPlan(v, despues)).toBe(false)
    expect(await finDeCobertura(v, despues)).toBeNull()
    expect((await planQueManda(v, despues)).fuente).toBe('NINGUNO')
  })

  it('cortesía PRO sobre prepago BASICO_2: manda PRO; fila clásica PLAN_PRO + prueba BASICO_2: manda PRO (CLASICO)', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba({ id: 'clocal0000000000000prepago', tipo: 'PREPAGO' }),
      prueba({
        id: 'clocal000000000000cortesia',
        tipo: 'CORTESIA',
        planId: 'PRO',
        featureCodes: [...REPARTO_V1.PRO],
        seatCap: null,
        endsAt: D('2026-12-20T06:00:00.000Z'),
      }),
    ])
    const cortesia = await planQueManda(v, ahora)
    expect([cortesia.fuente, cortesia.tipo, cortesia.planId, cortesia.baseTier, cortesia.seatCap]).toEqual([
      'LOCAL',
      'CORTESIA',
      'PRO',
      'PRO',
      null,
    ])
    // La cobertura es la unión: la cortesía cabe dentro del prepago.
    expect(cortesia.finDeCobertura!.toISOString()).toBe('2026-12-31T06:00:00.000Z')

    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()])
    prismaMock.venueFeature.findMany.mockResolvedValue([{ feature: { code: 'PLAN_PRO' } }])
    const clasico = await planQueManda(v, ahora)
    expect(clasico).toMatchObject({ fuente: 'CLASICO', tipo: null, contratoId: null, planId: 'PRO', planName: 'Pro', baseTier: 'PRO' })
    // Sólo afirma lo suyo: con CLASICO, funciones y tope los decide la regla de hoy («conservan los que pagan», getVenueSeatCap).
    expect([clasico.rango, clasico.featureCodes, clasico.seatCap]).toEqual([2, null, null])
    // La fila clásica se lee con la regla única de acceso, en la ventana de `ahora`.
    expect(prismaMock.venueFeature.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: v, active: true, suspendedAt: null }) }),
    )
  })

  it('un contrato híbrido clásico (sin planId) de Premium con concesión viva manda como CLASICO', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()])
    prismaMock.hybridContract.findMany.mockResolvedValue([
      hibrido({ planId: null, ofertaNumero: null, planTier: 'PREMIUM', grants: [{ id: 'g1' }] }),
    ])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.planId, p.rango]).toEqual(['CLASICO', 'PREMIUM', 3])
    // Sin concesión viva no cuenta.
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido({ planId: null, ofertaNumero: null, planTier: 'PREMIUM', grants: [] })])
    expect((await planQueManda(v, ahora)).planId).toBe('BASICO_2')
  })

  it('sin una v2 publicada, PRO clásico gana a un plan de rango 1 por el orden FREE < PRO < PREMIUM', async () => {
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(null)
    prismaMock.venueFeature.findMany.mockResolvedValue([{ feature: { code: 'PLAN_PRO' } }])
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.planId, p.rango]).toEqual(['CLASICO', 'PRO', 1])
  })

  it('el tope de contratos híbridos conserva los más nuevos (id descendente)', async () => {
    await planQueManda(v, ahora)
    expect(prismaMock.hybridContract.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: { id: 'desc' }, take: expect.any(Number) }),
    )
  })

  it('un contrato con endedAt no cuenta', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ endedAt: D('2026-12-10T06:00:00.000Z') })])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.planId, p.finDeCobertura]).toEqual(['NINGUNO', 'FREE', null])
    expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: v, endedAt: null }) }),
    )
  })

  it('Básico v2 pagado con las mismas funciones que Gratis (cero concesiones) manda por su periodo y su tope de 3', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo()])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.tipo, p.contratoId, p.planId, p.seatCap]).toEqual([
      'HIBRIDO',
      'SUSCRIPCION',
      'chybrid0000000000000000001',
      'BASICO_2',
      3,
    ])
    expect(p.featureCodes).toEqual([])
    expect(p.finDeCobertura!.toISOString()).toBe('2027-01-01T06:00:00.000Z')
    expect(prismaMock.capabilityGrant.findMany).not.toHaveBeenCalled()
  })

  it('un periodo de otro contrato de la misma suscripción no cuenta para éste', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ composition: [{ contractId: 'cotro', amount: '1' }] })])
    expect((await planQueManda(v, ahora)).fuente).toBe('NINGUNO')
  })

  it('una PRORROGA da acceso pero no mueve finDeCobertura', async () => {
    const diez = D('2027-01-10T12:00:00.000Z')
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba(),
      prueba({
        id: 'clocal000000000000prorroga',
        tipo: 'PRORROGA',
        prorrogaDe: 'clocal00000000000000prueba',
        startsAt: DIC_31,
        endsAt: D('2027-01-15T06:00:00.000Z'),
      }),
    ])
    const p = await planQueManda(v, diez)
    expect([p.fuente, p.tipo, p.planId]).toEqual(['LOCAL', 'PRORROGA', 'BASICO_2'])
    expect([p.finDeCobertura, p.finDeGracia]).toEqual([null, null])
    expect(await sigueEnSuPlan(v, diez)).toBe(false)
    // Al terminar la prórroga (sin gracia), ya no da acceso.
    expect((await planQueManda(v, D('2027-01-15T06:00:00.000Z'))).fuente).toBe('NINGUNO')
  })

  it('un planId que no existe en su versión: registra el error y manda Gratis', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ planId: 'NO_EXISTE' })])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.planId]).toEqual(['NINGUNO', 'FREE'])
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('planQueManda'), expect.objectContaining({ planId: 'NO_EXISTE' }))
  })

  it('un periodo híbrido v2 con revertidoAt no cuenta aunque paidThrough siga adelante (r4 #9)', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ revertidoAt: D('2026-12-05T06:00:00.000Z') })])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.planId, p.finDeCobertura]).toEqual(['NINGUNO', 'FREE', null])
    expect(prismaMock.hybridPaymentPeriod.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: v, revertidoAt: null }) }),
    )
  })
})

describe('contratosNuevosQueMandan', () => {
  const modelos = () =>
    Object.values(prismaMock).flatMap((m: any) =>
      m && typeof m === 'object' ? Object.values(m).filter((f: any) => jest.isMockFunction(f)) : jest.isMockFunction(m) ? [m] : [],
    ) as jest.Mock[]
  const consultas = () => modelos().reduce((n, f) => n + f.mock.calls.length, 0)

  it('sin contratos nuevos, una sola consulta y mapa vacío', async () => {
    jest.clearAllMocks()
    const mapa = await contratosNuevosQueMandan(['cv1', 'cv2'], ahora)
    expect(mapa.size).toBe(0)
    expect(consultas()).toBe(1)
    expect(prismaMock.venue.findMany).toHaveBeenCalledTimes(1)
  })

  it('sólo aparecen los negocios donde manda un contrato nuevo', async () => {
    prismaMock.venue.findMany.mockResolvedValue([{ id: v }])
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()])
    const mapa = await contratosNuevosQueMandan([v, 'cotro'], ahora)
    expect([...mapa.keys()]).toEqual([v])
    expect(mapa.get(v)).toMatchObject({ fuente: 'LOCAL', planId: 'BASICO_2', seatCap: 3 })

    // Si lo clásico gana, decide el lector de hoy: no aparece.
    prismaMock.venueFeature.findMany.mockResolvedValue([{ feature: { code: 'PLAN_PREMIUM' } }])
    expect((await contratosNuevosQueMandan([v], ahora)).size).toBe(0)
  })

  it('sin negocios, ninguna consulta', async () => {
    jest.clearAllMocks()
    expect((await contratosNuevosQueMandan([], ahora)).size).toBe(0)
    expect(consultas()).toBe(0)
  })
})

describe('hayObligacionLocal', () => {
  it('un prepago futuro y uno en su gracia cuentan; una PRORROGA y uno con endedAt, no', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ tipo: 'PREPAGO', startsAt: ENE_1, endsAt: MAR_31 })])
    expect(await hayObligacionLocal(v, ahora)).toBe(true)
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ tipo: 'PREPAGO' })])
    expect(await hayObligacionLocal(v, D('2027-01-02T06:00:00.000Z'))).toBe(true)
    expect(await hayObligacionLocal(v, D('2027-01-03T06:00:00.000Z'))).toBe(false)
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ tipo: 'PRORROGA', startsAt: ENE_1, endsAt: MAR_31 })])
    expect(await hayObligacionLocal(v, ahora)).toBe(false)
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ tipo: 'PREPAGO', endedAt: D('2026-12-10T06:00:00.000Z') })])
    expect(await hayObligacionLocal(v, ahora)).toBe(false)
  })
})

describe('candados del plan', () => {
  const tx = () => {
    const llamadas: string[] = []
    const t: { $queryRaw: jest.Mock; libre: boolean } = {
      $queryRaw: jest.fn((s: string[], ..._valores: unknown[]) => {
        llamadas.push(sqlDe([s]))
        return Promise.resolve(llamadas.at(-1)!.includes('pg_try_advisory_xact_lock') ? [{ tomado: t.libre }] : [])
      }),
      libre: true,
    }
    return { t, llamadas }
  }

  it('obligaciones → invitaciones pendientes FOR UPDATE → seat-cap, en ese orden', async () => {
    const { t, llamadas } = tx()
    expect(await tomarCandadosDelPlan(t as never, v, { esperar: false })).toBe(true)
    expect(llamadas).toHaveLength(3)
    expect(llamadas[0]).toContain('pg_try_advisory_xact_lock(hashtext(')
    expect(t.$queryRaw.mock.calls[0][1]).toBe(`stripe-obligaciones:${v}`)
    expect(llamadas[1]).toBe('SELECT "id" FROM "Invitation" WHERE "venueId" = ? AND "status" = \'PENDING\' FOR UPDATE')
    expect(t.$queryRaw.mock.calls[1][1]).toBe(v)
    expect(llamadas[2]).toContain('pg_advisory_xact_lock(hashtext(k))')
    expect(t.$queryRaw.mock.calls[2][1]).toEqual([`seat-cap:${v}`])
  })

  it('sin esperar y ocupado: false y no toma nada más', async () => {
    const { t, llamadas } = tx()
    t.libre = false
    expect(await tomarCandadosDelPlan(t as never, v, { esperar: false })).toBe(false)
    expect(llamadas).toHaveLength(1)
  })

  it('esperando, la misma llave con pg_advisory_xact_lock', async () => {
    const { t, llamadas } = tx()
    expect(await tomarCandadoDeObligaciones(t as never, v, { esperar: true })).toBe(true)
    expect(llamadas[0]).toContain('pg_advisory_xact_lock(hashtext(')
    expect(llamadas[0]).not.toContain('pg_try')
    expect(t.$queryRaw.mock.calls[0][1]).toBe(`stripe-obligaciones:${v}`)
  })
})
