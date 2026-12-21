import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'
import {
  GRACIA_DIAS,
  cobroEnCursoSiVencio,
  contratosNuevosQueMandan,
  estadoDelPlan,
  estadosDelPlanPorLote,
  finDeCobertura,
  hayObligacionLocal,
  loQueVence,
  pagadoPorAdelantado,
  planQueManda,
  resolverLoteCompleto,
  sigueEnSuPlan,
  tierDeLasAppsViejas,
  tomarCandadoDeObligaciones,
  tomarCandadosDelPlan,
} from '@/services/planesLibres/planQueManda'
import { definicionV2DePrueba, punteroA, versionUno } from '@tests/__helpers__/planOfferFixtures'
import { PAID_PLAN_TIER_CODES, REPARTO_V1 } from '@/services/access/repartoDePlanes'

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
  venueId: v,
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
  venueId: v,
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
  // Ola 9: las versiones de los contratos se leen en UNA consulta (`ofertasPorNumeros`).
  conVersionesPorNumero({ 2: definicionV2DePrueba() })
})

/** Las versiones por número que leen los contratos (una consulta con `number in`). */
function conVersionesPorNumero(porNumero: Record<number, unknown>) {
  prismaMock.planOfferVersion.findMany
    .mockReset()
    .mockImplementation((async (args: { where: { number: { in: number[] } } }) =>
      args.where.number.in
        .filter(n => porNumero[n])
        .map(n => ({ id: `cv${n}`, number: n, status: 'SUPERSEDED', definition: porNumero[n] }))) as never)
}

describe('planQueManda', () => {
  it('sin nada, manda Gratis', async () => {
    const p = await planQueManda(v, ahora)
    expect(p).toMatchObject({ fuente: 'NINGUNO', tipo: null, contratoId: null, planId: 'FREE', planName: 'Gratis', baseTier: 'FREE' })
    expect([p.rango, p.finDeCobertura, p.finDeGracia, p.finDelContrato]).toEqual([0, null, null, null])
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
    // Codex b2-s1 r3 #2: el fin del contrato que manda es el suyo (la cortesía, 20-dic), no el de la cadena (31-dic).
    expect(cortesia.finDelContrato!.toISOString()).toBe('2026-12-20T06:00:00.000Z')

    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()])
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: v, feature: { code: 'PLAN_PRO' } }])
    const clasico = await planQueManda(v, ahora)
    expect(clasico).toMatchObject({ fuente: 'CLASICO', tipo: null, contratoId: null, planId: 'PRO', planName: 'Pro', baseTier: 'PRO' })
    // Lo clásico no tiene un fin propio en el lector (lo dice su suscripción de Stripe).
    expect(clasico.finDelContrato).toBeNull()
    // Sólo afirma lo suyo: con CLASICO, funciones y tope los decide la regla de hoy («conservan los que pagan», getVenueSeatCap).
    expect([clasico.rango, clasico.featureCodes, clasico.seatCap]).toEqual([2, null, null])
    // La fila clásica se lee con la regla única de acceso, en la ventana de `ahora`.
    expect(prismaMock.venueFeature.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: { in: [v] }, active: true, suspendedAt: null }) }),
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
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: v, feature: { code: 'PLAN_PRO' } }])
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
      expect.objectContaining({ where: expect.objectContaining({ venueId: { in: [v] }, endedAt: null }) }),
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

  it('un planId que no existe en su versión: registra el error; sin `degradar` lanza (ola 12), con él manda Gratis', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ planId: 'NO_EXISTE' })])
    await expect(planQueManda(v, ahora)).rejects.toMatchObject({ code: 'LECTURA_INCOMPLETA' })
    const p = await planQueManda(v, ahora, undefined, { degradar: true })
    expect([p.fuente, p.planId]).toEqual(['NINGUNO', 'FREE'])
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('planQueManda'), expect.objectContaining({ planId: 'NO_EXISTE' }))
  })

  it('un periodo híbrido v2 con revertidoAt no cuenta aunque paidThrough siga adelante (r4 #9)', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ revertidoAt: D('2026-12-05T06:00:00.000Z') })])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.planId, p.finDeCobertura]).toEqual(['NINGUNO', 'FREE', null])
    expect(prismaMock.hybridPaymentPeriod.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: { in: [v] }, revertidoAt: null }) }),
    )
  })

  it('ola r7 (A y C) · pagadoPorAdelantado: el fin del último periodo VÁLIDO por delante, nunca `paidThrough` ni uno revertido', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo()])
    expect(await pagadoPorAdelantado(v, ahora)).toEqual([{ planId: 'BASICO_2', stripeSubscriptionId: 'sub_1', hasta: ENE_1 }])
    // Revertido (reembolso o disputa): ya no cubre nada, aunque `paidThrough` siga hasta junio (Codex b1e r5 #3).
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ revertidoAt: D('2026-12-05T06:00:00.000Z') })])
    expect(await pagadoPorAdelantado(v, ahora)).toEqual([])
    // Ya terminado (en su gracia): nada por delante.
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: D('2026-12-14T06:00:00.000Z') })])
    expect(await pagadoPorAdelantado(v, ahora)).toEqual([])
  })
})

