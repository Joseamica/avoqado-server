/**
 * D4 (hz:f34960c5:D4): un % o fijo de catálogo con «Requiere aprobación» sólo entra con la acreditación que la ruta deja en el
 * request (`tpv-orders:discount` propio o el PIN de un gerente). El servicio la vuelve a exigir bajo su candado (falla cerrado) y
 * guarda quién lo aplicó y quién lo aprobó. Lo que no pide aprobación sigue exactamente igual.
 *
 * Doble EN MEMORIA con estado (como `orderLevelDiscountSurvivesRecalc.test.ts`): la creación y el descuento reales escriben y
 * leen las mismas filas.
 */
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/mobile/avisoDeVentaSinRed', () => ({
  ...jest.requireActual('@/services/mobile/avisoDeVentaSinRed'),
  avisarVentaSinRed: jest.fn().mockResolvedValue(undefined),
}))

import { Prisma } from '@prisma/client'
import { DescuentoDeCuentaSinPermisoError, ForbiddenError, GerenteQueAutorizoNoActivoError } from '@/errors/AppError'
import { avisarVentaSinRed } from '@/services/mobile/avisoDeVentaSinRed'
import { leerVentaDeMostrador } from '@/controllers/mobile/order.mobile.controller'
import { applyOrderDiscount, buildOrderItemsData, createOrderWithItems } from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

type Fila = Record<string, any>

const VENUE = 'venue-1'
const APROBACION = 'desc-gerente' // 10 %, «Requiere aprobación»
const LIBRE = 'desc-libre' // 10 %, sin aprobación
const RENGLON_APROBACION = 'desc-renglon-gerente'
const POR_PRODUCTO = 'desc-por-producto'

const aNumero = (v: any) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : v)

function coincide(fila: Fila, where: Fila = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v !== null && typeof v === 'object' && !(v instanceof Date))
      throw new Error(`doble en memoria: operador no soportado en where.${k}`)
    return fila[k] === v
  })
}

const catalogo: Record<string, Fila> = {
  [APROBACION]: {
    id: APROBACION,
    venueId: VENUE,
    name: '10% gerencial',
    type: 'PERCENTAGE',
    value: 10,
    scope: 'ORDER',
    active: true,
    requiresApproval: true,
  },
  [LIBRE]: {
    id: LIBRE,
    venueId: VENUE,
    name: '10% frecuente',
    type: 'PERCENTAGE',
    value: 10,
    scope: 'ORDER',
    active: true,
    requiresApproval: false,
  },
  // hz:6d7988af:D3: uno por producto, de los que la TPV aplica en línea por su ruta y, si pierde la respuesta, reenvía por la cola.
  [POR_PRODUCTO]: {
    id: POR_PRODUCTO,
    venueId: VENUE,
    name: '10% en café',
    type: 'PERCENTAGE',
    value: 10,
    scope: 'ITEM',
    active: true,
    requiresApproval: false,
  },
}

function baseEnMemoria() {
  const ordenes = new Map<string, Fila>()
  const renglones: Fila[] = []
  const descuentos: Fila[] = []
  let seq = 0
  const nuevoId = (p: string) => `${p}-${++seq}`
  const plano = (o: Fila) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, aNumero(v)]))
  const conRenglones = (o: Fila) => ({
    ...o,
    items: renglones.filter(r => r.orderId === o.id).map(r => ({ ...r, product: null, modifiers: [] })),
    promotions: [],
  })
  const buscarOrden = async ({ where }: any) => {
    if (where.venueId_externalId) return null
    const o = ordenes.get(where.id)
    return o && (!where.venueId || o.venueId === where.venueId) ? conRenglones(o) : null
  }
  prismaMock.order.findUnique.mockImplementation(buscarOrden)
  prismaMock.order.findFirst.mockImplementation(buscarOrden)
  prismaMock.order.create.mockImplementation(async ({ data }: any) => {
    const { items, ...cabecera } = data
    delete cabecera.orderCustomers
    const o = { id: nuevoId('orden'), paidAmount: 0, serviceChargeAmount: 0, ...plano(cabecera) }
    ordenes.set(o.id, o)
    for (const r of items?.create ?? []) renglones.push({ id: nuevoId('renglon'), orderId: o.id, orderPromotionId: null, ...plano(r) })
    return conRenglones(o)
  })
  prismaMock.order.update.mockImplementation(async ({ where, data }: any) => {
    const o = ordenes.get(where.id)!
    for (const [k, v] of Object.entries(data as Fila))
      o[k] = k === 'version' && typeof v === 'object' ? (o.version ?? 0) + v.increment : aNumero(v)
    return conRenglones(o)
  })
  prismaMock.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...valores: any[]) => {
    // D19: el candado del descuento y la pasada de filas `Discount` de `usoDelDescuento` (leídas como las da `discount.findFirst`).
    const sqlD19 = Array.isArray(strings) ? strings.join('?') : (strings as any).sql
    if (sqlD19.includes('pg_advisory_xact_lock')) return [{}]
    if (sqlD19.includes('FROM "Discount"')) {
      const [venueIdD19, idsD19] = valores
      const filasD19 = await Promise.all(
        (idsD19 as string[]).map((id: string) => prismaMock.discount.findFirst({ where: { id, venueId: venueIdD19 } } as any)),
      )
      return filasD19
        .filter(Boolean)
        .map((d: any) => ({ id: d.id, name: d.name, currentUses: d.currentUses ?? 0, maxTotalUses: d.maxTotalUses ?? null }))
    }
    // hz:6d7988af:D3 y D5: «¿ese descuento ya rebaja la cuenta?», como el EXISTS de `descuentoYaRebaja` (sin contar la marca V7).
    if (sqlD19.includes('FROM "OrderDiscount"') && sqlD19.includes('deValeV7')) {
      const [oid, did] = valores
      const rebaja = descuentos.some(d => d.orderId === oid && d.discountId === did && Number(d.amount) > 0 && d.reparto?.deValeV7 !== true)
      return [{ rebaja }]
    }
    if (!strings.join('?').includes('FOR UPDATE')) throw new Error('doble en memoria: $queryRaw no soportado')
    const [orderId, venueId] = valores
    const o = ordenes.get(orderId)
    return o && o.venueId === venueId ? [{ id: orderId }] : []
  })
  prismaMock.orderItem.findMany.mockImplementation(async ({ where }: any) => renglones.filter(r => coincide(r, where)))
  prismaMock.orderServiceCharge.findMany.mockResolvedValue([])
  prismaMock.orderDiscount.findMany.mockImplementation(async ({ where }: any) => descuentos.filter(d => coincide(d, where)))
  prismaMock.orderDiscount.findFirst.mockImplementation(async ({ where }: any) => descuentos.find(d => coincide(d, where)) ?? null)
  prismaMock.orderDiscount.create.mockImplementation(async ({ data }: any) => {
    const fila = { id: nuevoId('od'), appliedToItemIds: [], discountId: null, ...plano(data) }
    descuentos.push(fila)
    return fila
  })
  prismaMock.orderDiscount.update.mockImplementation(async ({ where, data }: any) => {
    const fila = descuentos.find(d => d.id === where.id)
    Object.assign(fila!, plano(data))
    return fila
  })
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE, name: 'Tienda de prueba', salesEnabled: true })
  // La membresía de cada persona en el negocio: la vendedora (`staff-1`) y la sesión que cobra (`sesion-1`).
  prismaMock.staffVenue.findFirst.mockImplementation(async ({ where }: any) =>
    where.venueId === VENUE ? { id: `sv-${where.staffId}`, staffId: where.staffId, venueId: VENUE, active: true, staff: {} } : null,
  )
  // D6 · B v2: las membresías de los gerentes que firman (todas activas, salvo que la prueba diga otra cosa).
  prismaMock.staffVenue.findMany.mockImplementation(async ({ where }: any) => (where.id.in as string[]).map(id => ({ id })))
  prismaMock.shift.findFirst.mockResolvedValue(null)
  // D19 (encargo 01765a): el descuento de cuenta de la mesa suma su uso (el tope lo prueba topeDeUsos.descuentoDeCuenta.test.ts).
  prismaMock.discount.findFirst.mockImplementation(async ({ where }: any) => {
    const d = catalogo[where.id]
    return d && d.venueId === where.venueId ? { ...d, value: new Prisma.Decimal(d.value) } : null
  })
  return { descuentos, ordenes: () => [...ordenes.values()] }
}

/** Una venta de $100 en un renglón «Otro importe». */
const venta = (extra: Fila = {}) =>
  ({ staffId: 'staff-1', items: [{ name: 'Otro importe', quantity: 1, unitPrice: 10000 }], ...extra }) as any

async function cuentaAbierta(db: ReturnType<typeof baseEnMemoria>) {
  const creada = await createOrderWithItems(VENUE, venta())
  return { id: creada.id, filas: () => db.descuentos.filter(d => d.orderId === creada.id) }
}

// D1 (Codex r4 #1): «¿tiene abono?» lee los cobros registrados de la cuenta; sin cobros salvo que la prueba diga otra cosa.
beforeEach(() => {
  prismaMock.upsellRule.groupBy.mockResolvedValue([]) // D27: ningún producto trae un descuento de una sugerencia
  prismaMock.payment.groupBy.mockResolvedValue([] as never)
  prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue(null)
})

describe('D4 · Mesas: aplicar un % o fijo que pide aprobación a la cuenta abierta', () => {
  it('sin acreditación: 403 PERMISSION_DENIED y la cuenta no cambia', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    const intento = applyOrderDiscount(VENUE, cuenta.id, APROBACION, 'sesion-1')
    await expect(intento).rejects.toBeInstanceOf(ForbiddenError)
    await expect(applyOrderDiscount(VENUE, cuenta.id, APROBACION, 'sesion-1')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(cuenta.filas()).toEqual([])
  })

  it('con el PIN de un gerente: entra y guarda quién lo aplicó y quién lo aprobó', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    const r = await applyOrderDiscount(VENUE, cuenta.id, APROBACION, 'sesion-1', false, { porPin: 'sv-gerente' })
    expect(r.amount).toBe(10)
    expect(cuenta.filas()).toEqual([
      expect.objectContaining({ discountId: APROBACION, appliedById: 'sv-sesion-1', authorizedById: 'sv-gerente' }),
    ])
  })

  it('con el permiso propio (sin PIN): la sesión queda como quien lo aprobó', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, APROBACION, 'sesion-1', false, {})
    expect(cuenta.filas()).toEqual([expect.objectContaining({ authorizedById: 'sv-sesion-1' })])
  })

  it('regresión: un % sin «Requiere aprobación» entra sin acreditación y sin aprobador', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    const r = await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1')
    expect(r.amount).toBe(10)
    const [fila] = cuenta.filas()
    expect(fila.authorizedById ?? null).toBeNull()
    expect(fila.appliedById).toBe('sv-sesion-1')
    // f998c8: sin motivo la fila queda como siempre («Sin motivo»).
    expect(fila.reason ?? null).toBeNull()
  })

  it('f998c8: el motivo que eligió la caja se copia a la fila del descuento de la mesa', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, { reason: 'Queja del cliente', reasonComment: 'tardó' })
    const [fila] = cuenta.filas()
    expect(fila).toMatchObject({ reason: 'Queja del cliente', reasonComment: 'tardó' })
  })
})

