/**
 * hz:0dc01bdd:D17: el código del referido viaja DENTRO de la venta y se registra al crearla, por las dos puertas de «Cobrar» de la
 * terminal (en línea y la cola sin red). Un referido que no se puede registrar nunca frena la venta: el cliente ya pagó con su descuento.
 */
import type { NextFunction, Request, Response } from 'express'

import { payNewOrder } from '@/controllers/mobile/giftCard.mobile.controller'
import { createOrder } from '@/controllers/mobile/order.mobile.controller'
import { recordFastPayment } from '@/controllers/mobile/payment.mobile.controller'
import { createOrderWithItems } from '@/controllers/tpv/order.tpv.controller'
import { tienePermisoEnElVenue, tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import * as orderMobileService from '@/services/mobile/order.mobile.service'
import { recordMobileFastPaymentBodySchema } from '@/schemas/tpv.schema'
import { calificarSiYaSePago, captureReferral, quitarReferidoPendiente } from '@/services/referrals/referralCapture.service'
import * as orderTpvService from '@/services/tpv/order.tpv.service'
import * as paymentTpvService from '@/services/tpv/payment.tpv.service'

jest.mock('@/services/referrals/referralCapture.service', () => ({
  ...jest.requireActual('@/services/referrals/referralCapture.service'),
  captureReferral: jest.fn(),
  calificarSiYaSePago: jest.fn(),
  quitarReferidoPendiente: jest.fn(),
}))
jest.mock('@/middlewares/customerAttribution.middleware', () => ({
  ...jest.requireActual('@/middlewares/customerAttribution.middleware'),
  customerAttributionActorForRecordedPayment: jest.fn().mockResolvedValue({}),
}))
jest.mock('@/middlewares/permissionFlag.middleware', () => ({
  ...jest.requireActual('@/middlewares/permissionFlag.middleware'),
  tienePermisoEnVenue: jest.fn(),
  tienePermisoEnElVenue: jest.fn(),
}))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn(),
}))

const capturar = captureReferral as jest.Mock
const quitar = quitarReferidoPendiente as jest.Mock
const permiso = tienePermisoEnVenue as jest.Mock
const permisoDeQuienVendio = tienePermisoEnElVenue as jest.Mock
const plan = venueHasFeatureAccess as jest.Mock

const CON_REFERIDO = { customerId: 'clienta', referralCode: ' ANA-1234 ' }

