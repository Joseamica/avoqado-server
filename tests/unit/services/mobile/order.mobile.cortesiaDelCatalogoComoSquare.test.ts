/**
 * hz:a3cf9914:D13 · rumbo B (founder, 5-dic, «b», como Square): en MESAS, una cortesía del CATÁLOGO (`Discount.type = COMP`) SIN tope
 * hace lo mismo que «Cortesía en la cuenta» (`compWholeOrderInTransaction`): regala los platillos que hay, con el nombre del descuento
 * como motivo, y gasta un uso del catálogo ANTES de regalar (catálogo antes que la cuenta). CON tope es un descuento de cuenta de
 * mín(tope, lo que queda), nunca su `value` guardado (100, o 0 si el panel lo esconde).
 */
import { Prisma } from '@prisma/client'
import { applyOrderDiscount, applyOrderDiscountInTransaction } from '@/services/mobile/order.mobile.service'
import { apartarUsoDeMesaEnTx, tomarDescuentoEnTx } from '@/services/shared/usoDelDescuento'
import { compWholeOrderInTransaction } from '@/services/mobile/comp-item.mobile.service'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.mock('@/services/shared/cuentaCancelada', () => ({
  ...jest.requireActual('@/services/shared/cuentaCancelada'),
  bloquearCuentaParaEditar: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/online-ordering/card/guards', () => ({
  ...jest.requireActual('@/services/online-ordering/card/guards'),
  assertCardOrderMoneyFrozenInTx: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/giftCards/cuentaDeTarjetas', () => ({
  ...jest.requireActual('@/services/giftCards/cuentaDeTarjetas'),
  rechazarSiEsCuentaDeTarjetas: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/shared/usoDelDescuento', () => ({
  ...jest.requireActual('@/services/shared/usoDelDescuento'),
  apartarUsoDeMesaEnTx: jest.fn(),
  tomarDescuentoEnTx: jest.fn(),
}))
jest.mock('@/services/shared/repartoDescuentoTx', () => ({
  ...jest.requireActual('@/services/shared/repartoDescuentoTx'),
  conservarDescuentoHistorico: jest.fn().mockResolvedValue(undefined),
}))
const TOTALES = { subtotal: 0, discountAmount: 0, serviceChargeAmount: 0, total: 0, version: 7 }
jest.mock('@/services/mobile/comp-item.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/comp-item.mobile.service'),
  recalculateOrderTotals: jest.fn().mockResolvedValue({ subtotal: 500, discountAmount: 0, serviceChargeAmount: 0, total: 500, version: 2 }),
  compWholeOrderInTransaction: jest.fn(),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
let txActual: any
jest.mock('@/utils/serializableRetry', () => ({
  ...jest.requireActual('@/utils/serializableRetry'),
  withDeadlockRetry: jest.fn((fn: (tx: unknown) => unknown) => fn(txActual)),
}))

const apartar = apartarUsoDeMesaEnTx as jest.Mock
const tomarDescuento = tomarDescuentoEnTx as jest.Mock
const regalarCuenta = compWholeOrderInTransaction as jest.Mock

const catalogo = (extra: Record<string, unknown> = {}) => ({
  id: 'desc-1',
  venueId: 'v1',
  name: 'Cortesía de la casa',
  type: 'COMP',
  value: new Prisma.Decimal(100),
  scope: 'ORDER',
  active: true,
  compReason: null,
  maxDiscountAmount: null,
  requiresApproval: false,
  ...extra,
})

const RECORTE = { recortadoPesos: 0, impuestoDevuelto: new Prisma.Decimal(0), retiradas: [], benefits: [] }

function cuenta(descuento: Record<string, unknown>, orden: { subtotal?: number; discountAmount?: number; paymentStatus?: string } = {}) {
  const create = jest.fn(async ({ data }: any) => ({
    id: 'od-1',
    name: data.name,
    amount: data.amount,
    authorizedById: null,
    reason: null,
  }))
  txActual = {
    order: {
      findFirst: jest.fn().mockResolvedValue({
        id: 'o1',
        paymentStatus: orden.paymentStatus ?? 'PENDING',
        discountAmount: orden.discountAmount ?? 0,
        paidAmount: 0,
        subtotal: orden.subtotal ?? 500,
        originSystem: 'AVOQADO',
      }),
    },
    discount: { findFirst: jest.fn().mockResolvedValue(descuento) },
    orderDiscount: { findFirst: jest.fn().mockResolvedValue(null), count: jest.fn().mockResolvedValue(0), create },
    staffVenue: { findFirst: jest.fn().mockResolvedValue({ id: 'sv-1' }) },
  }
  return { tx: txActual, create }
}