describe('loQueVence (Codex b1d r2 #1 y #5: lo que dice un VENCE_*, de UNA lectura)', () => {
  const ENE_13 = D('2027-01-13T15:20:00.000Z')
  const ENE_14 = D('2027-01-14T06:00:00.000Z')
  const ENE_20 = D('2027-01-20T06:00:00.000Z')
  const cortesiaPro = (o: Record<string, unknown> = {}) =>
    prueba({
      id: 'clocal000000000000cortesia',
      tipo: 'CORTESIA',
      planId: 'PRO',
      featureCodes: [...REPARTO_V1.PRO],
      seatCap: null,
      startsAt: DIC_1,
      endsAt: ENE_14,
      ...o,
    })
  const prepagoBasico = (o: Record<string, unknown> = {}) =>
    prueba({ id: 'clocal0000000000000prepago', tipo: 'PREPAGO', startsAt: ENE_14, endsAt: ENE_20, ...o })

  it('prepago Básico hasta el 20-ene pegado a una cortesía Pro hasta el 14-ene: hoy manda Pro, la cobertura la termina el Básico', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro(), prepagoBasico()])
    const lv = await loQueVence(v, ENE_13)
    expect(lv.manda).toEqual(await planQueManda(v, ENE_13))
    expect([lv.manda.planId, lv.fin, lv.quedaClasico]).toEqual(['PRO', ENE_20, false])
    expect([lv.alFin?.contratoId, lv.alFin?.tipo, lv.alFin?.planId, lv.alFin?.planName]).toEqual([
      'clocal0000000000000prepago',
      'PREPAGO',
      'BASICO_2',
      'Básico',
    ])
  })

  it('UNA lectura: cada tabla se consulta una vez, así nombre, fecha y «¿queda otro plan?» no pueden venir de momentos distintos', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro(), prepagoBasico()])
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    await loQueVence(v, ENE_13)
    expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.hybridContract.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.hybridPaymentPeriod.findMany).toHaveBeenCalledTimes(1)
    // Con lo clásico: «¿queda otro plan después?» sale de la misma lectura.
    expect(prismaMock.venueFeature.findMany).toHaveBeenCalledTimes(1)
  })

  it('un Pro en su gracia no le gana al último instante: alFin es el que termina la cadena, aunque sea de rango menor', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro(), prepagoBasico()])
    const quince = D('2027-01-15T15:00:00.000Z')
    const lv = await loQueVence(v, quince)
    expect([lv.manda.planId, lv.alFin?.planId]).toEqual(['PRO', 'BASICO_2'])
  })

  it('dos que terminan juntos: el de rango más alto; y si sólo hay uno, ése', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro({ endsAt: ENE_20 }), prepagoBasico({ startsAt: DIC_1 })])
    expect((await loQueVence(v, ENE_13)).alFin?.planId).toBe('PRO')
    prismaMock.contratoLocal.findMany.mockResolvedValue([prepagoBasico({ startsAt: DIC_1 })])
    expect((await loQueVence(v, ENE_13)).alFin?.planId).toBe('BASICO_2')
  })

  it('el periodo de un híbrido que termina la cadena también cuenta; sin cobertura, fin y alFin null', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_20 })])
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro()])
    const lv = await loQueVence(v, ENE_13)
    expect([lv.fin, lv.alFin?.fuente, lv.alFin?.planId]).toEqual([ENE_20, 'HIBRIDO', 'BASICO_2'])

    prismaMock.hybridContract.findMany.mockResolvedValue([])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([])
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    expect(await loQueVence(v, ENE_13)).toMatchObject({
      manda: { fuente: 'NINGUNO' },
      fin: null,
      alFin: null,
      accesoHasta: null,
      quedaClasico: false,
    })
  })

  it('una cortesía Premium local sobre un Pro clásico: hoy manda el Premium, pero después queda el Pro (quedaClasico) (Codex b1d r2 #5)', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba({ id: 'clocal00000000000premium', tipo: 'CORTESIA', planId: 'PREMIUM', featureCodes: [], seatCap: null, endsAt: ENE_20 }),
    ])
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: v, feature: { code: 'PLAN_PRO' } }])
    const lv = await loQueVence(v, ENE_13)
    expect([lv.manda.fuente, lv.manda.planId, lv.fin, lv.quedaClasico]).toEqual(['LOCAL', 'PREMIUM', ENE_20, true])
    // Sin la fila clásica, no queda nada después.
    prismaMock.venueFeature.findMany.mockResolvedValue([])
    expect((await loQueVence(v, ENE_13)).quedaClasico).toBe(false)
  })
  describe('la pérdida REAL: la cadena de periodos que empiezan dentro de la gracia del anterior (Codex b1d r4 #2)', () => {
    const MIN = 60_000
    const HORA = 60 * MIN
    const DIA = 24 * HORA
    // Una cortesía Pro hasta el 14-ene y un prepago Básico que empieza DESPUÉS: en el hueco la gracia (3 días) mantiene el acceso.
    const despues = (ms: number, o: Record<string, unknown> = {}) =>
      prepagoBasico({ startsAt: new Date(ENE_14.getTime() + ms), endsAt: new Date(ENE_14.getTime() + ms + 30 * DIA), ...o })

    it.each([
      ['2 días', 2 * DIA],
      ['exactamente 72 h', 3 * DIA],
    ])('un hueco de %s: el acceso no se corta; lo que vence es el fin contractual del prepago, sin sumarle la gracia', async (_, hueco) => {
      prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro(), despues(hueco)])
      const lv = await loQueVence(v, ENE_13)
      expect(lv.manda.planId).toBe('PRO')
      expect(lv.fin).toEqual(new Date(ENE_14.getTime() + hueco + 30 * DIA))
      expect([lv.alFin?.contratoId, lv.alFin?.planId]).toEqual(['clocal0000000000000prepago', 'BASICO_2'])
      // Lo que leen otras reglas no cambia: «pagado hasta» sigue siendo el de la cortesía.
      expect((await planQueManda(v, ENE_13)).finDeCobertura).toEqual(ENE_14)
    })

    it('un hueco de 72 h y 1 min: sí se corta; lo que vence es el periodo de hoy', async () => {
      prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro(), despues(3 * DIA + MIN)])
      const lv = await loQueVence(v, ENE_13)
      expect([lv.fin, lv.alFin?.planId]).toEqual([ENE_14, 'PRO'])
      // Ola 14: el primer instante sin acceso es el fin de la gracia; ahí el lector no ve nada, y un milisegundo antes, la cortesía.
      const finDeGracia = new Date(ENE_14.getTime() + 3 * DIA)
      expect(lv.accesoHasta).toEqual(finDeGracia)
      expect((await planQueManda(v, finDeGracia)).fuente).toBe('NINGUNO')
      expect((await planQueManda(v, new Date(finDeGracia.getTime() - 1))).contratoId).toBe('clocal000000000000cortesia')
    })

    it('varias renovaciones encadenadas, cada una dentro de la gracia de la anterior: vence la última', async () => {
      const segundo = despues(2 * DIA)
      const tercero = prueba({
        id: 'clocal000000000000prepago3',
        tipo: 'PREPAGO',
        planId: 'PRO',
        featureCodes: [...REPARTO_V1.PRO],
        startsAt: new Date(segundo.endsAt.getTime() + DIA),
        endsAt: new Date(segundo.endsAt.getTime() + 31 * DIA),
      })
      prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro(), segundo, tercero])
      const lv = await loQueVence(v, ENE_13)
      expect([lv.fin, lv.alFin?.contratoId]).toEqual([tercero.endsAt, 'clocal000000000000prepago3'])
    })

    it('una PRÓRROGA puente sólo cuenta hasta su endsAt (sin gracia), y nunca es lo que vence', async () => {
      const finDeGracia = new Date(ENE_14.getTime() + 3 * DIA)
      const prorroga = prueba({
        id: 'clocal000000000000prorroga',
        tipo: 'PRORROGA',
        prorrogaDe: 'clocal000000000000cortesia',
        planId: 'PRO',
        featureCodes: [...REPARTO_V1.PRO],
        startsAt: finDeGracia,
        endsAt: new Date(finDeGracia.getTime() + 2 * HORA),
      })
      // El prepago empieza dentro de la prórroga: el acceso sigue hasta su fin (y su gracia).
      prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro(), prorroga, despues(3 * DIA + HORA)])
      const finDelPrepago = new Date(ENE_14.getTime() + 3 * DIA + HORA + 30 * DIA)
      expect(await loQueVence(v, ENE_13)).toMatchObject({ fin: finDelPrepago, accesoHasta: new Date(finDelPrepago.getTime() + 3 * DIA) })
      // Empieza 1 min después de que termina la prórroga: la prórroga no tiene gracia, y lo que vence es la cortesía (no la prórroga).
      // El acceso, en cambio, sí llega hasta el fin de la prórroga (ola 14: ahí se pregunta si sigue otro plan).
      prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro(), prorroga, despues(3 * DIA + 2 * HORA + MIN)])
      expect(await loQueVence(v, ENE_13)).toMatchObject({ fin: ENE_14, accesoHasta: prorroga.endsAt })
      // Sola, la prórroga tampoco mueve lo que vence.
      prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPro(), prorroga])
      expect(await loQueVence(v, ENE_13)).toMatchObject({ fin: ENE_14, accesoHasta: prorroga.endsAt })
      // Y el lector, en ese instante, ya no ve nada; un milisegundo antes, la prórroga.
      expect((await planQueManda(v, prorroga.endsAt)).fuente).toBe('NINGUNO')
      expect((await planQueManda(v, new Date(prorroga.endsAt.getTime() - 1))).tipo).toBe('PRORROGA')
    })

    it('(M2 de la revisión de r4) si el último tramo de la cobertura es el periodo de una TARJETA, no hay cadena: vence el periodo de la tarjeta, como hoy', async () => {
      // Un híbrido con tarjeta viva hasta el 14-ene y un prepago local que empieza 1 día después: el correo de la renovación con
      // tarjeta (VENCE_7D) sigue saliendo; el prepago no lo mueve.
      prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
      prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
      prismaMock.contratoLocal.findMany.mockResolvedValue([despues(DIA)])
      const lv = await loQueVence(v, ENE_13)
      expect([lv.manda.fuente, lv.fin, lv.alFin?.fuente]).toEqual(['HIBRIDO', ENE_14, 'HIBRIDO'])
      // Ola 14: el periodo de la tarjeta da acceso hasta su fin + 3 días.
      expect(lv.accesoHasta).toEqual(new Date(ENE_14.getTime() + 3 * DIA))
    })
  })
})

