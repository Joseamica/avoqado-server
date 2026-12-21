/**
 * Planes libres C3: la cotización congelada del pago por SPEI. Aquí se mide la tabla de precios (NUEVO, RENOVAR, CAMBIO), quién es
 * titular y la fórmula del CAMBIO, con la oferta y «qué plan manda» simulados y una base falsa que sólo sabe leer (cotizar no escribe).
 * Contra Postgres de verdad: `tests/integration/planesLibres/diasPagados.integration.test.ts` y `pagoManual.schema.integration.test.ts`.
 * Las fechas se escriben en UTC y los textos en la zona del negocio: corre también con `TZ=UTC`.
 */
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaVigente: jest.fn(),
  ofertaPorNumero: jest.fn(),
}))
/** Ola E r4: lo que ella autorizó pagar (null = nada); el estado común se simula con el «qué plan manda» de la prueba. */
let mockObligacion: Record<string, unknown> | null = null
/** Ola r10 (E): el plan que termina la cobertura (`alFin`), si no es el que manda (null = el que manda, como antes). */
let mockAlFin: Record<string, unknown> | null = null
jest.mock('@/services/planesLibres/planQueManda', () => {
  const planQueManda = jest.fn()
  return {
    ...jest.requireActual('@/services/planesLibres/planQueManda'),
    planQueManda,
    estadoDelPlan: jest.fn(async (...a: unknown[]) => {
      const manda = await planQueManda(...a)
      return { manda, alFin: mockAlFin ?? manda, obligacion: mockObligacion }
    }),
  }
})