describe('na24531d · la fila marcada de un cobro de vales no cuenta como «ya aplicado» en la mesa (Codex r6 #1, r7 #2)', () => {
  const MARCADA = { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: true, renglones: {}, deValeV7: true }
  const contar = (db: ReturnType<typeof baseEnMemoria>) =>
    prismaMock.orderDiscount.count.mockImplementation(async ({ where }: any) => {
      const { reparto, amount, ...resto } = where
      return db.descuentos.filter(
        d =>
          coincide(d, resto) &&
          (!reparto || (reparto.path?.[0] === 'deValeV7' && d.reparto?.deValeV7 === reparto.equals)) &&
          (amount === undefined || Number(d.amount) > amount.gt),
      ).length
    })

  it('🔴 sólo la fila marcada del mismo descuento: el descuento se aplica como antes del arreglo', async () => {
    const db = baseEnMemoria()
    contar(db)
    const cuenta = await cuentaAbierta(db)
    db.descuentos.push({ id: 'od-vale', orderId: cuenta.id, discountId: LIBRE, amount: 0, reparto: MARCADA, appliedToItemIds: [] })

    const r = await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1')

    expect(r.amount).toBe(10)
    expect(cuenta.filas().filter(f => f.discountId === LIBRE)).toHaveLength(2)
  })

  it('🔴 Codex r7 #2: con la fila marcada Y una aplicación real del mismo descuento, el segundo intento se rechaza (como siempre)', async () => {
    const db = baseEnMemoria()
    contar(db)
    const cuenta = await cuentaAbierta(db)
    // 200 grupos marcados (sueltos con comentarios distintos y el alcance cambiado después) y DESPUÉS la aplicación real: una lectura
    // con tope que no la alcanzara la dejaría pasar dos veces. El doble respeta `take` como Postgres.
    for (let i = 0; i < 200; i++)
      db.descuentos.push({ id: `od-vale-${i}`, orderId: cuenta.id, discountId: LIBRE, amount: 0, reparto: MARCADA, appliedToItemIds: [] })
    db.descuentos.push({ id: 'od-real', orderId: cuenta.id, discountId: LIBRE, amount: 10, reparto: null, appliedToItemIds: [] })
    const findMany = prismaMock.orderDiscount.findMany.getMockImplementation()!
    prismaMock.orderDiscount.findMany.mockImplementation(async (args: any) => {
      const filas = await findMany(args)
      return args?.take ? filas.slice(0, args.take) : filas
    })

    // hz:6d7988af:D3: con su código, para que la cola lo conteste ACKED (el reenvío de lo que ya entró); en línea sigue el 400.
    await expect(applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1')).rejects.toMatchObject({
      message: 'Ese descuento ya está aplicado a la cuenta',
      code: 'DESCUENTO_YA_APLICADO',
      statusCode: 400,
    })
  })

  it('🔴 hz:6d7988af:D3 (Codex r1 #2): la fila del descuento quedó en $0 (nada que descontar): «ya aplicado» SIN código, como antes', async () => {
    const db = baseEnMemoria()
    contar(db)
    const cuenta = await cuentaAbierta(db)
    db.descuentos.push({ id: 'od-cero', orderId: cuenta.id, discountId: LIBRE, amount: 0, reparto: null, appliedToItemIds: [] })

    const error = await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1').catch(e => e)

    expect(error).toMatchObject({ message: 'Ese descuento ya está aplicado a la cuenta', statusCode: 400 })
    // Sin código la cola lo deja en revisión, como antes del arreglo: el toque no rebajó nada.
    expect(error.code).toBeUndefined()
    expect(cuenta.filas()).toHaveLength(1)
  })

  it('🔴 hz:6d7988af:D3 (Codex r1 #1): el reenvío por la COLA de un descuento por producto que la TPV ya aplicó: «ya aplicado» con código', async () => {
    const db = baseEnMemoria()
    contar(db)
    const cuenta = await cuentaAbierta(db)
    db.descuentos.push({ id: 'od-item', orderId: cuenta.id, discountId: POR_PRODUCTO, amount: 5, reparto: null, appliedToItemIds: [] })

    const cola = { enLaCola: true, horaDelToque: new Date() }
    await expect(applyOrderDiscount(VENUE, cuenta.id, POR_PRODUCTO, 'sesion-1', false, undefined, {}, cola)).rejects.toMatchObject({
      message: 'Ese descuento ya está aplicado a la cuenta',
      code: 'DESCUENTO_YA_APLICADO',
      statusCode: 400,
    })
    expect(cuenta.filas()).toHaveLength(1)
  })

  // D1 (Codex r4 #3): el cerco de la terminal va DESPUÉS de reconocer lo que ya está: el reenvío de lo que ya entró sale hecho aunque la
  // terminal esté cobrando esa cuenta; lo nuevo sí espera al cobro.
  it('🔴 D1: con la terminal cobrando, el reenvío por la COLA de un descuento que ya rebaja la cuenta sigue siendo «ya aplicado»', async () => {
    const db = baseEnMemoria()
    contar(db)
    const cuenta = await cuentaAbierta(db)
    db.descuentos.push({ id: 'od-item', orderId: cuenta.id, discountId: POR_PRODUCTO, amount: 5, reparto: null, appliedToItemIds: [] })
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'req-1' } as never)

    const cola = { enLaCola: true, horaDelToque: new Date() }
    await expect(applyOrderDiscount(VENUE, cuenta.id, POR_PRODUCTO, 'sesion-1', false, undefined, {}, cola)).rejects.toMatchObject({
      code: 'DESCUENTO_YA_APLICADO',
    })
    expect(cuenta.filas()).toHaveLength(1)
  })

  // D1 (Codex r6 #5): el dueño lo desactivó después de que entró. En la COLA, «ya está» va antes de validar el catálogo: sale hecho,
  // no «inactivo», aunque la cuenta siga en PENDING y la terminal esté cobrando.
  it('🔴 D1: terminal cobrando + descuento desactivado: el reenvío por la COLA de lo que ya rebaja sigue «ya aplicado»', async () => {
    const db = baseEnMemoria()
    contar(db)
    const cuenta = await cuentaAbierta(db)
    db.descuentos.push({ id: 'od-libre', orderId: cuenta.id, discountId: LIBRE, amount: 10, reparto: null, appliedToItemIds: [] })
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'req-1' } as never)
    const antes = catalogo[LIBRE]
    catalogo[LIBRE] = { ...antes, active: false }
    try {
      const cola = { enLaCola: true, horaDelToque: new Date() }
      await expect(applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, {}, cola)).rejects.toMatchObject({
        code: 'DESCUENTO_YA_APLICADO',
      })
      expect(cuenta.filas()).toHaveLength(1)
    } finally {
      catalogo[LIBRE] = antes
    }
  })

  // D1 (Codex r6 #4): con el abono devuelto completo, un descuento NUEVO por la cola entra SIN el límite de 200 ms de la búsqueda de D5
  // (ese límite sólo corre en los caminos que terminan en un rechazo).
  it('🔴 D1: abono devuelto: un descuento nuevo por la COLA entra y no corre con el límite de tiempo de la búsqueda de D5', async () => {
    const db = baseEnMemoria()
    contar(db)
    const cuenta = await cuentaAbierta(db)
    Object.assign(db.ordenes()[0], { paymentStatus: 'PARTIAL', paidAmount: 0 })
    prismaMock.payment.groupBy.mockResolvedValue([
      { type: 'REGULAR', _sum: { amount: 20, tipAmount: 0 } },
      { type: 'REFUND', _sum: { amount: -20, tipAmount: 0, reopenedAmount: 20, reopenedTipAmount: 0 } },
    ] as never)

    const cola = { enLaCola: true, horaDelToque: new Date() }
    await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, {}, cola)
    expect(cuenta.filas()).toHaveLength(1)
    const conLimite = prismaMock.$executeRaw.mock.calls.filter(([sql]: any[]) =>
      (Array.isArray(sql) ? sql.join('?') : String(sql)).includes('statement_timeout'),
    )
    expect(conLimite).toHaveLength(0)
  })

  it('🔴 D1: con la terminal cobrando, un descuento NUEVO no entra (409 con el cobro que lo impide)', async () => {
    const db = baseEnMemoria()
    contar(db)
    const cuenta = await cuentaAbierta(db)
    prismaMock.terminalPaymentRequest.findFirst.mockResolvedValue({ requestId: 'req-1' } as never)

    await expect(applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1')).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
    })
    expect(cuenta.filas()).toHaveLength(0)
  })

  it('regresión hz:6d7988af:D3 (Codex r2 #1): EN LÍNEA, un descuento por producto que ya está en la cuenta sigue con el rechazo del alcance', async () => {
    const db = baseEnMemoria()
    contar(db)
    const cuenta = await cuentaAbierta(db)
    db.descuentos.push({ id: 'od-item', orderId: cuenta.id, discountId: POR_PRODUCTO, amount: 5, reparto: null, appliedToItemIds: [] })

    const error = await applyOrderDiscount(VENUE, cuenta.id, POR_PRODUCTO, 'sesion-1').catch(e => e)

    expect(error).toMatchObject({ message: 'Solo descuentos de orden aplican a la cuenta completa', statusCode: 400 })
    expect(error.code).toBeUndefined()
    expect(cuenta.filas()).toHaveLength(1)
  })

  it.each([
    ['en línea', {}],
    ['por la cola', { enLaCola: true, horaDelToque: new Date() }],
  ])(
    'regresión hz:6d7988af:D3: un descuento por producto que NO está en la cuenta sigue con el rechazo del alcance (%s)',
    async (_c, op) => {
      const db = baseEnMemoria()
      contar(db)
      const cuenta = await cuentaAbierta(db)

      const error = await applyOrderDiscount(VENUE, cuenta.id, POR_PRODUCTO, 'sesion-1', false, undefined, {}, op).catch(e => e)

      expect(error).toMatchObject({ message: 'Solo descuentos de orden aplican a la cuenta completa', statusCode: 400 })
      expect(error.code).toBeUndefined()
      expect(cuenta.filas()).toHaveLength(0)
    },
  )
})

describe('D4 · Mostrador: la venta nueva con un descuento que pide aprobación', () => {
  it('la etiqueta del descuento de cuenta (importe libre) sin acreditación: 403 y no nace la venta', async () => {
    const db = baseEnMemoria()
    await expect(
      createOrderWithItems(VENUE, venta({ discount: 1000, descuentoDeCatalogoId: APROBACION, performedBy: 'sesion-1' })),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
    expect(db.ordenes()).toEqual([])
  })

  it('la etiqueta con el PIN de un gerente: el importe sigue siendo el de la caja y la fila guarda al aprobador', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(
      VENUE,
      venta({
        discount: 1000,
        descuentoDeCatalogoId: APROBACION,
        performedBy: 'sesion-1',
        aprobacionDelDescuento: { porPin: 'sv-gerente' },
      }),
    )
    const filas = db.descuentos.filter(d => d.orderId === creada.id)
    // Codex r2 #4: quien lo aplicó es la sesión (`sesion-1`), no la vendedora elegida (`staff-1`).
    expect(filas).toEqual([
      // hz:b0c28cec:D17 v2: la venta guarda el NOMBRE del descuento del catálogo; su id lo escribe la transacción que suma el uso
      // (después del commit; lo prueban topeDeUsos.descuentoDeCuenta y la integración).
      expect.objectContaining({
        name: '10% gerencial',
        amount: 10,
        appliedById: 'sv-sesion-1',
        authorizedById: 'sv-gerente',
      }),
    ])
  })

  it('regresión: la etiqueta de un % sin aprobación no pide nada ni pone aprobador', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(
      VENUE,
      venta({ discount: 1000, descuentoDeCatalogoId: LIBRE, performedBy: 'sesion-1', descuentoConPermisoPropio: true }),
    )
    const [fila] = db.descuentos.filter(d => d.orderId === creada.id)
    expect(fila.amount).toBe(10)
    expect(fila.authorizedById ?? null).toBeNull()
  })

  it('`orderDiscountId` (cola de la TPV) que pide aprobación: sin acreditación 403; con permiso propio, aprobador = la sesión', async () => {
    const db = baseEnMemoria()
    await expect(createOrderWithItems(VENUE, venta({ orderDiscountId: APROBACION, performedBy: 'sesion-1' }))).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
    const creada = await createOrderWithItems(
      VENUE,
      venta({ orderDiscountId: APROBACION, performedBy: 'sesion-1', aprobacionDelDescuento: {} }),
    )
    expect(db.descuentos.filter(d => d.orderId === creada.id)).toEqual([
      expect.objectContaining({ discountId: APROBACION, authorizedById: 'sv-sesion-1' }),
    ])
  })
})