describe('estadoDelPlan (ola E r4): lo que usa hoy y lo que autorizó pagar, de UNA lectura', () => {
  const ENE_13 = D('2027-01-13T15:20:00.000Z')
  const ENE_14 = D('2027-01-14T06:00:00.000Z')
  const ENE_15 = D('2027-01-15T15:00:00.000Z')
  const ENE_17 = D('2027-01-17T06:00:00.000Z')
  const ENE_20 = D('2027-01-20T06:00:00.000Z')
  const cortesiaPremium = (o: Record<string, unknown> = {}) =>
    prueba({ id: 'clocal00000000000premium', tipo: 'CORTESIA', planId: 'PREMIUM', featureCodes: [], seatCap: null, endsAt: ENE_20, ...o })
  const apunte = (o: Record<string, unknown> = {}) => ({
    id: 'capunte00000000000000001',
    estado: 'PENDIENTE',
    planId: 'BASICO_2',
    publicationId: 'cpub0000000000000basico02',
    intervalo: 'MONTHLY',
    importeCents: 57884,
    ofertaNumero: 2,
    tarjetaMarca: 'visa',
    tarjetaUltimos4: '2761',
    purchaseId: null,
    revision: 3,
    updatedAt: D('2026-12-20T18:00:00.000Z'),
    ...o,
  })
  beforeEach(() => {
    prismaMock.cobroAlVencer.findFirst.mockReset().mockResolvedValue(null)
    prismaMock.hybridContract.findFirst.mockReset().mockResolvedValue(contratoPagado() as never)
    prismaMock.hybridPurchase.findFirst.mockReset().mockResolvedValue(null)
    prismaMock.avisoDelPlan.findFirst.mockReset().mockResolvedValue(null)
  })
  // Ola r5 (A): la suscripción que cobra es la de una compra pagada que nadie canceló en sus 3 días.
  const contratoPagado = (o: Record<string, unknown> = {}) => ({
    paidThrough: null,
    revision: 7,
    publication: { definition: { terms: { interval: 'MONTHLY' } } },
    venue: { timezone: 'America/Mexico_City' },
    purchase: { status: 'COMPLETED', operations: [] },
    ...o,
  })

  it('Astra camino 1: Básico con su tarjeta y una cortesía Premium MÁS LARGA encima: usa Premium; la tarjeta cobra el Básico al fin de la cortesía', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ endsAt: ENE_14 }), cortesiaPremium()])
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(apunte() as never)
    const e = await estadoDelPlan(v, ENE_13)
    expect(e.manda.planId).toBe('PREMIUM')
    expect(e.obligacion).toMatchObject({
      tipo: 'APUNTE',
      planId: 'BASICO_2',
      intervalo: 'MONTHLY',
      importeCents: 57884,
      ofertaNumero: 2,
      seCobraEl: ENE_20,
      hasta: D('2027-01-23T06:00:00.000Z'),
      estado: 'AL_DIA',
    })
    expect(e.obligacion?.apunte?.revision).toBe(3)
    expect(e.obligacion?.revision).toBe(3)
    // Y con una cortesía MÁS CORTA, la fecha es la de su propia cobertura: la cortesía sólo la mueve.
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ endsAt: ENE_20 }), cortesiaPremium({ endsAt: ENE_14 })])
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toMatchObject({ planId: 'BASICO_2', seCobraEl: ENE_20 })
  })

  it('UNA lectura del plan: cada tabla una vez, y la obligación sale de ese mismo lote', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    await estadoDelPlan(v, ENE_13)
    expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.hybridContract.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.hybridPaymentPeriod.findMany).toHaveBeenCalledTimes(1)
    // Con la suscripción viva, la tarjeta guardada no se lee: lo que cobra es la suscripción.
    expect(prismaMock.cobroAlVencer.findFirst).not.toHaveBeenCalled()
  })

  it('Astra camino 2: suscripción Básico con una cortesía Premium encima: se cobra al fin de SU periodo, no al de la cortesía', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    const hoy = await estadoDelPlan(v, ENE_13)
    expect(hoy.manda.planId).toBe('PREMIUM')
    expect(hoy.obligacion).toMatchObject({
      tipo: 'SUSCRIPCION',
      id: 'chybrid0000000000000000001',
      // B2-S2: la revisión del contrato, para que «Quitar tarjeta» quite la que vio la dueña.
      revision: 7,
      planId: 'BASICO_2',
      intervalo: 'MONTHLY',
      seCobraEl: ENE_14,
      hasta: ENE_17,
      estado: 'AL_DIA',
      stripeSubscriptionId: 'sub_1',
    })
    // Su periodo terminó y Stripe todavía no avisa un intento rechazado: la está cobrando (ola r5, F2).
    expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({ tipo: 'SUSCRIPCION', estado: 'COBRANDO', seCobraEl: ENE_14 })
    // Con la evidencia del rechazo (el COBRO_FALLIDO de ese día, del aviso de Stripe): FALLO en sus 3 días, aunque la cortesía siga.
    prismaMock.avisoDelPlan.findFirst.mockResolvedValue({ id: 'caviso00000000000000000001' } as never)
    expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({
      tipo: 'SUSCRIPCION',
      estado: 'FALLO',
      seCobraEl: ENE_14,
      hasta: ENE_17,
    })
    // B4 T3a (Codex b4-plan r1 #3 y r2 H3): el día local del aviso cambia con la zona de la sucursal, así que se busca en ±2 días (dos zonas
    // IANA válidas difieren hasta 2 días de calendario) y sólo el de ESTE ciclo: creado desde 2 días antes del fin del periodo.
    expect(prismaMock.avisoDelPlan.findFirst).toHaveBeenCalledWith({
      where: {
        venueId: v,
        tipo: 'COBRO_FALLIDO',
        paraFecha: { gte: D('2027-01-12T00:00:00.000Z'), lte: D('2027-01-16T00:00:00.000Z') },
        createdAt: { gte: D('2027-01-12T06:00:00.000Z') },
      },
      select: { id: true },
    })
    // Pasados sus 3 días ya no se cobra (el barrido la corta): ni suscripción ni nada que prometer; queda «por cortar».
    expect(await estadoDelPlan(v, ENE_17)).toMatchObject({ obligacion: null, porCortar: 'sub_1' })
  })

  it('(ola r6, O) una suscripción vencida no tapa a otra viva más vieja: la viva es la obligación y la vencida queda «por cortar»', async () => {
    const B = 'chybrid0000000000000000002'
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    // Del más nuevo al más viejo: la nueva (sub_2) venció el 1-ene (sus 3 días pasaron); la vieja (sub_1) se renueva el 14-ene.
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido({ id: B, stripeSubscriptionId: 'sub_2' }), hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([
      periodo({
        id: 'cperiod0000000000000000002',
        stripeSubscriptionId: 'sub_2',
        composition: [{ contractId: B, itemId: 'si_2', featureCodes: [], priceId: 'price_x', amount: '578.84' }],
      }),
      periodo({ endsAt: ENE_14 }),
    ])
    expect(await estadoDelPlan(v, ENE_13)).toMatchObject({
      obligacion: { tipo: 'SUSCRIPCION', stripeSubscriptionId: 'sub_1', seCobraEl: ENE_14, estado: 'AL_DIA' },
      porCortar: 'sub_2',
    })
  })

  // B4 · P2/P4 · T1a (plan fino v5, Codex b4-plan r2 H2): la CADENA más larga de lecturas del lector común, medida con el código de hoy.
  // Es la línea base que el lote (`estadosDelPlanPorLote`) debe reproducir igual: el mismo resultado y, en el individual, la misma
  // ECONOMÍA (cero lecturas de apuntes cuando la suscripción cubre; aquí cada lectura la pide una decisión anterior).
  it('(B4 T1a) cadena de 7 lecturas: compra cancelada → cancelación observada → vencida → renovación en gracia → apunte de ciclo anterior → compra → aviso: FALLO del más viejo y la vencida «por cortar»', async () => {
    const id = (n: number) => `chybrid000000000000000000${n}`
    const AHORA = ENE_15
    // Del más nuevo al más viejo: D (compra cancelada), C (cancelación observada), B (vencida), A (renovación en gracia).
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    prismaMock.hybridContract.findMany.mockResolvedValue([
      hibrido({ id: id(4), stripeSubscriptionId: 'sub_4' }),
      hibrido({ id: id(3), stripeSubscriptionId: 'sub_3' }),
      hibrido({ id: id(2), stripeSubscriptionId: 'sub_2' }),
      hibrido({ id: id(1), stripeSubscriptionId: 'sub_1' }),
    ])
    const periodoDe = (n: number, endsAt: Date) =>
      periodo({
        id: `cperiod000000000000000000${n}`,
        stripeSubscriptionId: `sub_${n}`,
        endsAt,
        composition: [{ contractId: id(n), itemId: `si_${n}`, featureCodes: [], priceId: 'price_x', amount: '578.84' }],
      })
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodoDe(2, ENE_1), periodoDe(1, ENE_14)])
    const detallePorId: Record<string, ReturnType<typeof contratoPagado>> = {
      [id(4)]: contratoPagado({ purchase: { status: 'CANCELLED', operations: [] } }),
      [id(3)]: contratoPagado({ purchase: { status: 'COMPLETED', operations: [{ id: 'cop00000000000000000000001' }] } }),
      [id(2)]: contratoPagado({ paidThrough: ENE_1 }),
      [id(1)]: contratoPagado(),
    }
    prismaMock.hybridContract.findFirst.mockImplementation(
      (async (a: { where: { id: string } }) => detallePorId[a.where.id] ?? null) as never,
    )
    // Un FALLO de un ciclo ANTERIOR (su compra se aceptó el 20-dic, antes del fin de la cobertura del 14-ene): no es de este ciclo.
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(
      apunte({ estado: 'FALLO', purchaseId: 'cpurchase0000000000000001', updatedAt: D('2026-12-20T18:00:00.000Z') }) as never,
    )
    prismaMock.hybridPurchase.findFirst.mockResolvedValue({ acceptedAt: D('2026-12-20T18:00:00.000Z') } as never)
    // El rechazo de Stripe de la renovación del 14-ene (su día local en la Ciudad de México).
    prismaMock.avisoDelPlan.findFirst.mockResolvedValue({ id: 'caviso00000000000000000001' } as never)

    const e = await estadoDelPlan(v, AHORA)

    expect(e.obligacion).toMatchObject({
      tipo: 'SUSCRIPCION',
      id: id(1),
      stripeSubscriptionId: 'sub_1',
      seCobraEl: ENE_14,
      hasta: ENE_17,
      estado: 'FALLO',
    })
    expect(e.porCortar).toBe('sub_2')
    // Las 7 lecturas, cada una pedida por la decisión anterior (la base que el lote debe igualar).
    expect(prismaMock.hybridContract.findFirst).toHaveBeenCalledTimes(4)
    expect(prismaMock.cobroAlVencer.findFirst).toHaveBeenCalledTimes(1)
    expect(prismaMock.hybridPurchase.findFirst).toHaveBeenCalledTimes(1)
    expect(prismaMock.avisoDelPlan.findFirst).toHaveBeenCalledTimes(1)
    expect(prismaMock.avisoDelPlan.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          venueId: v,
          tipo: 'COBRO_FALLIDO',
          paraFecha: { gte: D('2027-01-12T00:00:00.000Z'), lte: D('2027-01-16T00:00:00.000Z') },
          createdAt: { gte: D('2027-01-12T06:00:00.000Z') },
        },
      }),
    )
  })

  // B4 T3a: la dueña cambia la zona de la sucursal en los 3 días de un rechazo; el aviso quedó guardado con el día de la zona de antes.
  it('(B4 T3a) cambio de zona: el aviso guardado con el día de la Ciudad de México se sigue encontrando con la zona de Tijuana', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    prismaMock.hybridContract.findFirst.mockResolvedValue(contratoPagado({ venue: { timezone: 'America/Tijuana' } }) as never)
    prismaMock.avisoDelPlan.findFirst.mockResolvedValue({ id: 'caviso00000000000000000001' } as never)
    expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({ tipo: 'SUSCRIPCION', estado: 'FALLO' })
    // 14-ene 06:00 UTC = 13-ene 22:00 en Tijuana: su día local es el 13; el aviso de la Ciudad de México (14) cae dentro de ±2 días.
    const where = (prismaMock.avisoDelPlan.findFirst.mock.calls[0]?.[0] as { where: { paraFecha: { gte: Date; lte: Date } } }).where
    expect(where.paraFecha.gte).toEqual(D('2027-01-11T00:00:00.000Z'))
    expect(where.paraFecha.lte).toEqual(D('2027-01-15T00:00:00.000Z'))
    expect(where.paraFecha.gte <= D('2027-01-14T00:00:00.000Z') && D('2027-01-14T00:00:00.000Z') <= where.paraFecha.lte).toBe(true)
  })

  // B4 T1b: el lote contesta IGUAL que el individual (una sola decisión, dos fuentes de datos) y con un número FIJO de lecturas.
  describe('(B4 T1b) estadosDelPlanPorLote', () => {
    const w = 'cvenue000000000000000000b'
    const id = (n: number) => `chybrid000000000000000000${n}`
    const dePorNegocio =
      <T extends { venueId: string }>(filas: T[]) =>
      (a: { where?: { venueId?: string | { in: string[] } } }) => {
        const x = a.where?.venueId
        return filas.filter(f => (typeof x === 'string' ? f.venueId === x : Array.isArray(x?.in) ? x.in.includes(f.venueId) : true))
      }
    const montar = () => {
      const periodoDe = (n: number, endsAt: Date) =>
        periodo({
          id: `cperiod000000000000000000${n}`,
          stripeSubscriptionId: `sub_${n}`,
          endsAt,
          composition: [{ contractId: id(n), itemId: `si_${n}`, featureCodes: [], priceId: 'price_x', amount: '578.84' }],
        })
      const detalles: Record<string, ReturnType<typeof contratoPagado>> = {
        [id(4)]: contratoPagado({ purchase: { status: 'CANCELLED', operations: [] } }),
        [id(3)]: contratoPagado({ purchase: { status: 'COMPLETED', operations: [{ id: 'cop00000000000000000000001' }] } }),
        [id(2)]: contratoPagado({ paidThrough: ENE_1 }),
        [id(1)]: contratoPagado(),
      }
      const hibridos = [4, 3, 2, 1].map(n => hibrido({ id: id(n), stripeSubscriptionId: `sub_${n}` }))
      const apuntes = [
        { ...apunte({ estado: 'FALLO', purchaseId: 'cpurchase0000000000000001', updatedAt: D('2026-12-20T18:00:00.000Z') }), venueId: v },
        { ...apunte({ id: 'capunte00000000000000002', estado: 'PENDIENTE' }), venueId: w },
      ]
      const avisos = [
        {
          id: 'caviso00000000000000000001',
          venueId: v,
          paraFecha: D('2027-01-14T00:00:00.000Z'),
          createdAt: D('2027-01-14T07:00:00.000Z'),
        },
      ]
      prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ venueId: w, endsAt: ENE_20 })])
      prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodoDe(2, ENE_1), periodoDe(1, ENE_14)])
      prismaMock.hybridContract.findMany.mockImplementation((async (a: {
        select?: Record<string, unknown>
        where: { id?: { in: string[] } }
      }) =>
        a.select?.purchase
          ? Object.entries(detalles)
              .filter(([k]) => a.where.id?.in?.includes(k))
              .map(([k, d]) => ({ id: k, venueId: v, ...d }))
          : hibridos) as never)
      prismaMock.hybridContract.findFirst.mockImplementation(
        (async (a: { where: { id: string } }) => detalles[a.where.id] ?? null) as never,
      )
      prismaMock.cobroAlVencer.findFirst.mockImplementation((async (a: never) => dePorNegocio(apuntes)(a)[0] ?? null) as never)
      prismaMock.cobroAlVencer.findMany.mockImplementation((async (a: never) => dePorNegocio(apuntes)(a)) as never)
      prismaMock.hybridPurchase.findFirst.mockResolvedValue({ acceptedAt: D('2026-12-20T18:00:00.000Z') } as never)
      prismaMock.hybridPurchase.findMany.mockResolvedValue([
        { id: 'cpurchase0000000000000001', venueId: v, acceptedAt: D('2026-12-20T18:00:00.000Z') },
      ] as never)
      prismaMock.avisoDelPlan.findFirst.mockImplementation((async (a: never) =>
        dePorNegocio(avisos)(a)[0] ? { id: avisos[0].id } : null) as never)
      prismaMock.avisoDelPlan.findMany.mockImplementation((async (a: never) => dePorNegocio(avisos)(a)) as never)
    }

    it('contesta lo mismo que estadoDelPlan de cada negocio, y con lecturas fijas (sin un findFirst por negocio)', async () => {
      montar()
      const individualV = await estadoDelPlan(v, ENE_15)
      const individualW = await estadoDelPlan(w, ENE_15)
      jest.clearAllMocks()
      montar()
      const { estados, completa, ilegibles } = await estadosDelPlanPorLote([v, w], ENE_15)
      expect(completa).toBe(true)
      expect(ilegibles.size).toBe(0)
      expect(estados.get(v)).toEqual(individualV)
      expect(estados.get(w)).toEqual(individualW)
      expect(estados.get(v)?.obligacion).toMatchObject({ tipo: 'SUSCRIPCION', id: id(1), estado: 'FALLO' })
      expect(estados.get(v)?.porCortar).toBe('sub_2')
      expect(estados.get(w)?.obligacion).toMatchObject({ tipo: 'APUNTE', estado: 'AL_DIA' })
      // Los contratos se leen por lote (nunca un `findFirst` por negocio); apuntes, compras y avisos sólo cuando la decisión los pide
      // (a lo más una consulta por tanda de peticiones simultáneas, no una por negocio).
      expect(prismaMock.hybridContract.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.hybridPurchase.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.hybridContract.findMany.mock.calls.length).toBeLessThanOrEqual(6)
      expect(
        prismaMock.cobroAlVencer.findMany.mock.calls.length + prismaMock.cobroAlVencer.findFirst.mock.calls.length,
      ).toBeLessThanOrEqual(2)
    })

    it('Codex código r1 #2 (ronda 2): un negocio decidido por su periodo pagado NO lee apuntes ni avisos (el lote pide lo mismo que el individual)', async () => {
      montar()
      const individual = await estadoDelPlan(v, ENE_13)
      jest.clearAllMocks()
      montar()
      const { estados, ilegibles } = await estadosDelPlanPorLote([v], ENE_13)
      expect(ilegibles.size).toBe(0)
      expect(estados.get(v)).toEqual(individual)
      expect(estados.get(v)?.obligacion).toMatchObject({ tipo: 'SUSCRIPCION', estado: 'AL_DIA' })
      expect(prismaMock.cobroAlVencer.findMany).not.toHaveBeenCalled()
      expect(prismaMock.cobroAlVencer.findFirst).not.toHaveBeenCalled()
      expect(prismaMock.avisoDelPlan.findMany).not.toHaveBeenCalled()
      expect(prismaMock.avisoDelPlan.findFirst).not.toHaveBeenCalled()
    })

    it('Codex código r1 #3: una lectura que falla por UN negocio no vuelve ilegibles a los demás (el lote se parte hasta aislarlo)', async () => {
      montar()
      const bien = prismaMock.cobroAlVencer.findMany.getMockImplementation() as (a: { where: { venueId: { in: string[] } } }) => unknown
      prismaMock.cobroAlVencer.findMany.mockImplementation((async (a: { where: { venueId: { in: string[] } } }) => {
        if (a.where.venueId.in.includes(w)) throw new Error('fila corrupta de w')
        return bien(a)
      }) as never)
      const bienUno = prismaMock.cobroAlVencer.findFirst.getMockImplementation() as (a: { where: { venueId: string } }) => unknown
      prismaMock.cobroAlVencer.findFirst.mockImplementation((async (a: { where: { venueId: string } }) => {
        if (a.where.venueId === w) throw new Error('fila corrupta de w')
        return bienUno(a)
      }) as never)
      const { estados, completa, ilegibles } = await estadosDelPlanPorLote([v, w], ENE_15)
      expect(completa).toBe(true)
      expect([...ilegibles]).toEqual([w])
      expect(estados.has(v)).toBe(true)
      expect(estados.get(v)?.obligacion).toMatchObject({ tipo: 'SUSCRIPCION', estado: 'FALLO' })
      expect(estados.has(w)).toBe(false)
    })

    it('Codex código r1 #2: una lectura INCOMPLETA (tope lleno) nunca se publica como cierta: se aísla y el negocio sale ilegible', async () => {
      montar()
      const bien = prismaMock.cobroAlVencer.findMany.getMockImplementation() as (a: { where: { venueId: { in: string[] } } }) => unknown[]
      // Con el lote entero, el tope de apuntes se llena (más filas que 10 por negocio): el estado completo no se puede afirmar.
      prismaMock.cobroAlVencer.findMany.mockImplementation((async (a: { where: { venueId: { in: string[] } } }) =>
        a.where.venueId.in.length > 1
          ? Array.from({ length: 200 }, (_, i) => ({ ...(bien(a)[0] as object), id: `capunte${i}` }))
          : bien(a)) as never)
      const { estados, completa, ilegibles } = await estadosDelPlanPorLote([v, w], ENE_15)
      expect(completa).toBe(true)
      // Partido en dos, cada negocio solo cabe en su tope: se decide normal y nadie sale ilegible por la lectura corta del lote.
      expect(ilegibles.size).toBe(0)
      expect(estados.get(v)?.obligacion).toMatchObject({ estado: 'FALLO' })
      expect(estados.get(w)?.obligacion).toMatchObject({ tipo: 'APUNTE', estado: 'AL_DIA' })
    })

    it('Codex código r1 #1 (ronda 2): partir un lote que falla NO deja negocios sin evaluar: el resultado no depende del orden ni del tamaño', async () => {
      const ids = Array.from({ length: 40 }, (_, i) => `cvenue${String(i).padStart(19, '0')}`)
      // Cualquier lectura de más de un negocio falla: el lote se parte hasta quedar uno por uno (79 llamadas, más que las 64 de antes).
      prismaMock.contratoLocal.findMany.mockImplementation((async (a: { where: { venueId: { in: string[] } } }) => {
        if (a.where.venueId.in.length > 1) throw new Error('lectura de varios negocios caída')
        return []
      }) as never)
      const { estados, ilegibles } = await estadosDelPlanPorLote(ids, ENE_15)
      expect(ilegibles.size).toBe(0)
      expect(estados.size).toBe(40)
    })

    it('un lote vacío no lee nada', async () => {
      const r = await estadosDelPlanPorLote([], ENE_15)
      expect(r.estados.size).toBe(0)
      expect(r.completa).toBe(true)
      expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    })
  })

  it('(ola r5, A) una compra sin pagar, o cancelada en sus 3 días («Quitar tarjeta»), no es la suscripción que cobra: manda el apunte', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    for (const purchase of [
      { status: 'PAYMENT_PENDING', operations: [] },
      { status: 'COMPLETED', operations: [{ id: 'cop00000000000000000000001' }] },
    ]) {
      prismaMock.hybridContract.findFirst.mockResolvedValue(contratoPagado({ purchase }) as never)
      expect(await estadoDelPlan(v, ENE_13)).toMatchObject({ obligacion: null, porCortar: null })
      expect(prismaMock.cobroAlVencer.findFirst).toHaveBeenCalled()
    }
    expect(prismaMock.hybridContract.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          purchase: {
            select: { status: true, operations: { where: { step: 'CANCEL_AT_CUT', status: 'OBSERVED' }, select: { id: true }, take: 1 } },
          },
        }),
      }),
    )
  })

  it('con baja programada la suscripción no es obligación; la de cualquier plan del lote sin baja, sí (la más nueva)', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido({ cancelAt: ENE_14 })])
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toBeNull()
    expect(prismaMock.cobroAlVencer.findFirst).toHaveBeenCalledTimes(1)
  })

  it('un prepago (pagado) de OTRO plan que termina la cobertura reemplaza el apunte; una cortesía o prueba de otro plan, no', async () => {
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(apunte({ planId: 'PRO' }) as never)
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ tipo: 'PREPAGO', endsAt: ENE_20 })])
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toBeNull()
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toMatchObject({ tipo: 'APUNTE', planId: 'PRO', seCobraEl: ENE_20 })
  })

  it('cobrándose: COBRANDO con la misma fecha; un FALLO sólo cuenta en la gracia y si es de ESTE ciclo', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ endsAt: ENE_14 })])
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(apunte({ estado: 'COBRANDO' }) as never)
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toMatchObject({ estado: 'COBRANDO', seCobraEl: ENE_14 })

    // FALLO con la cobertura aún corriendo: no es de este ciclo (no hay qué pagar ahora).
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(apunte({ estado: 'FALLO', updatedAt: ENE_13 }) as never)
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toBeNull()
    // En la gracia y fallado después del fin: FALLO con sus 3 días.
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(apunte({ estado: 'FALLO', updatedAt: ENE_15 }) as never)
    expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({ estado: 'FALLO', seCobraEl: ENE_14, hasta: ENE_17 })
    // Uno de un ciclo anterior (falló antes de este fin): no se paga aquí.
    prismaMock.cobroAlVencer.findFirst.mockResolvedValue(apunte({ estado: 'REVISAR', updatedAt: DIC_1 }) as never)
    expect((await estadoDelPlan(v, ENE_15)).obligacion).toBeNull()
  })

  it('sin ningún periodo en su gracia: vencida (lo entregado ya pasó sus 3 días) no se cobra; sin entregar todavía, se cobra sin fecha', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([])
    prismaMock.hybridContract.findFirst.mockResolvedValue(
      contratoPagado({ paidThrough: D('2027-01-09T06:00:00.000Z'), publication: null }) as never,
    )
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toBeNull()
    prismaMock.hybridContract.findFirst.mockResolvedValue(contratoPagado({ publication: null }) as never)
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toMatchObject({
      tipo: 'SUSCRIPCION',
      seCobraEl: null,
      hasta: null,
      estado: 'AL_DIA',
    })
  })

  it('sin nada que la dueña haya autorizado pagar (Gratis, prueba o cortesía sin tarjeta): null', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toBeNull()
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
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: v, feature: { code: 'PLAN_PREMIUM' } }])
    expect((await contratosNuevosQueMandan([v], ahora)).size).toBe(0)
  })

  it('sin negocios, ninguna consulta', async () => {
    jest.clearAllMocks()
    expect((await contratosNuevosQueMandan([], ahora)).size).toBe(0)
    expect(consultas()).toBe(0)
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// I-1: una sola escala de rango, la de la vigente
// ---------------------------------------------------------------------------------------------------------------------

/** La v2 de prueba con otros rangos (en orden creciente, como exige el esquema). */
const conRangos = (rangos: Record<string, number>) => {
  const d = definicionV2DePrueba()
  return { ...d, planes: d.planes.map(p => ({ ...p, rango: rangos[p.id] ?? p.rango })) }
}
/** La vigente (puntero) y las versiones por número que leen los contratos. `vigente: null` = sin puntero (el respaldo v1). */
const conVersiones = (vigente: { numero: number; def: unknown } | null, porNumero: Record<number, unknown>) => {
  prismaMock.planOfferPointer.findUnique.mockResolvedValue(
    (vigente ? punteroA(`cv${vigente.numero}`, vigente.numero, vigente.def) : null) as never,
  )
  conVersionesPorNumero(porNumero)
}
const ESPARCIDA = { FREE: 0, BASICO_2: 10, PRO: 20, PREMIUM: 30 }

describe('planQueManda · una sola escala de rango (I-1)', () => {
  it('(a) un Básico congelado con rango alto en su versión NO le gana a una fila clásica PLAN_PRO: se mide en la vigente', async () => {
    conVersiones({ numero: 3, def: definicionV2DePrueba() }, { 2: conRangos(ESPARCIDA) })
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()])
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: v, feature: { code: 'PLAN_PRO' } }])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.planId, p.rango]).toEqual(['CLASICO', 'PRO', 2])
  })

  it('(b) un PREMIUM local congelado en la v1 le gana a PLAN_PRO aunque la vigente metiera un plan debajo de Pro (sin empate)', async () => {
    conVersiones({ numero: 2, def: definicionV2DePrueba() }, { 1: versionUno() })
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba({ tipo: 'CORTESIA', planId: 'PREMIUM', ofertaNumero: 1, featureCodes: [...REPARTO_V1.PREMIUM], seatCap: null }),
    ])
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: v, feature: { code: 'PLAN_PRO' } }])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.planId, p.rango, p.baseTier]).toEqual(['LOCAL', 'PREMIUM', 3, 'PREMIUM'])
  })

  it('(c) dos contratos nuevos de versiones distintas se comparan en la escala de la vigente', async () => {
    conVersiones({ numero: 3, def: definicionV2DePrueba() }, { 1: versionUno(), 2: conRangos(ESPARCIDA) })
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba(), // BASICO_2 de la v2 (rango 10 allá, 1 en la vigente)
      prueba({ id: 'clocal000000000000cortesia', tipo: 'CORTESIA', planId: 'PRO', ofertaNumero: 1, featureCodes: [...REPARTO_V1.PRO] }),
    ])
    const p = await planQueManda(v, ahora)
    expect([p.contratoId, p.planId, p.rango]).toEqual(['clocal000000000000cortesia', 'PRO', 2])
    // Sus funciones y su tope siguen siendo los de su versión.
    expect([p.featureCodes, p.seatCap]).toEqual([[...REPARTO_V1.PRO], 3])
  })

  it('(d) un id que la vigente no trae cae al rango de su baseTier en la vigente', async () => {
    // Sin puntero: la vigente es el respaldo v1 (FREE 0 < PRO 1 < PREMIUM 2), que no conoce BASICO_2.
    const d = conRangos({ FREE: 0, PRO: 20, BASICO_2: 25, PREMIUM: 30 })
    conVersiones(null, { 2: { ...d, planes: [...d.planes].sort((a, b) => a.rango - b.rango) } })
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()])
    const p = await planQueManda(v, ahora)
    expect([p.fuente, p.planId, p.baseTier, p.rango]).toEqual(['LOCAL', 'BASICO_2', 'PRO', 1])
    // Y por eso empata con una fila clásica PLAN_PRO, que no termina: manda lo clásico.
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: v, feature: { code: 'PLAN_PRO' } }])
    expect((await planQueManda(v, ahora)).fuente).toBe('CLASICO')
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// I-2: por lote, consultas fijas y la misma regla que un negocio
// ---------------------------------------------------------------------------------------------------------------------