import type { Prisma } from '@prisma/client'
import { NotFoundError } from '@/errors/AppError'
import { ofertaPorNumero, ofertaVigente } from '@/services/billing/planOffer'
import { MENSAJE_PLAN_FUERA_DE_VENTA, type PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { MENSAJE_PLAN_LOCAL_PARA_EL_DUENO, planQueManda } from '@/services/planesLibres/planQueManda'
import { coberturaDe, cotizar, motivoDeLaTransferencia, type Cotizacion } from '@/services/planesLibres/pagoManual/cotizacion'
import { definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'

const VENUE = 'cvenue000000000000000000c'
const DIA = 86_400_000
const AHORA = new Date('2027-01-04T18:00:00.000Z') // 12:00 del 4-ene en la Ciudad de México
const hace = (dias: number) => new Date(AHORA.getTime() - dias * DIA)
const en = (dias: number) => new Date(AHORA.getTime() + dias * DIA)
const LIGA = 'liga-del-regalo-c3-0001'

// Precios con IVA, escritos a mano (no con la fórmula del código): neto × 1.16.
const BASICO_V3 = { mes: 46284, anio: 462840 } // neto 39,900 y 399,000
const BASICO_V5 = { mes: 57884, anio: 578840 } // neto 49,900 y 499,000 (el fixture)
const PRO = { mes: 115884, anio: 1158840 }
const PREMIUM = { mes: 197084, anio: 1970840 }

/** La v3: el Básico a su precio viejo y en venta. */
function v3(): PlanOfferDefinitionV2 {
  const d = definicionV2DePrueba()
  const planes = d.planes.map(p =>
    p.id === 'BASICO_2'
      ? {
          ...p,
          monthly: { netCents: 39900, grossCents: BASICO_V3.mes, stripePriceId: null },
          annual: { netCents: 399000, grossCents: BASICO_V3.anio, stripePriceId: null },
        }
      : p,
  )
  return { schemaVersion: 2, planes }
}
/** La v5 (vigente): el Básico RETIRADO y un plan OCULTO con su liga. */
function v5(): PlanOfferDefinitionV2 {
  const d = definicionV2DePrueba()
  const basico = d.planes.find(p => p.id === 'BASICO_2')!
  const oculto = { ...basico, id: 'REGALO_C3', displayName: 'Regalo', estado: 'OCULTO' as const, ligaToken: LIGA, usuarios: 5 }
  const planes = [...d.planes.map(p => (p.id === 'BASICO_2' ? { ...p, estado: 'RETIRADO' as const } : p)), oculto]
  return { schemaVersion: 2, planes: planes.map((p, rango) => ({ ...p, rango })) }
}

/** La base falsa: sólo lecturas. Un `create`/`update` truena con TypeError. */
function base() {
  return {
    contratoLocal: { findUnique: jest.fn(), findFirst: jest.fn().mockResolvedValue(null) },
    intentoDePago: { findUnique: jest.fn().mockResolvedValue(null) },
    depositoRecibido: { findUnique: jest.fn().mockResolvedValue(null) },
    hybridContract: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
    hybridPaymentPeriod: { findMany: jest.fn().mockResolvedValue([]) },
    venue: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Mexico_City' }) },
  }
}
let db: ReturnType<typeof base>
const tx = () => db as unknown as Prisma.TransactionClient

const manda = (o: Record<string, unknown>) =>
  jest.mocked(planQueManda).mockResolvedValue({
    fuente: 'NINGUNO',
    tipo: null,
    contratoId: null,
    planId: 'FREE',
    planName: 'Gratis',
    rango: 0,
    baseTier: 'FREE',
    featureCodes: null,
    seatCap: null,
    finDeCobertura: null,
    finDeGracia: null,
    ...o,
  } as Awaited<ReturnType<typeof planQueManda>>)

beforeEach(() => {
  db = base()
  mockObligacion = null
  mockAlFin = null
  jest.mocked(ofertaVigente).mockResolvedValue({ number: 5, versionId: 'cv5', definition: v5(), respaldo: false })
  jest.mocked(ofertaPorNumero).mockImplementation(async n => {
    if (n === 3) return { number: 3, versionId: 'cv3', definition: v3(), respaldo: false }
    throw new NotFoundError('No encontramos esa versión de los planes.', 'PLAN_OFFER_NOT_FOUND')
  })
  manda({})
})

const fueraDeVenta = { statusCode: 409, code: 'PLAN_FUERA_DE_VENTA', message: MENSAJE_PLAN_FUERA_DE_VENTA }
const sinDerecho = { statusCode: 409, code: 'SIN_DERECHO_DE_TITULAR', message: 'Ya no tienes este plan: elige uno de la oferta de hoy' }

describe('NUEVO', () => {
  it('NUEVO 1, 3 y 12 meses: monthly, 3 × monthly y annual con IVA de la vigente', async () => {
    const mes = await cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'PRO', opcion: 'MES' }, AHORA)
    expect(mes).toEqual<Cotizacion>({
      motivo: 'NUEVO',
      planId: 'PRO',
      planName: 'Pro',
      ofertaNumero: 5,
      fuente: 'OFERTA_VIGENTE',
      featureCodes: [...REPARTO_V1.PRO],
      seatCap: null,
      opcion: 'MES',
      cambio: null,
      importeCents: PRO.mes,
      cotizadaEn: AHORA.toISOString(),
    })
    expect((await cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'PRO', opcion: 'TRES_MESES' }, AHORA)).importeCents).toBe(3 * PRO.mes)
    expect((await cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'PRO', opcion: 'ANIO' }, AHORA)).importeCents).toBe(PRO.anio)
    expect((await cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'PREMIUM', opcion: 'ANIO' }, AHORA)).importeCents).toBe(PREMIUM.anio)
    // NUEVO no pregunta quién es titular.
    expect(planQueManda).not.toHaveBeenCalled()
  })

  it('NUEVO de un plan OCULTO sin su liga: el mismo 409 que un plan que no existe', async () => {
    await expect(cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'REGALO_C3', opcion: 'MES' }, AHORA)).rejects.toMatchObject(fueraDeVenta)
    await expect(
      cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'REGALO_C3', opcion: 'MES', ligaToken: 'otra-liga-del-regalo-01' }, AHORA),
    ).rejects.toMatchObject(fueraDeVenta)
    await expect(cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'NO_EXISTE', opcion: 'MES' }, AHORA)).rejects.toMatchObject(fueraDeVenta)
    // RETIRADO: tampoco.
    await expect(cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'BASICO_2', opcion: 'MES' }, AHORA)).rejects.toMatchObject(fueraDeVenta)
    // Con su liga, sí.
    const conLiga = await cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'REGALO_C3', opcion: 'MES', ligaToken: LIGA }, AHORA)
    expect(conLiga).toMatchObject({ planId: 'REGALO_C3', planName: 'Regalo', seatCap: 5, importeCents: BASICO_V5.mes })
  })

  it('Gratis no se paga, y una opción que no existe se rechaza', async () => {
    await expect(cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'FREE', opcion: 'MES' }, AHORA)).rejects.toMatchObject({
      statusCode: 400,
      code: 'PLAN_GRATIS',
    })
    await expect(cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'PRO' }, AHORA)).rejects.toMatchObject({
      statusCode: 400,
      code: 'OPCION_INVALIDA',
    })
    await expect(
      cotizar(tx(), VENUE, { motivo: 'NUEVO', planId: 'PRO', opcion: 'SEIS_MESES' as unknown as 'MES' }, AHORA),
    ).rejects.toMatchObject({ statusCode: 400, code: 'OPCION_INVALIDA' })
  })
})