// D4 r5 (Codex, apps viejas antes de publicar): la venta de la cola YA se cobró (efectivo en la caja). Rechazarla la dejaba sin
// registrar. Se registra como antes de #423, sin aprobador, con la sesión como quien lo aplicó y un rastro en la bitácora.
/** hz:20d9a92c:D1: «Lo aplicó» es quien tenía la sesión en la caja, no el vendedor elegido (`staffId`), como en la TPV (hz:f34960c5:D5). */
describe('D1 · Mostrador: «Lo aplicó» es la sesión, no el vendedor elegido', () => {
  const filaDe = async (extra: Fila) => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, venta({ descuentoConPermisoPropio: true, ...extra }))
    // El vendedor de la venta no cambia: de él salen la comisión y «Vendiendo».
    expect(db.ordenes()[0]).toMatchObject({ servedById: 'staff-1', createdById: 'staff-1' })
    return db.descuentos.find(d => d.orderId === creada.id)
  }

  it.each([
    ['el libre', { discount: 1000 }],
    ['el del catálogo', { orderDiscountId: LIBRE }],
  ])('%s: la fila dice la sesión', async (_c, extra) => {
    expect(await filaDe({ ...extra, sesionStaffId: 'sesion-1', performedBy: 'sesion-1' })).toMatchObject({
      amount: 10,
      appliedById: 'sv-sesion-1',
    })
  })

  it('la sesión sin membresía en el negocio (dueño de la organización): sin nombre, nunca el del vendedor', async () => {
    const membresia = async ({ where }: any) =>
      where.staffId === 'staff-1' ? { id: 'sv-staff-1', staffId: 'staff-1', venueId: VENUE, active: true, staff: {} } : null
    const db = baseEnMemoria()
    prismaMock.staffVenue.findFirst.mockImplementation(membresia as any)
    await createOrderWithItems(VENUE, venta({ descuentoConPermisoPropio: true, discount: 1000, sesionStaffId: 'dueno-1' }))
    expect(db.descuentos).toEqual([expect.objectContaining({ amount: 10, appliedById: null })])
  })

  // Codex r1: la cola la puede subir otra persona (entró después del corte); quien cobró lo dice la caja.
  const deLaCola = (extra: Fila) =>
    filaDe({ discount: 1000, isOfflineReplay: true, externalId: 'cola-d1', sesionStaffId: 'sube-1', performedBy: 'sube-1', ...extra })

  it('de la cola: quien cobró según la caja, no quien la sube ni el vendedor elegido', async () => {
    expect(await deLaCola({ operadorId: 'sesion-1' })).toMatchObject({ amount: 10, appliedById: 'sv-sesion-1' })
  })

  // Codex r2: el dueño prende «Requiere aprobación» mientras la venta espera. Quien la sube puede quedar como quien aprobó, no como autor.
  it.each([
    ['con permiso de quien la sube', { aprobacionDelDescuento: {} }, 'sv-sube-1'],
    ['sin permiso', { descuentoConPermisoPropio: false }, null],
  ])('de la cola, un descuento que ahora pide aprobación (%s): lo aplicó quien cobró', async (_c, extra, aprobo) => {
    const cuenta = { discount: undefined, orderDiscountId: APROBACION, operadorId: 'sesion-1' }
    expect(await deLaCola({ ...cuenta, ...extra })).toMatchObject({ appliedById: 'sv-sesion-1', authorizedById: aprobo })
  })

  it('de la cola, la cortesía y el renglón de la bitácora también dicen quién cobró', async () => {
    ;(prismaMock as any).orderAction ??= { create: jest.fn() }
    const items = [{ name: 'Café', quantity: 1, unitPrice: 10000, isCortesia: true, cortesiaReason: 'Cliente frecuente' }]
    expect(await deLaCola({ discount: undefined, items, canCompItems: true, operadorId: 'sesion-1' })).toMatchObject({
      appliedById: 'sv-sesion-1',
    })
    await deLaCola({ externalId: 'cola-d1-b', operadorId: 'sesion-1' })
    const datos = (prismaMock.activityLog.create as jest.Mock).mock.calls.map(c => c[0].data)
    expect(datos.find((d: Fila) => d.action === 'DISCOUNT_APPLIED')).toMatchObject({
      staffId: 'sube-1',
      data: expect.objectContaining({ aplicadoPor: 'sv-sesion-1' }),
    })
  })

  it('de la cola de una caja vieja (sin ese dato): el vendedor, como siempre; nunca quien la sube', async () => {
    expect(await deLaCola({})).toMatchObject({ appliedById: 'sv-staff-1' })
  })

  it('en línea, lo que diga el aparato no cuenta: la sesión', async () => {
    expect(await filaDe({ discount: 1000, sesionStaffId: 'sesion-1', operadorId: 'otra-1' })).toMatchObject({ appliedById: 'sv-sesion-1' })
  })

  it('regresión: sin sesión distinta, la fila sigue siendo de quien vende', async () => {
    expect(await filaDe({ discount: 1000, sesionStaffId: 'staff-1', performedBy: 'staff-1' })).toMatchObject({ appliedById: 'sv-staff-1' })
    expect(await filaDe({ discount: 1000 })).toMatchObject({ appliedById: 'sv-staff-1' })
  })
})

describe('D4 · venta de la cola (isOfflineReplay) sin acreditación: entra, nunca 403', () => {
  const deLaCola = (extra: Fila = {}) => venta({ isOfflineReplay: true, createdAtLocal: Date.now(), performedBy: 'sesion-1', ...extra })

  it('`orderDiscountId` (cola de la TPV): nace con el importe del catálogo, sin aprobador y con su renglón en la bitácora', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, deLaCola({ orderDiscountId: APROBACION }))
    expect(db.descuentos.filter(d => d.orderId === creada.id)).toEqual([
      expect.objectContaining({ discountId: APROBACION, amount: 10, appliedById: 'sv-sesion-1', authorizedById: null }),
    ])
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        venueId: VENUE,
        action: 'DESCUENTO_SIN_APROBACION_SIN_RED',
        entity: 'Order',
        entityId: creada.id,
        data: expect.objectContaining({
          orderId: creada.id,
          discountId: APROBACION,
          nombre: '10% gerencial',
          importePesos: 10,
          subidaPor: 'sesion-1',
        }),
      }),
    })
  })

  it('la etiqueta del descuento de cuenta (importe libre): igual, sin aprobador y con rastro', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, deLaCola({ discount: 1000, descuentoDeCatalogoId: APROBACION }))
    expect(db.descuentos.filter(d => d.orderId === creada.id)).toEqual([
      expect.objectContaining({
        name: '10% gerencial',
        amount: 10,
        appliedById: 'sv-sesion-1',
        authorizedById: null,
      }),
    ])
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'DESCUENTO_SIN_APROBACION_SIN_RED',
        data: expect.objectContaining({ discountId: APROBACION, importePesos: 10 }),
      }),
    })
  })

  it('regresión: de quien sí tiene el permiso, el aprobador es la sesión y no hay rastro de «sin aprobación»', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, deLaCola({ orderDiscountId: APROBACION, aprobacionDelDescuento: {} }))
    expect(db.descuentos.filter(d => d.orderId === creada.id)).toEqual([
      expect.objectContaining({ discountId: APROBACION, authorizedById: 'sv-sesion-1' }),
    ])
    expect(prismaMock.activityLog.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'DESCUENTO_SIN_APROBACION_SIN_RED' }) }),
    )
  })

  it('regresión: un % sin aprobación de la cola no deja rastro', async () => {
    baseEnMemoria()
    await createOrderWithItems(VENUE, deLaCola({ orderDiscountId: LIBRE }))
    expect(prismaMock.activityLog.create).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ action: 'DESCUENTO_SIN_APROBACION_SIN_RED' }) }),
    )
  })
})

// D22 (Codex r6 #2): desde #428, mandar `isOfflineReplay` EN LÍNEA salta el PIN y nadie se enteraba. La venta sigue entrando (la de
// la cola ya se cobró), pero el dueño recibe un aviso con qué descuento, cuánto, quién la subió y las horas del aparato y de llegada.
describe('D22 · aviso al dueño cuando un descuento que pide aprobación entra de la cola sin ella', () => {
  const avisos = () => (avisarVentaSinRed as jest.Mock).mock.calls.filter(([, aviso]) => aviso === 'DESCUENTO_SIN_APROBACION')
  /** El aviso sale después de responder, sin esperarlo (lee el nombre fuera de la transacción): se le da un turno para asentarse. */
  const asentar = () => new Promise(resolve => setImmediate(resolve))
  const HACE_UN_MINUTO = Date.now() - 60_000
  const deLaCola = (extra: Fila = {}) => venta({ isOfflineReplay: true, createdAtLocal: HACE_UN_MINUTO, performedBy: 'sesion-1', ...extra })

  beforeEach(() => {
    prismaMock.staff.findUnique.mockResolvedValue({ firstName: 'Cajera', lastName: 'Uno' } as any)
  })

  it('sin acreditación: entra y avisa una vez con el descuento, el monto, quién la subió y las dos horas', async () => {
    baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, deLaCola({ orderDiscountId: APROBACION }))
    await asentar()
    expect(avisos()).toEqual([
      [
        VENUE,
        'DESCUENTO_SIN_APROBACION',
        expect.objectContaining({
          // Sin llave, la del aviso es la orden (como el aviso de D2).
          externalId: creada.id,
          orderId: creada.id,
          staffId: 'sesion-1',
          montoCents: 1000,
          descuentos: [{ nombre: '10% gerencial', importeCents: 1000 }],
          quien: 'Cajera Uno',
          horaDelAparato: new Date(HACE_UN_MINUTO).toISOString(),
        }),
      ],
    ])
  })

  it('sin hora del aparato (o ilegible), el aviso no inventa una: la deja fuera (Codex r1 #2)', async () => {
    baseEnMemoria()
    await createOrderWithItems(VENUE, deLaCola({ orderDiscountId: APROBACION, createdAtLocal: 'ayer' }))
    await asentar()
    expect(avisos()).toHaveLength(1)
    expect(avisos()[0][2].horaDelAparato).toBeUndefined()
    expect(typeof avisos()[0][2].llegada).toBe('string')
  })

  it('la hora del aparato adelantada se muestra tal cual (no se recorta a la llegada como para el precio)', async () => {
    baseEnMemoria()
    const ADELANTADA = Date.now() + 3_600_000
    await createOrderWithItems(VENUE, deLaCola({ orderDiscountId: APROBACION, createdAtLocal: String(ADELANTADA) }))
    await asentar()
    expect(avisos()[0][2].horaDelAparato).toBe(new Date(ADELANTADA).toISOString())
  })

  it('la etiqueta del descuento de cuenta (importe libre) también avisa, con su nombre en la fila', async () => {
    baseEnMemoria()
    await createOrderWithItems(VENUE, deLaCola({ discount: 1000, descuentoDeCatalogoId: APROBACION }))
    await asentar()
    expect(avisos()).toHaveLength(1)
    expect(avisos()[0][2]).toMatchObject({ montoCents: 1000, descuentos: [{ nombre: '10% gerencial', importeCents: 1000 }] })
  })

  it('Codex r2: si falla leer el nombre de quien la subió, la venta se guarda igual y el aviso sale sin nombre', async () => {
    const db = baseEnMemoria()
    prismaMock.staff.findUnique.mockRejectedValue(new Error('base caída'))
    const creada = await createOrderWithItems(VENUE, deLaCola({ orderDiscountId: APROBACION }))
    await asentar()
    expect(db.descuentos.filter(d => d.orderId === creada.id)).toEqual([
      expect.objectContaining({ discountId: APROBACION, authorizedById: null }),
    ])
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'DESCUENTO_SIN_APROBACION_SIN_RED' }),
    })
    expect(avisos()).toHaveLength(1)
    expect(avisos()[0][2].quien).toBeUndefined()
  })

  it('regresión: de la cola CON el permiso (aprobada) no avisa', async () => {
    baseEnMemoria()
    await createOrderWithItems(VENUE, deLaCola({ orderDiscountId: APROBACION, aprobacionDelDescuento: {} }))
    await asentar()
    expect(avisos()).toEqual([])
  })

  it('regresión: un % sin aprobación de la cola no avisa', async () => {
    baseEnMemoria()
    await createOrderWithItems(VENUE, deLaCola({ orderDiscountId: LIBRE }))
    await asentar()
    expect(avisos()).toEqual([])
  })

  it('regresión: en línea con el PIN no avisa', async () => {
    baseEnMemoria()
    await createOrderWithItems(
      VENUE,
      venta({ orderDiscountId: APROBACION, performedBy: 'sesion-1', aprobacionDelDescuento: { porPin: 'sv-gerente' } }),
    )
    await asentar()
    expect(avisos()).toEqual([])
  })
})