describe('contratosNuevosQueMandan · por lote (I-2)', () => {
  const modelos = () =>
    Object.values(prismaMock).flatMap((m: any) =>
      m && typeof m === 'object' ? Object.values(m).filter((f: any) => jest.isMockFunction(f)) : jest.isMockFunction(m) ? [m] : [],
    ) as jest.Mock[]
  const consultas = () => modelos().reduce((n, f) => n + f.mock.calls.length, 0)
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `cvenue${String(i).padStart(19, '0')}`)

  /** N negocios, cada uno con una prueba local y un híbrido v2 pagado; consultas que hizo el lote. */
  const medir = async (n: number) => {
    const negocios = ids(n)
    prismaMock.venue.findMany.mockResolvedValue(negocios.map(id => ({ id })) as never)
    prismaMock.contratoLocal.findMany.mockResolvedValue(negocios.map((id, i) => prueba({ id: `clocal${i}`, venueId: id })) as never)
    prismaMock.hybridContract.findMany.mockResolvedValue(
      negocios.map((id, i) => hibrido({ id: `chyb${i}`, venueId: id, stripeSubscriptionId: `sub_${i}` })) as never,
    )
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue(
      negocios.map((id, i) =>
        periodo({ id: `cper${i}`, venueId: id, stripeSubscriptionId: `sub_${i}`, composition: [{ contractId: `chyb${i}` }] }),
      ) as never,
    )
    jest.clearAllMocks()
    const mapa = await contratosNuevosQueMandan(negocios, ahora)
    return { tamano: mapa.size, consultas: consultas() }
  }

  it('40 negocios con contratos hacen las mismas consultas que 2', async () => {
    const dos = await medir(2)
    const cuarenta = await medir(40)
    expect([dos.tamano, cuarenta.tamano]).toEqual([2, 40])
    expect(cuarenta.consultas).toBe(dos.consultas)
    expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledTimes(1)
  })

  it('un negocio y el lote deciden igual (tabla de casos por los dos caminos)', async () => {
    type Filas = { locales?: object[]; hibridos?: object[]; periodos?: object[]; filas?: object[] }
    const casos: Record<string, (id: string) => Filas> = {
      'prueba sola': id => ({ locales: [prueba({ venueId: id })] }),
      'prueba + PLAN_PRO': id => ({ locales: [prueba({ venueId: id })], filas: [{ venueId: id, feature: { code: 'PLAN_PRO' } }] }),
      'híbrido v2 pagado': id => ({
        hibridos: [hibrido({ id: `h-${id}`, venueId: id, stripeSubscriptionId: `s-${id}` })],
        periodos: [periodo({ venueId: id, stripeSubscriptionId: `s-${id}`, composition: [{ contractId: `h-${id}` }] })],
      }),
      'cortesía PRO sobre prepago': id => ({
        locales: [
          prueba({ id: `p-${id}`, venueId: id, tipo: 'PREPAGO' }),
          prueba({ id: `c-${id}`, venueId: id, tipo: 'CORTESIA', planId: 'PRO', featureCodes: [...REPARTO_V1.PRO], seatCap: null }),
        ],
      }),
      'plan que su versión no trae': id => ({ locales: [prueba({ venueId: id, planId: 'NO_EXISTE' })] }),
      'híbrido clásico PREMIUM con concesión + prueba': id => ({
        locales: [prueba({ venueId: id })],
        hibridos: [hibrido({ id: `hc-${id}`, venueId: id, planId: null, ofertaNumero: null, planTier: 'PREMIUM', grants: [{ id: 'g' }] })],
      }),
      'periodo revertido': id => ({
        hibridos: [hibrido({ id: `hr-${id}`, venueId: id, stripeSubscriptionId: `r-${id}` })],
        periodos: [
          periodo({ venueId: id, stripeSubscriptionId: `r-${id}`, composition: [{ contractId: `hr-${id}` }], revertidoAt: DIC_1 }),
        ],
      }),
    }
    const montar = (f: Filas) => {
      prismaMock.contratoLocal.findMany.mockResolvedValue((f.locales ?? []) as never)
      prismaMock.hybridContract.findMany.mockResolvedValue((f.hibridos ?? []) as never)
      prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue((f.periodos ?? []) as never)
      prismaMock.venueFeature.findMany.mockResolvedValue((f.filas ?? []) as never)
    }
    const negocios = Object.keys(casos).map((_, i) => `ccaso${String(i).padStart(20, '0')}`)
    const uno = new Map<string, Awaited<ReturnType<typeof planQueManda>>>()
    for (const [i, filas] of Object.values(casos).entries()) {
      montar(filas(negocios[i]))
      // Con `degradar` en los dos caminos (ola 12): la tabla trae un caso ilegible, que sin él lanza (lo prueba el describe de la ola 12).
      uno.set(negocios[i], await planQueManda(negocios[i], ahora, undefined, { degradar: true }))
    }
    const todas = Object.values(casos).map((filas, i) => filas(negocios[i]))
    montar({
      locales: todas.flatMap(f => f.locales ?? []),
      hibridos: todas.flatMap(f => f.hibridos ?? []),
      periodos: todas.flatMap(f => f.periodos ?? []),
      filas: todas.flatMap(f => f.filas ?? []),
    })
    prismaMock.venue.findMany.mockResolvedValue(negocios.map(id => ({ id })) as never)
    const lote = await contratosNuevosQueMandan(negocios, ahora, undefined, { degradar: true })
    for (const [i, nombre] of Object.keys(casos).entries()) {
      const solo = uno.get(negocios[i])!
      const esperado = solo.fuente === 'LOCAL' || solo.fuente === 'HIBRIDO' ? solo : undefined
      expect([nombre, lote.get(negocios[i])]).toEqual([nombre, esperado])
    }
    // La tabla cubre los dos lados: casos que aparecen y casos que deja al lector de hoy.
    expect(lote.size).toBeGreaterThan(0)
    expect(lote.size).toBeLessThan(negocios.length)
  })
})