const aplicar = (
  tx: any,
  o: {
    puedeRegalar?: boolean
    aprobacion?: { porPin?: string }
    opciones?: { enLaCola?: boolean; autorizadoPor?: string; soloCortesia?: boolean }
  } = {},
) => applyOrderDiscountInTransaction(tx, 'v1', 'o1', 'desc-1', 'staff-1', o.puedeRegalar ?? true, o.aprobacion, {}, o.opciones ?? {})

beforeEach(() => {
  jest.clearAllMocks()
  apartar.mockResolvedValue(true)
  regalarCuenta.mockResolvedValue({
    order: { orderNumber: 'ORD-9' },
    items: [
      { id: 'a', total: 300 },
      { id: 'b', total: 200 },
    ],
    compedAmount: 500,
    totals: TOTALES,
    recorte: RECORTE,
  })
})

describe('D13-B · cortesía del catálogo SIN tope = «Cortesía en la cuenta»', () => {
  it.each([
    ['valor guardado 100', 100],
    ['valor guardado 0 (el panel esconde el campo)', 0],
  ])('🔴 %s: regala los platillos con el nombre del descuento, sin fila de descuento', async (_n, valor) => {
    const { tx, create } = cuenta(catalogo({ value: new Prisma.Decimal(valor) }))
    const r: any = await aplicar(tx)
    expect(regalarCuenta).toHaveBeenCalledWith(tx, {
      venueId: 'v1',
      orderId: 'o1',
      reason: 'Cortesía de la casa',
      staffId: 'staff-1',
      captureBenefits: true,
    })
    expect(create).not.toHaveBeenCalled()
    expect(r.row).toMatchObject({ id: null, name: 'Cortesía de la casa' })
    expect(Number(r.row.amount)).toBe(500)
    expect(r.totals).toEqual(TOTALES)
    expect(r.cortesia).toMatchObject({ itemsComped: 2, compedAmount: 500, reason: 'Cortesía de la casa', orderNumber: 'ORD-9' })
  })

  it('🔴 gasta UN uso del catálogo ANTES de regalar (catálogo antes que la cuenta), también desde la cola', async () => {
    const { tx } = cuenta(catalogo())
    await aplicar(tx, { opciones: { enLaCola: true } })
    expect(apartar).toHaveBeenCalledTimes(1)
    expect(apartar).toHaveBeenCalledWith(tx, { venueId: 'v1', orderId: 'o1', discountId: 'desc-1', enLaCola: true, quien: 'staff-1' })
    expect(apartar.mock.invocationCallOrder[0]).toBeLessThan(regalarCuenta.mock.invocationCallOrder[0])
  })

  it.each([
    ['cortesía sin tope', catalogo()],
    ['cortesía con tope', catalogo({ maxDiscountAmount: new Prisma.Decimal(40) })],
    ['porcentaje', catalogo({ type: 'PERCENTAGE', value: new Prisma.Decimal(10) })],
  ])('🔴 Codex código-b r3 #1 (%s): toma la fila del catálogo ANTES de leerla ⇒ tipo, valor y tope de la misma versión', async (_n, d) => {
    const { tx } = cuenta(d)
    await aplicar(tx)
    expect(tomarDescuento).toHaveBeenCalledWith(tx, 'v1', 'desc-1')
    expect(tomarDescuento.mock.invocationCallOrder[0]).toBeLessThan((tx.discount.findFirst as jest.Mock).mock.invocationCallOrder[0])
  })

  it('🔴 Codex código-b r4 #1: la ruta lo dejó pasar SÓLO por el permiso de cortesía y bajo el candado ya es un 30 % ⇒ 403, nada cambia', async () => {
    const { tx, create } = cuenta(catalogo({ type: 'PERCENTAGE', value: new Prisma.Decimal(30) }))
    await expect(aplicar(tx, { opciones: { soloCortesia: true } })).rejects.toMatchObject({ statusCode: 403, code: 'PERMISSION_DENIED' })
    expect(create).not.toHaveBeenCalled()
    expect(apartar).not.toHaveBeenCalled()
  })

  it('Codex código-b r4 #1: pasó sólo por la cortesía y sigue siendo cortesía ⇒ se regala', async () => {
    const { tx } = cuenta(catalogo())
    await aplicar(tx, { opciones: { soloCortesia: true } })
    expect(regalarCuenta).toHaveBeenCalledTimes(1)
  })

  it('🔴 el descuento ya no existe al tomar el contador (lo borraron en ese instante) ⇒ 404 y no se regala nada', async () => {
    apartar.mockResolvedValue(false)
    const { tx } = cuenta(catalogo())
    await expect(aplicar(tx)).rejects.toMatchObject({ statusCode: 404 })
    expect(regalarCuenta).not.toHaveBeenCalled()
  })

  it('el rechazo de «Cortesía en la cuenta» (cuenta sin platillos por regalar) sale tal cual: la transacción revierte el uso', async () => {
    const { BadRequestError } = jest.requireActual('@/errors/AppError')
    regalarCuenta.mockRejectedValue(new BadRequestError('La cuenta no tiene artículos por dar de cortesía'))
    const { tx } = cuenta(catalogo())
    await expect(aplicar(tx)).rejects.toMatchObject({ statusCode: 400, message: 'La cuenta no tiene artículos por dar de cortesía' })
  })

  it('🔴 sin permiso de cortesía ⇒ 403, ni uso ni regalo', async () => {
    const { tx } = cuenta(catalogo())
    await expect(aplicar(tx, { puedeRegalar: false })).rejects.toMatchObject({
      statusCode: 403,
      message: 'No tienes permiso para dar cortesías',
    })
    expect(apartar).not.toHaveBeenCalled()
    expect(regalarCuenta).not.toHaveBeenCalled()
  })

  it.each(['PAID', 'PARTIAL'])('🔴 cuenta %s (con abono) ⇒ 400, ni uso ni regalo', async paymentStatus => {
    const { tx } = cuenta(catalogo(), { paymentStatus })
    await expect(aplicar(tx)).rejects.toMatchObject({ statusCode: 400 })
    expect(apartar).not.toHaveBeenCalled()
    expect(regalarCuenta).not.toHaveBeenCalled()
  })

  it('🔴 D6 (#847): el gerente del PIN queda como quien autorizó', async () => {
    const { tx } = cuenta(catalogo())
    const r: any = await aplicar(tx, { opciones: { autorizadoPor: 'sv-gerente' } })
    expect(r.row.authorizedById).toBe('sv-gerente')
  })

  it('«Requiere aprobación» en una cortesía no pide otra acreditación: la cubre el permiso de cortesía (D4)', async () => {
    const { tx } = cuenta(catalogo({ requiresApproval: true }))
    const r: any = await aplicar(tx)
    expect(regalarCuenta).toHaveBeenCalledTimes(1)
    expect(r.row.authorizedById).toBeNull()
  })

  it('🔴 el envoltorio deja ORDER_COMPED (con el descuento, quién autorizó y lo regalado) y contesta sin id de fila', async () => {
    cuenta(catalogo())
    const r = await applyOrderDiscount(
      'v1',
      'o1',
      'desc-1',
      'staff-1',
      true,
      undefined,
      { reason: 'Queja' },
      { autorizadoPor: 'sv-gerente' },
    )
    expect(r).toEqual({ orderDiscountId: null, name: 'Cortesía de la casa', amount: 500, ...TOTALES })
    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith({
      action: 'ORDER_COMPED',
      entity: 'Order',
      entityId: 'o1',
      staffId: 'staff-1',
      venueId: 'v1',
      data: {
        reason: 'Cortesía de la casa',
        items: 2,
        amount: 500,
        orderNumber: 'ORD-9',
        discountId: 'desc-1',
        aprobadoPor: 'sv-gerente',
        motivo: 'Queja',
      },
    })
  })
})