describe('D4 · el descuento de un RENGLÓN (también vales): `buildOrderItemsData` falla cerrado', () => {
  const producto = {
    id: 'prod-1',
    venueId: VENUE,
    name: 'Playera',
    price: new Prisma.Decimal(100),
    categoryId: 'cat-1',
    category: { name: 'Ropa' },
  }
  const delRenglon = {
    id: RENGLON_APROBACION,
    venueId: VENUE,
    name: '$20 gerencial',
    type: 'FIXED_AMOUNT',
    value: new Prisma.Decimal(20),
    scope: 'ITEM',
    targetItemIds: [],
    targetCategoryIds: [],
    active: true,
    requiresApproval: true,
  }
  const items = [{ productId: 'prod-1', quantity: 1, discountId: RENGLON_APROBACION }] as any

  beforeEach(() => {
    prismaMock.product.findMany.mockResolvedValue([producto] as any)
    prismaMock.modifier.findMany.mockResolvedValue([])
    prismaMock.discount.findMany.mockResolvedValue([delRenglon] as any)
  })

  it('sin acreditación: 403 PERMISSION_DENIED', async () => {
    await expect(
      buildOrderItemsData(VENUE, items, undefined, undefined, prismaMock as any, { performedBy: 'sesion-1' }),
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    })
  })

  it('con acreditación: calcula el renglón como siempre', async () => {
    const r = await buildOrderItemsData(VENUE, items, undefined, undefined, prismaMock as any, {
      performedBy: 'sesion-1',
      aprobacionDelDescuento: {},
    })
    expect(r.itemDiscountTotal).toBe(20)
  })

  it('D4 r5: de la cola (`isOfflineReplay`) sin acreditación, calcula el renglón (lo cobrado ya ocurrió)', async () => {
    const r = await buildOrderItemsData(VENUE, items, undefined, undefined, prismaMock as any, {
      performedBy: 'sesion-1',
      isOfflineReplay: true,
    })
    expect(r.itemDiscountTotal).toBe(20)
  })

  it('regresión: un descuento de renglón sin aprobación no pide nada', async () => {
    prismaMock.discount.findMany.mockResolvedValue([{ ...delRenglon, requiresApproval: false }] as any)
    const r = await buildOrderItemsData(VENUE, items, undefined, undefined, prismaMock as any, {})
    expect(r.itemDiscountTotal).toBe(20)
  })
})