// F2 + C11 (Codex b1b r1 #11): los topes son del lote; si una lectura llena el suyo, se grita, nunca se corta en silencio.
describe('leerLote · tope lleno', () => {
  const locales = (n: number) => Array.from({ length: n }, (_, i) => prueba({ id: `clocal${i}`, startsAt: DIC_1, endsAt: DIC_31 }))

  // Ola 11: 50 × n, con un piso de 500 (una cadena larga de prepagos de UN negocio no llena el tope y se puede seguir renovando).
  it('501 locales para 1 negocio (se pasa del piso de 500) → 🚨 con la tabla y el tamaño del lote; se queda en el tope; lee UNA fila de más', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue(locales(501) as never)
    await planQueManda(v, ahora, undefined, { degradar: true })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('🚨'),
      expect.objectContaining({ tabla: 'ContratoLocal', take: 500, negociosEnElLote: 1 }),
    )
    expect(prismaMock.contratoLocal.findMany.mock.calls[0][0]).toMatchObject({ take: 501 })
  })

  it('con 20 negocios el tope es 50 × 20 = 1000', async () => {
    prismaMock.venue.findMany.mockResolvedValue(Array.from({ length: 20 }, (_, i) => ({ id: `cv${i}` })) as never)
    await contratosNuevosQueMandan(
      Array.from({ length: 20 }, (_, i) => `cv${i}`),
      ahora,
    )
    expect(prismaMock.contratoLocal.findMany.mock.calls.at(-1)![0]).toMatchObject({ take: 1001 })
  })

  it('justo en el tope (500 de 500) ya no es «lleno»: no grita (ola 9)', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue(locales(500) as never)
    await planQueManda(v, ahora)
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('llenó su tope'), expect.anything())
  })

  it('debajo del tope no grita', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()] as never)
    await planQueManda(v, ahora)
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('llenó su tope'), expect.anything())
  })
})