describe.each([
  ['en línea (tpv/orders/with-items)', createOrderWithItems, orderTpvService],
  ['cola sin red (mobile/orders)', createOrder, orderMobileService],
] as const)('El referido de la venta · %s', (_nombre, controlador, servicio) => {
  let crear: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    crear = jest.spyOn(servicio as any, 'createOrderWithItems').mockResolvedValue({ id: 'orden-1' })
    capturar.mockResolvedValue({ id: 'referido-1' })
    permiso.mockResolvedValue(true)
    permisoDeQuienVendio.mockResolvedValue(false)
    plan.mockResolvedValue(true)
  })
  afterEach(() => crear.mockRestore())

  const vender = async (extra: Record<string, unknown>) => {
    const req = {
      params: { venueId: 'v1' },
      headers: {},
      body: { staffId: 'vendedora', items: [{ productId: 'p1', quantity: 1 }], ...extra },
      authContext: { userId: 'quien-cobra' },
    } as unknown as Request<any>
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response
    const next = jest.fn() as unknown as NextFunction
    await controlador(req, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(201)
  }

  it('lo registra atado a ESTA venta, después de crearla y antes de contestar', async () => {
    await vender(CON_REFERIDO)
    expect(capturar).toHaveBeenCalledTimes(1)
    expect(capturar).toHaveBeenCalledWith({
      venueId: 'v1',
      referralCode: 'ANA-1234',
      newCustomerId: 'clienta',
      capturedByStaffVenueId: 'vendedora',
      intendedOrderId: 'orden-1',
    })
    expect(crear.mock.invocationCallOrder[0]).toBeLessThan(capturar.mock.invocationCallOrder[0])
  })

  it.each([
    ['sin código (TPV vieja)', { customerId: 'clienta' }],
    ['sin cliente', { referralCode: 'ANA-1234' }],
    ['código que no es texto', { customerId: 'clienta', referralCode: 42 }],
    ['código larguísimo', { customerId: 'clienta', referralCode: 'A'.repeat(65) }],
  ])('%s: la venta sale igual y no se registra ni se quita nada', async (_caso, extra) => {
    await vender(extra)
    expect(capturar).not.toHaveBeenCalled()
    expect(quitar).not.toHaveBeenCalled()
  })

  // hz:f0195707:D2 (Codex r1 #3): se perdió la respuesta, la cajera tocó «Quitar» y la misma venta llega otra vez.
  it('código vacío = la cajera lo quitó: se anula el pendiente de ESTA venta, y si la base falla la venta sale igual', async () => {
    await vender({ customerId: 'clienta', referralCode: '' })
    expect(quitar).toHaveBeenCalledTimes(1)
    expect(quitar).toHaveBeenCalledWith('v1', 'orden-1')
    quitar.mockRejectedValueOnce(new Error('connection reset'))
    await vender({ customerId: 'clienta', referralCode: '' })
    expect(capturar).not.toHaveBeenCalled()
  })

  it('el mismo candado que la ruta de captura: sin el permiso o sin el plan no se registra, y la venta sale', async () => {
    permiso.mockResolvedValue(false)
    await vender(CON_REFERIDO)
    permiso.mockResolvedValue(true)
    plan.mockResolvedValue(false)
    await vender(CON_REFERIDO)
    expect(capturar).not.toHaveBeenCalled()
    expect(permiso).toHaveBeenCalledWith(expect.anything(), 'referral:read')
    expect(plan).toHaveBeenCalledWith('v1', 'REFERRAL_PROGRAM')
  })

  // Codex r2 #3: la venta se hizo sin red y la sube la siguiente persona, cuyo puesto no ve referidos.
  it('sin el permiso de quien la sube vale el de quien la vendió', async () => {
    permiso.mockResolvedValue(false)
    permisoDeQuienVendio.mockResolvedValue(true)
    await vender(CON_REFERIDO)
    expect(capturar).toHaveBeenCalledTimes(1)
    expect(permisoDeQuienVendio).toHaveBeenCalledWith({ authContext: { userId: 'vendedora' } }, 'v1', 'referral:read')
  })

  it('un reintento termina de calificar el que se quedó a medias', async () => {
    capturar.mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }))
    await vender(CON_REFERIDO)
    expect(calificarSiYaSePago).toHaveBeenCalledWith('v1', 'orden-1')
  })

  it.each([
    ['ya estaba registrado (reintento con la misma llave)', Object.assign(new Error('unique'), { code: 'P2002' })],
    ['el SERVIDOR lo rechaza', new Error('EXISTING_CUSTOMER')],
    ['la base falla', new Error('connection reset')],
  ])('%s: la venta sale igual', async (_caso, error) => {
    capturar.mockRejectedValue(error)
    await vender(CON_REFERIDO)
    expect(capturar).toHaveBeenCalledTimes(1)
  })

  // Codex r1 #6: otra operación tiene ocupada la ficha de la clienta. La venta ya existe: la terminal no se queda esperando.
  it('el registro no termina: la venta contesta igual, con un tope de espera', async () => {
    jest.useFakeTimers()
    try {
      capturar.mockReturnValue(new Promise(() => {}))
      const venta = vender(CON_REFERIDO)
      await jest.advanceTimersByTimeAsync(2_000)
      await venta
      expect(capturar).toHaveBeenCalledTimes(1)
    } finally {
      jest.useRealTimers()
    }
  }, 5_000)
})