describe('RENOVAR', () => {
  it('RENOVAR con un contrato de la versión 3 cotiza los precios de la v3 aunque la vigente sea la 5 y el plan esté retirado', async () => {
    manda({ fuente: 'LOCAL', tipo: 'PREPAGO', contratoId: 'cloc', planId: 'BASICO_2' })
    db.contratoLocal.findFirst.mockResolvedValue({ ofertaNumero: 3 })
    const mes = await cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' }, AHORA)
    expect(mes).toMatchObject({
      motivo: 'RENOVAR',
      planId: 'BASICO_2',
      ofertaNumero: 3,
      fuente: 'DERECHO_DE_TITULAR',
      featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
      seatCap: 3,
      opcion: 'MES',
      cambio: null,
      importeCents: BASICO_V3.mes,
    })
    expect(db.contratoLocal.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'cloc', venueId: VENUE } }))
    expect(planQueManda).toHaveBeenCalledWith(VENUE, AHORA, tx())
    expect((await cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'TRES_MESES' }, AHORA)).importeCents).toBe(
      3 * BASICO_V3.mes,
    )
    expect((await cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'ANIO' }, AHORA)).importeCents).toBe(BASICO_V3.anio)
  })

  // Ola r10 (E, revisión r9 Minor 4): su prepago de Básico (v3) termina la cobertura con una cortesía Premium encima, y la vigente (v5)
  // ya retiró el Básico: renovar por el plan que termina la cobertura (`alFin`, como la tarjeta) cotiza con la versión de SU contrato.
  it.each([
    ['LOCAL', 'PREPAGO', 'contratoLocal'],
    ['HIBRIDO', 'SUSCRIPCION', 'hybridContract'],
  ] as const)(
    '(ola r10, E) RENOVAR por el plan que termina la cobertura (%s), retirado en la vigente: la versión de su contrato',
    async (fuente, tipo, tabla) => {
      manda({ fuente: 'LOCAL', tipo: 'CORTESIA', contratoId: 'ccor', planId: 'PREMIUM' })
      mockAlFin = { fuente, tipo, contratoId: 'cbasico', planId: 'BASICO_2' }
      db[tabla].findFirst.mockImplementation(async ({ where }: { where: { id: string; venueId: string } }) =>
        where.id === 'cbasico' && where.venueId === VENUE ? { ofertaNumero: 3 } : null,
      )
      expect(await cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' }, AHORA)).toMatchObject({
        planId: 'BASICO_2',
        ofertaNumero: 3,
        fuente: 'DERECHO_DE_TITULAR',
        importeCents: BASICO_V3.mes,
      })
      // El plan de la cortesía no es suyo para renovar, ni otro que no termina su cobertura.
      await expect(cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'PRO', opcion: 'MES' }, AHORA)).rejects.toMatchObject(sinDerecho)
    },
  )

  it('RENOVAR sin ser titular: 409 SIN_DERECHO_DE_TITULAR', async () => {
    // Sin plan.
    await expect(cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' }, AHORA)).rejects.toMatchObject(sinDerecho)
    // Manda un contrato nuevo de OTRO plan: no se busca una híbrida cerrada.
    manda({ fuente: 'LOCAL', tipo: 'CORTESIA', contratoId: 'ccor', planId: 'PREMIUM' })
    await expect(cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' }, AHORA)).rejects.toMatchObject(sinDerecho)
    expect(db.hybridContract.findMany).toHaveBeenCalledTimes(1)
    // Una híbrida cerrada cuyo último periodo terminó hace más de 3 días.
    manda({ fuente: 'CLASICO', planId: 'PRO' })
    db.hybridContract.findMany.mockResolvedValue([{ id: 'chyb', stripeSubscriptionId: 'sub_1', ofertaNumero: 3 }])
    db.hybridPaymentPeriod.findMany.mockResolvedValue([
      { stripeSubscriptionId: 'sub_1', endsAt: new Date(hace(3).getTime() - 60_000), composition: [{ contractId: 'chyb' }] },
    ])
    await expect(cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' }, AHORA)).rejects.toMatchObject(sinDerecho)
  })

  it('RENOVAR de una titular híbrida (HybridContract con planId y ofertaNumero 3, mandando o en su gracia): cotiza con los precios de la v3', async () => {
    // Mandando.
    manda({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'chyb', planId: 'BASICO_2' })
    db.hybridContract.findFirst.mockResolvedValue({ ofertaNumero: 3 })
    expect(await cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' }, AHORA)).toMatchObject({
      ofertaNumero: 3,
      fuente: 'DERECHO_DE_TITULAR',
      importeCents: BASICO_V3.mes,
    })
    // En su gracia, ya cerrada (por el barrido): B no la ve; el último periodo que la nombra terminó hace 2 días. Un
    // periodo más nuevo de la misma suscripción que NO la nombra (una función suelta) no cuenta.
    manda({})
    db.hybridContract.findMany.mockResolvedValue([{ id: 'chyb', stripeSubscriptionId: 'sub_1', ofertaNumero: 3 }])
    db.hybridPaymentPeriod.findMany.mockResolvedValue([
      { stripeSubscriptionId: 'sub_1', endsAt: en(28), composition: [{ contractId: 'cfun' }] },
      { stripeSubscriptionId: 'sub_1', endsAt: hace(2), composition: [{ contractId: 'chyb' }, { contractId: 'cfun' }] },
    ])
    expect(await cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'ANIO' }, AHORA)).toMatchObject({
      ofertaNumero: 3,
      fuente: 'DERECHO_DE_TITULAR',
      importeCents: BASICO_V3.anio,
    })
    expect(db.hybridContract.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ venueId: VENUE, planId: 'BASICO_2', endedAt: { not: null } }) }),
    )
  })

  it('ola E r4: con una cortesía de OTRO plan encima, la titular de lo que paga (su suscripción o su tarjeta guardada) renueva su versión', async () => {
    manda({ fuente: 'LOCAL', tipo: 'CORTESIA', contratoId: 'ccor', planId: 'PREMIUM' })
    mockObligacion = { tipo: 'APUNTE', id: 'cav', planId: 'BASICO_2', ofertaNumero: 3, estado: 'AL_DIA' }
    expect(await cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' }, AHORA)).toMatchObject({
      ofertaNumero: 3,
      fuente: 'DERECHO_DE_TITULAR',
      importeCents: BASICO_V3.mes,
    })
    // Lo que paga es de otro plan: no le da derecho sobre éste.
    mockObligacion = { tipo: 'SUSCRIPCION', id: 'chyb', planId: 'PRO', ofertaNumero: 3, estado: 'AL_DIA' }
    await expect(cotizar(tx(), VENUE, { motivo: 'RENOVAR', planId: 'BASICO_2', opcion: 'MES' }, AHORA)).rejects.toMatchObject(sinDerecho)
  })
})