// D6 · B (hz:1d10e3f9:D6, founder 5-dic: «el escritor es el único juez»): el descuento de cuenta lo juzga QUIEN ESCRIBE, en su
// transacción y con el descuento que DE VERDAD aplica. La ruta ya no lee el cuerpo: el controlador sólo le pasa lo que sabe de la
// SESIÓN (el permiso propio) y el gerente de un PIN por encabezado; el token del cuerpo lo valida y lo gasta el escritor.
describe('D6 · B: el escritor juzga el descuento de cuenta que aplica (permiso, PIN de ESE descuento, encabezado o cola)', () => {
  const conDescuento = (extra: Fila = {}) => venta({ discount: 1000, performedBy: 'sesion-1', ...extra })
  const bitacora = (accion: string) =>
    (prismaMock.activityLog.create as jest.Mock).mock.calls.map(c => c[0].data).filter((d: Fila) => d.action === accion)
  const SIETE_DIAS = 7 * 24 * 3600_000
  /** Un PIN de `discounts:apply` como lo emite el POS al tocar: atado a `descuento-cuenta:<id | manual>`, vigente 7 días. */
  const pin = (token: string, etiqueta: string, extra: Fila = {}): Fila => ({
    token,
    venueId: VENUE,
    permission: 'discounts:apply',
    operationKey: `descuento-cuenta:${etiqueta}`,
    expiresAt: new Date(Date.now() + SIETE_DIAS),
    consumedAt: null,
    consumedRoute: null,
    authorizedById: 'sv-gerente',
    requestedById: 'sv-mesero',
    ...extra,
  })
  /**
   * La tabla de PINs en memoria (`updateMany`/`findFirst` con sus `where`) y las membresías vivas: todas salvo `borradas`; las
   * `inactivas` (quitadas del negocio o persona dada de baja) sólo salen si la consulta no pide `active: true`.
   */
  const tablaDePines = (filas: Fila[], borradas: string[] = [], inactivas: string[] = []) => {
    const cumple = (f: Fila, where: Fila) =>
      Object.entries(where).every(([k, v]) => (k === 'expiresAt' ? f.expiresAt > (v as { gt: Date }).gt : f[k] === v))
    prismaMock.permissionOverride.updateMany.mockImplementation(async ({ where, data }: any) => {
      const hits = filas.filter(f => cumple(f, where))
      hits.forEach(f => Object.assign(f, data))
      return { count: hits.length }
    })
    prismaMock.permissionOverride.findFirst.mockImplementation(async ({ where }: any) => filas.find(f => cumple(f, where)) ?? null)
    prismaMock.staffVenue.findMany.mockImplementation(async ({ where }: any) =>
      (where.id.in as string[])
        .filter(id => !borradas.includes(id))
        .filter(id => !(where.active === true && where.staff?.active === true && inactivas.includes(id)))
        .map(id => ({ id })),
    )
    return filas
  }

  it('🔴 con el PIN de ESE descuento: la venta lo gasta para SU orden; la fila lleva a quien lo pidió y al gerente; DISCOUNT_APPLIED', async () => {
    const db = baseEnMemoria()
    const [ficha] = tablaDePines([pin('pin-1', 'manual')])
    const creada = await createOrderWithItems(VENUE, conDescuento({ autorizacionDelDescuento: 'pin-1' }))
    expect(ficha).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: `venta:${creada.id}` })
    expect(db.descuentos.filter(d => d.orderId === creada.id)).toEqual([
      expect.objectContaining({ name: 'Descuento de la cuenta', amount: 10, appliedById: 'sv-mesero', authorizedById: 'sv-gerente' }),
    ])
    expect(bitacora('DISCOUNT_APPLIED')).toEqual([
      expect.objectContaining({
        venueId: VENUE,
        entityId: creada.id,
        data: expect.objectContaining({ orderId: creada.id, amount: 10, aplicadoPor: 'sv-mesero', autorizadoPor: 'sv-gerente' }),
      }),
    ])
    expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toEqual([])
  })

  it('🔴 «como Square»: un PIN sin monto; la cuenta que creció pasa con el mismo PIN (el % se recalcula)', async () => {
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', LIBRE)])
    const creada = await createOrderWithItems(
      VENUE,
      venta({
        items: [{ name: 'Otro importe', quantity: 3, unitPrice: 10000 }],
        orderDiscountId: LIBRE,
        performedBy: 'sesion-1',
        autorizacionDelDescuento: 'pin-1',
      }),
    )
    expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ discountId: LIBRE, amount: 30, authorizedById: 'sv-gerente' })
  })

  it('🔴 Codex r4 #2: etiqueta A con el importe y el id B: el escritor aplica B, así que el PIN de A no lo cubre (403 y no nace nada)', async () => {
    baseEnMemoria()
    const [ficha] = tablaDePines([pin('pin-a', APROBACION)])
    await expect(
      createOrderWithItems(
        VENUE,
        conDescuento({ descuentoDeCatalogoId: APROBACION, orderDiscountId: LIBRE, autorizacionDelDescuento: 'pin-a' }),
      ),
    ).rejects.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
    expect(ficha.consumedAt).toBeNull()
  })

  it('🔴 el PIN de OTRO descuento, del manual para uno del catálogo, vencido o de otro negocio: no autoriza (403 con teclado)', async () => {
    for (const [ficha, extra] of [
      [pin('p', APROBACION), conDescuento({ autorizacionDelDescuento: 'p' })],
      [pin('p', 'manual'), venta({ orderDiscountId: LIBRE, performedBy: 'sesion-1', autorizacionDelDescuento: 'p' })],
      [pin('p', 'manual', { expiresAt: new Date(Date.now() - 1000) }), conDescuento({ autorizacionDelDescuento: 'p' })],
      [pin('p', 'manual', { venueId: 'otro-negocio' }), conDescuento({ autorizacionDelDescuento: 'p' })],
      [pin('p', 'manual', { permission: 'orders:comp' }), conDescuento({ autorizacionDelDescuento: 'p' })],
    ] as Array<[Fila, any]>) {
      baseEnMemoria()
      tablaDePines([ficha])
      await expect(createOrderWithItems(VENUE, extra)).rejects.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
      expect(ficha.consumedAt).toBeNull()
    }
  })

  it('🔴 Codex r3 #2 / r4 #3 (límite aceptado: la primera venta gana): el PIN que ya gastó OTRA venta da 403 en línea', async () => {
    baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual', { consumedAt: new Date(), consumedRoute: 'venta:otra' })])
    await expect(createOrderWithItems(VENUE, conDescuento({ autorizacionDelDescuento: 'pin-1' }))).rejects.toMatchObject({
      statusCode: 403,
      code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION',
    })
    expect(bitacora('DISCOUNT_APPLIED')).toEqual([])
  })

  it('🔴 de la cola, el PIN ya gastado: entra (ya se cobró), sin autorizador y marcada', async () => {
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual', { consumedAt: new Date(), consumedRoute: 'venta:otra' })])
    const creada = await createOrderWithItems(
      VENUE,
      conDescuento({ autorizacionDelDescuento: 'pin-1', isOfflineReplay: true, externalId: 'cola-pin' }),
    )
    const [fila] = db.descuentos.filter(d => d.orderId === creada.id)
    expect(fila).toMatchObject({ amount: 10, appliedById: 'sv-sesion-1' })
    expect(fila.authorizedById ?? null).toBeNull()
    expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toEqual([
      expect.objectContaining({ entityId: creada.id, data: expect.objectContaining({ externalId: 'cola-pin', amount: 10 }) }),
    ])
  })

  it('🔴 el gerente del PIN ya no existe (borrado definitivo): de la cola entra sin él en vez de tumbarse (Codex r3 #8)', async () => {
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual')], ['sv-gerente'])
    const creada = await createOrderWithItems(
      VENUE,
      conDescuento({ autorizacionDelDescuento: 'pin-1', isOfflineReplay: true, externalId: 'cola-2' }),
    )
    const [fila] = db.descuentos.filter(d => d.orderId === creada.id)
    expect(fila.authorizedById ?? null).toBeNull()
    expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toHaveLength(1)
  })

  it('quien pidió el PIN ya no existe: lo puso la sesión, autorizado por el gerente', async () => {
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual')], ['sv-mesero'])
    const creada = await createOrderWithItems(VENUE, conDescuento({ autorizacionDelDescuento: 'pin-1' }))
    expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ appliedById: 'sv-sesion-1', authorizedById: 'sv-gerente' })
  })

  it('el descuento del CATÁLOGO por id también lleva al gerente y su DISCOUNT_APPLIED (Codex r2 #10)', async () => {
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', LIBRE)])
    const creada = await createOrderWithItems(
      VENUE,
      venta({ orderDiscountId: LIBRE, performedBy: 'sesion-1', autorizacionDelDescuento: 'pin-1' }),
    )
    expect(db.descuentos.filter(d => d.orderId === creada.id)).toEqual([
      expect.objectContaining({ discountId: LIBRE, appliedById: 'sv-mesero', authorizedById: 'sv-gerente' }),
    ])
    expect(bitacora('DISCOUNT_APPLIED')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ discountId: LIBRE, autorizadoPor: 'sv-gerente' }) }),
    ])
  })

  it('🔴 Codex B r1 #2: con el PIN por encabezado (ya gastado por la ruta o el controlador) el del cuerpo NO se gasta, aunque sea de ESE descuento', async () => {
    const db = baseEnMemoria()
    const [ficha] = tablaDePines([pin('pin-1', 'manual')])
    const creada = await createOrderWithItems(
      VENUE,
      conDescuento({ descuentoDeCuentaAutorizadoPor: 'sv-gerente-2', autorizacionDelDescuento: 'pin-1' }),
    )
    expect(ficha.consumedAt).toBeNull()
    expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ appliedById: 'sv-sesion-1', authorizedById: 'sv-gerente-2' })
  })

  it('🔴 Codex B r1 #5: el gerente del encabezado que ya no existe no autoriza (en línea 403; de la cola entra marcada)', async () => {
    baseEnMemoria()
    tablaDePines([], ['sv-gerente-2'])
    await expect(createOrderWithItems(VENUE, conDescuento({ descuentoDeCuentaAutorizadoPor: 'sv-gerente-2' }))).rejects.toBeInstanceOf(
      DescuentoDeCuentaSinPermisoError,
    )
    const db = baseEnMemoria()
    tablaDePines([], ['sv-gerente-2'])
    const creada = await createOrderWithItems(
      VENUE,
      conDescuento({ descuentoDeCuentaAutorizadoPor: 'sv-gerente-2', isOfflineReplay: true, externalId: 'cola-enc' }),
    )
    expect(db.descuentos.find(d => d.orderId === creada.id)?.authorizedById ?? null).toBeNull()
    expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toHaveLength(1)
  })

  it('🔴 Codex B r1 #5 / plan r1 #4: la membresía del gerente se lee con su fila tomada (FOR SHARE): un borrado o una baja a la vez esperan', async () => {
    baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual')])
    await createOrderWithItems(VENUE, conDescuento({ autorizacionDelDescuento: 'pin-1' }))
    const candado = (prismaMock.$executeRaw as jest.Mock).mock.calls.findIndex(c =>
      (Array.isArray(c[0]) ? c[0].join('?') : String(c[0])).includes('FOR SHARE OF sv, s'),
    )
    expect(candado).toBeGreaterThanOrEqual(0)
    const orden = (prismaMock.$executeRaw as jest.Mock).mock.invocationCallOrder[candado]
    expect(orden).toBeLessThan((prismaMock.staffVenue.findMany as jest.Mock).mock.invocationCallOrder[0])
  })

  it('🔴 Codex B r1 #6: el PIN que venció mientras el reclamo esperaba otro intento no sirve (403 con teclado)', async () => {
    baseEnMemoria()
    const [ficha] = tablaDePines([pin('pin-1', 'manual')])
    // El UPDATE esperó el candado de otro intento: al leerlo estaba vigente y venció mientras esperaba (Codex D21 código r1 #3: con la
    // lectura previa de D21, un PIN vencido desde el principio ya no llega al reclamo y esta prueba no mediría la revisión posterior).
    prismaMock.permissionOverride.updateMany.mockImplementationOnce(async ({ data }: any) => {
      Object.assign(ficha, data, { expiresAt: new Date(Date.now() - 1) })
      return { count: 1 }
    })
    await expect(createOrderWithItems(VENUE, conDescuento({ autorizacionDelDescuento: 'pin-1' }))).rejects.toBeInstanceOf(
      DescuentoDeCuentaSinPermisoError,
    )
    expect(prismaMock.permissionOverride.updateMany).toHaveBeenCalled()
    expect(ficha.consumedAt ?? null).toBeNull()
  })

  it('🔴 de la cola sin permiso ni PIN: entra, a nombre de la sesión, sin autorizador y con su rastro', async () => {
    const db = baseEnMemoria()
    tablaDePines([])
    const creada = await createOrderWithItems(VENUE, conDescuento({ isOfflineReplay: true, externalId: 'cola-1' }))
    const filas = db.descuentos.filter(d => d.orderId === creada.id)
    expect(filas).toEqual([expect.objectContaining({ amount: 10, appliedById: 'sv-sesion-1' })])
    expect(filas[0].authorizedById ?? null).toBeNull()
    expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toEqual([
      expect.objectContaining({
        entityId: creada.id,
        data: expect.objectContaining({ orderId: creada.id, amount: 10, externalId: 'cola-1' }),
      }),
    ])
    expect(bitacora('DISCOUNT_APPLIED')).toEqual([])
    expect(avisarVentaSinRed).not.toHaveBeenCalledWith(VENUE, 'DESCUENTO_DE_CUENTA_SIN_PERMISO', expect.anything())
  })

  it('🔴 Codex r3 #1: una cuenta en línea (p. ej. «Pagar después») sin permiso ni PIN no se marca: 403 y no nace', async () => {
    baseEnMemoria()
    tablaDePines([])
    await expect(createOrderWithItems(VENUE, conDescuento({ externalId: 'pagar-despues-1' }))).rejects.toBeInstanceOf(
      DescuentoDeCuentaSinPermisoError,
    )
    expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toEqual([])
  })

  it('🔴 Codex r4 #1: una venta NUEVA siempre se juzga, traiga la llave que traiga (no hay «prueba de reintento» en la petición)', async () => {
    baseEnMemoria()
    tablaDePines([])
    await expect(createOrderWithItems(VENUE, conDescuento({ externalId: 'giftpay:cobro-1' }))).rejects.toBeInstanceOf(
      DescuentoDeCuentaSinPermisoError,
    )
  })

  it('🔴 Codex r3 #3: el reintento de una venta que YA existe la devuelve sin volver a juzgar (PIN vencido o gastado da igual)', async () => {
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual')])
    const creada = await createOrderWithItems(VENUE, conDescuento({ autorizacionDelDescuento: 'pin-1', externalId: 'v-1' }))
    const existente = db.ordenes().find(o => o.id === creada.id)!
    prismaMock.order.findUnique.mockImplementation(async ({ where }: any) =>
      where.venueId_externalId?.externalId === 'v-1' ? { ...existente, items: [], promotions: [] } : null,
    )
    const reintento = await createOrderWithItems(VENUE, conDescuento({ autorizacionDelDescuento: 'pin-1', externalId: 'v-1' }))
    expect(reintento.id).toBe(creada.id)
    expect(db.ordenes()).toHaveLength(1)
  })

  it('con el permiso propio: no se gasta ningún token; la fila y DISCOUNT_APPLIED dicen la sesión, no el vendedor elegido (hz:20d9a92c:D1)', async () => {
    const db = baseEnMemoria()
    const [ficha] = tablaDePines([pin('pin-1', 'manual')])
    const creada = await createOrderWithItems(VENUE, conDescuento({ descuentoConPermisoPropio: true, autorizacionDelDescuento: 'pin-1' }))
    expect(ficha.consumedAt).toBeNull()
    const [fila] = db.descuentos.filter(d => d.orderId === creada.id)
    expect(fila).toMatchObject({ amount: 10, appliedById: 'sv-sesion-1' })
    expect(fila.authorizedById ?? null).toBeNull()
    expect(bitacora('DISCOUNT_APPLIED')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ amount: 10, aplicadoPor: 'sv-sesion-1', autorizadoPor: null }) }),
    ])
    expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toEqual([])
  })

  it('🔴 Codex r2 #7 y r3 #6: D4 sólo cubre el descuento de cuenta que de verdad pide aprobación (leído aquí, no en la ruta)', async () => {
    baseEnMemoria()
    tablaDePines([])
    // Pide aprobación y D4 pasó: no hace falta otro PIN.
    await expect(
      createOrderWithItems(
        VENUE,
        venta({ orderDiscountId: APROBACION, performedBy: 'sesion-1', aprobacionDelDescuento: { porPin: 'sv-g' } }),
      ),
    ).resolves.toBeDefined()
    // La aprobación ganada (por otro descuento o con la ficha que ya no la pide) NO cubre uno que no la pide.
    await expect(
      createOrderWithItems(VENUE, venta({ orderDiscountId: LIBRE, performedBy: 'sesion-1', aprobacionDelDescuento: { porPin: 'sv-g' } })),
    ).rejects.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
  })

  it('🔴 Codex B r1 #3 + publicar 6-dic (compat r1 #1, regla de D13): la aprobación D4 de un descuento que AHORA es de RENGLÓN no cubre la rebaja de cuenta; en vez del teclado que ningún PIN resuelve, dice que cambió y cómo seguir', async () => {
    baseEnMemoria()
    tablaDePines([])
    catalogo['desc-renglon-d4'] = { ...catalogo[APROBACION], id: 'desc-renglon-d4', scope: 'ITEM', name: 'Socio' }
    try {
      const rechazo = createOrderWithItems(
        VENUE,
        conDescuento({ descuentoDeCatalogoId: 'desc-renglon-d4', aprobacionDelDescuento: { porPin: 'sv-g' } }),
      )
      await expect(rechazo).rejects.not.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
      await expect(rechazo).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('El descuento «Socio» cambió mientras lo aplicabas: ya no se puede usar en toda la cuenta'),
      })
      // Nada nació (la venta y su descuento se deshacen con la transacción).
      expect(prismaMock.permissionOverride.updateMany).not.toHaveBeenCalled()
      // La de CUENTA que pide aprobación, con D4, sí basta (control).
      await expect(
        createOrderWithItems(VENUE, conDescuento({ descuentoDeCatalogoId: APROBACION, aprobacionDelDescuento: { porPin: 'sv-g' } })),
      ).resolves.toBeDefined()
    } finally {
      delete catalogo['desc-renglon-d4']
    }
  })

  it('sin descuento de cuenta no se juzga nada (ni se consulta un PIN)', async () => {
    baseEnMemoria()
    tablaDePines([])
    await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', autorizacionDelDescuento: 'lo-que-sea' }))
    expect(prismaMock.permissionOverride.updateMany).not.toHaveBeenCalled()
  })
  // ── B v2 (founder 5-dic «a», tras Codex B r2): el PIN autoriza ESE descuento (cuál, alcance, tipo y valor) en ESA venta ──
  describe('B v2: la llave del PIN es la del descuento que la venta escribe (cuál y de CUENTA)', () => {
    const conEtiqueta = (id: string, extra: Fila = {}) =>
      conDescuento({ descuentoDeCatalogoId: id, autorizacionDelDescuento: 'p', ...extra })

    it('🔴 T1: ANDROID #444 tal cual (importe libre + etiqueta de un descuento de CUENTA): su PIN se gasta para ESA venta', async () => {
      const db = baseEnMemoria()
      const [f] = tablaDePines([pin('p', LIBRE)])
      const creada = await createOrderWithItems(VENUE, conEtiqueta(LIBRE))
      expect(f).toMatchObject({ consumedRoute: `venta:${creada.id}` })
      expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ amount: 10, authorizedById: 'sv-gerente' })
      expect(bitacora('DISCOUNT_APPLIED')).toEqual([expect.objectContaining({ data: expect.objectContaining({ discountId: LIBRE }) })])
    })

    it('🔴 T3 (otro alcance): un descuento que ahora es de RENGLÓN; su PIN de cuenta no cubre la rebaja libre (se registra como manual)', async () => {
      catalogo['desc-ahora-renglon'] = { ...catalogo[LIBRE], id: 'desc-ahora-renglon', scope: 'ITEM' }
      try {
        baseEnMemoria()
        const [f] = tablaDePines([pin('p', 'desc-ahora-renglon')])
        // Publicar 6-dic (regla de D13): el PIN de la llave vieja no coincide y el aviso dice que el descuento cambió.
        await expect(createOrderWithItems(VENUE, conEtiqueta('desc-ahora-renglon'))).rejects.toMatchObject({
          statusCode: 403,
          message: expect.stringContaining('cambió mientras lo aplicabas: ya no se puede usar en toda la cuenta'),
        })
        expect(f.consumedAt).toBeNull()
        // Lo que se escribe es un importe libre «Descuento de la cuenta»: lo cubre el PIN del manual.
        const db = baseEnMemoria()
        tablaDePines([pin('p', 'manual')])
        const creada = await createOrderWithItems(VENUE, conEtiqueta('desc-ahora-renglon'))
        expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({
          name: 'Descuento de la cuenta',
          authorizedById: 'sv-gerente',
        })
      } finally {
        delete catalogo['desc-ahora-renglon']
      }
    })

    it('🔴 T3 (plan r1 #2): por id, un descuento de RENGLÓN aplicado a toda la cuenta no lo cubre ningún PIN de cuenta', async () => {
      catalogo['desc-renglon-id'] = { ...catalogo[LIBRE], id: 'desc-renglon-id', scope: 'ITEM' }
      try {
        baseEnMemoria()
        const [f] = tablaDePines([pin('p', 'desc-renglon-id'), pin('p2', 'manual')])
        for (const token of ['p', 'p2'])
          await expect(
            createOrderWithItems(
              VENUE,
              venta({ orderDiscountId: 'desc-renglon-id', performedBy: 'sesion-1', autorizacionDelDescuento: token }),
            ),
          ).rejects.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
        expect(f.consumedAt).toBeNull()
      } finally {
        delete catalogo['desc-renglon-id']
      }
    })

    it('🔴 T3 (Codex B r2 #1): por id, la aprobación D4 de un descuento de RENGLÓN no cubre toda la cuenta', async () => {
      catalogo['desc-renglon-d4-id'] = { ...catalogo[APROBACION], id: 'desc-renglon-d4-id', scope: 'ITEM' }
      try {
        baseEnMemoria()
        tablaDePines([])
        await expect(
          createOrderWithItems(
            VENUE,
            venta({ orderDiscountId: 'desc-renglon-d4-id', performedBy: 'sesion-1', aprobacionDelDescuento: { porPin: 'sv-g' } }),
          ),
        ).rejects.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
      } finally {
        delete catalogo['desc-renglon-d4-id']
      }
    })

    it('🔴 T7 (Codex B r2 #2): el descuento BORRADO antes de cobrar: su PIN no firma el importe libre; el del manual sí', async () => {
      baseEnMemoria()
      const [f] = tablaDePines([pin('p', 'desc-borrado')])
      await expect(createOrderWithItems(VENUE, conEtiqueta('desc-borrado'))).rejects.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
      expect(f.consumedAt).toBeNull()
      const db = baseEnMemoria()
      tablaDePines([pin('p', 'manual')])
      const creada = await createOrderWithItems(VENUE, conEtiqueta('desc-borrado'))
      expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ amount: 10, authorizedById: 'sv-gerente' })
      // Codex código r1 #3: la bitácora dice lo que se escribió (manual), no el id borrado que pidió el cuerpo.
      expect(bitacora('DISCOUNT_APPLIED')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ discountId: null, autorizadoPor: 'sv-gerente' }) }),
      ])
    })

    it('🔴 T5: el PIN que gastó una venta (anulada o no) no sirve para la que se rehace: 403 «ya se usó» que lo dice', async () => {
      baseEnMemoria()
      tablaDePines([pin('p', LIBRE, { consumedAt: new Date(), consumedRoute: 'venta:anulada-1' })])
      await expect(createOrderWithItems(VENUE, conEtiqueta(LIBRE))).rejects.toMatchObject({
        statusCode: 403,
        code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION',
        message: expect.stringContaining('también si se canceló'),
      })
    })

    it('🔴 T6 (Codex B r2 #3): el gerente QUITADO del negocio (o dado de baja) no autoriza: en línea 403, de la cola marcada', async () => {
      baseEnMemoria()
      const [f] = tablaDePines([pin('p', 'manual')], [], ['sv-gerente'])
      // QA en API (5-dic): no dice «ya se usó» (no es cierto); dice que el gerente ya no está activo.
      await expect(createOrderWithItems(VENUE, conDescuento({ autorizacionDelDescuento: 'p' }))).rejects.toMatchObject({
        statusCode: 403,
        code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION',
        message: expect.stringContaining('ya no está activo'),
      })
      const db = baseEnMemoria()
      f.consumedAt = null
      f.consumedRoute = null
      tablaDePines([f], [], ['sv-gerente'])
      const creada = await createOrderWithItems(
        VENUE,
        conDescuento({ autorizacionDelDescuento: 'p', isOfflineReplay: true, externalId: 'cola-quitado' }),
      )
      expect(db.descuentos.find(d => d.orderId === creada.id)?.authorizedById ?? null).toBeNull()
      expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toHaveLength(1)
      // Codex código r2 #3: lo que no autorizó no queda gastado por esa venta.
      expect(f).toMatchObject({ consumedAt: null, consumedRoute: null })
    })

    it('🔴 T11 (Codex código r1 #1): el gerente QUITADO que aprobó por D4 no aprueba: en línea 403; de la cola entra sin su firma', async () => {
      baseEnMemoria()
      tablaDePines([], [], ['sv-g'])
      const d4 = { orderDiscountId: APROBACION, performedBy: 'sesion-1', aprobacionDelDescuento: { porPin: 'sv-g' } }
      await expect(createOrderWithItems(VENUE, venta(d4))).rejects.toMatchObject({
        statusCode: 403,
        message: expect.stringContaining('ya no está activo'),
      })
      const db = baseEnMemoria()
      tablaDePines([], [], ['sv-g'])
      const creada = await createOrderWithItems(VENUE, venta({ ...d4, isOfflineReplay: true, externalId: 'cola-d4-quitado' }))
      const fila = db.descuentos.find(d => d.orderId === creada.id)
      expect(fila).toMatchObject({ discountId: APROBACION })
      expect(fila?.authorizedById ?? null).toBeNull()
      // El gerente activo sí aprueba (control).
      baseEnMemoria()
      tablaDePines([])
      await expect(createOrderWithItems(VENUE, venta(d4))).resolves.toBeDefined()
    })

    it('🔴 T12 (Codex código r1 #2): de la cola, si un renglón ya trae el descuento de la etiqueta, la cuenta es manual y su PIN no se gasta', async () => {
      catalogo['desc-x'] = { ...catalogo[LIBRE], id: 'desc-x', scope: 'ITEM' }
      prismaMock.discount.findMany.mockImplementation(async ({ where }: any) =>
        (where.id.in as string[])
          .map(id => catalogo[id])
          .filter(Boolean)
          .map(d => ({ ...d, value: new Prisma.Decimal(d.value) })),
      )
      try {
        const db = baseEnMemoria()
        const [f] = tablaDePines([pin('p', 'desc-x')])
        const creada = await createOrderWithItems(
          VENUE,
          conEtiqueta('desc-x', {
            items: [{ name: 'Otro importe', quantity: 1, unitPrice: 10000, discountId: 'desc-x' }],
            isOfflineReplay: true,
            externalId: 'cola-renglon-y-cuenta',
          }),
        )
        expect(f.consumedAt).toBeNull()
        const cuenta = db.descuentos.find(d => d.orderId === creada.id && d.name === 'Descuento de la cuenta')
        expect(cuenta?.authorizedById ?? null).toBeNull()
        // hz:2d85d6fc:D27: el del renglón tampoco trae PIN: se marca aparte del de la cuenta.
        expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED').map((l: any) => l.data.discountId)).toEqual(['desc-x', null])
      } finally {
        delete catalogo['desc-x']
      }
    })

    it('🔴 T13 (Codex código r1 #4): el PIN que vence mientras espera el candado del gerente ya no sirve (se mira después)', async () => {
      baseEnMemoria()
      tablaDePines([pin('p', 'manual', { expiresAt: new Date(Date.now() + 40) })])
      prismaMock.$executeRaw.mockImplementation((async () => {
        await new Promise(r => setTimeout(r, 80))
        return 0
      }) as any)
      try {
        await expect(createOrderWithItems(VENUE, conDescuento({ autorizacionDelDescuento: 'p' }))).rejects.toBeInstanceOf(
          DescuentoDeCuentaSinPermisoError,
        )
        // Codex código r2 #3: de la cola entra marcada y el PIN vencido no queda gastado por ella.
        baseEnMemoria()
        const [f] = tablaDePines([pin('p', 'manual', { expiresAt: new Date(Date.now() + 40) })])
        await createOrderWithItems(VENUE, conDescuento({ autorizacionDelDescuento: 'p', isOfflineReplay: true, externalId: 'cola-vencio' }))
        expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toHaveLength(1)
        expect(f).toMatchObject({ consumedAt: null, consumedRoute: null })
      } finally {
        prismaMock.$executeRaw.mockReset()
      }
    })

    it('🔴 T14 (Codex código r2 #4): con regalo autorizado por la cortesía y PIN de descuento de otro gerente, fila y bitácora dicen lo mismo', async () => {
      const db = baseEnMemoria()
      tablaDePines([pin('p', 'manual')])
      const creada = await createOrderWithItems(
        VENUE,
        conDescuento({ discount: 10000, autorizacionDelDescuento: 'p', canCompItems: true, regaloAutorizadoPor: 'sv-cortesia' }),
      )
      const fila = db.descuentos.find(d => d.orderId === creada.id)
      expect(fila).toMatchObject({ authorizedById: 'sv-cortesia' })
      expect(bitacora('DISCOUNT_APPLIED')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ autorizadoPor: 'sv-cortesia' }) }),
      ])
    })

    it('🔴 T6: el gerente QUITADO del PIN por encabezado tampoco autoriza (403)', async () => {
      baseEnMemoria()
      tablaDePines([], [], ['sv-gerente-2'])
      await expect(createOrderWithItems(VENUE, conDescuento({ descuentoDeCuentaAutorizadoPor: 'sv-gerente-2' }))).rejects.toBeInstanceOf(
        DescuentoDeCuentaSinPermisoError,
      )
    })
  })
})

