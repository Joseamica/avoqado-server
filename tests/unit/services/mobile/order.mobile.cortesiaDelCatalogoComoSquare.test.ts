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
import { DESCUENTO_YA_APLICADO } from '@/services/shared/llaveDelDescuentoDeMesa'
import { bloquearCuentaParaEditar } from '@/services/shared/cuentaCancelada'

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
const bloquearCuenta = bloquearCuentaParaEditar as jest.Mock
const cancelada = () =>
  Object.assign(new Error('Esta cuenta está cancelada, abre una nueva'), { statusCode: 400, code: 'ORDER_CANCELLED_NO_EDIT' })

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

const llaveDeConstancia = (where: any) => {
  const k = where.organizationId_actorStaffId_endpoint_idempotencyKey
  return [k.organizationId, k.actorStaffId, k.endpoint, k.idempotencyKey].join('|')
}

const RECORTE = { recortadoPesos: 0, impuestoDevuelto: new Prisma.Decimal(0), retiradas: [], benefits: [] }

function cuenta(
  descuento: Record<string, unknown>,
  orden: { subtotal?: number; discountAmount?: number; paymentStatus?: string; abono?: number } = {},
) {
  const constancias = new Map<string, any>()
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
    orderDiscount: {
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]), // D23: las rebajas de la cuenta que lee `exigirAlgoPendienteEnTx`
      create,
    },
    // D6 · B v2: el gerente que firma se lee ACTIVO (`membresiasVivasEnTx`): FOR SHARE y luego las membresías vivas.
    staffVenue: {
      findFirst: jest.fn().mockResolvedValue({ id: 'sv-1' }),
      findMany: jest.fn(async ({ where }: any) => (where.id.in as string[]).filter(id => id !== 'sv-quitado').map(id => ({ id }))),
    },
    $executeRaw: jest.fn().mockResolvedValue(1),
    // D5 (develop): «¿ese descuento ya rebaja la cuenta?» es una sola lectura (`descuentoYaRebaja`).
    $queryRaw: jest.fn().mockResolvedValue([{ rebaja: false }]),
    // D1 (develop, «como Square»): el abono se mide por los cobros registrados, no por `paymentStatus`; y el cerco de la terminal.
    payment: {
      groupBy: jest.fn().mockResolvedValue(orden.abono ? [{ type: 'REGULAR', _sum: { amount: orden.abono, tipAmount: 0 } }] : []),
    },
    terminalPaymentRequest: { findFirst: jest.fn().mockResolvedValue(null) },
    // D13-B (Codex de publicación r8 #1): la constancia de la cortesía sin tope, con su llave única de verdad (un `create` repetido
    // truena con P2002, como Postgres).
    venue: { findUnique: jest.fn().mockResolvedValue({ organizationId: 'org-1' }) },
    idempotencyRequest: {
      findUnique: jest.fn(async ({ where }: any) => constancias.get(llaveDeConstancia(where)) ?? null),
      upsert: jest.fn(async ({ where, create: nueva, update }: any) => {
        const k = llaveDeConstancia(where)
        constancias.set(k, constancias.has(k) ? { ...constancias.get(k), ...update } : nueva)
        return constancias.get(k)
      }),
      create: jest.fn(async ({ data }: any) => {
        const k = llaveDeConstancia({ organizationId_actorStaffId_endpoint_idempotencyKey: data })
        if (constancias.has(k)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
        constancias.set(k, data)
        return data
      }),
    },
  }
  return { tx: txActual, create, constancias }
}