describe('CAMBIO', () => {
  /** El origen: un PREPAGO del Básico que empezó hace 3 días y le quedan 42 (45 en total), pagado con su intento. */
  function origenPrepago(o: { aplicadoCents?: number; cotizacion?: unknown; revision?: number; startsAt?: Date; endsAt?: Date } = {}) {
    manda({ fuente: 'LOCAL', tipo: 'PREPAGO', contratoId: 'corig', planId: 'BASICO_2' })
    db.contratoLocal.findUnique.mockResolvedValue({
      id: 'corig',
      tipo: 'PREPAGO',
      startsAt: o.startsAt ?? hace(3),
      endsAt: o.endsAt ?? en(42),
      revision: o.revision ?? 4,
    })
    db.intentoDePago.findUnique.mockResolvedValue({ id: 'cint', cotizacion: o.cotizacion ?? { opcion: 'MES', cambio: null } })
    db.depositoRecibido.findUnique.mockResolvedValue({ aplicadoCents: o.aplicadoCents ?? BASICO_V5.mes })
  }

  it('CAMBIO hacia un plan RETIRADO o hacia un OCULTO sin su liga: el mismo 409 que NUEVO; con la liga del oculto, cotiza', async () => {
    origenPrepago()
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'BASICO_2' }, AHORA)).rejects.toMatchObject(fueraDeVenta)
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'REGALO_C3' }, AHORA)).rejects.toMatchObject(fueraDeVenta)
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'NO_EXISTE' }, AHORA)).rejects.toMatchObject(fueraDeVenta)
    const conLiga = await cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'REGALO_C3', ligaToken: LIGA }, AHORA)
    // floor(57,884 × 42 / 30) = 81,037; crédito floor(578.84 × 42 / 45) = 540.25.
    expect(conLiga).toMatchObject({ planId: 'REGALO_C3', fuente: 'OFERTA_VIGENTE', importeCents: 81037 - 54025 })
  })

  it('CAMBIO con otro prepago vivo, que todavía no empieza o que ya empezó: 409 CAMBIO_CON_PAGO_FUTURO con su fecha', async () => {
    origenPrepago()
    const futuro = { id: 'cfut', startsAt: new Date('2027-02-01T06:00:00.000Z'), endsAt: new Date('2027-03-01T06:00:00.000Z') }
    db.contratoLocal.findFirst.mockResolvedValue(futuro)
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAMBIO_CON_PAGO_FUTURO',
      message: 'Ya tienes pagado otro periodo, del 1-feb al 1-mar: podrás cambiar de plan cuando sea tu plan activo',
      details: { startsAt: futuro.startsAt.toISOString(), endsAt: futuro.endsAt.toISOString() },
    })
    expect(db.contratoLocal.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId: VENUE, tipo: 'PREPAGO', endedAt: null, endsAt: { gt: AHORA }, id: { not: 'corig' } },
      }),
    )
    // Ya empezó (el origen sigue mandando en su gracia).
    const empezado = { id: 'cemp', startsAt: new Date('2027-01-02T06:00:00.000Z'), endsAt: new Date('2027-02-02T06:00:00.000Z') }
    db.contratoLocal.findFirst.mockResolvedValue(empezado)
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).rejects.toMatchObject({
      code: 'CAMBIO_CON_PAGO_FUTURO',
      message: 'Ya tienes pagado otro periodo, del 2-ene al 2-feb: podrás cambiar de plan cuando sea tu plan activo',
    })
  })

  it('CAMBIO desde un prepago mensual con 42 días: destino prorrateado − crédito, al centavo hacia abajo; guarda días, referencia, pagado y crédito', async () => {
    origenPrepago()
    const c = await cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)
    // destino floor(115,884 × 42 / 30) = 162,237; crédito floor(578.84 × 42 / 45, al centavo) = 540.25.
    expect(c).toEqual<Cotizacion>({
      motivo: 'CAMBIO',
      planId: 'PRO',
      planName: 'Pro',
      ofertaNumero: 5,
      fuente: 'OFERTA_VIGENTE',
      featureCodes: [...REPARTO_V1.PRO],
      seatCap: null,
      opcion: null,
      cambio: {
        origenContratoId: 'corig',
        origenRevision: 4,
        dias: 42,
        referencia: 'MES',
        destinoCents: 162237,
        origenPagadoCents: BASICO_V5.mes,
        diasDelOrigen: 45,
        creditoCents: 54025,
      },
      importeCents: 162237 - 54025,
      cotizadaEn: AHORA.toISOString(),
    })
    expect(db.intentoDePago.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { contratoId: 'corig' } }))
    expect(db.depositoRecibido.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { intentoId: 'cint' } }))
    // 41 días y 1 hora se redondean a 42.
    origenPrepago({ endsAt: new Date(en(41).getTime() + 3_600_000) })
    expect((await cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).cambio?.dias).toBe(42)
  })

  it('CAMBIO desde un prepago que nació de otro CAMBIO anual: la referencia es la suya y el crédito que traía se suma a lo pagado', async () => {
    origenPrepago({ cotizacion: { opcion: null, cambio: { referencia: 'ANIO', creditoCents: 10000 } } })
    const c = await cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)
    // destino floor(1,158,840 × 42 / 365) = 133,345; pagado 57,884 + 10,000; crédito floor(678.84 × 42 / 45) = 633.58.
    expect(c.cambio).toMatchObject({ referencia: 'ANIO', destinoCents: 133345, origenPagadoCents: 67884, creditoCents: 63358 })
    expect(c.importeCents).toBe(133345 - 63358)
  })

  it('CAMBIO desde una prueba o una cortesía: crédito 0', async () => {
    for (const tipo of ['PRUEBA', 'CORTESIA']) {
      manda({ fuente: 'LOCAL', tipo, contratoId: 'cgratis', planId: 'BASICO_2' })
      db.contratoLocal.findUnique.mockResolvedValue({ id: 'cgratis', tipo, startsAt: hace(10), endsAt: en(20), revision: 1 })
      const c = await cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)
      // floor(115,884 × 20 / 30) = 77,256.
      expect(c.cambio).toMatchObject({ referencia: 'MES', dias: 20, origenPagadoCents: 0, creditoCents: 0, destinoCents: 77256 })
      expect(c.importeCents).toBe(77256)
    }
    expect(db.intentoDePago.findUnique).not.toHaveBeenCalled()
  })

  it('CAMBIO desde un prepago con diferencia aceptada: el crédito sale del aplicadoCents de su depósito (faltante: lo recibido; sobrante: lo cotizado)', async () => {
    // Faltante: llegaron $500.00 de $578.84 y se aceptó la diferencia: aplicado = lo recibido.
    origenPrepago({ aplicadoCents: 50000 })
    const faltante = await cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)
    expect(faltante.cambio).toMatchObject({ origenPagadoCents: 50000, creditoCents: 46666 }) // floor(500 × 42 / 45) = 466.66
    // Sobrante: llegaron $600.00 por $578.84: aplicado = lo cotizado; el resto se devolvió o se explicó y no da crédito.
    origenPrepago()
    db.depositoRecibido.findUnique.mockResolvedValue({ aplicadoCents: BASICO_V5.mes, montoCents: 60000, explicadoCents: 2116 })
    const sobrante = await cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)
    expect(sobrante.cambio).toMatchObject({ origenPagadoCents: BASICO_V5.mes, creditoCents: 54025 })
  })

  it('(r11 #2) $550 por un plan de $500 con los $50 explicados: un CAMBIO acredita sobre $500, no sobre $550', async () => {
    origenPrepago()
    db.depositoRecibido.findUnique.mockResolvedValue({ aplicadoCents: 50000, montoCents: 55000, explicadoCents: 5000 })
    const c = await cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)
    expect(c.cambio).toMatchObject({ origenPagadoCents: 50000, creditoCents: 46666 })
    expect(db.depositoRecibido.findUnique).toHaveBeenCalledWith(expect.objectContaining({ select: { aplicadoCents: true } }))
  })

  it('CAMBIO a un plan más barato: 409 CAMBIO_SIN_COBRO', async () => {
    // Premium pagado ($1,970.84 por 30 días), le quedan 20: el Pro de 20 días ($772.56) no alcanza el crédito ($1,313.89).
    manda({ fuente: 'LOCAL', tipo: 'PREPAGO', contratoId: 'cprem', planId: 'PREMIUM' })
    db.contratoLocal.findUnique.mockResolvedValue({ id: 'cprem', tipo: 'PREPAGO', startsAt: hace(10), endsAt: en(20), revision: 1 })
    db.intentoDePago.findUnique.mockResolvedValue({ id: 'cint', cotizacion: { opcion: 'MES', cambio: null } })
    db.depositoRecibido.findUnique.mockResolvedValue({ aplicadoCents: PREMIUM.mes })
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAMBIO_SIN_COBRO',
      message: MENSAJE_PLAN_LOCAL_PARA_EL_DUENO,
    })
  })

  it('sin un contrato local que mande o sin días: 409 CAMBIO_SIN_ORIGEN o CAMBIO_SIN_DIAS', async () => {
    const sinOrigen = {
      statusCode: 409,
      code: 'CAMBIO_SIN_ORIGEN',
      message: 'No tienes un plan que cambiar: elige uno de la oferta de hoy',
    }
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).rejects.toMatchObject(sinOrigen)
    manda({ fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'chyb', planId: 'BASICO_2' })
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).rejects.toMatchObject(sinOrigen)
    manda({ fuente: 'LOCAL', tipo: 'PRORROGA', contratoId: 'cpro', planId: 'BASICO_2' })
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).rejects.toMatchObject(sinOrigen)
    // En su gracia: el origen ya terminó y no le quedan días.
    origenPrepago({ startsAt: hace(31), endsAt: hace(1) })
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAMBIO_SIN_DIAS',
    })
  })
})