// Ola 9: el conciliador del tier lee por lotes y sólo repara con una lectura completa.
describe('resolverLoteCompleto', () => {
  const w = 'cvenue000000000000000000b'

  it('los cuatro resultados en un lote y completa; las versiones en UNA consulta', async () => {
    const x = 'cvenue000000000000000000c'
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()] as never)
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: w, feature: { code: 'PLAN_PRO' } }] as never)
    const { planes, completa } = await resolverLoteCompleto([v, w, x], ahora)
    expect(completa).toBe(true)
    expect([planes.get(v)?.fuente, planes.get(w)?.fuente, planes.get(x)?.fuente]).toEqual(['LOCAL', 'CLASICO', 'NINGUNO'])
    expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledTimes(1)
  })

  it('un tope que se pasa (locales, híbridos, periodos o filas clásicas) → incompleta', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue(
      Array.from({ length: 3 }, () => ({ venueId: v, feature: { code: 'PLAN_PRO' } })) as never,
    )
    expect((await resolverLoteCompleto([v], ahora)).completa).toBe(false)

    prismaMock.venueFeature.findMany.mockResolvedValue([
      { venueId: v, feature: { code: 'PLAN_PRO' } },
      { venueId: v, feature: { code: 'PLAN_PREMIUM' } },
    ] as never)
    expect((await resolverLoteCompleto([v], ahora)).completa).toBe(true) // 2 de 2 no es «lleno»

    prismaMock.venueFeature.findMany.mockResolvedValue([])
    // Ola 12 (M3): el de híbridos tiene piso de 200; 21 ya no lo llena.
    prismaMock.hybridContract.findMany.mockResolvedValue(Array.from({ length: 21 }, (_, i) => hibrido({ id: `chybrid${i}` })) as never)
    expect((await resolverLoteCompleto([v], ahora)).completa).toBe(true)
    prismaMock.hybridContract.findMany.mockResolvedValue(Array.from({ length: 201 }, (_, i) => hibrido({ id: `chybrid${i}` })) as never)
    expect((await resolverLoteCompleto([v], ahora)).completa).toBe(false)
  })

  it('si la consulta de versiones falla → incompleta (y el contrato no cuenta, como antes)', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()] as never)
    prismaMock.planOfferVersion.findMany.mockRejectedValue(new Error('sin base'))
    const { planes, completa } = await resolverLoteCompleto([v], ahora)
    expect(completa).toBe(false)
    expect(planes.get(v)?.fuente).toBe('NINGUNO')
  })

  // Ola 13 (Codex b1d r13 #1): la vigente rota ya no deja incompleto el lote: sólo es ilegible el negocio que tiene candidatos (la vigente
  // los ordena); el que no tiene ninguno sale NINGUNO, legible, y el conciliador lo puede reparar.
  it('si la vigente no se puede leer → sólo el negocio con candidatos sale ilegible', async () => {
    prismaMock.planOfferPointer.findUnique.mockRejectedValue(new Error('sin base'))
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()] as never)
    const { planes, completa, ilegibles } = await resolverLoteCompleto([v, w], ahora)
    expect(completa).toBe(true)
    expect([...ilegibles]).toEqual([v])
    expect(planes.get(w)?.fuente).toBe('NINGUNO')
  })

  // Ola 10 (Codex b1d r10 #2): un contrato VIVO que no se puede interpretar deja a SU negocio ilegible (el conciliador no repara con
  // él); el plan que contesta (lo que lee el acceso) no cambia, y los demás negocios del lote siguen legibles.
  it('una versión que no existe: el negocio sale ilegible; su plan, igual que en planQueManda', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ ofertaNumero: 7 })] as never)
    const { planes, completa, ilegibles } = await resolverLoteCompleto([v, w], ahora)
    expect(completa).toBe(true)
    expect([...ilegibles]).toEqual([v])
    expect(planes.get(v)?.fuente).toBe('NINGUNO')
    expect((await planQueManda(v, ahora, undefined, { degradar: true })).fuente).toBe('NINGUNO')
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('versión de un contrato'), { ofertaNumero: 7 })
  })

  it('una versión que no se puede leer (definición rota) o que no trae el plan del contrato: ilegible', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ ofertaNumero: 7 })] as never)
    conVersionesPorNumero({ 2: definicionV2DePrueba(), 7: { schemaVersion: 2, basura: true } })
    expect([...(await resolverLoteCompleto([v], ahora)).ilegibles]).toEqual([v])

    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ planId: 'NO_EXISTE' })] as never)
    conVersionesPorNumero({ 2: definicionV2DePrueba() })
    expect([...(await resolverLoteCompleto([v], ahora)).ilegibles]).toEqual([v])
  })

  it('un contrato que ya no está vivo (terminado y fuera de su gracia) no hace ilegible al negocio', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba({ ofertaNumero: 7, startsAt: D('2026-10-01T06:00:00.000Z'), endsAt: D('2026-11-01T06:00:00.000Z') }),
    ] as never)
    expect((await resolverLoteCompleto([v], ahora)).ilegibles.size).toBe(0)
  })

  it('un contrato legible: nadie ilegible', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()] as never)
    expect((await resolverLoteCompleto([v], ahora)).ilegibles.size).toBe(0)
  })
})

