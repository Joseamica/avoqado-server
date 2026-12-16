/**
 * Permisos como Square 4d (hz:a3cf9914:D28): el descuento a mano de «Cobrar» en la TPV, de quien no tiene «Aplicar descuentos»,
 * lo autoriza un gerente con su PIN. El PIN va atado a ESTA venta (su `externalId`, la llave del intento) y a ESTE importe
 * (`descuento-venta:manual:<venta>:m<centavos>`, el D21 del POS) y se gasta DENTRO de la transacción que crea la venta: si la venta
 * no nace, el PIN no se gasta; si cambió el importe o es de otra venta, no se aplica y se dice por qué.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn() }))
jest.mock('@/services/kds/kitchenDisplayStations', () => ({ debeMarcarCocina: jest.fn().mockResolvedValue(false) }))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({ armarComandasTrasCommit: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/shared/cuponDeLaVenta', () => ({
  ...jest.requireActual('@/services/shared/cuponDeLaVenta'),
  cuponDeLaVenta: jest.fn(),
  apartarCupon: jest.fn().mockResolvedValue(undefined),
  canjearCuponEnTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/mobile/permission-override.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/permission-override.mobile.service'),
  reclamarPinDeCuentaEnTx: jest.fn(),
}))

import { createOrderWithItems } from '@/services/tpv/order.tpv.service'
import { reclamarPinDeCuentaEnTx } from '@/services/mobile/permission-override.mobile.service'
import { cuponDeLaVenta } from '@/services/shared/cuponDeLaVenta'
import { logAction } from '@/services/dashboard/activity-log.service'

const VENUE = 'venue-1'
const TOKEN = 'token-del-gerente'
const VENTA = 'llave-del-intento-1'
const GERENTE = 'sv-gerente'
const CAJERA = 'sv-cajera'
const reclamar = reclamarPinDeCuentaEnTx as jest.Mock

const venta = (o: Record<string, any> = {}): any => ({
  items: [{ name: 'Importe', quantity: 1, unitPrice: 100 }],
  staffId: 'staff-1',
  discount: 10,
  taxAmount: 0,
  tip: 0,
  subtotal: 100,
  total: 90,
  externalId: VENTA,
  ...o,
})
const auditoria = () => (logAction as jest.Mock).mock.calls.map(c => c[0]).filter((a: any) => a.action === 'DISCOUNT_APPLIED')
const filaManual = () => (prismaMock.orderDiscount.create as jest.Mock).mock.calls.map(c => c[0].data).find((d: any) => d.isManual === true)

beforeEach(() => {
  jest.clearAllMocks()
  ;(prismaMock as any).orderAction ??= { create: jest.fn() }
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.order.create.mockResolvedValue({ id: 'order-1', orderNumber: 'ORD-1', table: null, items: [], payments: [] } as any)
  prismaMock.staffVenue.findUnique.mockResolvedValue({ id: CAJERA, active: true, staff: { id: 'staff-1', active: true } } as any)
  prismaMock.product.findMany.mockResolvedValue([])
  prismaMock.modifier.findMany.mockResolvedValue([])
  prismaMock.discount.findMany.mockResolvedValue([])
  let renglon = 0
  prismaMock.orderItem.create.mockImplementation(async () => ({ id: `oi-${++renglon}` }) as any)
  prismaMock.orderDiscount.create.mockResolvedValue({ id: 'od-1' } as any)
  ;(prismaMock as any).orderAction.create.mockResolvedValue({ id: 'action-1' } as any)
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.order.findUniqueOrThrow.mockResolvedValue({ id: 'order-1', orderNumber: 'ORD-1', table: null, items: [], payments: [] } as any)
  reclamar.mockResolvedValue({ reclamado: true, autorizadoPor: GERENTE, pidio: CAJERA })
})

describe('createOrderWithItems (TPV) — descuento a mano con el PIN de un gerente', () => {
  it('con «Aplicar descuentos» propio: se crea sin PIN y sin autorizador', async () => {
    await createOrderWithItems(VENUE, venta({ descuentoDeCuenta: { conPermisoPropio: true } }))
    expect(reclamar).not.toHaveBeenCalled()
    expect(filaManual()).toMatchObject({ appliedById: CAJERA })
    expect(filaManual().authorizedById ?? null).toBeNull()
  })

  it('con el PIN del cuerpo: lo gasta en la transacción, atado a esta venta y a lo que escribe, y guarda al gerente', async () => {
    await createOrderWithItems(VENUE, venta({ autorizacionDelDescuento: TOKEN }))
    expect(reclamar).toHaveBeenCalledTimes(1)
    const [, venue, token, etiqueta, orderId, , juicio] = reclamar.mock.calls[0]
    expect([venue, token, etiqueta, orderId]).toEqual([VENUE, TOKEN, 'manual', 'order-1'])
    expect(juicio.venta).toBe(VENTA)
    expect(juicio.soloAtada).toBe(true) // Codex código r1 #3: el PIN de cuenta del POS (sin venta) no sirve aquí
    // $10 de rebaja = 1000 centavos: lo cubre un PIN de $10, no uno de $9.99.
    expect(juicio.cuadra({ tipo: 'm', n: 1000 })).toBe(true)
    expect(juicio.cuadra({ tipo: 'm', n: 999 })).toBe(false)
    expect(Number(filaManual().amount)).toBe(10)
    expect(filaManual()).toMatchObject({ authorizedById: GERENTE })
  })

  it('el PIN es de otra venta o de otro importe: no crea la venta y dice que el gerente lo autorice otra vez', async () => {
    reclamar.mockResolvedValue({ reclamado: false, yaUsado: false, noCuadra: true })
    await expect(createOrderWithItems(VENUE, venta({ autorizacionDelDescuento: TOKEN }))).rejects.toMatchObject({
      statusCode: 403,
      code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION',
      message: expect.stringContaining('otra vez'),
    })
  })

  it('el PIN ya se usó en otra venta: no crea la venta', async () => {
    reclamar.mockResolvedValue({ reclamado: false, yaUsado: true })
    await expect(createOrderWithItems(VENUE, venta({ autorizacionDelDescuento: TOKEN }))).rejects.toMatchObject({
      statusCode: 403,
      code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION',
    })
  })

  it('con el PIN del encabezado (TPV de antes): guarda al gerente sin gastar otro', async () => {
    await createOrderWithItems(VENUE, venta({ descuentoDeCuenta: { autorizadoPor: GERENTE } }))
    expect(reclamar).not.toHaveBeenCalled()
    expect(filaManual()).toMatchObject({ authorizedById: GERENTE })
  })

  it('lo que autorizó el gerente con su PIN queda en la bitácora del dueño, con quién lo autorizó', async () => {
    await createOrderWithItems(VENUE, venta({ autorizacionDelDescuento: TOKEN }))
    expect(auditoria()).toEqual([
      expect.objectContaining({
        venueId: VENUE,
        entity: 'Order',
        entityId: 'order-1',
        data: expect.objectContaining({ amount: 10, descuentoAMano: true, autorizadoPor: GERENTE }),
      }),
    ])
  })

  it('Codex código r7 #1: un descuento del 100 % (cortesía de A) con el PIN de B anota a los dos, igual que la fila', async () => {
    prismaMock.payment.create.mockResolvedValue({ id: 'pago-0' } as any)
    ;(prismaMock as any).paymentAllocation ??= { create: jest.fn() }
    ;(prismaMock as any).paymentAllocation.create.mockResolvedValue({ id: 'reparto-0' })
    await createOrderWithItems(
      VENUE,
      venta({
        discount: 100,
        total: 0,
        canCompItems: true,
        performedBy: 'user-1',
        regaloAutorizadoPor: 'sv-gerente-a',
        autorizacionDelDescuento: TOKEN,
      }),
    )
    expect(filaManual()).toMatchObject({ authorizedById: 'sv-gerente-a' })
    expect(auditoria()).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ autorizadoPor: 'sv-gerente-a', pinDelDescuento: GERENTE }) }),
    ])
  })

  it('con «Aplicar descuentos» propio no se anota (como antes)', async () => {
    await createOrderWithItems(VENUE, venta({ descuentoDeCuenta: { conPermisoPropio: true } }))
    expect(auditoria()).toEqual([])
  })

  it('una venta sin descuento a mano no mira nada de esto', async () => {
    await createOrderWithItems(VENUE, venta({ discount: 0, total: 100 }))
    expect(reclamar).not.toHaveBeenCalled()
  })
})

describe('createOrderWithItems (TPV) — cupón con el PIN de un gerente (4d)', () => {
  const ventaConCupon = (o: Record<string, any> = {}) => venta({ couponCode: 'DESC10', ...o })
  const filaDelCupon = () =>
    (prismaMock.orderDiscount.create as jest.Mock).mock.calls.map(c => c[0].data).find((d: any) => d.couponCodeId === 'cup-1')

  beforeEach(() => {
    ;(cuponDeLaVenta as jest.Mock).mockResolvedValue({
      id: 'cup-1',
      code: 'DESC10',
      minimo: null,
      discount: { id: 'desc-1', type: 'PERCENTAGE', value: 10, name: 'Diez', requiresApproval: false, maxDiscountAmount: null },
    })
  })

  it('con «Canjear cupones» propio: se crea sin gastar PIN', async () => {
    await createOrderWithItems(VENUE, ventaConCupon({ descuentoDeCuenta: { conPermisoPropio: true }, autorizacionDelDescuento: TOKEN }))
    expect(reclamar).not.toHaveBeenCalled()
    expect(filaDelCupon().authorizedById ?? null).toBeNull()
  })

  it('con el PIN del cuerpo: lo gasta como «cupón» de «Canjear cupones», atado a esta venta y a su rebaja, y guarda al gerente', async () => {
    await createOrderWithItems(VENUE, ventaConCupon({ autorizacionDelDescuento: TOKEN }))
    expect(reclamar).toHaveBeenCalledTimes(1)
    const [, venue, token, etiqueta, orderId, , juicio, permiso] = reclamar.mock.calls[0]
    expect([venue, token, etiqueta, orderId, permiso]).toEqual([VENUE, TOKEN, 'cupon', 'order-1', 'coupons:redeem'])
    expect(juicio.venta).toBe(VENTA)
    expect(juicio.cuadra({ tipo: 'm', n: 1000 })).toBe(true)
    expect(juicio.cuadra({ tipo: 'm', n: 999 })).toBe(false)
    expect(filaDelCupon()).toMatchObject({ authorizedById: GERENTE })
  })

  it('el cupón que autorizó el gerente queda en la bitácora con su código y quién lo autorizó', async () => {
    await createOrderWithItems(VENUE, ventaConCupon({ autorizacionDelDescuento: TOKEN }))
    expect(auditoria()).toEqual([
      expect.objectContaining({
        entityId: 'order-1',
        data: expect.objectContaining({ amount: 10, cupon: 'DESC10', autorizadoPor: GERENTE }),
      }),
    ])
  })

  it('Codex código r7 #2: un cupón que no rebaja nada no queda en la venta y tampoco se anota como descuento', async () => {
    ;(cuponDeLaVenta as jest.Mock).mockResolvedValue({
      id: 'cup-1',
      code: 'DESC1',
      minimo: null,
      discount: { id: 'desc-1', type: 'PERCENTAGE', value: 1, name: 'Uno', requiresApproval: false, maxDiscountAmount: null },
    })
    await createOrderWithItems(
      VENUE,
      ventaConCupon({
        items: [{ name: 'Importe', quantity: 1, unitPrice: 0.2 }],
        subtotal: 0.2,
        discount: 0,
        total: 0.2,
        autorizacionDelDescuento: TOKEN,
      }),
    )
    expect(filaDelCupon()).toBeUndefined()
    expect(auditoria()).toEqual([])
  })

  it('el PIN no cubre este cupón: no crea la venta y lo dice del cupón', async () => {
    reclamar.mockResolvedValue({ reclamado: false, yaUsado: false, noCuadra: true })
    await expect(createOrderWithItems(VENUE, ventaConCupon({ autorizacionDelDescuento: TOKEN }))).rejects.toMatchObject({
      statusCode: 403,
      code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION',
      message: expect.stringContaining('Quita el cupón'),
    })
  })

  it('sin PIN ni marca (la ruta ya exigió «Canjear cupones»): como antes', async () => {
    await createOrderWithItems(VENUE, ventaConCupon())
    expect(reclamar).not.toHaveBeenCalled()
    expect(filaDelCupon()).toBeDefined()
  })
})

void Prisma