describe('CAMBIO (revisión de C3)', () => {
  it('CAMBIO al plan que ya tiene: 409 CAMBIO_AL_MISMO_PLAN «Ya tienes este plan», venga de un contrato local, híbrido o de Stripe', async () => {
    const mismo = { statusCode: 409, code: 'CAMBIO_AL_MISMO_PLAN', message: 'Ya tienes este plan' }
    for (const o of [
      { fuente: 'LOCAL', tipo: 'PREPAGO', contratoId: 'corig', planId: 'PRO' },
      { fuente: 'HIBRIDO', tipo: 'SUSCRIPCION', contratoId: 'chyb', planId: 'PRO' },
      { fuente: 'CLASICO', planId: 'PRO' },
    ]) {
      manda(o)
      await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).rejects.toMatchObject(mismo)
    }
    expect(db.contratoLocal.findUnique).not.toHaveBeenCalled()
  })

  it('CAMBIO desde un PREPAGO sin su intento o sin su depósito: 409 CAMBIO_SIN_PAGO_DEL_ORIGEN, nunca un crédito 0 en silencio', async () => {
    const sinPago = {
      statusCode: 409,
      code: 'CAMBIO_SIN_PAGO_DEL_ORIGEN',
      message: 'No encontramos el pago de tu plan actual. Escríbenos para cambiarlo.',
    }
    manda({ fuente: 'LOCAL', tipo: 'PREPAGO', contratoId: 'corig', planId: 'BASICO_2' })
    db.contratoLocal.findUnique.mockResolvedValue({ id: 'corig', tipo: 'PREPAGO', startsAt: hace(3), endsAt: en(42), revision: 1 })
    // Sin intento.
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).rejects.toMatchObject(sinPago)
    // Con intento y sin depósito.
    db.intentoDePago.findUnique.mockResolvedValue({ id: 'cint', cotizacion: { opcion: 'MES', cambio: null } })
    await expect(cotizar(tx(), VENUE, { motivo: 'CAMBIO', planId: 'PRO' }, AHORA)).rejects.toMatchObject(sinPago)
  })
})