describe('D13-B · cortesía del catálogo CON tope = descuento de lo que queda, hasta el tope', () => {
  it.each([
    ['tope $150 sobre $500', { tope: 150 }, 150],
    ['tope $800 sobre $500', { tope: 800 }, 500],
    ['tope $800 con $120 ya descontados', { tope: 800, previo: 120 }, 380],
    ['tope $150 con valor guardado 0', { tope: 150, valor: 0 }, 150],
  ])('🔴 %s ⇒ fila de cuenta por el monto correcto', async (_n, c: { tope: number; previo?: number; valor?: number }, esperado) => {
    const { tx, create } = cuenta(catalogo({ maxDiscountAmount: new Prisma.Decimal(c.tope), value: new Prisma.Decimal(c.valor ?? 100) }), {
      discountAmount: c.previo ?? 0,
    })
    await aplicar(tx)
    expect(regalarCuenta).not.toHaveBeenCalled()
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(esperado)
    expect(apartar).toHaveBeenCalledTimes(1)
  })

  it('🔴 sin nada por descontar ⇒ 400 y no gasta uso', async () => {
    const { tx, create } = cuenta(catalogo({ maxDiscountAmount: new Prisma.Decimal(150) }), { discountAmount: 500 })
    await expect(aplicar(tx)).rejects.toMatchObject({ statusCode: 400, message: 'La cuenta ya no tiene nada por descontar' })
    expect(apartar).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })
})

