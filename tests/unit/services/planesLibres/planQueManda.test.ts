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
    // B4 P6: la consulta también lo trae (dice cuándo cobra Stripe otra vez); el que no le da acceso es el lector.
    expect(prismaMock.hybridPaymentPeriod.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.hybridPaymentPeriod.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId: { in: [v] }, stripeSubscriptionId: { in: ['sub_1'] }, endsAt: { gt: expect.any(Date) } },
      }),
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
    prismaMock.cobroAlVencer.findMany.mockReset().mockResolvedValue([])
    prismaMock.hybridPurchase.findMany.mockReset().mockResolvedValue([])
    prismaMock.avisoDelPlan.findMany.mockReset().mockResolvedValue([])
  })
  // B4 (plan v5): hay UN lector. `estadoDelPlan` es un lote de un negocio: nadie vuelve a preguntar de a uno.
  afterEach(() => {
    for (const m of [prismaMock.hybridContract, prismaMock.cobroAlVencer, prismaMock.hybridPurchase, prismaMock.avisoDelPlan])
      expect(m.findFirst).not.toHaveBeenCalled()
  })
  // Ola r5 (A): la suscripción que cobra es la de una compra pagada que nadie canceló en sus 3 días. Su cobro viene con ella.
  const cobro = (o: Record<string, unknown> = {}) => ({
    paidThrough: null,
    revision: 7,
    publication: { definition: { terms: { interval: 'MONTHLY' } } },
    venue: { timezone: 'America/Mexico_City' },
    purchase: { status: 'COMPLETED', operations: [] },
    ...o,
  })
  const suscripcion = (o: Record<string, unknown> = {}) => hibrido({ ...cobro(), ...o })
  const hayApunte = (a: ReturnType<typeof apunte>, venueId = v) =>
    prismaMock.cobroAlVencer.findMany.mockResolvedValue([{ ...a, venueId }] as never)
  const hayAvisoDeFallo = (venueId = v) => prismaMock.avisoDelPlan.findMany.mockResolvedValue([{ venueId }] as never)
  const lecturasDe = () => ({
    apuntes: prismaMock.cobroAlVencer.findMany.mock.calls.length,
    compras: prismaMock.hybridPurchase.findMany.mock.calls.length,
    avisos: prismaMock.avisoDelPlan.findMany.mock.calls.length,
  })

  it('Astra camino 1: Básico con su tarjeta y una cortesía Premium MÁS LARGA encima: usa Premium; la tarjeta cobra el Básico al fin de la cortesía', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ endsAt: ENE_14 }), cortesiaPremium()])
    hayApunte(apunte())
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
    prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    await estadoDelPlan(v, ENE_13)
    expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledTimes(1)
    // Cuáles contratos hay, y el cobro de los que pueden cobrar (Codex código r3 H4).
    expect(prismaMock.hybridContract.findMany).toHaveBeenCalledTimes(2)
    expect(prismaMock.hybridPaymentPeriod.findMany).toHaveBeenCalledTimes(1)
    // Con la suscripción viva, la tarjeta guardada no se lee: lo que cobra es la suscripción.
    expect(lecturasDe()).toEqual({ apuntes: 0, compras: 0, avisos: 0 })
  })

  it('Astra camino 2: suscripción Básico con una cortesía Premium encima: se cobra al fin de SU periodo, no al de la cortesía', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
    prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion()])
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
    hayAvisoDeFallo()
    expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({
      tipo: 'SUSCRIPCION',
      estado: 'FALLO',
      seCobraEl: ENE_14,
      hasta: ENE_17,
    })
    // B4 T3a (Codex b4-plan r1 #3 y r2 H3): el día local del aviso cambia con la zona de la sucursal, así que se busca en ±2 días (dos zonas
    // IANA válidas difieren hasta 2 días de calendario) y sólo el de ESTE ciclo: creado desde 2 días antes del fin del periodo.
    expect(prismaMock.avisoDelPlan.findMany).toHaveBeenCalledWith({
      where: {
        tipo: 'COBRO_FALLIDO',
        OR: [
          {
            venueId: v,
            paraFecha: { gte: D('2027-01-12T00:00:00.000Z'), lte: D('2027-01-16T00:00:00.000Z') },
            createdAt: { gte: D('2027-01-12T06:00:00.000Z') },
          },
        ],
      },
      distinct: ['venueId'],
      select: { venueId: true },
      take: 1,
    })
    // Pasados sus 3 días ya no se cobra (el barrido la corta): ni suscripción ni nada que prometer; queda «por cortar».
    expect(await estadoDelPlan(v, ENE_17)).toMatchObject({ obligacion: null, porCortar: 'sub_1' })
  })

  it('(ola r6, O) una suscripción vencida no tapa a otra viva más vieja: la viva es la obligación y la vencida queda «por cortar»', async () => {
    const B = 'chybrid0000000000000000002'
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    // Del más nuevo al más viejo: la nueva (sub_2) venció el 1-ene (sus 3 días pasaron); la vieja (sub_1) se renueva el 14-ene.
    prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion({ id: B, stripeSubscriptionId: 'sub_2' }), suscripcion()])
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

  // B4 T3a: la dueña cambia la zona de la sucursal en los 3 días de un rechazo; el aviso quedó guardado con el día de la zona de antes.
  it('(B4 T3a) cambio de zona: el aviso guardado con el día de la Ciudad de México se sigue encontrando con la zona de Tijuana', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion({ venue: { timezone: 'America/Tijuana' } })])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    hayAvisoDeFallo()
    expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({ tipo: 'SUSCRIPCION', estado: 'FALLO' })
    // 14-ene 06:00 UTC = 13-ene 22:00 en Tijuana: su día local es el 13; el aviso de la Ciudad de México (14) cae dentro de ±2 días.
    const [where] = (prismaMock.avisoDelPlan.findMany.mock.calls[0]?.[0] as { where: { OR: { paraFecha: { gte: Date; lte: Date } }[] } })
      .where.OR
    expect(where.paraFecha.gte).toEqual(D('2027-01-11T00:00:00.000Z'))
    expect(where.paraFecha.lte).toEqual(D('2027-01-15T00:00:00.000Z'))
    expect(where.paraFecha.gte <= D('2027-01-14T00:00:00.000Z') && D('2027-01-14T00:00:00.000Z') <= where.paraFecha.lte).toBe(true)
  })

  // B4 (plan v5): `estadoDelPlan` y `estadosDelPlanPorLote` son el MISMO lector (un lote de uno y uno de muchos). Cada caso lleva su
  // resultado escrito a mano, y debe salir igual solo, acompañado y en cualquier orden.
  describe('(B4 T1b) estadosDelPlanPorLote', () => {
    type Fila = { venueId: string; id?: string }
    type Base = {
      locales?: Fila[]
      hibridos?: Fila[]
      periodos?: Fila[]
      apuntes?: (Fila & { updatedAt: Date })[]
      compras?: Fila[]
      avisos?: (Fila & { paraFecha: Date; createdAt: Date })[]
    }
    /** Una base mínima: cada consulta contesta sólo lo que piden su `where`, su `distinct` (antes que el `take`) y su `take`. */
    const base = (b: Base) => {
      const de = (filas: Fila[] = []) =>
        (async (a: { where: { venueId: { in: string[] }; id?: { in: string[] } }; take: number }) => {
          const pedidos = new Set(a.where.venueId.in)
          const porId = a.where.id && new Set(a.where.id.in)
          return filas.filter(f => pedidos.has(f.venueId) && (!porId || porId.has(f.id as string))).slice(0, a.take)
        }) as never
      prismaMock.contratoLocal.findMany.mockImplementation(de(b.locales))
      prismaMock.hybridContract.findMany.mockImplementation(de(b.hibridos))
      prismaMock.hybridPaymentPeriod.findMany.mockImplementation(de(b.periodos))
      prismaMock.hybridPurchase.findMany.mockImplementation(de(b.compras))
      prismaMock.cobroAlVencer.findMany.mockImplementation((async (a: { where: { venueId: { in: string[] } }; take: number }) => {
        const ultimo = new Map<string, Fila & { updatedAt: Date }>()
        for (const f of b.apuntes ?? []) {
          const otro = ultimo.get(f.venueId)
          if (a.where.venueId.in.includes(f.venueId) && (!otro || f.updatedAt > otro.updatedAt)) ultimo.set(f.venueId, f)
        }
        return [...ultimo.values()].slice(0, a.take)
      }) as never)
      prismaMock.avisoDelPlan.findMany.mockImplementation((async (a: {
        where: { OR: { venueId: string; paraFecha: { gte: Date; lte: Date }; createdAt: { gte: Date } }[] }
      }) => {
        const suyos = (b.avisos ?? []).filter(f =>
          a.where.OR.some(
            o =>
              o.venueId === f.venueId && f.paraFecha >= o.paraFecha.gte && f.paraFecha <= o.paraFecha.lte && f.createdAt >= o.createdAt.gte,
          ),
        )
        return [...new Set(suyos.map(f => f.venueId))].map(venueId => ({ venueId }))
      }) as never)
    }
    const juntar = (partes: Base[]): Base => ({
      locales: partes.flatMap(p => p.locales ?? []),
      hibridos: partes.flatMap(p => p.hibridos ?? []),
      periodos: partes.flatMap(p => p.periodos ?? []),
      apuntes: partes.flatMap(p => p.apuntes ?? []),
      compras: partes.flatMap(p => p.compras ?? []),
      avisos: partes.flatMap(p => p.avisos ?? []),
    })
    const limpiarLlamadas = () => {
      for (const m of ['contratoLocal', 'hybridContract', 'hybridPaymentPeriod', 'cobroAlVencer', 'hybridPurchase', 'avisoDelPlan'])
        prismaMock[m].findMany.mockClear()
    }
    const consultas = () => ({
      locales: prismaMock.contratoLocal.findMany.mock.calls.length,
      contratos: prismaMock.hybridContract.findMany.mock.calls.length,
      periodos: prismaMock.hybridPaymentPeriod.findMany.mock.calls.length,
      ...lecturasDe(),
    })
    const DIC_20 = D('2026-12-20T18:00:00.000Z')
    const sub = (venueId: string, n: number, o: Record<string, unknown> = {}) =>
      suscripcion({ id: `h${n}-${venueId}`, venueId, stripeSubscriptionId: `sub${n}-${venueId}`, ...o })
    const pagado = (venueId: string, n: number, endsAt: Date) =>
      periodo({ venueId, stripeSubscriptionId: `sub${n}-${venueId}`, endsAt, composition: [{ contractId: `h${n}-${venueId}` }] })
    const aviso = (venueId: string) => ({ venueId, paraFecha: D('2027-01-14T00:00:00.000Z'), createdAt: D('2027-01-14T07:00:00.000Z') })

    /** Cada caso, con lo que hay en la base y lo que se espera (escrito a mano). Se evalúan el 15 de enero. */
    const CASOS: Record<string, { hay: (id: string) => Base; espera: (id: string) => Record<string, unknown> }> = {
      // La cadena más larga (Codex b4-plan r4): D (compra cancelada) → C (cancelación observada) → B (vencida) → A (renovación en su
      // gracia) → un FALLO de un ciclo anterior → su compra → el aviso de Stripe.
      'cadena de 7': {
        hay: id => ({
          hibridos: [
            sub(id, 4, { purchase: { status: 'CANCELLED', operations: [] } }),
            sub(id, 3, { purchase: { status: 'COMPLETED', operations: [{ id: 'cop00000000000000000000001' }] } }),
            sub(id, 2, { paidThrough: ENE_1 }),
            sub(id, 1),
          ],
          periodos: [pagado(id, 2, ENE_1), pagado(id, 1, ENE_14)],
          apuntes: [{ ...apunte({ estado: 'FALLO', purchaseId: `compra-${id}`, updatedAt: ENE_15 }), venueId: id }],
          compras: [{ id: `compra-${id}`, venueId: id, acceptedAt: DIC_20 } as Fila],
          avisos: [aviso(id)],
        }),
        espera: id => ({
          obligacion: { tipo: 'SUSCRIPCION', id: `h1-${id}`, estado: 'FALLO', seCobraEl: ENE_14, hasta: ENE_17 },
          porCortar: `sub2-${id}`,
          yaPago: false,
        }),
      },
      'renovación que Stripe todavía cobra (sin aviso de rechazo)': {
        hay: id => ({ hibridos: [sub(id, 1)], periodos: [pagado(id, 1, ENE_14)] }),
        // (P5 T0) Sólo está en sus 3 días: lo pagado ya terminó.
        espera: id => ({
          obligacion: { tipo: 'SUSCRIPCION', id: `h1-${id}`, estado: 'COBRANDO', seCobraEl: ENE_14 },
          porCortar: null,
          yaPago: false,
        }),
      },
      'suscripción al corriente': {
        hay: id => ({ hibridos: [sub(id, 1)], periodos: [pagado(id, 1, ENE_20)] }),
        espera: id => ({
          obligacion: { tipo: 'SUSCRIPCION', id: `h1-${id}`, estado: 'AL_DIA', seCobraEl: ENE_20 },
          porCortar: null,
          yaPago: true,
        }),
      },
      'la tarjeta guardada no pasó en ESTE ciclo': {
        hay: id => ({
          locales: [prueba({ id: `l-${id}`, venueId: id, endsAt: ENE_14 })],
          apuntes: [{ ...apunte({ estado: 'FALLO', purchaseId: `compra-${id}`, updatedAt: DIC_20 }), venueId: id }],
          compras: [{ id: `compra-${id}`, venueId: id, acceptedAt: ENE_15 } as Fila],
        }),
        espera: () => ({ obligacion: { tipo: 'APUNTE', planId: 'BASICO_2', estado: 'FALLO', seCobraEl: ENE_14 }, porCortar: null }),
      },
      'tarjeta guardada para el fin de la prueba': {
        hay: id => ({
          locales: [prueba({ id: `l-${id}`, venueId: id, endsAt: ENE_20 })],
          apuntes: [{ ...apunte(), venueId: id }],
        }),
        espera: () => ({
          obligacion: { tipo: 'APUNTE', estado: 'AL_DIA', seCobraEl: ENE_20, importeCents: 57884 },
          porCortar: null,
          yaPago: false,
        }),
      },
      'cortesía sin tarjeta': {
        hay: id => ({ locales: [cortesiaPremium({ id: `l-${id}`, venueId: id })] }),
        espera: () => ({ obligacion: null, porCortar: null, manda: { planId: 'PREMIUM' }, yaPago: false }),
      },
      'baja programada': {
        hay: id => ({ hibridos: [sub(id, 1, { cancelAt: ENE_20 })], periodos: [pagado(id, 1, ENE_20)] }),
        espera: () => ({ obligacion: null, porCortar: null, yaPago: true }),
      },
      // (P5 T0, Codex r4 H5) Lo pagado que corre hoy se dice aunque otro plan mande encima y ya no haya nada que cobrar.
      'cortesía Premium larga sobre un Pro pagado con la baja puesta': {
        hay: id => ({
          locales: [cortesiaPremium({ id: `l-${id}`, venueId: id, endsAt: MAR_31 })],
          hibridos: [sub(id, 1, { planId: 'PRO', cancelAt: ENE_20 })],
          periodos: [pagado(id, 1, ENE_20)],
        }),
        espera: () => ({ obligacion: null, manda: { tipo: 'CORTESIA', planId: 'PREMIUM' }, yaPago: true }),
      },
      'la misma, con el pago del Pro devuelto': {
        hay: id => ({
          locales: [cortesiaPremium({ id: `l-${id}`, venueId: id, endsAt: MAR_31 })],
          hibridos: [sub(id, 1, { planId: 'PRO', cancelAt: ENE_20 })],
          periodos: [{ ...pagado(id, 1, ENE_20), revertidoAt: ENE_14 }],
        }),
        espera: () => ({ obligacion: null, manda: { planId: 'PREMIUM' }, yaPago: false }),
      },
      'prepago corriendo debajo de una cortesía': {
        hay: id => ({
          locales: [
            cortesiaPremium({ id: `l-${id}`, venueId: id, endsAt: MAR_31 }),
            prueba({ id: `p-${id}`, venueId: id, tipo: 'PREPAGO', endsAt: ENE_20 }),
          ],
        }),
        espera: () => ({ obligacion: null, manda: { planId: 'PREMIUM' }, yaPago: true }),
      },
      'prepago que todavía no empieza': {
        hay: id => ({
          locales: [
            cortesiaPremium({ id: `l-${id}`, venueId: id }),
            prueba({ id: `p-${id}`, venueId: id, tipo: 'PREPAGO', startsAt: ENE_20, endsAt: MAR_31 }),
          ],
        }),
        espera: () => ({ obligacion: null, manda: { planId: 'PREMIUM' }, yaPago: false }),
      },
      'prepago que sólo está en sus 3 días': {
        hay: id => ({ locales: [prueba({ id: `p-${id}`, venueId: id, tipo: 'PREPAGO', endsAt: ENE_14 })] }),
        espera: () => ({ obligacion: null, manda: { tipo: 'PREPAGO' }, yaPago: false }),
      },
    }
    const NOMBRES = Object.keys(CASOS)
    const negocio = (i: number) => `cvenue${String(i).padStart(19, '0')}`

    it.each(NOMBRES)('%s: sale igual solo y acompañado, con una consulta por tabla (los contratos, a lo más dos)', async nombre => {
      const { hay, espera } = CASOS[nombre]
      base(hay(v))
      const solo = await estadoDelPlan(v, ENE_15)
      expect(solo).toMatchObject(espera(v))
      const { contratos, ...deLasDemas } = consultas()
      expect(contratos).toBeLessThanOrEqual(2)
      expect(Math.max(...Object.values(deLasDemas))).toBe(1)
      // El mismo negocio, en medio de los demás casos.
      const otros = NOMBRES.map((_, i) => negocio(i))
      base(juntar([hay(v), ...otros.map((id, i) => CASOS[NOMBRES[i]].hay(id))]))
      const { estados, ilegibles } = await estadosDelPlanPorLote([...otros.slice(0, 3), v, ...otros.slice(3)], ENE_15)
      expect(ilegibles.size).toBe(0)
      expect(estados.get(v)).toEqual(solo)
    })

    it('cada caso pregunta sólo lo que su decisión necesita: ni el lote ni el individual leen de más', async () => {
      // [contratos, apuntes, compras, avisos]: la segunda de contratos es la de su cobro, sólo si alguno puede cobrar.
      const lee: Record<string, [number, number, number, number]> = {
        'cadena de 7': [2, 1, 1, 1],
        'renovación que Stripe todavía cobra (sin aviso de rechazo)': [2, 1, 0, 1],
        'suscripción al corriente': [2, 0, 0, 0],
        'la tarjeta guardada no pasó en ESTE ciclo': [1, 1, 1, 0],
        'tarjeta guardada para el fin de la prueba': [1, 1, 0, 0],
        'cortesía sin tarjeta': [1, 1, 0, 0],
        'baja programada': [1, 1, 0, 0],
        'cortesía Premium larga sobre un Pro pagado con la baja puesta': [1, 1, 0, 0],
        'la misma, con el pago del Pro devuelto': [1, 1, 0, 0],
        'prepago corriendo debajo de una cortesía': [1, 1, 0, 0],
        'prepago que todavía no empieza': [1, 1, 0, 0],
        'prepago que sólo está en sus 3 días': [1, 1, 0, 0],
      }
      for (const nombre of NOMBRES) {
        base(CASOS[nombre].hay(v))
        for (const leer of [() => estadoDelPlan(v, ENE_15), () => estadosDelPlanPorLote([v], ENE_15)]) {
          limpiarLlamadas()
          await leer()
          const { contratos, apuntes, compras, avisos } = consultas()
          expect([nombre, contratos, apuntes, compras, avisos]).toEqual([nombre, ...lee[nombre]])
        }
      }
    })

    it('(P5 T0) lo pagado corre desde su primer instante y deja de correr en el que termina', async () => {
      base({ locales: [prueba({ tipo: 'PREPAGO', startsAt: ENE_14, endsAt: ENE_20 })] })
      const yaPago = async (cuando: Date) => (await estadoDelPlan(v, cuando)).yaPago
      expect([await yaPago(new Date(ENE_14.getTime() - 1)), await yaPago(ENE_14)]).toEqual([false, true])
      expect([await yaPago(new Date(ENE_20.getTime() - 1)), await yaPago(ENE_20)]).toEqual([true, false])
    })

    it('200 negocios de distinta profundidad: las mismas consultas que uno solo, cada uno con su resultado, en cualquier orden', async () => {
      const ids = Array.from({ length: 200 }, (_, i) => negocio(i))
      const caso = (i: number) => CASOS[NOMBRES[i % NOMBRES.length]]
      base(juntar(ids.map((id, i) => caso(i).hay(id))))
      const alDerecho = await estadosDelPlanPorLote(ids, ENE_15)
      expect(consultas()).toEqual({ locales: 1, contratos: 2, periodos: 1, apuntes: 1, compras: 1, avisos: 1 })
      expect([alDerecho.estados.size, alDerecho.ilegibles.size]).toEqual([200, 0])
      ids.forEach((id, i) => expect(alDerecho.estados.get(id)).toMatchObject(caso(i).espera(id)))
      expect((await estadosDelPlanPorLote([...ids].reverse(), ENE_15)).estados).toEqual(alDerecho.estados)
    })

    it('Codex código r2 #1: 200 negocios con 100 prepagos semanales cada uno salen TODOS, sin partir el lote', async () => {
      const ids = Array.from({ length: 200 }, (_, i) => negocio(i))
      const SEMANA = 7 * 86_400_000
      base({
        locales: ids.flatMap(id =>
          Array.from({ length: 100 }, (_, k) =>
            prueba({
              id: `p${k}-${id}`,
              venueId: id,
              tipo: 'PREPAGO',
              startsAt: new Date(ENE_14.getTime() + k * SEMANA),
              endsAt: new Date(ENE_14.getTime() + (k + 1) * SEMANA),
            }),
          ),
        ),
      })
      const { estados, ilegibles } = await estadosDelPlanPorLote(ids, ENE_15)
      expect([estados.size, ilegibles.size]).toEqual([200, 0])
      expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledTimes(1)
    })

    it('Codex código r2 #1: el tope es de CADA negocio; quien se pasa del suyo es ilegible solo y acompañado, y no arrastra a nadie', async () => {
      const muchos = Array.from({ length: 501 }, (_, k) => prueba({ id: `p${k}`, venueId: v, endsAt: ENE_20 }))
      const vecinos = Array.from({ length: 10 }, (_, i) => negocio(i))
      base({ locales: [...muchos, ...vecinos.map(id => prueba({ id: `l-${id}`, venueId: id, endsAt: ENE_20 }))] })
      await expect(estadoDelPlan(v, ENE_15)).rejects.toMatchObject({ code: 'LECTURA_INCOMPLETA' })
      expect([...(await estadosDelPlanPorLote([v], ENE_15)).ilegibles]).toEqual([v])
      const { estados, ilegibles } = await estadosDelPlanPorLote([v, ...vecinos], ENE_15)
      expect([...ilegibles]).toEqual([v])
      expect([...estados.keys()].sort()).toEqual(vecinos)
    })

    it('Codex código r3 H1: los contratos locales de cada negocio salen de ESA lectura, los mismos solo que acompañado; de un ilegible, ninguno', async () => {
      const [B, A, lleno] = [negocio(1), negocio(2), negocio(3)]
      const muchos = (venueId: string, k: number) =>
        Array.from({ length: k }, (_, i) =>
          prueba({ id: `p${String(i).padStart(3, '0')}-${venueId}`, venueId, tipo: 'CORTESIA', endsAt: ENE_20, revision: i + 1 }),
        )
      base({ locales: [...muchos(B, 61), ...muchos(A, 1), ...muchos(lleno, 501)] })
      const deB = async (ids: string[]) => (await estadosDelPlanPorLote(ids, ENE_15)).locales.get(B)?.map(c => [c.id, c.revision])
      const solo = await deB([B])
      expect(solo).toHaveLength(61)
      expect(solo?.[60]).toEqual([`p060-${B}`, 61])
      expect(await deB([A, B])).toEqual(solo)
      const { ilegibles, locales } = await estadosDelPlanPorLote([lleno, B, A], ENE_15)
      expect([...ilegibles]).toEqual([lleno])
      expect([...locales].map(([id, suyos]) => [id, suyos.length])).toEqual([
        [B, 61],
        [A, 1],
      ])
    })

    it('Codex código r1 #3: una lectura que falla por UN negocio no vuelve ilegibles a los demás (el lote se parte hasta aislarlo)', async () => {
      const ids = Array.from({ length: 200 }, (_, i) => negocio(i))
      const malo = ids[0]
      base(juntar(ids.map(id => CASOS['tarjeta guardada para el fin de la prueba'].hay(id))))
      const bien = prismaMock.cobroAlVencer.findMany.getMockImplementation() as (a: { where: { venueId: { in: string[] } } }) => unknown
      prismaMock.cobroAlVencer.findMany.mockImplementation((async (a: { where: { venueId: { in: string[] } } }) => {
        if (a.where.venueId.in.includes(malo)) throw new Error('fila corrupta')
        return bien(a)
      }) as never)
      const { estados, ilegibles } = await estadosDelPlanPorLote(ids, ENE_15)
      expect([...ilegibles]).toEqual([malo])
      expect(estados.size).toBe(199)
      expect(estados.has(malo)).toBe(false)
    })

    it('la base caída no se reintenta por mitades: una consulta y se avisa («intenta de nuevo»), nunca un resultado a medias', async () => {
      const ids = Array.from({ length: 200 }, (_, i) => negocio(i))
      prismaMock.contratoLocal.findMany.mockRejectedValue(
        Object.assign(new Error('Timed out fetching a new connection'), { code: 'P2024' }),
      )
      await expect(estadosDelPlanPorLote(ids, ENE_15)).rejects.toMatchObject({ statusCode: 503, code: 'LECTURA_INCOMPLETA' })
      expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledTimes(1)
    })

    it('si TODO falla sin un código conocido (una transacción ya abortada), se detiene pronto: no multiplica la falla por cada negocio', async () => {
      const ids = Array.from({ length: 200 }, (_, i) => negocio(i))
      prismaMock.contratoLocal.findMany.mockRejectedValue(new Error('current transaction is aborted'))
      await expect(estadosDelPlanPorLote(ids, ENE_15)).rejects.toMatchObject({ statusCode: 503, code: 'LECTURA_INCOMPLETA' })
      expect(prismaMock.contratoLocal.findMany.mock.calls.length).toBeLessThan(20)
    })

    // Codex código r3 H2: el lector de versiones se traga su error para no quitarle el acceso a nadie; el lote no puede confundir eso con
    // «este negocio no se puede leer» y contestar sin él.
    describe('una falla de la base al leer las versiones es 503, nunca un negocio ilegible', () => {
      const sinConexion = Object.assign(new Error("Can't reach database server"), { code: 'P1001' })
      const abortada = Object.assign(new Error('Raw query failed'), { code: 'P2010', meta: { code: '25P02' } })
      const fallas: [string, () => void][] = [
        ['la vigente, sin conexión', () => prismaMock.planOfferPointer.findUnique.mockRejectedValue(sinConexion)],
        ['las versiones de los contratos, sin conexión', () => prismaMock.planOfferVersion.findMany.mockRejectedValue(sinConexion)],
        ['las versiones, con la transacción ya abortada', () => prismaMock.planOfferVersion.findMany.mockRejectedValue(abortada)],
      ]
      it.each(fallas)('%s', async (_, falla) => {
        base(CASOS['cortesía sin tarjeta'].hay(v))
        falla()
        await expect(estadosDelPlanPorLote([v], ENE_15)).rejects.toMatchObject({ statusCode: 503, code: 'LECTURA_INCOMPLETA' })
        // Y no se insiste contra una base que no contesta.
        expect(prismaMock.contratoLocal.findMany).toHaveBeenCalledTimes(1)
      })

      it('la vigente ROTA (se leyó, pero no sirve) sigue siendo de quien la necesita: ilegible con candidatos, legible sin ellos', async () => {
        prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv2', 2, { schemaVersion: 2, planes: [] }) as never)
        base(CASOS['cortesía sin tarjeta'].hay(v))
        const { estados, ilegibles } = await estadosDelPlanPorLote([v, negocio(1)], ENE_15)
        expect([[...ilegibles], [...estados.keys()]]).toEqual([[v], [negocio(1)]])
      })
    })

    it('más de 200 negocios se leen por tandas; un lote vacío no lee nada', async () => {
      const ids = Array.from({ length: 401 }, (_, i) => negocio(i))
      base(juntar(ids.map(id => CASOS['cortesía sin tarjeta'].hay(id))))
      expect((await estadosDelPlanPorLote([...ids, ...ids], ENE_15)).estados.size).toBe(401)
      const tandas = prismaMock.contratoLocal.findMany.mock.calls.map(
        (llamada: unknown[]) => (llamada[0] as { where: { venueId: { in: string[] } } }).where.venueId.in.length,
      )
      expect(tandas).toEqual([200, 200, 1])
      limpiarLlamadas()
      const vacio = await estadosDelPlanPorLote([], ENE_15)
      expect([vacio.estados.size, vacio.ilegibles.size, prismaMock.contratoLocal.findMany.mock.calls.length]).toEqual([0, 0, 0])
    })

    it('una versión que no se puede leer deja ilegible sólo a su negocio, y nunca sale también con un estado', async () => {
      base(juntar([CASOS['cortesía sin tarjeta'].hay(negocio(1)), { locales: [prueba({ venueId: v, ofertaNumero: 7, endsAt: ENE_20 })] }]))
      const { estados, ilegibles } = await estadosDelPlanPorLote([v, negocio(1)], ENE_15)
      expect([...ilegibles]).toEqual([v])
      expect([...estados.keys()]).toEqual([negocio(1)])
    })
  })

  it('(ola r5, A) una compra sin pagar, o cancelada en sus 3 días («Quitar tarjeta»), no es la suscripción que cobra: manda el apunte', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    for (const purchase of [
      { status: 'PAYMENT_PENDING', operations: [] },
      { status: 'COMPLETED', operations: [{ id: 'cop00000000000000000000001' }] },
    ]) {
      prismaMock.cobroAlVencer.findMany.mockClear()
      prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion({ purchase })])
      expect(await estadoDelPlan(v, ENE_13)).toMatchObject({ obligacion: null, porCortar: null })
      expect(lecturasDe().apuntes).toBe(1)
    }
    // Lo que decide si cobra, de todos los candidatos del negocio de una vez (plan v5), por su id Y su negocio.
    expect(prismaMock.hybridContract.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: { in: ['chybrid0000000000000000001'] }, venueId: { in: [v] } },
        select: expect.objectContaining({
          paidThrough: true,
          revision: true,
          purchase: {
            select: { status: true, operations: { where: { step: 'CANCEL_AT_CUT', status: 'OBSERVED' }, select: { id: true }, take: 1 } },
          },
        }),
        take: 1,
      }),
    )
  })

  // Codex código r3 H4: guardar tarjeta, comprar o pagar no pueden caerse por el detalle de un contrato que no cobra (como en develop).
  describe('el detalle del cobro sólo se lee de los contratos que pueden cobrar', () => {
    const conElDetalleRoto = (contratos: unknown[]) =>
      prismaMock.hybridContract.findMany.mockImplementation((async (a: { select: Record<string, unknown> }) => {
        if (a.select.purchase) throw Object.assign(new Error('Timed out fetching a new connection'), { code: 'P2024' })
        return contratos
      }) as never)

    it.each([
      ['con la baja programada', { cancelAt: ENE_14 }],
      ['clásico, con sus funciones vivas', { planId: null, ofertaNumero: null, planTier: 'PRO', grants: [{ id: 'g1' }] }],
    ])('uno %s no lo pide: si esa lectura falla, el negocio contesta igual', async (_, o) => {
      prismaMock.contratoLocal.findMany.mockResolvedValue([])
      prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
      conElDetalleRoto([suscripcion(o)])
      expect(await estadoDelPlan(v, ENE_13)).toMatchObject({ obligacion: null, porCortar: null })
      const { estados } = await estadosDelPlanPorLote([v], ENE_13)
      expect(estados.get(v)).toMatchObject({ obligacion: null, porCortar: null })
    })

    it('una suscripción vigente sí: sin él no se decide', async () => {
      conElDetalleRoto([suscripcion()])
      await expect(estadoDelPlan(v, ENE_13)).rejects.toMatchObject({ code: 'P2024' })
    })
  })

  it('quien sólo pregunta qué plan manda no lee el cobro de los contratos (su consulta no cambia)', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion()])
    await planQueManda(v, ENE_13)
    await loQueVence(v, ENE_13)
    for (const [args] of prismaMock.hybridContract.findMany.mock.calls) {
      const select = (args as { select: Record<string, unknown> }).select
      expect([select.paidThrough, select.revision, select.publication, select.venue, select.purchase]).toEqual(Array(5).fill(undefined))
    }
  })

  it('con baja programada la suscripción no es obligación; la de cualquier plan del lote sin baja, sí (la más nueva)', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion({ cancelAt: ENE_14 })])
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toBeNull()
    expect(lecturasDe().apuntes).toBe(1)
  })

  it('un prepago (pagado) de OTRO plan que termina la cobertura reemplaza el apunte; una cortesía o prueba de otro plan, no', async () => {
    hayApunte(apunte({ planId: 'PRO' }))
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ tipo: 'PREPAGO', endsAt: ENE_20 })])
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toBeNull()
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toMatchObject({ tipo: 'APUNTE', planId: 'PRO', seCobraEl: ENE_20 })
  })

  it('cobrándose: COBRANDO con la misma fecha; un FALLO sólo cuenta en la gracia y si es de ESTE ciclo', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ endsAt: ENE_14 })])
    hayApunte(apunte({ estado: 'COBRANDO' }))
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toMatchObject({ estado: 'COBRANDO', seCobraEl: ENE_14 })

    // FALLO con la cobertura aún corriendo: no es de este ciclo (no hay qué pagar ahora).
    hayApunte(apunte({ estado: 'FALLO', updatedAt: ENE_13 }))
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toBeNull()
    // En la gracia y fallado después del fin: FALLO con sus 3 días.
    hayApunte(apunte({ estado: 'FALLO', updatedAt: ENE_15 }))
    expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({ estado: 'FALLO', seCobraEl: ENE_14, hasta: ENE_17 })
    // Uno de un ciclo anterior (falló antes de este fin): no se paga aquí.
    hayApunte(apunte({ estado: 'REVISAR', updatedAt: DIC_1 }))
    expect((await estadoDelPlan(v, ENE_15)).obligacion).toBeNull()
  })

  it('sin ningún periodo en su gracia: vencida (lo entregado ya pasó sus 3 días) no se cobra; sin entregar todavía, se cobra sin fecha', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([])
    prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion({ paidThrough: D('2027-01-09T06:00:00.000Z'), publication: null })])
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toBeNull()
    prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion({ publication: null })])
    expect((await estadoDelPlan(v, ENE_13)).obligacion).toMatchObject({
      tipo: 'SUSCRIPCION',
      seCobraEl: null,
      hasta: null,
      estado: 'AL_DIA',
    })
  })

  // B4 P6: se le devolvió la renovación y la suscripción sigue viva: Stripe cobra otra vez al fin de ESE ciclo, no del que da acceso.
  it('(B4 P6) con la renovación devuelta, se cobra al fin del último periodo; el acceso no cambia y no se lee nada de más', async () => {
    const FEB_13 = D('2027-02-13T06:00:00.000Z')
    const FEB_16 = D('2027-02-16T06:00:00.000Z')
    prismaMock.contratoLocal.findMany.mockResolvedValue([])
    prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion()])
    prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([
      periodo({ endsAt: ENE_14 }),
      periodo({ id: 'cperiod0000000000000000002', startsAt: ENE_14, endsAt: FEB_13, revertidoAt: ENE_15 }),
    ])
    const enSusTresDias = await estadoDelPlan(v, ENE_15)
    expect(enSusTresDias.manda).toMatchObject({ planId: 'BASICO_2', finDeCobertura: ENE_14, finDelContrato: ENE_14 })
    expect(enSusTresDias.fin).toEqual(ENE_14)
    expect(enSusTresDias.obligacion).toMatchObject({ estado: 'AL_DIA', seCobraEl: FEB_13, hasta: FEB_16 })
    expect(await pagadoPorAdelantado(v, ENE_13)).toEqual([{ planId: 'BASICO_2', stripeSubscriptionId: 'sub_1', hasta: ENE_14 }])
    prismaMock.hybridPaymentPeriod.findMany.mockClear()
    await estadoDelPlan(v, ENE_15)
    expect(prismaMock.hybridPaymentPeriod.findMany).toHaveBeenCalledTimes(1)
    expect(lecturasDe()).toEqual({ apuntes: 0, compras: 0, avisos: 0 })

    // Ese día la cobra; y el aviso del rechazo se busca en ESE ciclo, no en el que ya se había renovado.
    expect((await estadoDelPlan(v, FEB_13)).obligacion).toMatchObject({ estado: 'COBRANDO', seCobraEl: FEB_13 })
    expect(prismaMock.avisoDelPlan.findMany.mock.calls.at(-1)![0]).toMatchObject({
      where: { OR: [{ paraFecha: { gte: D('2027-02-11T00:00:00.000Z'), lte: D('2027-02-15T00:00:00.000Z') } }] },
    })
    hayAvisoDeFallo()
    expect((await estadoDelPlan(v, FEB_13)).obligacion).toMatchObject({ estado: 'FALLO', seCobraEl: FEB_13, hasta: FEB_16 })
    expect(await estadoDelPlan(v, FEB_16)).toMatchObject({ obligacion: null, porCortar: 'sub_1' })
  })

  // B4 P6 (T5): hasta cuándo llega lo que ya pagó (o su prueba) de ESE plan. Es lo único que «Quitar tarjeta» puede prometer.
  describe('(B4 P6) sigueHasta: hasta cuándo llega lo pagado de ESE plan', () => {
    const sigue = async (en: Date) => (await estadoDelPlan(v, en)).obligacion?.sigueHasta

    it('mensual al día: el fin de su periodo; ya terminado, null', async () => {
      prismaMock.contratoLocal.findMany.mockResolvedValue([])
      prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion()])
      prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
      expect(await sigue(ENE_13)).toEqual(ENE_14)
      expect(await sigue(ENE_15)).toBeNull()
    })

    it('la renovación devuelta y el mes anterior en sus 3 días: null, aunque se cobre el mes siguiente', async () => {
      const FEB_13 = D('2027-02-13T06:00:00.000Z')
      prismaMock.contratoLocal.findMany.mockResolvedValue([])
      prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion()])
      prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([
        periodo({ endsAt: ENE_14 }),
        periodo({ id: 'cperiod0000000000000000002', startsAt: ENE_14, endsAt: FEB_13, revertidoAt: ENE_15 }),
      ])
      expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({ seCobraEl: FEB_13, sigueHasta: null })
    })

    it('cortesía de otro plan encima: el de su suscripción, no el de la cortesía', async () => {
      prismaMock.contratoLocal.findMany.mockResolvedValue([cortesiaPremium()])
      prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion()])
      prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
      expect(await sigue(ENE_13)).toEqual(ENE_14)
    })

    it('tarjeta guardada: el fin de su prueba si la cobertura termina en ESE plan; si termina en otro, o ya terminó, null', async () => {
      hayApunte(apunte())
      prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ endsAt: ENE_14 })])
      expect(await sigue(ENE_13)).toEqual(ENE_14)
      expect(await sigue(ENE_15)).toBeNull()
      prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ endsAt: ENE_14 }), cortesiaPremium()])
      expect((await estadoDelPlan(v, ENE_13)).obligacion).toMatchObject({ planId: 'BASICO_2', seCobraEl: ENE_20, sigueHasta: null })
    })
  })

  // B4 P6 (founder, 22-dic): suspendida no se cobra su plan. Sólo se vacía la fecha del que está al día, y al contestar.
  describe('(B4 P6) con la sucursal suspendida, lo que está al día sale sin fecha de cobro', () => {
    const conSuscripcion = (status: string) =>
      prismaMock.hybridContract.findMany.mockResolvedValue([suscripcion({ venue: { timezone: 'America/Mexico_City', status } })])
    const conTarjeta = (status: string, o: Record<string, unknown> = {}) =>
      prismaMock.cobroAlVencer.findMany.mockResolvedValue([{ ...apunte(o), venueId: v, venue: { status } }] as never)
    beforeEach(() => {
      prismaMock.contratoLocal.findMany.mockResolvedValue([])
      prismaMock.hybridPaymentPeriod.findMany.mockResolvedValue([periodo({ endsAt: ENE_14 })])
    })

    describe.each(['SUSPENDED', 'ADMIN_SUSPENDED', 'CLOSED'])('%s', status => {
      it('su suscripción: lo demás, igual que operando', async () => {
        conSuscripcion('ACTIVE')
        const operando = await estadoDelPlan(v, ENE_13)
        expect(operando.obligacion).toMatchObject({ tipo: 'SUSCRIPCION', estado: 'AL_DIA', seCobraEl: ENE_14, hasta: ENE_17 })
        conSuscripcion(status)
        expect(await estadoDelPlan(v, ENE_13)).toEqual({ ...operando, obligacion: { ...operando.obligacion, seCobraEl: null } })
      })

      it('su tarjeta guardada: lo demás, igual que operando (el estado de la sucursal no viaja en `apunte`)', async () => {
        prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ endsAt: ENE_14 })])
        conTarjeta('ACTIVE')
        const operando = await estadoDelPlan(v, ENE_13)
        expect(operando.obligacion).toMatchObject({ tipo: 'APUNTE', estado: 'AL_DIA', seCobraEl: ENE_14, hasta: ENE_17, apunte: apunte() })
        conTarjeta(status)
        expect(await estadoDelPlan(v, ENE_13)).toEqual({ ...operando, obligacion: { ...operando.obligacion, seCobraEl: null } })
      })
    })

    it('con el periodo de su suscripción ya terminado sigue COBRANDO y, con su rechazo, FALLO: las mismas fechas que sin suspender', async () => {
      conSuscripcion('SUSPENDED')
      expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({ estado: 'COBRANDO', seCobraEl: ENE_14, hasta: ENE_17 })
      hayAvisoDeFallo()
      expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({ estado: 'FALLO', seCobraEl: ENE_14, hasta: ENE_17 })
    })

    it.each(['COBRANDO', 'FALLO', 'REVISAR'])('su tarjeta guardada en %s conserva su fecha', async estado => {
      prismaMock.contratoLocal.findMany.mockResolvedValue([prueba({ endsAt: ENE_14 })])
      conTarjeta('SUSPENDED', { estado, updatedAt: ENE_15 })
      expect((await estadoDelPlan(v, ENE_15)).obligacion).toMatchObject({ estado, seCobraEl: ENE_14, hasta: ENE_17 })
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

// F2 + C11 (Codex b1b r1 #11); B4 (Codex código r2 #1): los topes son de CADA negocio (la consulta lleva el suyo × n); si uno llena el
// suyo, se grita, nunca se corta en silencio, y nadie sale corto por culpa de otro.
describe('leerLote · tope lleno', () => {
  const locales = (n: number) => Array.from({ length: n }, (_, i) => prueba({ id: `clocal${i}`, startsAt: DIC_1, endsAt: DIC_31 }))

  // Ola 11: 500 por negocio (una cadena larga de prepagos no llena el tope y se puede seguir renovando).
  it('501 locales para 1 negocio (se pasa de sus 500) → 🚨 con la tabla y el tamaño del lote; se queda en el tope; lee UNA fila de más', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue(locales(501) as never)
    await planQueManda(v, ahora, undefined, { degradar: true })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('🚨'),
      expect.objectContaining({ tabla: 'ContratoLocal', take: 500, negociosEnElLote: 1 }),
    )
    expect(prismaMock.contratoLocal.findMany.mock.calls[0][0]).toMatchObject({ take: 501 })
  })

  it('con 20 negocios la consulta lleva 500 × 20', async () => {
    prismaMock.venue.findMany.mockResolvedValue(Array.from({ length: 20 }, (_, i) => ({ id: `cv${i}` })) as never)
    await contratosNuevosQueMandan(
      Array.from({ length: 20 }, (_, i) => `cv${i}`),
      ahora,
    )
    expect(prismaMock.contratoLocal.findMany.mock.calls.at(-1)![0]).toMatchObject({ take: 10_001 })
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

// Ola 12 (M3 de la revisión de r11): el tope de cada negocio es uno que un negocio real no alcanza; con el lector estricto, llenarlo
// frena a quien decide (no sólo al conciliador). Siguen acotados, y lleno sigue gritando con 🚨 y lanzando.
describe('ola 12 · el tope de cada negocio no lo alcanza un negocio real', () => {
  const contratoV2 = (i: number) => hibrido({ id: `chybrid${String(i).padStart(19, '0')}` })

  it('híbridos: 200 por negocio (lee UNA de más); 200 no es «lleno», 201 sí', async () => {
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

  it('periodos pagados: 1000 por negocio; 1000 no es «lleno», 1001 sí', async () => {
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

  it('con 20 negocios, cada consulta lleva el tope de los 20: 4,000 híbridos y 20,000 periodos', async () => {
    const lote = Array.from({ length: 20 }, (_, i) => `cv${i}`)
    prismaMock.venue.findMany.mockResolvedValue(lote.map(id => ({ id })) as never)
    prismaMock.hybridContract.findMany.mockResolvedValue([hibrido({ venueId: 'cv0' })] as never)
    await contratosNuevosQueMandan(lote, ahora)
    expect(prismaMock.hybridContract.findMany.mock.calls.at(-1)![0]).toMatchObject({ take: 4_001 })
    expect(prismaMock.hybridPaymentPeriod.findMany.mock.calls.at(-1)![0]).toMatchObject({ take: 20_001 })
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