describe('B2-S2 (Codex d3 plan r2 H9, r3 H9) · el motivo de la transferencia lo decide el SERVIDOR', () => {
  const motivo = (planId: string) => motivoDeLaTransferencia(tx(), VENUE, planId, AHORA)

  it('titular de su plan ⇒ RENOVAR (conserva su precio aunque la vigente cambió); con un PREPAGO, otro plan ⇒ CAMBIO', async () => {
    manda({ fuente: 'LOCAL', tipo: 'PREPAGO', contratoId: 'cloc', planId: 'BASICO_2', finDelContrato: new Date(AHORA.getTime() + DIA) })
    db.contratoLocal.findFirst.mockResolvedValue({ ofertaNumero: 3 })
    expect(await motivo('BASICO_2')).toBe('RENOVAR')
    expect(await motivo('PRO')).toBe('CAMBIO')
  })

  it('Codex b2-s2 r1 #3: un PREPAGO en sus 3 días (sin días que cambiar) pidiendo otro plan ⇒ NUEVO, no CAMBIO_SIN_DIAS', async () => {
    db.contratoLocal.findFirst.mockResolvedValue(null)
    manda({ fuente: 'LOCAL', tipo: 'PREPAGO', contratoId: 'cloc', planId: 'BASICO_2', finDelContrato: new Date(AHORA.getTime() - DIA) })
    expect(await motivo('PRO')).toBe('NUEVO')
    manda({ fuente: 'LOCAL', tipo: 'PREPAGO', contratoId: 'cloc', planId: 'BASICO_2', finDelContrato: new Date(AHORA.getTime() + DIA) })
    expect(await motivo('PRO')).toBe('CAMBIO')
  })

  it('desde la prueba o una cortesía de otro plan ⇒ NUEVO (como la tarjeta desde la prueba); sin plan ⇒ NUEVO', async () => {
    manda({ fuente: 'LOCAL', tipo: 'PRUEBA', contratoId: 'cpru', planId: 'BASICO_2' })
    db.contratoLocal.findFirst.mockResolvedValue({ ofertaNumero: 5 })
    expect(await motivo('PRO')).toBe('NUEVO')
    manda({ fuente: 'LOCAL', tipo: 'CORTESIA', contratoId: 'ccor', planId: 'PREMIUM' })
    expect(await motivo('PRO')).toBe('NUEVO')
    manda({})
    expect(await motivo('PRO')).toBe('NUEVO')
  })

  it('con una cortesía de otro plan encima, la titular de lo que paga sigue renovando lo suyo', async () => {
    manda({ fuente: 'LOCAL', tipo: 'CORTESIA', contratoId: 'ccor', planId: 'PREMIUM' })
    mockObligacion = { tipo: 'SUSCRIPCION', id: 'hc', revision: 1, planId: 'BASICO_2', ofertaNumero: 3 } as never
    expect(await motivo('BASICO_2')).toBe('RENOVAR')
  })
})

describe('coberturaDe', () => {
  const nuevo = (opcion: 'MES' | 'TRES_MESES' | 'ANIO') => ({ motivo: 'NUEVO', opcion, cambio: null }) as unknown as Cotizacion
  it('coberturaDe: 31-ene + 1 mes = 28-feb; un CAMBIO de 42 días da 42 días', () => {
    const inicio = new Date('2027-01-31T06:00:00.000Z')
    expect(coberturaDe(nuevo('MES'), inicio)).toEqual({ startsAt: inicio, endsAt: new Date('2027-02-28T06:00:00.000Z') })
    expect(coberturaDe(nuevo('TRES_MESES'), inicio).endsAt).toEqual(new Date('2027-04-30T06:00:00.000Z'))
    expect(coberturaDe(nuevo('ANIO'), inicio).endsAt).toEqual(new Date('2028-01-31T06:00:00.000Z'))
    const cambio = { motivo: 'CAMBIO', opcion: null, cambio: { dias: 42 } } as unknown as Cotizacion
    expect(coberturaDe(cambio, inicio)).toEqual({ startsAt: inicio, endsAt: new Date(inicio.getTime() + 42 * DIA) })
  })
})