describe('D6 · B v2 (Codex B r2 #3): Mesas — el gerente que autorizó tiene que seguir activo al escribir', () => {
  it('🔴 T6m: el gerente QUITADO (PIN por encabezado, de #847 o de la cortesía) → 403 y no escribe; uno activo queda en la fila', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    prismaMock.staffVenue.findMany.mockImplementation(async ({ where }: any) =>
      (where.id.in as string[])
        .filter(id => !(where.active === true && where.staff?.active === true && id === 'sv-quitado'))
        .map(id => ({ id })),
    )
    await expect(
      applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, {}, { autorizadoPor: 'sv-quitado' }),
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(cuenta.filas()).toEqual([])
    await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, {}, { autorizadoPor: 'sv-gerente' })
    expect(cuenta.filas()).toEqual([expect.objectContaining({ authorizedById: 'sv-gerente' })])
  })
})

describe('D21 · Mesas (Codex D13 r6 #1): el PIN de «Aplicar descuentos en TPV» sólo firma el descuento que lo pidió', () => {
  // D13-B: la cortesía del catálogo SIN tope regala la cuenta sin fila; aquí lleva tope para dejar la fila que se firma.
  // La ruta acredita D4 si CUALQUIER descuento del cuerpo pide aprobación; el escritor sólo lo usa como firma si ESE descuento la pide.
  it('🔴 una cortesía del catálogo (con permiso propio) no queda firmada por el gerente del PIN de otro descuento, ni se rechaza si ya no está', async () => {
    const db = baseEnMemoria()
    catalogo['desc-cortesia'] = {
      ...catalogo[LIBRE],
      id: 'desc-cortesia',
      name: 'Cortesía',
      type: 'COMP',
      value: 100,
      maxDiscountAmount: 1000,
    }
    try {
      const cuenta = await cuentaAbierta(db)
      prismaMock.staffVenue.findMany.mockImplementation(async ({ where }: any) =>
        (where.id.in as string[]).filter(id => id !== 'sv-otro-gerente').map(id => ({ id })),
      )
      await applyOrderDiscount(VENUE, cuenta.id, 'desc-cortesia', 'sesion-1', true, { porPin: 'sv-otro-gerente' })
      const [fila] = cuenta.filas()
      expect(fila).toMatchObject({ discountId: 'desc-cortesia', appliedById: 'sv-sesion-1' })
      expect(fila.authorizedById ?? null).toBeNull()
    } finally {
      delete catalogo['desc-cortesia']
    }
  })

  it('🔴 un descuento sin «Requiere aprobación» tampoco: la firma es la de SU PIN (autorizadoPor), nunca la de D4', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, { porPin: 'sv-otro-gerente' }, {}, { autorizadoPor: 'sv-gerente' })
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: LIBRE, authorizedById: 'sv-gerente' })])
    const otra = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, otra.id, LIBRE, 'sesion-1', false, { porPin: 'sv-otro-gerente' })
    expect(otra.filas()[0].authorizedById ?? null).toBeNull()
  })

  // Codex D21 r3 #3: la guardia se saltó «Aplicar descuentos» porque ESE descuento pedía aprobación (o regalaba); si el DUEÑO lo cambió
  // antes de que la transacción lo leyera, la fila entraría sin el permiso ni su firma. Se juzga con lo leído aquí.
  // Codex D21 r4 #1: si lo que dejó pasar a la guardia fue el PIN de un GERENTE (D4 o cortesía), ese gerente ya autorizó ESE descuento en
  // ESA cuenta (y lo que queda regala lo mismo o menos): entra con su firma. El teclado no se puede abrir dos veces en la misma petición.
  // Sólo con el permiso PROPIO de la sesión (sin PIN) se pide «Aplicar descuentos»: 403 con teclado, que esa petición sí abre.
  it('🔴 r4 #1: se saltó «Aplicar descuentos» por el PIN de D4 y el DUEÑO apagó la aprobación: entra firmada por ESE gerente', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(
      VENUE,
      cuenta.id,
      LIBRE,
      'sesion-1',
      false,
      { porPin: 'sv-gerente-d4' },
      {},
      { sinAplicarDescuentos: 'aprobacion' },
    )
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: LIBRE, authorizedById: 'sv-gerente-d4' })])
  })

  it('🔴 Codex r5 #1: si en la misma petición también pasó una cortesía, firma el gerente de D4 (el que dejó pasar ESE descuento)', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(
      VENUE,
      cuenta.id,
      LIBRE,
      'sesion-1',
      true,
      { porPin: 'sv-gerente-d4' },
      {},
      { sinAplicarDescuentos: 'aprobacion', autorizadoPor: 'sv-gerente-comp' },
    )
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: LIBRE, authorizedById: 'sv-gerente-d4' })])
  })

  it('🔴 r3 #3: se saltó «Aplicar descuentos» por la aprobación PROPIA (sin PIN) y el DUEÑO la apagó: 403 (teclado) y la cuenta no cambia', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    await expect(
      applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, {}, {}, { sinAplicarDescuentos: 'aprobacion' }),
    ).rejects.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
    expect(cuenta.filas()).toEqual([])
  })

  it('🔴 r4 #1: se saltó por el PIN de la cortesía y el DUEÑO la cambió a un %: entra firmada por el gerente de la cortesía', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(
      VENUE,
      cuenta.id,
      LIBRE,
      'sesion-1',
      true,
      undefined,
      {},
      { autorizadoPor: 'sv-gerente-comp', sinAplicarDescuentos: 'cortesia' },
    )
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: LIBRE, authorizedById: 'sv-gerente-comp' })])
  })

  it('🔴 r3 #3: se saltó por la cortesía PROPIA (sin PIN) y el DUEÑO la cambió a un %: 403 y la cuenta no cambia', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    await expect(
      applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', true, { porPin: 'sv-gerente' }, {}, { sinAplicarDescuentos: 'cortesia' }),
    ).rejects.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
    expect(cuenta.filas()).toEqual([])
  })

  it('🔴 r4 #1: el gerente del PIN que ya no está activo no firma: 403 y la cuenta no cambia', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    prismaMock.staffVenue.findMany.mockImplementation(async ({ where }: any) =>
      (where.id.in as string[]).filter(id => !(where.active === true && id === 'sv-gerente-d4')).map(id => ({ id })),
    )
    await expect(
      applyOrderDiscount(
        VENUE,
        cuenta.id,
        LIBRE,
        'sesion-1',
        false,
        { porPin: 'sv-gerente-d4' },
        {},
        { sinAplicarDescuentos: 'aprobacion' },
      ),
    ).rejects.toBeInstanceOf(GerenteQueAutorizoNoActivoError)
    expect(cuenta.filas()).toEqual([])
  })

  it('regresión r3 #3: si ESE descuento sigue pidiendo aprobación (o sigue siendo cortesía), entra como siempre', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(
      VENUE,
      cuenta.id,
      APROBACION,
      'sesion-1',
      false,
      { porPin: 'sv-gerente-d4' },
      {},
      { sinAplicarDescuentos: 'aprobacion' },
    )
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: APROBACION, authorizedById: 'sv-gerente-d4' })])
    catalogo['desc-cortesia'] = {
      ...catalogo[LIBRE],
      id: 'desc-cortesia',
      name: 'Cortesía',
      type: 'COMP',
      value: 100,
      maxDiscountAmount: 1000,
    }
    try {
      const otra = await cuentaAbierta(db)
      await applyOrderDiscount(VENUE, otra.id, 'desc-cortesia', 'sesion-1', true, undefined, {}, { sinAplicarDescuentos: 'cortesia' })
      expect(otra.filas()).toEqual([expect.objectContaining({ discountId: 'desc-cortesia' })])
    } finally {
      delete catalogo['desc-cortesia']
    }
  })
})

