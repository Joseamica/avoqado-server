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
  ({ staffId: 's1', customerId: 'c1', items: [{ productId: 'p-pan', quantity: 1 }], stampRewardId: 'rw1', ...extra }) as CreateOrderInput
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
  /** Lo que la preparación lee con estos mocks: la sucursal que vende y el combo. Sin vendedor (`staffId`), no lee al personal. */
  const preparacionQuePasa = () => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: 'v1', name: 'Sucursal', salesEnabled: true } as never)
    prismaMock.customer.findUnique.mockResolvedValue({ id: 'c1', venueId: 'v1', firstName: 'Ana', lastName: null, phone: null } as never)
    prismaMock.stampReward.findFirst.mockResolvedValue({ parts: COMBO, createdAt: new Date() } as never)
  }
  const sinVendedor = () => entrada({ staffId: undefined })
  const tick = () => new Promise(resolve => setImmediate(resolve))

  it('🔴 cupo lleno (pool sin cupo) ⇒ 503 STAMP_QUOTE_BUSY sin abrir la transacción; nunca «no aplica»', async () => {
    preparacionQuePasa()
    SIMULACION.global = 0
    await expect(cotizarComboEnVentaNueva('v1', sinVendedor())).rejects.toMatchObject({ statusCode: 503, code: COTIZACION_OCUPADA })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('🔴 hallazgo 6: la preparación que truena NO aparta lugar (pool lleno ⇒ su 400, no 503)', async () => {
    preparacionQuePasa()
    SIMULACION.global = 0
    await expect(cotizarComboEnVentaNueva('v1', entrada({ staffId: undefined, items: [] }))).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('🔴 hallazgo 6: las lecturas de antes no apartan el lugar; sólo la transacción, y se suelta siempre', async () => {
    preparacionQuePasa()
    SIMULACION.porNegocio = 1
    // 1) Una cotización detenida en su lectura del premio no le quita el lugar a otra: la otra llega a su transacción.
    let soltarLaLectura!: () => void
    prismaMock.stampReward.findFirst.mockImplementationOnce(
      () => new Promise(resolve => (soltarLaLectura = () => resolve({ parts: COMBO, createdAt: new Date() } as never))) as never,
    )
    const leyendo = cotizarComboEnVentaNueva('v1', sinVendedor())
    await tick()
    const llego = new Error('llegó a la transacción')
    prismaMock.$transaction.mockRejectedValueOnce(llego)
    await expect(cotizarComboEnVentaNueva('v1', sinVendedor())).rejects.toBe(llego)

    // 2) La transacción sí aparta el lugar: mientras corre, otra del negocio ⇒ 503.
    let terminarLaTransaccion!: (e: Error) => void
    prismaMock.$transaction.mockImplementationOnce(() => new Promise((_, no) => (terminarLaTransaccion = no)) as never)
    soltarLaLectura()
    for (let i = 0; i < 50 && prismaMock.$transaction.mock.calls.length < 2; i++) await tick()
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(2)
    await expect(cotizarComboEnVentaNueva('v1', sinVendedor())).rejects.toMatchObject({ statusCode: 503, code: COTIZACION_OCUPADA })

    // 3) Al terminar (aunque truene) el lugar vuelve: la siguiente llega a su transacción.
    const fallo = new Error('se cayó a media transacción')
    terminarLaTransaccion(fallo)
    await expect(leyendo).rejects.toBe(fallo)
    const otraVez = new Error('llegó otra vez')
    prismaMock.$transaction.mockRejectedValueOnce(otraVez)
    await expect(cotizarComboEnVentaNueva('v1', sinVendedor())).rejects.toBe(otraVez)
  })

  it('premio de una sola parte ⇒ 400 STAMP_REWARD_NOT_COMBO', async () => {
    prismaMock.stampReward.findFirst.mockResolvedValue({ parts: [COMBO[0]], createdAt: new Date() } as never)
    await expect(cotizarComboEnVentaNueva('v1', entrada())).rejects.toMatchObject({ statusCode: 400, code: 'STAMP_REWARD_NOT_COMBO' })
    expect(prismaMock.stampReward.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'rw1', venueId: 'v1', customerId: 'c1' } }),
    )
  })

  it('🔴 Codex r2 #6: el premio se lee con la clienta de la venta; sin clienta no se lee (uno ajeno no se distingue)', async () => {
    // Uno de una parte de OTRA clienta: con el filtro de la clienta no existe, así que no contesta «no es un combo».
    prismaMock.stampReward.findFirst.mockResolvedValue({ parts: [COMBO[0]], createdAt: new Date() } as never)
    await expect(cotizarComboEnVentaNueva('v1', entrada({ customerId: null }))).rejects.not.toMatchObject({
      code: 'STAMP_REWARD_NOT_COMBO',
    })
    expect(prismaMock.stampReward.findFirst).not.toHaveBeenCalled()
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