const aplicar = (
  tx: any,
  o: {
    puedeRegalar?: boolean
    aprobacion?: { porPin?: string }
    opciones?: { enLaCola?: boolean; autorizadoPor?: string; sinAplicarDescuentos?: 'aprobacion' | 'cortesia' }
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
    await expect(aplicar(tx, { opciones: { sinAplicarDescuentos: 'cortesia' } })).rejects.toMatchObject({
      statusCode: 403,
      code: 'PERMISSION_DENIED',
    })
    expect(create).not.toHaveBeenCalled()
    expect(apartar).not.toHaveBeenCalled()
  })

  it('Codex código-b r4 #1: pasó sólo por la cortesía y sigue siendo cortesía ⇒ se regala', async () => {
    const { tx } = cuenta(catalogo())
    await aplicar(tx, { opciones: { sinAplicarDescuentos: 'cortesia' } })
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
    regalarCuenta.mockRejectedValue(new BadRequestError('La cuenta no tiene productos por dar de cortesía'))
    const { tx } = cuenta(catalogo())
    await expect(aplicar(tx)).rejects.toMatchObject({ statusCode: 400, message: 'La cuenta no tiene productos por dar de cortesía' })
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

  it.each([
    ['PAID', { paymentStatus: 'PAID' }],
    ['con un abono registrado', { paymentStatus: 'PARTIAL', abono: 20 }],
  ])('🔴 cuenta %s ⇒ 400, ni uso ni regalo', async (_n, orden) => {
    const { tx } = cuenta(catalogo(), orden)
    await expect(aplicar(tx)).rejects.toMatchObject({ statusCode: 400 })
    expect(apartar).not.toHaveBeenCalled()
    expect(regalarCuenta).not.toHaveBeenCalled()
  })

  it('🔴 D6 (#847): el gerente del PIN queda como quien autorizó', async () => {
    const { tx } = cuenta(catalogo())
    const r: any = await aplicar(tx, { opciones: { autorizadoPor: 'sv-gerente' } })
    expect(r.row.authorizedById).toBe('sv-gerente')
  })

  it('🔴 D6 · B v2: un gerente ya quitado no autoriza la cortesía sin tope (no regala ni gasta el uso); de la cola entra sin su firma', async () => {
    const { tx } = cuenta(catalogo())
    await expect(aplicar(tx, { opciones: { autorizadoPor: 'sv-quitado' } })).rejects.toMatchObject({ statusCode: 403 })
    expect(apartar).not.toHaveBeenCalled()
    expect(regalarCuenta).not.toHaveBeenCalled()

    const r: any = await aplicar(cuenta(catalogo()).tx, { opciones: { autorizadoPor: 'sv-quitado', enLaCola: true } })
    expect(regalarCuenta).toHaveBeenCalledTimes(1)
    expect(r.row.authorizedById).toBeNull()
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

describe('🔴 Codex r8 #1 (deshace r7 #1): una fila positiva del mismo descuento es «ya está» en la cola', () => {
  // La TPV guarda una cortesía sin tope por producto (o sin un combo de promoción) como fila PARCIAL: su reenvío por la cola es el
  // mismo toque y no debe ir a revisión. Límite aceptado: una fila de otro toque también lo da por hecho (se cierra con un recibo).
  const filaVieja = (tx: any, amount: number) => {
    tx.orderDiscount.findFirst.mockResolvedValue({ id: 'od-viejo', amount: new Prisma.Decimal(amount), reparto: null })
    tx.orderDiscount.count.mockImplementation(async ({ where }: any) => (where.reparto ? 0 : 1))
    tx.$queryRaw.mockResolvedValue([{ rebaja: amount > 0 }])
  }

  it('🔴 sin tope, con su fila parcial de $100 y la cuenta debiendo $400 ⇒ DESCUENTO_YA_APLICADO, ni regala ni gasta otro uso', async () => {
    const { tx } = cuenta(catalogo(), { subtotal: 500, discountAmount: 100 })
    filaVieja(tx, 100)
    const e: any = await aplicar(tx, { opciones: { enLaCola: true } }).catch(x => x)
    expect(e).toMatchObject({ statusCode: 400, message: 'Ese descuento ya está aplicado a la cuenta' })
    expect(e.code).toBe(DESCUENTO_YA_APLICADO)
    expect(regalarCuenta).not.toHaveBeenCalled()
    expect(apartar).not.toHaveBeenCalled()
  })

  it('sin tope, con su fila y la cuenta ya en $0 (lo pedido ya es cierto) ⇒ DESCUENTO_YA_APLICADO (la cola lo da por hecho)', async () => {
    const { tx } = cuenta(catalogo(), { subtotal: 500, discountAmount: 500 })
    filaVieja(tx, 500)
    await expect(aplicar(tx, { opciones: { enLaCola: true } })).rejects.toMatchObject({ code: DESCUENTO_YA_APLICADO })
  })

  it('regresión: CON tope, su fila de $150 ⇒ DESCUENTO_YA_APLICADO aunque la cuenta deba (es el reenvío del mismo toque)', async () => {
    const { tx } = cuenta(catalogo({ maxDiscountAmount: new Prisma.Decimal(150) }), { subtotal: 500, discountAmount: 150 })
    filaVieja(tx, 150)
    await expect(aplicar(tx, { opciones: { enLaCola: true } })).rejects.toMatchObject({ code: DESCUENTO_YA_APLICADO })
  })
})

describe('🔴 D13-B · Codex de publicación r8 #1: el reenvío de la cola de una cortesía sin tope ya dada es «ya está»', () => {
  const ENDPOINT = 'POST /mobile/discounts/desc-1/cortesia-de-mesa'
  const cola = { opciones: { enLaCola: true } }

  it('🔴 regalar deja la constancia (descuento + cuenta, un año) en la misma transacción, después de regalar', async () => {
    const { tx, constancias } = cuenta(catalogo())
    await aplicar(tx)
    expect([...constancias.keys()]).toEqual([`v1|pos-mesas|${ENDPOINT}|o1`])
    const vigencia = constancias.get(`v1|pos-mesas|${ENDPOINT}|o1`).expiresAt.getTime() - Date.now()
    expect(vigencia).toBeGreaterThan(364 * 24 * 60 * 60 * 1000)
    expect(regalarCuenta.mock.invocationCallOrder[0]).toBeLessThan(tx.idempotencyRequest.upsert.mock.invocationCallOrder[0])
  })

  it('🔴 el POST entró, se perdió la respuesta y la cola lo reenvía ⇒ DESCUENTO_YA_APLICADO (ACKED), ni uso ni regalo', async () => {
    const { tx } = cuenta(catalogo())
    await aplicar(tx)
    jest.clearAllMocks()
    await expect(aplicar(tx, cola)).rejects.toMatchObject({ statusCode: 400, code: DESCUENTO_YA_APLICADO })
    expect(apartar).not.toHaveBeenCalled()
    expect(regalarCuenta).not.toHaveBeenCalled()
  })

  it('🔴 con una ronda de otra caja entre los dos: el reenvío NO la regala y el uso sube una sola vez', async () => {
    const { tx } = cuenta(catalogo())
    await aplicar(tx)
    // otra caja agrega la ronda: si el reenvío llegara a regalar, la regalaría
    regalarCuenta.mockResolvedValue({
      order: { orderNumber: 'ORD-9' },
      items: [{ id: 'c', total: 70 }],
      compedAmount: 70,
      totals: TOTALES,
      recorte: RECORTE,
    })
    await expect(aplicar(tx, cola)).rejects.toMatchObject({ code: DESCUENTO_YA_APLICADO })
    expect(apartar).toHaveBeenCalledTimes(1)
    expect(regalarCuenta).toHaveBeenCalledTimes(1)
  })

  it('🔴 la segunda cortesía EN LÍNEA sigue regalando lo nuevo (como dejó #857), sin P2002: sólo renueva la constancia', async () => {
    const { tx, constancias } = cuenta(catalogo())
    await aplicar(tx)
    await expect(aplicar(tx)).resolves.toMatchObject({ cortesia: { compedAmount: 500 } })
    expect(regalarCuenta).toHaveBeenCalledTimes(2)
    expect(apartar).toHaveBeenCalledTimes(2)
    expect(constancias.size).toBe(1)
  })

  it.each([
    ['pagada', { paymentStatus: 'PAID' }],
    ['con un abono', { paymentStatus: 'PARTIAL', abono: 20 }],
  ])('🔴 cuenta %s: el reenvío con constancia sale «ya está» (ACKED), no «ya pagada» ni «primero devuelve el pago»', async (_n, orden) => {
    const { tx, constancias } = cuenta(catalogo(), orden)
    constancias.set(`v1|pos-mesas|${ENDPOINT}|o1`, { expiresAt: new Date(Date.now() + 60_000) })
    await expect(aplicar(tx, cola)).rejects.toMatchObject({ statusCode: 400, code: DESCUENTO_YA_APLICADO })
    expect(apartar).not.toHaveBeenCalled()
  })

  it('🔴 Codex r12 #1: el DUEÑO borró el descuento; aun con constancia sale «Descuento no encontrado» (visible): el toque pudo ser otro', async () => {
    const { tx, constancias } = cuenta(catalogo())
    constancias.set(`v1|pos-mesas|${ENDPOINT}|o1`, { expiresAt: new Date(Date.now() + 60_000) })
    tx.discount.findFirst.mockResolvedValue(null)
    await expect(aplicar(tx, cola)).rejects.toThrow('Descuento no encontrado')
    expect(apartar).not.toHaveBeenCalled()
  })

  it('🔴 Codex r10 #1 / r11 #2: la cuenta se canceló después; el reenvío con constancia sale «ya está», no «cuenta cancelada»', async () => {
    const { tx, constancias } = cuenta(catalogo())
    constancias.set(`v1|pos-mesas|${ENDPOINT}|o1`, { expiresAt: new Date(Date.now() + 60_000) })
    bloquearCuenta.mockRejectedValue(cancelada())
    try {
      await expect(aplicar(tx, cola)).rejects.toMatchObject({ code: DESCUENTO_YA_APLICADO })
      expect(apartar).not.toHaveBeenCalled()
    } finally {
      bloquearCuenta.mockResolvedValue(true)
    }
  })

  it('en LÍNEA, cuenta cancelada con constancia: el rechazo de siempre (sólo la cola contesta «ya está»)', async () => {
    const { tx, constancias } = cuenta(catalogo())
    constancias.set(`v1|pos-mesas|${ENDPOINT}|o1`, { expiresAt: new Date(Date.now() + 60_000) })
    bloquearCuenta.mockRejectedValue(cancelada())
    try {
      await expect(aplicar(tx, {})).rejects.toThrow('Esta cuenta está cancelada, abre una nueva')
    } finally {
      bloquearCuenta.mockResolvedValue(true)
    }
  })

  it('cuenta cancelada SIN constancia: el rechazo de siempre', async () => {
    const { tx } = cuenta(catalogo())
    bloquearCuenta.mockRejectedValue(cancelada())
    try {
      await expect(aplicar(tx, cola)).rejects.toThrow('Esta cuenta está cancelada, abre una nueva')
    } finally {
      bloquearCuenta.mockResolvedValue(true)
    }
  })

  it('🔴 Codex r10 #2: el DUEÑO cambió esa entrada a 10 %; un toque nuevo del 10 % se aplica, la constancia vieja no lo da por hecho', async () => {
    const { tx, constancias, create } = cuenta(catalogo({ type: 'PERCENTAGE', value: new Prisma.Decimal(10) }))
    constancias.set(`v1|pos-mesas|${ENDPOINT}|o1`, { expiresAt: new Date(Date.now() + 60_000) })
    await aplicar(tx, cola)
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(50)
    expect(regalarCuenta).not.toHaveBeenCalled()
  })

  it('🔴 Codex r10 #2: cambiada a cortesía CON tope, tampoco: descuenta hasta su tope', async () => {
    const { tx, constancias, create } = cuenta(catalogo({ maxDiscountAmount: new Prisma.Decimal(40) }))
    constancias.set(`v1|pos-mesas|${ENDPOINT}|o1`, { expiresAt: new Date(Date.now() + 60_000) })
    await aplicar(tx, cola)
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(40)
  })

  it('sin constancia, la cola sigue igual: regala (primer toque sin red)', async () => {
    const { tx } = cuenta(catalogo())
    await aplicar(tx, cola)
    expect(regalarCuenta).toHaveBeenCalledTimes(1)
  })

  it('la constancia de OTRO descuento (o de otra cuenta) no cuenta', async () => {
    const { tx, constancias } = cuenta(catalogo())
    constancias.set('v1|pos-mesas|POST /mobile/discounts/otro/cortesia-de-mesa|o1', { expiresAt: new Date(Date.now() + 60_000) })
    constancias.set(`v1|pos-mesas|${ENDPOINT}|otra-cuenta`, { expiresAt: new Date(Date.now() + 60_000) })
    await aplicar(tx, cola)
    expect(regalarCuenta).toHaveBeenCalledTimes(1)
  })

  it('una constancia vencida no cuenta', async () => {
    const { tx, constancias } = cuenta(catalogo())
    constancias.set(`v1|pos-mesas|${ENDPOINT}|o1`, { expiresAt: new Date(Date.now() - 1) })
    await aplicar(tx, cola)
    expect(regalarCuenta).toHaveBeenCalledTimes(1)
  })
})

describe('regresión: % y fijo del catálogo no cambian', () => {
  it('un PORCENTAJE 10 % de $500 ⇒ $50, sin regalar', async () => {
    const { tx, create } = cuenta(catalogo({ type: 'PERCENTAGE', value: new Prisma.Decimal(10) }))
    await aplicar(tx)
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(50)
    expect(regalarCuenta).not.toHaveBeenCalled()
  })
  it('🔴 founder 6-dic (deshace Codex r5 #1): el PIN de D4 firma sólo si bajo el candado el descuento pide aprobación', async () => {
    const pct = (requiresApproval: boolean) => catalogo({ type: 'PERCENTAGE', value: new Prisma.Decimal(10), requiresApproval })

    // Pide aprobación: firma el gerente del PIN; uno quitado no autoriza (403, sin gastar el uso ni crear la fila).
    const vivo = cuenta(pct(true))
    await aplicar(vivo.tx, { aprobacion: { porPin: 'sv-gerente' } })
    expect(vivo.create.mock.calls[0][0].data.authorizedById).toBe('sv-gerente')
    apartar.mockClear()
    const quitado = cuenta(pct(true))
    await expect(aplicar(quitado.tx, { aprobacion: { porPin: 'sv-quitado' } })).rejects.toMatchObject({ statusCode: 403 })
    expect(apartar).not.toHaveBeenCalled()
    expect(quitado.create).not.toHaveBeenCalled()

    // Ya no pide aprobación (el DUEÑO la quitó en ese instante): el PIN no firma ni frena; se aplica sin firma (D21 ata el PIN a la venta).
    for (const porPin of ['sv-gerente', 'sv-quitado']) {
      const sinAprobacion = cuenta(pct(false))
      await aplicar(sinAprobacion.tx, { aprobacion: { porPin } })
      expect(sinAprobacion.create.mock.calls[0][0].data.authorizedById ?? null).toBeNull()
    }
  })

  it('🔴 Codex r6 #1: la cortesía sin tope no queda firmada por el PIN de OTRO descuento', async () => {
    const { tx } = cuenta(catalogo())
    const r: any = await aplicar(tx, { aprobacion: { porPin: 'sv-gerente' } })
    expect(regalarCuenta).toHaveBeenCalledTimes(1)
    expect(r.row.authorizedById).toBeNull()
  })

  it('🔴 Codex r5 #2: los gerentes que firman se toman ANTES que la fila del descuento (el orden de D6 y de la baja definitiva)', async () => {
    const { tx } = cuenta(catalogo())
    await aplicar(tx, { aprobacion: { porPin: 'sv-gerente' } })
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1)
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(tomarDescuento.mock.invocationCallOrder[0])
  })

  it('un FIJO de $100 ⇒ $100, sin regalar', async () => {
    const { tx, create } = cuenta(catalogo({ type: 'FIXED_AMOUNT', value: new Prisma.Decimal(100) }))
    await aplicar(tx)
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(100)
    expect(regalarCuenta).not.toHaveBeenCalled()
  })
})

// D23: la decisión de la cola mira de quién es cada renglón y cuánto se debe; éste se debe en ESTA cuenta.
const seDebe = (id: string, total: number) => ({
  id,
  orderId: 'o1',
  total: new Prisma.Decimal(total),
  discountAmount: new Prisma.Decimal(0),
  orderPromotionId: null,
  isCortesia: false,
})

describe('D15 · la cortesía encolada regala sólo los renglones que la caja veía', () => {
  it('🔴 desde la cola con baseDeLaCola: «Cortesía en la cuenta» recibe esa lista (soloRenglones)', async () => {
    const { tx } = cuenta(catalogo())
    tx.orderItem = { findMany: jest.fn().mockResolvedValue([seDebe('r-tacos', 120)]) }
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
      findMany: jest.fn().mockResolvedValue([seDebe('r-cafe', 70), seDebe('r-pan', 50)]),
    }
    await desdeLaCola(tx, ['r-cafe', 'sync:i-7:0'])
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(120)
    // Codex r2 #1: se reparte SÓLO sobre lo que veía la caja (si anulan lo visto, no pasa a la ronda nueva).
    expect(create.mock.calls[0][0].data.reparto).toMatchObject({ base: ['r-cafe', 'r-pan'], guardaLoQueCabe: true, tope: 120 })
    expect(tx.orderItem.findMany.mock.calls.at(-1)[0].where).toEqual({
      orderId: 'o1',
      isCortesia: false,
      creditPackId: null,
      OR: [{ id: { in: ['r-cafe', 'sync:i-7:0'] } }, { externalId: { in: ['r-cafe', 'sync:i-7:0'] } }],
    })
  })

  it('🔴 Codex r3 #1: con otros descuentos ya puestos guarda lo que DIO ($60), no lo que veía ($120): nunca crece más que hoy', async () => {
    const { tx, create } = cuenta(catalogo({ maxDiscountAmount: new Prisma.Decimal(150) }), { discountAmount: 440 })
    tx.orderItem = { findMany: jest.fn().mockResolvedValue([seDebe('r-cafe', 120)]) }
    await desdeLaCola(tx, ['r-cafe'])
    expect(Number(create.mock.calls[0][0].data.amount)).toBe(60)
    expect(create.mock.calls[0][0].data.reparto).toMatchObject({ base: ['r-cafe'], tope: 60 })
  })

  it.each([
    ['con tope', new Prisma.Decimal(150)],
    ['sin tope', null],
  ])('🔴 %s: lo que veía la caja ya no está ⇒ se dice y no gasta uso', async (_n, maxDiscountAmount) => {
    const { tx, create } = cuenta(catalogo({ maxDiscountAmount }))
    tx.orderItem = { findMany: jest.fn().mockResolvedValue([]) }
    await expect(desdeLaCola(tx, ['r-borrado'])).rejects.toMatchObject({
      statusCode: 400,
      message: 'Los productos de la cortesía ya no están en la cuenta',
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