// hz:f0195707:D2: la tercera puerta de «Cobrar» de la tablet y la PC: la venta nace y se paga con saldo en la misma llamada.
describe('El referido de la venta · cobro con saldo (gift-cards/pay-new-order)', () => {
  let cobrar: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    capturar.mockResolvedValue({ id: 'referido-1' })
    permiso.mockResolvedValue(true)
    plan.mockResolvedValue(true)
    // `replay`: la bitácora del cobro no se vuelve a escribir y la prueba no toca la base.
    cobrar = jest
      .spyOn(orderMobileService, 'payGiftCardOnNewOrder')
      .mockResolvedValue({ orderId: 'orden-1', paymentId: 'pago-1', replay: true } as any)
  })
  afterEach(() => cobrar.mockRestore())

  const cobrarConSaldo = async (extra: Record<string, unknown>) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response
    await payNewOrder(
      {
        params: { venueId: 'v1' },
        headers: {},
        body: { staffId: 'vendedora', items: [{ productId: 'p1', quantity: 1 }], idempotencyKey: 'llave-1', ...extra },
        authContext: { userId: 'quien-cobra' },
      } as unknown as Request,
      res,
    )
    expect(res.json).toHaveBeenCalledWith({ success: true, data: expect.objectContaining({ orderId: 'orden-1' }) })
  }

  it('lo registra atado a la venta que se acaba de cobrar', async () => {
    await cobrarConSaldo(CON_REFERIDO)
    expect(capturar).toHaveBeenCalledTimes(1)
    expect(capturar).toHaveBeenCalledWith(
      expect.objectContaining({ referralCode: 'ANA-1234', newCustomerId: 'clienta', intendedOrderId: 'orden-1' }),
    )
    expect(cobrar.mock.invocationCallOrder[0]).toBeLessThan(capturar.mock.invocationCallOrder[0])
  })

  it('sin código o si el registro falla, el cobro contesta igual', async () => {
    await cobrarConSaldo({ customerId: 'clienta' })
    expect(capturar).not.toHaveBeenCalled()
    capturar.mockRejectedValue(new Error('connection reset'))
    await cobrarConSaldo(CON_REFERIDO)
    expect(capturar).toHaveBeenCalledTimes(1)
  })
})

// hz:f0195707:D2 (Codex r1 #1, #2 y #4): «Otro importe» en efectivo sigue siendo un cobro rápido: ni crea la orden ni pide otro permiso por
// llevar un referido. Su código viaja en el cobro.
describe('El referido de la venta · cobro rápido (mobile/fast)', () => {
  let cobrar: jest.SpyInstance
  const EFECTIVO = {
    venueId: 'cmn3acoxt000mn227k1vdgj95',
    amount: 8500,
    tip: 0,
    status: 'COMPLETED',
    method: 'CASH',
    source: 'AVOQADO_ANDROID',
    splitType: 'FULLPAYMENT',
    staffId: 'vendedora',
  }

  beforeEach(() => {
    jest.clearAllMocks()
    capturar.mockResolvedValue({ id: 'referido-1' })
    permiso.mockResolvedValue(true)
    plan.mockResolvedValue(true)
    cobrar = jest.spyOn(paymentTpvService, 'recordFastPayment').mockResolvedValue({ id: 'pago-1', orderId: 'orden-1' } as any)
  })
  afterEach(() => cobrar.mockRestore())

  /** Con el cuerpo que deja pasar el esquema de la ruta: lo que no declara se pierde ahí. */
  const cobrarRapido = async (extra: Record<string, unknown>) => {
    const { body } = recordMobileFastPaymentBodySchema.parse({ body: { ...EFECTIVO, ...extra } })
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() } as unknown as Response
    const next = jest.fn() as unknown as NextFunction
    await recordFastPayment(
      { params: { venueId: 'v1' }, headers: {}, body, authContext: { userId: 'quien-cobra' } } as unknown as Request,
      res,
      next,
    )
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(201)
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: { id: 'pago-1', orderId: 'orden-1' } }))
  }

  it('lo registra atado a la venta que se acaba de cobrar', async () => {
    await cobrarRapido({ customerId: 'cmn3acoxt000mn227k1vdgj96', referralCode: 'ANA-1234' })
    expect(capturar).toHaveBeenCalledTimes(1)
    expect(capturar).toHaveBeenCalledWith({
      venueId: 'v1',
      referralCode: 'ANA-1234',
      newCustomerId: 'cmn3acoxt000mn227k1vdgj96',
      capturedByStaffVenueId: 'vendedora',
      intendedOrderId: 'orden-1',
    })
    expect(cobrar.mock.invocationCallOrder[0]).toBeLessThan(capturar.mock.invocationCallOrder[0])
  })

  it.each([
    ['sin código (app de antes)', {}],
    ['código que no es texto', { referralCode: 42 }],
  ])('%s: el cobro sale igual y no se registra nada', async (_caso, extra) => {
    await cobrarRapido({ customerId: 'cmn3acoxt000mn227k1vdgj96', ...extra })
    expect(capturar).not.toHaveBeenCalled()
  })

  it('si el registro falla, el cobro contesta igual', async () => {
    capturar.mockRejectedValue(new Error('connection reset'))
    await cobrarRapido({ customerId: 'cmn3acoxt000mn227k1vdgj96', referralCode: 'ANA-1234' })
    expect(capturar).toHaveBeenCalledTimes(1)
  })
})