describe('tierDeLasAppsViejas (ola 9: una sola función para el alta del contrato y el conciliador)', () => {
  it('LOCAL o HIBRIDO: por SUS funciones; CLASICO o NINGUNO: su tier clásico', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()] as never)
    const local = await planQueManda(v, ahora)
    expect(local.fuente).toBe('LOCAL')
    expect(tierDeLasAppsViejas(local)).toBe('GRATIS') // un Básico que no cubre el Pro viejo

    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba({ tipo: 'CORTESIA', planId: 'PRO', ofertaNumero: 1, featureCodes: [...REPARTO_V1.PRO] }),
    ] as never)
    conVersionesPorNumero({ 1: versionUno(), 2: definicionV2DePrueba() })
    expect(tierDeLasAppsViejas(await planQueManda(v, ahora))).toBe('PRO')

    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: v, feature: { code: 'PLAN_PREMIUM' } }] as never)
    expect(tierDeLasAppsViejas(await planQueManda(v, ahora))).toBe('PREMIUM')

    prismaMock.venueFeature.findMany.mockResolvedValue([])
    expect(tierDeLasAppsViejas(await planQueManda(v, ahora))).toBe('GRATIS')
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
    const t: { $queryRaw: jest.Mock; $executeRaw: jest.Mock; libre: boolean } = {
      $executeRaw: jest.fn(() => Promise.resolve(0)),
      $queryRaw: jest.fn((s: string[], ..._valores: unknown[]) => {
        llamadas.push(sqlDe([s]))
        const sql = llamadas.at(-1)!
        if (sql.includes('current_setting')) return Promise.resolve([{ previo: '0' }])
        return Promise.resolve(sql.includes('pg_try_advisory_xact_lock') ? [{ tomado: t.libre }] : [])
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
    const i = llamadas.findIndex(l => l.includes('advisory'))
    expect(llamadas[i]).toContain('pg_advisory_xact_lock(hashtext(')
    expect(llamadas[i]).not.toContain('pg_try')
    expect(t.$queryRaw.mock.calls[i][1]).toBe(`stripe-obligaciones:${v}`)
  })

  // F1 (revisión final del bloque B): la espera tiene tope propio (como grantTrialForVenue/assignCompPlan) y vencerla es un 409, nunca un 500.
  const txConTope = (fallaEn?: string) => {
    const orden: string[] = []
    const t = {
      $executeRaw: jest.fn((s: string[]) => {
        orden.push(sqlDe([s]))
        return Promise.resolve(0)
      }),
      $queryRaw: jest.fn((s: string[], ..._valores: unknown[]) => {
        const sql = sqlDe([s])
        orden.push(sql)
        if (fallaEn && sql.includes(fallaEn))
          return Promise.reject(Object.assign(new Error('lock timeout'), { code: 'P2010', meta: { code: '55P03' } }))
        if (sql.includes('current_setting')) return Promise.resolve([{ previo: '7s' }])
        return Promise.resolve(sql.includes('pg_try_advisory_xact_lock') ? [{ tomado: true }] : [])
      }),
    }
    return { t, orden }
  }

  // R5 (Codex b1b r2 #5): el tope de 15 s es SÓLO para sus candados; al terminar se devuelve el valor previo, para que lo que sigue en la
  // transacción (el CAS de la conversión, que puede esperar a la limpieza de otra pestaña) espere como antes de la ola.
  it('esperando: lee el lock_timeout previo, pone 15 s, toma el candado y devuelve el previo', async () => {
    const { t, orden } = txConTope()
    await tomarCandadoDeObligaciones(t as never, v, { esperar: true })
    expect(orden[0]).toContain("current_setting('lock_timeout')")
    expect(orden[1]).toBe("SET LOCAL lock_timeout = '15s'")
    expect(orden[2]).toContain('pg_advisory_xact_lock(hashtext(')
    expect(orden[3]).toContain("set_config('lock_timeout', ?, true)")
    expect(t.$queryRaw.mock.calls.at(-1)![1]).toBe('7s')
  })

  it('R5: los tres candados del plan esperando, con UN tope de 15 s que se devuelve DESPUÉS del tercero', async () => {
    const { t, orden } = txConTope()
    await tomarCandadosDelPlan(t as never, v, { esperar: true })
    expect(orden[0]).toContain("current_setting('lock_timeout')")
    expect(orden[1]).toBe("SET LOCAL lock_timeout = '15s'")
    expect(orden.slice(2, 5).map(o => (o.includes('Invitation') ? 'inv' : o.includes('hashtext(k)') ? 'seat' : 'oblig'))).toEqual([
      'oblig',
      'inv',
      'seat',
    ])
    expect(orden[5]).toContain("set_config('lock_timeout', ?, true)")
    expect(orden).toHaveLength(6)
  })

  it('R5b: un P2028 (se agotó el plazo de la transacción esperando) también es 409 COBRO_EN_CURSO; un AppError pasa tal cual', () => {
    const p2028 = Object.assign(new Error('Transaction already closed'), { code: 'P2028' })
    expect(cobroEnCursoSiVencio(p2028)).toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    const otro = Object.assign(new Error('x'), { code: 'P2002' })
    expect(cobroEnCursoSiVencio(otro)).toBe(otro)
  })

  it('esperando y la espera vence (55P03): 409 COBRO_EN_CURSO con su texto', async () => {
    const { t } = txConTope('pg_advisory_xact_lock(hashtext(?))')
    await expect(tomarCandadoDeObligaciones(t as never, v, { esperar: true })).rejects.toMatchObject({
      statusCode: 409,
      code: 'COBRO_EN_CURSO',
      message: 'Hay un cobro en curso en este negocio. Intenta de nuevo en un minuto.',
    })
  })

  it('esperando, la espera de las invitaciones vence: también 409 COBRO_EN_CURSO', async () => {
    const { t } = txConTope('"Invitation"')
    await expect(tomarCandadosDelPlan(t as never, v, { esperar: true })).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
  })

  it('sin esperar: ni SET LOCAL ni nada nuevo (la forma de hoy)', async () => {
    const { t, orden } = txConTope()
    await tomarCandadoDeObligaciones(t as never, v, { esperar: false })
    expect(t.$executeRaw).not.toHaveBeenCalled()
    expect(orden).toHaveLength(1)
  })
})

