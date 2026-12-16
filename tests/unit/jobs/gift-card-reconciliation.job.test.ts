/**
 * Revisión nocturna de tarjetas de regalo (spec §6). Cada diferencia deja un MoneyAnomaly con llave determinista (R6) y una línea de
 * log con el nombre del negocio; una cuenta pagada con sobres PENDING además se ACTIVA con la misma función que el cobro.
 * Notas del coordinador (B7): dos barridos más —dinero conservado sin sobres vivos que lo respalden (`PAID_WITH_DEACTIVATED`, la
 * MISMA llave que A6) y la cuenta en $0 que se quedó abierta con sobres PENDING (`OPEN_AT_ZERO_WITH_PENDING`)—, sólo avisan.
 * B7 r1: la activación corre PRIMERO y escribe su `PAID_WITH_PENDING` dentro de su transacción (M3); cada barrido y cada hallazgo
 * están aislados (M2); el resumen sale en `warn` si algo falló (M6).
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })) }))
// M3: `activarCuentaEnDb` con dobles de la libreta, del candado y de la anomalía (la tx la entrega el `$transaction` del doble).
// D18: la activación va por `alQuedarPagadaEnTx` (sobres + paquetes); la pasada de paquetes, por `entregarPaquetesSiProcedeEnTx`.
jest.mock('@/services/creditPacks/entregaDelFolio', () => ({
  alQuedarPagadaEnTx: jest.fn(),
  entregarPaquetesSiProcedeEnTx: jest.fn(),
}))
jest.mock('@/services/giftCards/giftCardLedger', () => ({
  dineroDeLaCuenta: jest.fn(),
  medirDineroSinRespaldo: jest.fn(),
  dineroSinRespaldoEnTexto: jest.fn(),
}))
jest.mock('@/services/giftCards/giftCardAnomaly', () => ({ recordGiftCardAnomaly: jest.fn() }))
jest.mock('@/services/creditPacks/paqueteEnElFolio', () => ({
  CREDIT_PACK_UNBACKED: 'CREDIT_PACK_UNBACKED',
  recalcularCasoDelPaqueteEnTx: jest.fn(),
}))
jest.mock('@/services/shared/paymentShiftClaim', () => ({
  ORDER_LOCK_WAIT_BUDGET: { timeout: 15_000, maxWait: 5_000 },
  lockExistingOrderForPayment: jest.fn(),
}))

import logger from '@/config/logger'
import { scheduleJob } from '@/observability/jobContext'
import { GiftCardReconciliationJob, defaults } from '@/jobs/giftCardReconciliation.job'
import { DATABASE_JOB_SCHEDULES } from '@/jobs/jobSchedules'
import { alQuedarPagadaEnTx, entregarPaquetesSiProcedeEnTx } from '@/services/creditPacks/entregaDelFolio'
import { recalcularCasoDelPaqueteEnTx } from '@/services/creditPacks/paqueteEnElFolio'
import { recordGiftCardAnomaly } from '@/services/giftCards/giftCardAnomaly'
import { lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { shouldRetryDbConnectionError } from '@/utils/retry'

const noopCron = { start: jest.fn(), stop: jest.fn() }
const AHORA = new Date('2026-10-15T09:37:27Z')
const SIN_RESPALDO = {
  orderId: 'o3',
  venueId: 'v1',
  cobrado: '350.00',
  reembolsado: '200.00',
  conservado: '150.00',
  canjeado: '0.00',
  respaldo: '0.00',
  sobres: [{ id: 'gc3', status: 'DEACTIVATED' as const }],
}
const EN_CERO = { orderId: 'o4', venueId: 'v1', cobrado: '200.00', reembolsado: '200.00', conservado: '0.00' }

beforeEach(() => jest.clearAllMocks())

function job(over: Partial<ConstructorParameters<typeof GiftCardReconciliationJob>[0]> = {}) {
  return new GiftCardReconciliationJob({
    cron: noopCron,
    now: () => AHORA,
    retryEntry: ((fn: () => Promise<unknown>) => fn()) as never,
    buscarCuentasPagadasConPendientes: jest.fn().mockResolvedValue([{ orderId: 'o1', venueId: 'v1' }]),
    activarCuenta: jest.fn().mockResolvedValue({ activated: ['gc9'] }),
    buscarFoliosConPaquetePorEntregar: jest.fn().mockResolvedValue([]),
    entregarPaquetesDeFolio: jest.fn().mockResolvedValue({ delivered: 1, held: 0 }),
    buscarCasosDelPaqueteAbiertos: jest.fn().mockResolvedValue([]),
    recalcularCasoDelPaquete: jest.fn().mockResolvedValue('SIN_CAMBIO'),
    buscarSaldosDescuadrados: jest.fn().mockResolvedValue([{ giftCardId: 'gc1', venueId: 'v1', balance: '300.00', libreta: '500.00' }]),
    buscarCobrosConSaldoSinCanje: jest.fn().mockResolvedValue([{ paymentId: 'pay1', venueId: 'v1', orderId: 'o2' }]),
    buscarReembolsosSinReverso: jest.fn().mockResolvedValue([{ refundPaymentId: 'ref1', venueId: 'v1', originalPaymentId: 'pay1' }]),
    buscarCancelacionesAtoradas: jest
      .fn()
      .mockResolvedValue([{ giftCardId: 'gc7', venueId: 'v1', bloqueadoEn: new Date('2026-10-13T20:00:00Z') }]),
    buscarCandidatasSinRespaldo: jest.fn().mockResolvedValue([{ orderId: 'o3', venueId: 'v1' }]),
    medirSinRespaldo: jest.fn().mockResolvedValue(SIN_RESPALDO),
    buscarCandidatasEnCero: jest.fn().mockResolvedValue([{ orderId: 'o4', venueId: 'v1' }]),
    medirEnCero: jest.fn().mockResolvedValue(EN_CERO),
    registrarAnomalia: jest.fn().mockResolvedValue(undefined),
    nombresDeNegocios: jest.fn().mockResolvedValue(new Map([['v1', 'IQ Collection']])),
    ...over,
  })
}

describe('GiftCardReconciliationJob', () => {
  it('🔴 cada hallazgo deja su anomalía con su check e id (PAID_WITH_PENDING la escribe la activación, en su transacción)', async () => {
    const registrar = jest.fn().mockResolvedValue(undefined)
    const r = await job({ registrarAnomalia: registrar }).runNow()
    expect(registrar.mock.calls.map(c => [c[0].check, c[0].id])).toEqual([
      ['BALANCE_MISMATCH', 'gc1'],
      ['TENDER_WITHOUT_REDEEM', 'pay1'],
      ['REFUND_WITHOUT_REVERSAL', 'ref1'],
      ['CANCEL_STUCK', 'gc7'],
      ['PAID_WITH_DEACTIVATED', 'o3'],
      ['OPEN_AT_ZERO_WITH_PENDING', 'o4'],
    ])
    expect(r).toMatchObject({
      saldosDescuadrados: 1,
      cuentasPagadasConPendientes: 1,
      cuentasActivadas: 1,
      cobrosSinCanje: 1,
      reembolsosSinReverso: 1,
      cancelacionesAtoradas: 1,
      cuentasCanceladasConDinero: 1,
      cuentasEnCeroAbiertas: 1,
      fallidas: 0,
    })
  })

  it('🔴 nota 1 + r1 #1: el dinero sin respaldo usa la llave de A6 (orderId) y dice lo cobrado, lo devuelto, lo conservado, lo canjeado y cada sobre', async () => {
    const registrar = jest.fn().mockResolvedValue(undefined)
    await job({ registrarAnomalia: registrar }).runNow()
    const fila = registrar.mock.calls.map(c => c[0]).find(a => a.check === 'PAID_WITH_DEACTIVATED')
    expect(fila).toEqual({
      check: 'PAID_WITH_DEACTIVATED',
      id: 'o3',
      venueId: 'v1',
      detail: {
        motivo: 'REVISION_NOCTURNA',
        orderId: 'o3',
        cobrado: '350.00',
        reembolsado: '200.00',
        conservado: '150.00',
        canjeado: '0.00',
        respaldo: '0.00',
        sobres: [{ id: 'gc3', status: 'DEACTIVATED' }],
      },
    })
  })

  it('una candidata que la medición descarta (hay respaldo, o no está en $0) no se cuenta ni se avisa', async () => {
    const registrar = jest.fn().mockResolvedValue(undefined)
    const r = await job({
      medirSinRespaldo: jest.fn().mockResolvedValue(null),
      medirEnCero: jest.fn().mockResolvedValue(null),
      registrarAnomalia: registrar,
    }).runNow()
    expect(r).toMatchObject({ cuentasCanceladasConDinero: 0, cuentasEnCeroAbiertas: 0, fallidas: 0 })
    expect(registrar.mock.calls.map(c => c[0].check)).not.toEqual(expect.arrayContaining(['PAID_WITH_DEACTIVATED']))
  })

  it('🔴 Review Focus 3: una cuenta pagada con sobres PENDING se activa con la función del cobro', async () => {
    const activar = jest.fn().mockResolvedValue({ activated: ['gc9'] })
    await job({ activarCuenta: activar }).runNow()
    expect(activar).toHaveBeenCalledWith({ orderId: 'o1', venueId: 'v1' })
  })

  it('🔴 r1 M2: la activación (la única reparación) corre PRIMERO, antes de cualquier otra búsqueda', async () => {
    const orden: string[] = []
    const anota = <T>(nombre: string, valor: T) => jest.fn(async () => (orden.push(nombre), valor))
    await job({
      buscarCuentasPagadasConPendientes: anota('pagadas', [{ orderId: 'o1', venueId: 'v1' }]),
      activarCuenta: anota('activar', { activated: ['gc9'] }),
      buscarSaldosDescuadrados: anota('saldos', []),
      buscarCobrosConSaldoSinCanje: anota('cobros', []),
    }).runNow()
    expect(orden.slice(0, 3)).toEqual(['pagadas', 'activar', 'saldos'])
  })

  it('si la activación no activa nada (lo cobrado no cuadra: la función deja su propia anomalía), no se reporta como activada', async () => {
    const r = await job({ activarCuenta: jest.fn().mockResolvedValue({ activated: [] }) }).runNow()
    expect(r.cuentasActivadas).toBe(0)
    expect(r.cuentasPagadasConPendientes).toBe(1)
  })

  it('una activación que falla no detiene al resto', async () => {
    const r = await job({ activarCuenta: jest.fn().mockRejectedValue(new Error('candado')) }).runNow()
    expect(r.fallidas).toBe(1)
    expect(r.cobrosSinCanje).toBe(1)
    expect(r.cuentasEnCeroAbiertas).toBe(1)
  })

  it('una anomalía que no se puede escribir cuenta como fallida y no frena a las siguientes', async () => {
    const registrar = jest.fn(async (a: { check: string }) => {
      if (a.check === 'PAID_WITH_DEACTIVATED') throw new Error('base caída')
    })
    const r = await job({ registrarAnomalia: registrar }).runNow()
    expect(r.fallidas).toBe(1)
    expect(registrar.mock.calls.map(c => c[0].check)).toContain('OPEN_AT_ZERO_WITH_PENDING')
  })

  it('🔴 r1 M2: un barrido cuya búsqueda truena suma a fallidas, sale en logger.error y los demás barridos corren', async () => {
    const r = await job({ buscarSaldosDescuadrados: jest.fn().mockRejectedValue(new Error('statement timeout')) }).runNow()
    expect(r).toMatchObject({
      saldosDescuadrados: 0,
      fallidas: 1,
      cobrosSinCanje: 1,
      cuentasCanceladasConDinero: 1,
      cuentasEnCeroAbiertas: 1,
    })
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('barrido'), expect.objectContaining({ barrido: 'saldos' }))
  })

  it('🔴 r1 M2: la medición de UNA cuenta que truena (notas 1 y 2) no frena a las siguientes', async () => {
    const medir = jest.fn(async (c: { orderId: string }) => {
      if (c.orderId === 'o3a') throw new Error('agregado')
      return { ...SIN_RESPALDO, orderId: c.orderId }
    })
    const registrar = jest.fn().mockResolvedValue(undefined)
    const r = await job({
      buscarCandidatasSinRespaldo: jest.fn().mockResolvedValue([
        { orderId: 'o3a', venueId: 'v1' },
        { orderId: 'o3b', venueId: 'v1' },
      ]),
      medirSinRespaldo: medir,
      registrarAnomalia: registrar,
    }).runNow()
    expect(r).toMatchObject({ cuentasCanceladasConDinero: 1, fallidas: 1 })
    expect(registrar.mock.calls.filter(c => c[0].check === 'PAID_WITH_DEACTIVATED').map(c => c[0].id)).toEqual(['o3b'])
  })

  it('🔴 r1 M6: el resumen de la corrida sale en warn si algo falló, y en info si no', async () => {
    await job().runNow()
    expect(logger.info).toHaveBeenCalledWith('🎁 [tarjetas de regalo] revisión nocturna', expect.objectContaining({ fallidas: 0 }))
    jest.clearAllMocks()
    await job({ activarCuenta: jest.fn().mockRejectedValue(new Error('candado')) }).runNow()
    expect(logger.warn).toHaveBeenCalledWith('🎁 [tarjetas de regalo] revisión nocturna', expect.objectContaining({ fallidas: 1 }))
  })

  it('🔴 r1 B-6: recorre TODAS las páginas en la misma corrida; 200 hallazgos que persisten no esconden al 201', async () => {
    // 450 saldos descuadrados. Registrar la anomalía NO quita la condición: la base los sigue devolviendo en cada corrida.
    const todos = Array.from({ length: 450 }, (_, i) => ({
      giftCardId: `gc-${String(i).padStart(3, '0')}`,
      venueId: 'v1',
      balance: '1.00',
      libreta: '2.00',
    }))
    const buscar = jest.fn(async ({ despuesDe, limite }: { despuesDe: string | null; limite: number }) =>
      todos.filter(x => despuesDe === null || x.giftCardId > despuesDe).slice(0, limite),
    )
    const registrar = jest.fn().mockResolvedValue(undefined)
    const r = await job({ buscarSaldosDescuadrados: buscar, registrarAnomalia: registrar }).runNow()
    expect(buscar.mock.calls.map(c => c[0].despuesDe)).toEqual([null, 'gc-199', 'gc-399'])
    const ids = registrar.mock.calls.filter(c => c[0].check === 'BALANCE_MISMATCH').map(c => c[0].id)
    expect(ids).toHaveLength(450)
    expect(ids).toEqual(expect.arrayContaining(['gc-000', 'gc-200', 'gc-449']))
    expect(r.saldosDescuadrados).toBe(450)
  })

  it('🔴 r1 B-6: cuentas que fallan en cada corrida no frenan a las siguientes; los contadores son lo recorrido', async () => {
    const cuentas = Array.from({ length: 250 }, (_, i) => ({ orderId: `o-${String(i).padStart(3, '0')}`, venueId: 'v1' }))
    const buscar = jest.fn(async ({ despuesDe, limite }: { antesDe: Date; despuesDe: string | null; limite: number }) =>
      cuentas.filter(c => despuesDe === null || c.orderId > despuesDe).slice(0, limite),
    )
    // Las primeras 200 truenan siempre (un candado, un dato raro); las 50 de después sí se activan.
    const activar = jest.fn(async (c: { orderId: string }) => {
      if (c.orderId < 'o-200') throw new Error('candado')
      return { activated: [`gc-${c.orderId}`] }
    })
    const r = await job({ buscarCuentasPagadasConPendientes: buscar, activarCuenta: activar }).runNow()
    expect(activar).toHaveBeenCalledTimes(250)
    expect(r).toMatchObject({ cuentasPagadasConPendientes: 250, cuentasActivadas: 50, fallidas: 200 })
  })

  it('🔴 r1 M1: las candidatas de las notas 1 y 2 se limitan a cuentas con movimiento en los últimos 7 días', async () => {
    const sinRespaldo = jest.fn().mockResolvedValue([])
    const enCero = jest.fn().mockResolvedValue([])
    await job({ buscarCandidatasSinRespaldo: sinRespaldo, buscarCandidatasEnCero: enCero }).runNow()
    const hace7Dias = new Date(AHORA.getTime() - 7 * 24 * 60 * 60 * 1000)
    const hace24Horas = new Date(AHORA.getTime() - 24 * 60 * 60 * 1000)
    expect(sinRespaldo).toHaveBeenCalledWith({ movidasDesde: hace7Dias, despuesDe: null, limite: 200 })
    expect(enCero).toHaveBeenCalledWith({ movidasDesde: hace7Dias, sinMovimientoDesde: hace24Horas, despuesDe: null, limite: 200 })
  })

  it('dryRun sólo cuenta: no activa ni registra', async () => {
    const activar = jest.fn()
    const registrar = jest.fn()
    const r = await job({ activarCuenta: activar, registrarAnomalia: registrar }).runNow({ dryRun: true })
    expect(r).toMatchObject({
      dryRun: true,
      saldosDescuadrados: 1,
      cuentasPagadasConPendientes: 1,
      cuentasCanceladasConDinero: 1,
      cuentasEnCeroAbiertas: 1,
    })
    expect(activar).not.toHaveBeenCalled()
    expect(registrar).not.toHaveBeenCalled()
  })

  it('cada lectura de entrada va con el reintento de conexión (regla de cron), también la medición por cuenta', async () => {
    const retryEntry = jest.fn((fn: () => Promise<unknown>) => fn())
    await job({ retryEntry: retryEntry as never }).runNow()
    expect(retryEntry).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ shouldRetry: shouldRetryDbConnectionError, retries: 2 }),
    )
    const contextos = retryEntry.mock.calls.map(c => (c as unknown as [unknown, { context: string }])[1].context)
    expect(contextos).toEqual(
      expect.arrayContaining(['gift-card-reconciliation.sin-respaldo.medir', 'gift-card-reconciliation.en-cero.medir']),
    )
  })

  it('no se encima consigo mismo', async () => {
    let soltar!: () => void
    const lenta = new Promise<never[]>(resolve => {
      soltar = () => resolve([])
    })
    const j = job({ buscarSaldosDescuadrados: jest.fn().mockReturnValue(lenta) })
    const primera = j.runNow()
    const segunda = await j.runNow()
    expect(segunda.skipped).toBe(true)
    soltar()
    await primera
  })

  it('se agenda a las 03:37:27 de la CDMX con scheduleJob', () => {
    expect(DATABASE_JOB_SCHEDULES.giftCardReconciliation).toBe('27 37 3 * * *')
    new GiftCardReconciliationJob()
    expect(scheduleJob).toHaveBeenCalledWith(
      'gift-card-reconciliation',
      '27 37 3 * * *',
      expect.any(Function),
      null,
      false,
      'America/Mexico_City',
    )
  })

  describe('D18: la pasada de paquetes (la segunda reparación)', () => {
    it('entrega cada folio candidato con la función del cobro, cuenta lo recorrido y lo entregado', async () => {
      const entregar = jest.fn(async (c: { orderId: string }) =>
        c.orderId === 'f1' ? { delivered: 1, held: 0 } : { delivered: 0, held: 1 },
      )
      const r = await job({
        buscarFoliosConPaquetePorEntregar: jest.fn().mockResolvedValue([
          { orderId: 'f1', venueId: 'v1' },
          { orderId: 'f2', venueId: 'v1' },
        ]),
        entregarPaquetesDeFolio: entregar,
      }).runNow()
      expect(entregar.mock.calls.map(c => c[0])).toEqual([
        { orderId: 'f1', venueId: 'v1' },
        { orderId: 'f2', venueId: 'v1' },
      ])
      expect(r).toMatchObject({ foliosConPaquetePorEntregar: 2, foliosConPaqueteEntregados: 1, fallidas: 0 })
    })

    it('recorre en páginas de 100 por id hasta agotar la búsqueda', async () => {
      const pagina = (n: number, desde: number) => Array.from({ length: n }, (_, i) => ({ orderId: `f${desde + i}`, venueId: 'v1' }))
      const buscar = jest.fn().mockResolvedValueOnce(pagina(100, 0)).mockResolvedValueOnce(pagina(3, 100))
      const r = await job({ buscarFoliosConPaquetePorEntregar: buscar }).runNow()
      expect(buscar.mock.calls.map(c => c[0])).toEqual([
        { despuesDe: null, limite: 100 },
        { despuesDe: 'f99', limite: 100 },
      ])
      expect(r.foliosConPaquetePorEntregar).toBe(103)
    })

    it('un folio que truena no frena a los siguientes; dryRun sólo cuenta', async () => {
      const entregar = jest.fn().mockRejectedValueOnce(new Error('candado')).mockResolvedValue({ delivered: 1, held: 0 })
      const buscar = () =>
        jest.fn().mockResolvedValue([
          { orderId: 'f1', venueId: 'v1' },
          { orderId: 'f2', venueId: 'v1' },
        ])
      const r = await job({ buscarFoliosConPaquetePorEntregar: buscar(), entregarPaquetesDeFolio: entregar }).runNow()
      expect(r).toMatchObject({ foliosConPaquetePorEntregar: 2, foliosConPaqueteEntregados: 1, fallidas: 1 })
      const seco = jest.fn()
      const r2 = await job({ buscarFoliosConPaquetePorEntregar: buscar(), entregarPaquetesDeFolio: seco }).runNow({ dryRun: true })
      expect(r2.foliosConPaquetePorEntregar).toBe(2)
      expect(seco).not.toHaveBeenCalled()
    })

    it('entregarPaquetesDeFolioEnDb abre su transacción y entrega con ella', async () => {
      const tx = { soy: 'la tx de la entrega' }
      ;(prisma.$transaction as jest.Mock).mockImplementationOnce(async (fn: (t: unknown) => unknown) => fn(tx))
      ;(entregarPaquetesSiProcedeEnTx as jest.Mock).mockResolvedValue({ delivered: 1, held: 0 })
      await expect(defaults.entregarPaquetesDeFolio({ orderId: 'f1', venueId: 'v1' })).resolves.toEqual({ delivered: 1, held: 0 })
      expect(entregarPaquetesSiProcedeEnTx).toHaveBeenCalledWith(tx, { orderId: 'f1', venueId: 'v1' })
    })
  })

  describe('D18: la pasada de casos «Paquete sin respaldo»', () => {
    const caso = (n: number) => ({ caseId: `m${n}`, orderId: `o${n}`, venueId: 'v1' })

    it('recalcula cada caso abierto (escalado o no), cuenta lo revisado y lo cerrado, en páginas de 100 por id', async () => {
      const pagina = (n: number, desde: number) => Array.from({ length: n }, (_, i) => caso(desde + i))
      const buscar = jest.fn().mockResolvedValueOnce(pagina(100, 0)).mockResolvedValueOnce(pagina(2, 100))
      const recalcular = jest.fn(async (c: { caseId: string }) => (c.caseId === 'm101' ? 'CERRADO' : 'SIN_CAMBIO'))
      const r = await job({ buscarCasosDelPaqueteAbiertos: buscar, recalcularCasoDelPaquete: recalcular as never }).runNow()
      expect(buscar.mock.calls.map(c => c[0])).toEqual([
        { despuesDe: null, limite: 100 },
        { despuesDe: 'm99', limite: 100 },
      ])
      expect(recalcular).toHaveBeenCalledTimes(102)
      expect(r).toMatchObject({ casosDelPaqueteRevisados: 102, casosDelPaqueteCerrados: 1, fallidas: 0 })
    })

    it('un caso que truena no frena a los demás; dryRun sólo cuenta', async () => {
      const recalcular = jest.fn().mockRejectedValueOnce(new Error('candado')).mockResolvedValue('CERRADO')
      const buscar = () => jest.fn().mockResolvedValue([caso(1), caso(2)])
      const r = await job({ buscarCasosDelPaqueteAbiertos: buscar(), recalcularCasoDelPaquete: recalcular }).runNow()
      expect(r).toMatchObject({ casosDelPaqueteRevisados: 2, casosDelPaqueteCerrados: 1, fallidas: 1 })
      const seco = jest.fn()
      const r2 = await job({ buscarCasosDelPaqueteAbiertos: buscar(), recalcularCasoDelPaquete: seco }).runNow({ dryRun: true })
      expect(r2.casosDelPaqueteRevisados).toBe(2)
      expect(seco).not.toHaveBeenCalled()
    })

    it('recalcularCasoDelPaqueteEnDb: la cuenta primero, después el caso (con la misma tx); sin cuenta, nada', async () => {
      const tx = { soy: 'la tx del caso' }
      const enTx = async (fn: (t: unknown) => unknown) => fn(tx)
      ;(prisma.$transaction as jest.Mock).mockImplementationOnce(enTx).mockImplementationOnce(enTx)
      ;(lockExistingOrderForPayment as jest.Mock).mockResolvedValueOnce(true)
      ;(recalcularCasoDelPaqueteEnTx as jest.Mock).mockResolvedValue('CERRADO')
      await expect(defaults.recalcularCasoDelPaquete(caso(1))).resolves.toBe('CERRADO')
      expect(lockExistingOrderForPayment).toHaveBeenCalledWith(tx, { venueId: 'v1', orderId: 'o1' })
      expect(recalcularCasoDelPaqueteEnTx).toHaveBeenCalledWith(tx, { venueId: 'v1', orderId: 'o1', motivo: 'Revisión nocturna' })
      expect((lockExistingOrderForPayment as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        (recalcularCasoDelPaqueteEnTx as jest.Mock).mock.invocationCallOrder[0],
      )
      ;(recalcularCasoDelPaqueteEnTx as jest.Mock).mockClear()
      ;(lockExistingOrderForPayment as jest.Mock).mockResolvedValueOnce(false)
      await expect(defaults.recalcularCasoDelPaquete(caso(2))).resolves.toBeNull()
      expect(recalcularCasoDelPaqueteEnTx).not.toHaveBeenCalled()
    })
  })

  describe('🔴 r1 M3: activarCuentaEnDb', () => {
    const tx = { soy: 'la tx de la activación' }
    beforeEach(() => {
      ;(prisma.$transaction as jest.Mock).mockImplementationOnce(async (fn: (t: unknown) => unknown) => fn(tx))
      ;(lockExistingOrderForPayment as jest.Mock).mockResolvedValue(true)
    })

    it('escribe PAID_WITH_PENDING con la MISMA tx que activó (si la anomalía falla, la activación se deshace con ella)', async () => {
      ;(alQuedarPagadaEnTx as jest.Mock).mockResolvedValue({ activated: ['gc9'] })
      await expect(defaults.activarCuenta({ orderId: 'o1', venueId: 'v1' })).resolves.toEqual({ activated: ['gc9'] })
      expect(alQuedarPagadaEnTx).toHaveBeenCalledWith(tx, { venueId: 'v1', orderId: 'o1', staffId: null })
      expect(recordGiftCardAnomaly).toHaveBeenCalledWith(tx, {
        check: 'PAID_WITH_PENDING',
        id: 'o1',
        venueId: 'v1',
        detail: { activated: ['gc9'] },
      })
    })

    it('sin sobres activados no escribe PAID_WITH_PENDING (la activación ya dejó su propia anomalía)', async () => {
      ;(alQuedarPagadaEnTx as jest.Mock).mockResolvedValue({ activated: [] })
      await defaults.activarCuenta({ orderId: 'o1', venueId: 'v1' })
      expect(recordGiftCardAnomaly).not.toHaveBeenCalled()
    })
  })
})