describe('D21 · el PIN del descuento de cuenta vale para ESE carrito y ESE valor (hz:a3cf9914:D21)', () => {
  const CARRITO = '6f1c2a8e-1234-4abc-9def-0123456789ab'
  const OTRO_CARRITO = '0a0a0a0a-1234-4abc-9def-0123456789ab'
  const SIETE_DIAS = 7 * 24 * 3600_000
  const bitacora = (accion: string) =>
    (prismaMock.activityLog.create as jest.Mock).mock.calls.map(c => c[0].data).filter((d: Fila) => d.action === accion)
  /** El PIN que pide la caja nueva: `descuento-venta:<etiqueta>:<carrito>:<valor>`, vigente 7 días. */
  const pin = (token: string, etiqueta: string, valor: string, extra: Fila = {}): Fila => ({
    token,
    venueId: VENUE,
    permission: 'discounts:apply',
    operationKey: `descuento-venta:${etiqueta}:${CARRITO}:${valor}`,
    expiresAt: new Date(Date.now() + SIETE_DIAS),
    consumedAt: null,
    consumedRoute: null,
    authorizedById: 'sv-gerente',
    requestedById: 'sv-mesero',
    ...extra,
  })
  const tablaDePines = (filas: Fila[], inactivas: string[] = []) => {
    const cumple = (f: Fila, where: Fila) =>
      Object.entries(where).every(([k, v]) => (k === 'expiresAt' ? f.expiresAt > (v as { gt: Date }).gt : f[k] === v))
    prismaMock.permissionOverride.updateMany.mockImplementation(async ({ where, data }: any) => {
      const hits = filas.filter(f => cumple(f, where))
      hits.forEach(f => Object.assign(f, data))
      return { count: hits.length }
    })
    prismaMock.permissionOverride.findFirst.mockImplementation(async ({ where }: any) => filas.find(f => cumple(f, where)) ?? null)
    prismaMock.staffVenue.findMany.mockImplementation(async ({ where }: any) =>
      (where.id.in as string[]).filter(id => !(where.active === true && inactivas.includes(id))).map(id => ({ id })),
    )
    return filas
  }
  /** Venta de $100 (`subtotalDeLaCaja` 10000 ¢, el `subtotal` del cuerpo) con su descuento de cuenta libre, el PIN y el carrito que lo pidió. */
  const conPin = (extra: Fila = {}) =>
    venta({
      discount: 1000,
      subtotalDeLaCaja: 10000,
      performedBy: 'sesion-1',
      autorizacionDelDescuento: 'pin-1',
      ventaDelDescuento: CARRITO,
      ...extra,
    })
  const noCuadra = { statusCode: 403, code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION', message: expect.stringContaining('cambió') }

  it('🔴 S2 · mismo carrito y mismo valor: la venta lo gasta y la fila lleva al gerente', async () => {
    const db = baseEnMemoria()
    const [ficha] = tablaDePines([pin('pin-1', 'manual', 'm1000')])
    const creada = await createOrderWithItems(VENUE, conPin())
    expect(ficha).toMatchObject({ consumedAt: expect.any(Date), consumedRoute: `venta:${creada.id}` })
    expect(db.descuentos.filter(d => d.orderId === creada.id)).toEqual([
      expect.objectContaining({ amount: 10, appliedById: 'sv-mesero', authorizedById: 'sv-gerente' }),
    ])
    expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toEqual([])
  })

  it('🔴 S3 · el PIN de OTRO carrito, o sin decir de qué carrito: 403 propio y el PIN no se gasta', async () => {
    for (const extra of [{ ventaDelDescuento: OTRO_CARRITO }, { ventaDelDescuento: undefined }]) {
      baseEnMemoria()
      const [ficha] = tablaDePines([pin('pin-1', 'manual', 'm1000')])
      await expect(createOrderWithItems(VENUE, conPin(extra))).rejects.toMatchObject(noCuadra)
      expect(ficha.consumedAt).toBeNull()
    }
  })

  it('🔴 S4 · manual de $10 (m1000): $10 pasa; $10.01 no (el MESERO subió el monto después del PIN)', async () => {
    baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual', 'm1000')])
    await expect(createOrderWithItems(VENUE, conPin({ discount: 1001 }))).rejects.toMatchObject(noCuadra)
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual', 'm1000')])
    const creada = await createOrderWithItems(VENUE, conPin({ discount: 1000 }))
    expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ amount: 10, authorizedById: 'sv-gerente' })
  })

  it('🔴 S5 · 10 % (p100000) sobre el subtotal de la caja: hasta ⌈10 %⌉ + 1 ¢ pasa; más no; sin subtotal no cuadra', async () => {
    for (const [discount, pasa] of [
      [1000, true],
      [1001, true],
      [1002, false],
    ] as Array<[number, boolean]>) {
      baseEnMemoria()
      const [ficha] = tablaDePines([pin('pin-1', 'manual', 'p100000')])
      const intento = createOrderWithItems(VENUE, conPin({ discount }))
      if (pasa) await expect(intento).resolves.toBeTruthy()
      else await expect(intento).rejects.toMatchObject(noCuadra)
      expect(ficha.consumedAt !== null).toBe(pasa)
    }
    baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual', 'p100000')])
    await expect(createOrderWithItems(VENUE, conPin({ subtotalDeLaCaja: undefined }))).rejects.toMatchObject(noCuadra)
  })

  it('🔴 S5c · Codex r2 #1: el manual de 12.345649 % sobre $50,000 ($6,172.82) con la llave hacia arriba (p123457) pasa', async () => {
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual', 'p123457')])
    const creada = await createOrderWithItems(
      VENUE,
      conPin({ items: [{ name: 'Otro importe', quantity: 1, unitPrice: 5_000_000 }], subtotalDeLaCaja: 5_000_000, discount: 617_282 }),
    )
    expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ amount: 6172.82, authorizedById: 'sv-gerente' })
  })

  it('🔴 S5b · base decidida: el PIN acota lo que vio la caja; si el SERVIDOR calcula otra cuenta, se queda ese importe (recortado)', async () => {
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual', 'p100000')])
    // La caja veía $200 (precio de antes) y mandó su 10 % ($20); el SERVIDOR registra $100 de renglón: se queda $20, como B v2.
    const creada = await createOrderWithItems(VENUE, conPin({ subtotalDeLaCaja: 20000, discount: 2000 }))
    expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ amount: 20, authorizedById: 'sv-gerente' })
  })

  it('🔴 S6 · por id del catálogo: con el 10 % pasa; si el dueño lo cambió a 20 %, 403 propio', async () => {
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', LIBRE, 'p100000')])
    const creada = await createOrderWithItems(VENUE, conPin({ discount: 0, orderDiscountId: LIBRE }))
    expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ discountId: LIBRE, authorizedById: 'sv-gerente' })
    const antes = catalogo[LIBRE].value
    catalogo[LIBRE].value = 20
    try {
      baseEnMemoria()
      const [ficha] = tablaDePines([pin('pin-1', LIBRE, 'p100000')])
      await expect(createOrderWithItems(VENUE, conPin({ discount: 0, orderDiscountId: LIBRE }))).rejects.toMatchObject(noCuadra)
      expect(ficha.consumedAt).toBeNull()
    } finally {
      catalogo[LIBRE].value = antes
    }
  })

  it('🔴 S7 · gerente quitado: no autoriza y el PIN queda sin gastar (B v2 r2 #3)', async () => {
    baseEnMemoria()
    const [ficha] = tablaDePines([pin('pin-1', 'manual', 'm1000')], ['sv-gerente'])
    await expect(createOrderWithItems(VENUE, conPin())).rejects.toMatchObject({
      statusCode: 403,
      code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION',
      message: expect.stringContaining('ya no está activo'),
    })
    expect(ficha.consumedAt).toBeNull()
  })

  it('🔴 S9 · el PIN de OTRO descuento (llave nueva con otra etiqueta): 403 con teclado', async () => {
    baseEnMemoria()
    const [ficha] = tablaDePines([pin('pin-1', APROBACION, 'p100000')])
    await expect(createOrderWithItems(VENUE, conPin())).rejects.toBeInstanceOf(DescuentoDeCuentaSinPermisoError)
    expect(ficha.consumedAt).toBeNull()
  })

  it('🔴 S11 · de la cola, otro carrito o importe mayor: entra marcada (ya se cobró) y el PIN no se gasta', async () => {
    for (const extra of [{ ventaDelDescuento: OTRO_CARRITO }, { discount: 1500 }]) {
      const db = baseEnMemoria()
      const [ficha] = tablaDePines([pin('pin-1', 'manual', 'm1000')])
      const creada = await createOrderWithItems(
        VENUE,
        conPin({ isOfflineReplay: true, externalId: `cola-${extra.discount ?? 'x'}`, ...extra }),
      )
      const [fila] = db.descuentos.filter(d => d.orderId === creada.id)
      expect(fila.authorizedById ?? null).toBeNull()
      expect(ficha.consumedAt).toBeNull()
      expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toEqual([expect.objectContaining({ entityId: creada.id })])
      ;(prismaMock.activityLog.create as jest.Mock).mockClear()
    }
  })

  it('🔴 S11b · Codex r2 #3: de la cola con el 10 % cobrado y el catálogo ya en 20 %: entra con su gerente', async () => {
    const antes = catalogo[LIBRE].value
    catalogo[LIBRE].value = 20
    try {
      const db = baseEnMemoria()
      tablaDePines([pin('pin-1', LIBRE, 'p100000')])
      const creada = await createOrderWithItems(
        VENUE,
        conPin({ descuentoDeCatalogoId: LIBRE, isOfflineReplay: true, externalId: 'cola-catalogo' }),
      )
      expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ amount: 10, authorizedById: 'sv-gerente' })
      expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toEqual([])
    } finally {
      catalogo[LIBRE].value = antes
    }
  })

  it('🔴 S12 · anular no lo devuelve (B v2): el MISMO carrito con el PIN ya gastado da «ya se usó»; de la cola, marcada', async () => {
    baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual', 'm1000', { consumedAt: new Date(), consumedRoute: 'venta:anulada' })])
    await expect(createOrderWithItems(VENUE, conPin())).rejects.toMatchObject({
      statusCode: 403,
      code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION',
      message: expect.stringContaining('ya se usó'),
    })
    const db = baseEnMemoria()
    tablaDePines([pin('pin-1', 'manual', 'm1000', { consumedAt: new Date(), consumedRoute: 'venta:anulada' })])
    const creada = await createOrderWithItems(VENUE, conPin({ isOfflineReplay: true, externalId: 'cola-gastado' }))
    expect(db.descuentos.find(d => d.orderId === creada.id)?.authorizedById ?? null).toBeNull()
  })

  it('S8 · la llave de las cajas de hoy (descuento-cuenta:<etiqueta>) sigue como B v2: se gasta sin carrito ni valor', async () => {
    const db = baseEnMemoria()
    const [ficha] = tablaDePines([{ ...pin('pin-1', 'manual', 'm1000'), operationKey: 'descuento-cuenta:manual' }])
    const creada = await createOrderWithItems(VENUE, conPin({ ventaDelDescuento: undefined, discount: 4000 }))
    expect(ficha.consumedRoute).toBe(`venta:${creada.id}`)
    expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ amount: 40, authorizedById: 'sv-gerente' })
  })

  it('el cuerpo: `ventaDelDescuento` y `subtotal` llegan al servicio (y uno mal formado no)', () => {
    const leer = (extra: Fila) =>
      leerVentaDeMostrador(
        { staffId: 'staff-1', items: [{ name: 'Otro importe', quantity: 1, unitPrice: 10000 }], ...extra },
        {
          conPropinaDeOrden: true,
          venueId: VENUE,
          usuario: 'staff-1',
        },
      ) as { input: Fila }
    expect(leer({ ventaDelDescuento: CARRITO, subtotal: 10000 }).input).toMatchObject({
      ventaDelDescuento: CARRITO,
      subtotalDeLaCaja: 10000,
    })
    const malos = leer({ ventaDelDescuento: 'con espacio', subtotal: -1 }).input
    expect(malos.ventaDelDescuento).toBeUndefined()
    expect(malos.subtotalDeLaCaja).toBeUndefined()
  })
})