// Ola 12 (parada tras Codex b1d r12): el lector es ESTRICTO por omisión. Si la lectura no es completa (falló la consulta de versiones o
// la vigente, una versión falta o está rota, un tope se llenó), lanza en vez de degradar. Sólo degrada quien lo pide con `degradar: true`
// (la puerta, las apps, «Tu plan»: el acceso no se cae por una lectura). En la ola 11 cada consumidor tenía que pedir la completa.
describe('ola 12 · el lector es estricto salvo que se pida degradar', () => {
  const DEGRADAR = { degradar: true }
  const incompleta = { code: 'LECTURA_INCOMPLETA', statusCode: 503 }
  const ENE_14 = D('2027-01-14T06:00:00.000Z')

  it('falla la consulta de versiones: los lectores lanzan sin pedir nada; con `degradar`, contestan como antes', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()] as never)
    prismaMock.venue.findMany.mockResolvedValue([{ id: v }] as never)
    prismaMock.planOfferVersion.findMany.mockRejectedValue(new Error('sin base'))

    await expect(planQueManda(v, ahora)).rejects.toMatchObject(incompleta)
    await expect(loQueVence(v, ahora)).rejects.toMatchObject(incompleta)
    await expect(contratosNuevosQueMandan([v], ahora)).rejects.toMatchObject(incompleta)

    expect((await planQueManda(v, ahora, undefined, DEGRADAR)).fuente).toBe('NINGUNO')
    expect((await loQueVence(v, ahora, undefined, DEGRADAR)).manda.fuente).toBe('NINGUNO')
    expect((await contratosNuevosQueMandan([v], ahora, undefined, DEGRADAR)).size).toBe(0)
  })

  it('la versión de un contrato vivo no existe o está rota: lanza (y `sigueEnSuPlan`, que lee la cobertura, también es estricto)', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ ofertaNumero: 7 })] as never)
    await expect(planQueManda(v, ahora)).rejects.toMatchObject(incompleta)
    await expect(loQueVence(v, ahora)).rejects.toMatchObject(incompleta)

    conVersionesPorNumero({ 2: definicionV2DePrueba(), 7: { schemaVersion: 2, basura: true } })
    await expect(planQueManda(v, ahora)).rejects.toMatchObject(incompleta)
    expect((await planQueManda(v, ahora, undefined, DEGRADAR)).fuente).toBe('NINGUNO')
  })

  it('la versión rota es la del periodo que TERMINA la cobertura (empieza después): loQueVence lanza', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba({ tipo: 'CORTESIA', endsAt: ENE_14 }),
      prueba({ id: 'clocal0000000000000prepago', tipo: 'PREPAGO', ofertaNumero: 7, startsAt: ENE_14, endsAt: MAR_31 }),
    ] as never)
    await expect(loQueVence(v, ahora)).rejects.toMatchObject(incompleta)
    expect((await loQueVence(v, ahora, undefined, DEGRADAR)).alFin).toBeNull()
  })

  it('la vigente no se puede leer y hay un candidato: lanza', async () => {
    prismaMock.planOfferPointer.findUnique.mockRejectedValue(new Error('sin base'))
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()] as never)
    await expect(planQueManda(v, ahora)).rejects.toMatchObject(incompleta)
    await expect(loQueVence(v, ahora)).rejects.toMatchObject(incompleta)
    expect((await planQueManda(v, ahora, undefined, DEGRADAR)).fuente).toBe('LOCAL')
  })

  it('un tope lleno: planQueManda, finDeCobertura y sigueEnSuPlan lanzan; con `degradar`, como antes', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue(Array.from({ length: 501 }, (_, i) => prueba({ id: `clocal${i}` })) as never)
    await expect(planQueManda(v, ahora)).rejects.toMatchObject(incompleta)
    await expect(finDeCobertura(v, ahora)).rejects.toMatchObject(incompleta)
    await expect(sigueEnSuPlan(v, ahora)).rejects.toMatchObject(incompleta)
    expect(await finDeCobertura(v, ahora, undefined, DEGRADAR)).toEqual(DIC_31)
  })

  it('completa: contesta lo mismo que con `degradar`; un contrato que ya no cuenta no la vuelve incompleta', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      prueba(),
      prueba({
        id: 'clocal00000000000000vieja',
        ofertaNumero: 7,
        startsAt: D('2026-10-01T06:00:00.000Z'),
        endsAt: D('2026-11-01T06:00:00.000Z'),
      }),
    ] as never)
    expect(await planQueManda(v, ahora)).toEqual(await planQueManda(v, ahora, undefined, DEGRADAR))
    expect(await loQueVence(v, ahora)).toEqual(await loQueVence(v, ahora, undefined, DEGRADAR))
    expect(await finDeCobertura(v, ahora)).toEqual(DIC_31)
  })
})

// Ola 12 (M3 de la revisión de r11): cada tope del lote tiene un piso que un negocio real no alcanza; con el lector estricto, llenarlo
// frena a quien decide (no sólo al conciliador). Siguen acotados, y lleno sigue gritando con 🚨 y lanzando.
describe('ola 12 · los topes del lote tienen piso', () => {
  const contratoV2 = (i: number) => hibrido({ id: `chybrid${String(i).padStart(19, '0')}` })

  it('híbridos: 20 × n, al menos 200 (lee UNA de más); 200 de UN negocio no es «lleno», 201 sí', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue(Array.from({ length: 200 }, (_, i) => contratoV2(i)) as never)
    await planQueManda(v, ahora)
    expect(prismaMock.hybridContract.findMany.mock.calls[0][0]).toMatchObject({ take: 201 })

    prismaMock.hybridContract.findMany.mockResolvedValue(Array.from({ length: 201 }, (_, i) => contratoV2(i)) as never)
    await expect(planQueManda(v, ahora)).rejects.toMatchObject({ code: 'LECTURA_INCOMPLETA' })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('🚨'),
      expect.objectContaining({ tabla: 'HybridContract', take: 200, negociosEnElLote: 1 }),
    )
  })

  it('periodos pagados: 100 × n, al menos 1000; 1000 no es «lleno», 1001 sí', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()] as never)
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue(
      Array.from({ length: 1000 }, (_, i) => periodo({ id: `cperiod${i}` })) as never,
    )
    await planQueManda(v, ahora)
    expect(prismaMock.hybridPaymentPeriod.findMany.mock.calls[0][0]).toMatchObject({ take: 1001 })

    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue(
      Array.from({ length: 1001 }, (_, i) => periodo({ id: `cperiod${i}` })) as never,
    )
    await expect(planQueManda(v, ahora)).rejects.toMatchObject({ code: 'LECTURA_INCOMPLETA' })
  })

  it('con 20 negocios el múltiplo ya pasa del piso: 400 híbridos y 2000 periodos', async () => {
    const lote = Array.from({ length: 20 }, (_, i) => `cv${i}`)
    prismaMock.venue.findMany.mockResolvedValue(lote.map(id => ({ id })) as never)
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido({ venueId: 'cv0' })] as never)
    await contratosNuevosQueMandan(lote, ahora)
    expect(prismaMock.hybridContract.findMany.mock.calls.at(-1)![0]).toMatchObject({ take: 401 })
    expect(prismaMock.hybridPaymentPeriod.findMany.mock.calls.at(-1)![0]).toMatchObject({ take: 2001 })
  })

  it('filas clásicas: 2 × n es exacto (una por negocio y código, sólo PLAN_PRO y PLAN_PREMIUM)', async () => {
    await planQueManda(v, ahora)
    expect(prismaMock.venueFeature.findMany.mock.calls[0][0]).toMatchObject({ take: 3 })
  })
})

// Ola 13 (Codex b1d r13 #1): la vigente sólo hace falta para ordenar y nombrar a los candidatos. Sin ninguno, «no lo cubre nada» ya lo
// dicen las consultas: el corte de un negocio sin cobertura no espera a que se arregle el catálogo. Con candidatos, sigue estricto.
describe('ola 13 · la vigente sólo se exige cuando hay candidatos', () => {
  const incompleta = { code: 'LECTURA_INCOMPLETA', statusCode: 503 }
  beforeEach(() => prismaMock.planOfferPointer.findUnique.mockRejectedValue(new Error('vigente rota')))

  it('sin nada vivo ni clásico: NINGUNO, sin lanzar (también loQueVence y el lote)', async () => {
    expect(await planQueManda(v, ahora)).toMatchObject({ fuente: 'NINGUNO', planId: 'FREE', baseTier: 'FREE' })
    expect((await loQueVence(v, ahora)).manda.fuente).toBe('NINGUNO')
    prismaMock.venue.findMany.mockResolvedValue([{ id: v }] as never)
    expect((await contratosNuevosQueMandan([v], ahora)).size).toBe(0)
  })

  it('un contrato que ya no cuenta ahora (terminó con su gracia o empieza después) tampoco la necesita', async () => {
    const ENE_10 = D('2027-01-10T06:00:00.000Z')
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ startsAt: ENE_10, endsAt: MAR_31 })] as never)
    expect((await planQueManda(v, ahora)).fuente).toBe('NINGUNO')
  })

  it('con candidatos sigue estricta: un contrato vivo, un híbrido pagado o una fila clásica', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba()] as never)
    await expect(planQueManda(v, ahora)).rejects.toMatchObject(incompleta)

    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido()] as never)
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo()] as never)
    await expect(planQueManda(v, ahora)).rejects.toMatchObject(incompleta)

    prismaMock.hybridContract.findMany.mockResolvedValue([])
    prismaMock.venueFeature.findMany.mockResolvedValue([{ venueId: v, feature: { code: 'PLAN_PRO' } }] as never)
    await expect(planQueManda(v, ahora)).rejects.toMatchObject(incompleta)
  })

  it('las filas clásicas se leen con un tope de (códigos de plan pagado) × n', async () => {
    prismaMock.planOfferPointer.findUnique.mockReset().mockResolvedValue(punteroA('cv2', 2, definicionV2DePrueba()) as never)
    await resolverLoteCompleto([v, 'cvenue000000000000000000b'], ahora)
    expect(prismaMock.venueFeature.findMany.mock.calls[0][0]).toMatchObject({ take: PAID_PLAN_TIER_CODES.length * 2 + 1 })
  })
})
