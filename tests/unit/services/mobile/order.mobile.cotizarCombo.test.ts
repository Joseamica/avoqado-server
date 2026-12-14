/**
 * 🔴 DINERO. S2 del rumbo A (hz:ca384958:D3): la cotización del combo es el alta «de mentiras» que SIEMPRE se deshace, con el cupo de
 * las simulaciones de la tienda. Aquí, lo que no necesita la base: que nada quede escrito si la transacción regresara sin lanzar, el
 * cupo (lleno ⇒ 503, nunca «no aplica») y los 400 de entrada. Lo demás, contra Postgres real: `cotizarCombo.http.integration.test.ts`.
 */
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

import { Prisma } from '@prisma/client'
import { SIMULACION } from '@/services/online-ordering/beneficios.service'
import {
  COTIZACION_OCUPADA,
  SimulacroDelAlta,
  cotizarComboEnVentaNueva,
  deshacerSiempre,
  type CotizacionDelCombo,
  type CreateOrderInput,
} from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const TRANSACCION = { maxWait: 300, timeout: 800 }
const RESULTADO = { rewardId: 'rw1', aplica: true } as CotizacionDelCombo
const COMBO = [
  { tipo: 'PRODUCTO', productId: 'p-pan', nombre: 'Pan' },
  { tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' },
]
const entrada = (extra: Partial<CreateOrderInput> = {}): CreateOrderInput =>
  ({ staffId: 's1', items: [{ productId: 'p-pan', quantity: 1 }], stampRewardId: 'rw1', ...extra }) as CreateOrderInput
const original = { ...SIMULACION }

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation((callback: any) => callback(prismaMock))
  Object.assign(SIMULACION, { global: 6, porNegocio: 2, esperaPorLugarMs: 0 })
})
afterAll(() => Object.assign(SIMULACION, original))

describe('S2 · el simulacro siempre se deshace', () => {
  it('el resultado sale del error que deshace la transacción', async () => {
    await expect(deshacerSiempre(async () => RESULTADO, TRANSACCION)).resolves.toBe(RESULTADO)
  })

  it('🔴 si la transacción regresara SIN lanzar (algo pudo quedar escrito), 500', async () => {
    // Un `$transaction` que confirma sin correr el cuerpo: lo que sea que regrese, la cotización no puede contestar con eso.
    prismaMock.$transaction.mockResolvedValue(RESULTADO as never)
    await expect(deshacerSiempre(async () => RESULTADO, TRANSACCION)).rejects.toMatchObject({ statusCode: 500 })
  })

  it('un error de adentro sube tal cual (no es un resultado)', async () => {
    const error = new Error('se cayó la base')
    await expect(
      deshacerSiempre(async () => {
        throw error
      }, TRANSACCION),
    ).rejects.toBe(error)
    expect(new SimulacroDelAlta(RESULTADO).resultado).toBe(RESULTADO)
  })
})

describe('S1/S2 · admisión y entrada', () => {
  it('🔴 cupo lleno (pool sin cupo) ⇒ 503 STAMP_QUOTE_BUSY, sin leer nada; nunca «no aplica»', async () => {
    SIMULACION.global = 0
    await expect(cotizarComboEnVentaNueva('v1', entrada())).rejects.toMatchObject({ statusCode: 503, code: COTIZACION_OCUPADA })
    expect(prismaMock.stampReward.findFirst).not.toHaveBeenCalled()
  })

  it('cupo del negocio ocupado ⇒ 503; al terminar cada cotización el lugar se suelta', async () => {
    SIMULACION.porNegocio = 1
    let soltarLaPrimera!: () => void
    prismaMock.stampReward.findFirst.mockImplementationOnce(
      () => new Promise(resolve => (soltarLaPrimera = () => resolve({ parts: [COMBO[0]], createdAt: new Date() } as never))) as never,
    )
    const primera = cotizarComboEnVentaNueva('v1', entrada())
    await new Promise(resolve => setImmediate(resolve))
    await expect(cotizarComboEnVentaNueva('v1', entrada())).rejects.toMatchObject({ statusCode: 503, code: COTIZACION_OCUPADA })
    soltarLaPrimera()
    await expect(primera).rejects.toMatchObject({ statusCode: 400 })
    // El lugar volvió: la siguiente llega a leer el premio (y sale con su 400 de una parte, no con 503).
    prismaMock.stampReward.findFirst.mockResolvedValue({ parts: [COMBO[0]], createdAt: new Date() } as never)
    await expect(cotizarComboEnVentaNueva('v1', entrada())).rejects.toMatchObject({ statusCode: 400 })
  })

  it('premio de una sola parte ⇒ 400 STAMP_REWARD_NOT_COMBO', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue({ parts: [COMBO[0]], createdAt: new Date() } as never)
    await expect(cotizarComboEnVentaNueva('v1', entrada())).rejects.toMatchObject({ statusCode: 400, code: 'STAMP_REWARD_NOT_COMBO' })
    expect(prismaMock.stampReward.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'rw1', venueId: 'v1' } }))
  })

  it('sin premio ⇒ 400, sin tomar lugar ni leer', async () => {
    SIMULACION.global = 0
    await expect(cotizarComboEnVentaNueva('v1', entrada({ stampRewardId: null }))).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.stampReward.findFirst).not.toHaveBeenCalled()
  })

  it('una base que no da conexión (P2024) ⇒ 503 STAMP_QUOTE_BUSY', async () => {
    prismaMock.stampReward.findFirst.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Timed out fetching a new connection', { code: 'P2024', clientVersion: 'x' }),
    )
    await expect(cotizarComboEnVentaNueva('v1', entrada())).rejects.toMatchObject({ statusCode: 503, code: COTIZACION_OCUPADA })
  })
})