describe('hz:6d7988af:D5 (founder, 7-dic, «B») · el reenvío por la COLA de un descuento que ya rebaja una cuenta con abono o pagada', () => {
  const MARCADA = { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo: true, renglones: {}, deValeV7: true }
  const contar = (db: ReturnType<typeof baseEnMemoria>) =>
    prismaMock.orderDiscount.count.mockImplementation(async ({ where }: any) => {
      const { reparto, amount, ...resto } = where
      return db.descuentos.filter(
        d =>
          coincide(d, resto) &&
          (!reparto || (reparto.path?.[0] === 'deValeV7' && d.reparto?.deValeV7 === reparto.equals)) &&
          (amount === undefined || Number(d.amount) > amount.gt),
      ).length
    })
  const cola = () => ({ enLaCola: true, horaDelToque: new Date() })
  /** La TPV lo aplicó en línea (su ruta no revisa el abono), se perdió la respuesta y después la cuenta recibió un abono o se pagó. */
  async function cuentaCon(estado: 'PARTIAL' | 'PAID', fila?: Fila) {
    const db = baseEnMemoria()
    contar(db)
    const cuenta = await cuentaAbierta(db)
    if (fila) db.descuentos.push({ orderId: cuenta.id, appliedToItemIds: [], reparto: null, ...fila })
    Object.assign(db.ordenes().find(o => o.id === cuenta.id)!, { paymentStatus: estado, paidAmount: estado === 'PAID' ? 90 : 20 })
    // D1: el abono se lee de los cobros registrados (`tieneAbonoEnTx`).
    prismaMock.payment.groupBy.mockResolvedValue([
      { type: 'REGULAR', _sum: { amount: estado === 'PAID' ? 90 : 20, tipAmount: 0 } },
    ] as never)
    return cuenta
  }

  it.each([
    ['con abono', 'PARTIAL', LIBRE],
    ['pagada', 'PAID', LIBRE],
    ['con abono, descuento por producto', 'PARTIAL', POR_PRODUCTO],
  ] as const)(
    '🔴 cuenta %s con el descuento ya rebajando: «ya aplicado» CON código (la cola lo contesta hecho), sin escribir',
    async (_c, estado, id) => {
      const cuenta = await cuentaCon(estado, { id: 'od-real', discountId: id, amount: 10 })

      await expect(applyOrderDiscount(VENUE, cuenta.id, id, 'sesion-1', false, undefined, {}, cola())).rejects.toMatchObject({
        message: 'Ese descuento ya está aplicado a la cuenta',
        code: 'DESCUENTO_YA_APLICADO',
        statusCode: 400,
      })
      expect(cuenta.filas()).toHaveLength(1)
    },
  )

  it.each([
    ['no está', undefined],
    ['sólo está la marca de un cobro de vales V7', { id: 'od-vale', discountId: LIBRE, amount: 15, reparto: MARCADA }],
    ['su fila quedó en $0 (no rebaja nada)', { id: 'od-cero', discountId: LIBRE, amount: 0 }],
  ] as const)(
    'control: cuenta con abono en la que el descuento %s: «primero devuelve el pago» con su código propio, sin el de «ya está»',
    async (_c, fila) => {
      const cuenta = await cuentaCon('PARTIAL', fila)

      const error = await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, {}, cola()).catch(e => e)

      expect(error).toMatchObject({
        message: 'Esta cuenta ya tiene un pago: el descuento se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.',
        statusCode: 400,
      })
      // D1 (Codex r3 #7): el rechazo trae su código estable, distinto de «ya está» (la cola lo cuarentena, no lo da por hecho).
      expect(error.code).toBe('CUENTA_CON_ABONO')
      expect(cuenta.filas()).toHaveLength(fila ? 1 : 0)
    },
  )

  // D1 (Codex r5 #3): el abono se devolvió completo (la cabecera sigue en PARTIAL) y el dueño desactivó el descuento después: el reenvío
  // de lo que ya rebaja la cuenta sigue saliendo «ya está», como en develop, y no «inactivo».
  it('🔴 D1: abono devuelto y descuento desactivado: el reenvío por la cola de lo que ya rebaja sigue siendo «ya aplicado»', async () => {
    const cuenta = await cuentaCon('PARTIAL', { id: 'od-real', discountId: LIBRE, amount: 10 })
    prismaMock.payment.groupBy.mockResolvedValue([] as never)
    const antes = catalogo[LIBRE]
    catalogo[LIBRE] = { ...antes, active: false }
    try {
      const error = await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, {}, cola()).catch(e => e)
      expect(error).toMatchObject({ code: 'DESCUENTO_YA_APLICADO' })
      expect(cuenta.filas()).toHaveLength(1)
    } finally {
      catalogo[LIBRE] = antes
    }
  })

  // Codex r8 #2, r9 #1 y #2: el «¿ya está?» es UNA lectura (una foto). Con dos conteos, una fila que ganaba o perdía su `discountId`
  // entre los dos (sin el candado de la cuenta) daba una respuesta falsa.
  it('🔴 el «¿ya está?» es una sola lectura, sin conteos', async () => {
    const cuenta = await cuentaCon('PARTIAL', { id: 'od-real', discountId: LIBRE, amount: 10 })
    prismaMock.orderDiscount.count.mockClear()
    const lecturas = () =>
      prismaMock.$queryRaw.mock.calls.filter(([sql]: any[]) => Array.isArray(sql) && sql.join('?').includes('FROM "OrderDiscount"')).length
    const antes = lecturas()

    await expect(applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, {}, cola())).rejects.toMatchObject({
      code: 'DESCUENTO_YA_APLICADO',
    })
    expect(lecturas() - antes).toBe(1)
    expect(prismaMock.orderDiscount.count).not.toHaveBeenCalled()
  })

  // Codex r8 #3, r9 #3: la lectura nueva no puede detener la cola. Si la tabla está ocupada y vence su tope de 200 ms, sale el rechazo
  // de siempre (como `develop`); un vencimiento de la TRANSACCIÓN sigue subiendo (la cola lo reintenta).
  const conLectura = (error: Error) => {
    const base = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation(async (sql: any, ...v: any[]) => {
      if (Array.isArray(sql) && sql.join('?').includes('FROM "OrderDiscount"')) throw error
      return base(sql, ...v)
    })
  }

  it('🔴 la lectura con la tabla ocupada vence su tope: el rechazo de siempre, sin el código de «ya está»', async () => {
    const cuenta = await cuentaCon('PARTIAL', { id: 'od-real', discountId: LIBRE, amount: 10 })
    conLectura(Object.assign(new Error('canceling statement due to statement timeout'), { meta: { code: '57014' } }))

    const error = await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, {}, cola()).catch(e => e)

    expect(prismaMock.$executeRaw).toHaveBeenCalled()
    expect(error).toMatchObject({
      message: 'Esta cuenta ya tiene un pago: el descuento se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.',
      statusCode: 400,
    })
    // D1 (Codex r3 #7): el rechazo trae su código estable, distinto de «ya está» (la cola lo cuarentena, no lo da por hecho).
    expect(error.code).toBe('CUENTA_CON_ABONO')
  })

  it('regresión: un vencimiento de la transacción (P2028) no se traga: sube tal cual', async () => {
    const cuenta = await cuentaCon('PARTIAL', { id: 'od-real', discountId: LIBRE, amount: 10 })
    // Codex r10 #2: el mensaje de Prisma trae los milisegundos; «57014 ms» no es el código 57014 de Postgres.
    const p2028 = new Prisma.PrismaClientKnownRequestError(
      'Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 15000 ms, however 57014 ms passed since the start of the transaction.',
      { code: 'P2028', clientVersion: '6.19.3' },
    )
    conLectura(p2028)

    await expect(applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, {}, cola())).rejects.toBe(p2028)
  })

  it('regresión: EN LÍNEA (sin la cola), la cuenta con abono sigue con «ya pagada» aunque el descuento ya esté', async () => {
    const cuenta = await cuentaCon('PARTIAL', { id: 'od-real', discountId: LIBRE, amount: 10 })

    const error = await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1').catch(e => e)

    expect(error).toMatchObject({
      message: 'Esta cuenta ya tiene un pago: el descuento se pone antes de cobrar. Para ponerlo ahora, primero devuelve el pago.',
      statusCode: 400,
    })
    // D1 (Codex r3 #7): el rechazo trae su código estable, distinto de «ya está» (la cola lo cuarentena, no lo da por hecho).
    expect(error.code).toBe('CUENTA_CON_ABONO')
  })
})