describe('regresión: % y fijo del catálogo no cambian', () => {
  it('un PORCENTAJE 10 % de $500 ⇒ $50, sin regalar', async () => {
    const { tx, create } = cuenta(catalogo({ type: 'PERCENTAGE', value: new Prisma.Decimal(10) }))
    await aplicar(tx)
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(50)
    expect(regalarCuenta).not.toHaveBeenCalled()
  })
  it('un FIJO de $100 ⇒ $100, sin regalar', async () => {
    const { tx, create } = cuenta(catalogo({ type: 'FIXED_AMOUNT', value: new Prisma.Decimal(100) }))
    await aplicar(tx)
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(100)
    expect(regalarCuenta).not.toHaveBeenCalled()
  })
})

describe('D15 · la cortesía encolada regala sólo los renglones que la caja veía', () => {
  it('🔴 desde la cola con baseDeLaCola: «Cortesía en la cuenta» recibe esa lista (soloRenglones)', async () => {
    const { tx } = cuenta(catalogo())
    await applyOrderDiscountInTransaction(
      tx,
      'v1',
      'o1',
      'desc-1',
      'staff-1',
      true,
      undefined,
      {},
      {
        enLaCola: true,
        baseDeLaCola: ['r-tacos', 'sync:intent-7:0'],
      },
    )
    expect(regalarCuenta).toHaveBeenCalledWith(tx, {
      venueId: 'v1',
      orderId: 'o1',
      reason: 'Cortesía de la casa',
      staffId: 'staff-1',
      captureBenefits: true,
      soloRenglones: ['r-tacos', 'sync:intent-7:0'],
    })
  })

  it('regresión: un descuento de cuenta que no es cortesía sin tope ignora la lista (se calcula como siempre)', async () => {
    const { tx, create } = cuenta(catalogo({ type: 'PERCENTAGE', value: new Prisma.Decimal(10) }))
    await applyOrderDiscountInTransaction(
      tx,
      'v1',
      'o1',
      'desc-1',
      'staff-1',
      true,
      undefined,
      {},
      {
        enLaCola: true,
        baseDeLaCola: ['r-tacos'],
      },
    )
    expect(regalarCuenta).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledTimes(1)
    expect(create.mock.calls[0][0].data.appliedToItemIds).toBeUndefined()
  })
})

describe('D15 (Codex r1 #4) · la cortesía CON tope que llega de la cola no descuenta más que lo que veía la caja', () => {
  const desdeLaCola = (tx: any, base: string[]) =>
    applyOrderDiscountInTransaction(tx, 'v1', 'o1', 'desc-1', 'staff-1', true, undefined, {}, { enLaCola: true, baseDeLaCola: base })

  it('🔴 el dueño le puso tope $150 mientras la caja no tenía red; la caja veía $120 y otra caja agregó más ⇒ descuenta $120', async () => {
    const { tx, create } = cuenta(catalogo({ maxDiscountAmount: new Prisma.Decimal(150) }))
    tx.orderItem = {
      findMany: jest.fn().mockResolvedValue([
        { id: 'r-cafe', total: new Prisma.Decimal(70) },
        { id: 'r-pan', total: new Prisma.Decimal(50) },
      ]),
    }
    await desdeLaCola(tx, ['r-cafe', 'sync:i-7:0'])
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(120)
    // Codex r2 #1: se reparte SÓLO sobre lo que veía la caja (si anulan lo visto, no pasa a la ronda nueva).
    expect(create.mock.calls[0][0].data.reparto).toMatchObject({ base: ['r-cafe', 'r-pan'] })
    expect(tx.orderItem.findMany.mock.calls[0][0].where).toEqual({
      orderId: 'o1',
      isCortesia: false,
      OR: [{ id: { in: ['r-cafe', 'sync:i-7:0'] } }, { externalId: { in: ['r-cafe', 'sync:i-7:0'] } }],
    })
  })

  it('🔴 lo que veía la caja ya no está ⇒ 400 «nada por descontar» y no gasta uso', async () => {
    const { tx, create } = cuenta(catalogo({ maxDiscountAmount: new Prisma.Decimal(150) }))
    tx.orderItem = { findMany: jest.fn().mockResolvedValue([]) }
    await expect(desdeLaCola(tx, ['r-borrado'])).rejects.toMatchObject({
      statusCode: 400,
      message: 'La cuenta ya no tiene nada por descontar',
    })
    expect(apartar).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
  })

  it('regresión: sin la lista (en línea o app vieja) el tope se calcula como D13-B y no lee renglones', async () => {
    const { tx, create } = cuenta(catalogo({ maxDiscountAmount: new Prisma.Decimal(150) }))
    tx.orderItem = { findMany: jest.fn() }
    await aplicar(tx, { opciones: { enLaCola: true } })
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(150)
    expect(tx.orderItem.findMany).not.toHaveBeenCalled()
    expect(create.mock.calls[0][0].data.reparto.base).toBeUndefined()
  })
})
