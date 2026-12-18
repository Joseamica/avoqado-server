/**
 * 🔴 DINERO. El descuento de CUENTA que el cajero puso al crear la venta tiene que
 * sobrevivir a cualquier recálculo posterior de la orden.
 *
 * El POS manda ese descuento como un número suelto (`discount`, centavos) al crear la
 * orden. Antes `createOrderWithItems` lo guardaba SÓLO en la cabecera (`Order.discountAmount`),
 * y `recalculateOrderTotals` reconstruye la cabecera desde las filas `OrderDiscount`
 * (el número suelto sólo cuenta cuando NO hay ninguna fila). En cuanto alguien agregaba
 * una fila —el premio de la cartilla al crear la venta, otro descuento después— el
 * descuento de cuenta desaparecía: la orden decía que el cliente debía MÁS de lo que el
 * negocio quiso cobrarle.
 *
 * Estas pruebas NO miden `Order.total`, porque su relación con la propina es otra pregunta:
 * el founder decidió no tocarla todavía (2026-09-27), así que se conserva la de hoy por
 * camino — la venta nueva guarda el total CON propina y los recálculos posteriores SIN
 * ella. Miden lo que no depende de eso: el descuento guardado y si la cuenta cierra cuando
 * el cliente paga lo que el negocio le quiso cobrar (`computeOrderBalance`, el mismo
 * cálculo que usa el cobro).
 *
 * La base es un doble EN MEMORIA con estado (no respuestas enlatadas): la creación, el
 * canje y el recálculo reales escriben y leen las mismas filas, que es donde vive el
 * defecto.
 *
 * Arreglado en el bloque B2 (1-oct): el descuento de cuenta es su propia fila `OrderDiscount`.
 * El defecto se reprodujo en rojo el 2026-09-27 (descuento guardado 30 en vez de 50, y 10 en
 * vez de 30); las dos pruebas 🔴 iban con `it.failing` y B2 las volteó a `it`. Si el doble se
 * rompiera, las pruebas de regresión —mismo doble, en verde— lo delatan.
 */
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))
// D652: el aviso al dueño sale después del commit; aquí sólo se mira que se pida.
jest.mock('@/services/mobile/avisoDeVentaSinRed', () => ({
  ...jest.requireActual('@/services/mobile/avisoDeVentaSinRed'),
  avisarVentaSinRed: jest.fn().mockResolvedValue(undefined),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))

import { applyOrderDiscount, createOrderWithItems } from '@/services/mobile/order.mobile.service'
import { computeOrderBalance } from '@/services/shared/orderBalance'
import { avisarVentaSinRed } from '@/services/mobile/avisoDeVentaSinRed'
import { prismaMock } from '../../../__helpers__/setup'

type Fila = Record<string, any>

const VENUE = 'venue-1'
const CLIENTE = 'cliente-1'
const PREMIO = 'premio-1'
const DESCUENTO_10 = 'descuento-10'

/** Prisma.Decimal → número; lo demás tal cual. */
const aNumero = (v: any) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : v)

/** Igualdad simple sobre las llaves del `where`. Un operador (`in`, `gt`…) truena: el doble no finge soportarlo. */
function coincide(fila: Fila, where: Fila = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
      throw new Error(`doble en memoria: operador no soportado en where.${k}`)
    }
    return fila[k] === v
  })
}

function baseEnMemoria() {
  const ordenes = new Map<string, Fila>()
  const renglones: Fila[] = []
  const descuentos: Fila[] = []
  const premios: Fila[] = []
  let seq = 0
  const nuevoId = (p: string) => `${p}-${++seq}`
  const plano = (o: Fila) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, aNumero(v)]))
  const conRenglones = (o: Fila) => ({
    ...o,
    items: renglones.filter(r => r.orderId === o.id).map(r => ({ ...r, product: null, modifiers: [] })),
    promotions: [],
  })

  const buscarOrden = async ({ where }: any) => {
    if (where.venueId_externalId) {
      // D652: la llave de la venta (`@@unique([venueId, externalId])`), para el reintento.
      const { venueId, externalId } = where.venueId_externalId
      const o = [...ordenes.values()].find(x => x.venueId === venueId && x.externalId === externalId)
      return o ? conRenglones(o) : null
    }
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
    const o = ordenes.get(where.id)
    if (!o) throw new Error(`doble en memoria: no existe la orden ${where.id}`)
    for (const [k, v] of Object.entries(data as Fila)) {
      o[k] = k === 'version' && typeof v === 'object' ? (o.version ?? 0) + v.increment : aNumero(v)
    }
    return conRenglones(o)
  })
  // El candado de la orden (`lockExistingOrderForPayment`) es un SELECT … FOR UPDATE crudo.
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
    // D652: el candado de la llave de la venta (`candadoDeLaLlave`, un `Prisma.Sql`); en memoria no hay concurrencia que serializar.
    if (!Array.isArray(strings) && String((strings as any)?.sql).includes('pg_advisory_xact_lock')) return [{ pg_advisory_xact_lock: '' }]
    // hz:575c6f3a:D1: canjear el premio revisa bajo candado que la clienta siga viva (`exigirClienteVivo`).
    if (sqlD19.includes('FROM "Customer"') && sqlD19.includes('FOR SHARE')) return [{ active: true }]
    if (!strings.join('?').includes('FOR UPDATE')) throw new Error('doble en memoria: $queryRaw no soportado')
    const [orderId, venueId] = valores
    const o = ordenes.get(orderId)
    return o && o.venueId === venueId ? [{ id: orderId }] : []
  })

  prismaMock.orderItem.findMany.mockImplementation(async ({ where }: any) => renglones.filter(r => coincide(r, where)))
  prismaMock.orderServiceCharge.findMany.mockResolvedValue([])
  // D1 (hz:bfdfe409:D1): el descuento pregunta por el abono leyendo los cobros (`payment.groupBy`); aquí la cuenta no tiene ninguno.
  prismaMock.payment.groupBy.mockResolvedValue([] as never)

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

  prismaMock.stampReward.findFirst.mockImplementation(async ({ where }: any) => premios.find(p => coincide(p, where)) ?? null)
  prismaMock.stampReward.updateMany.mockImplementation(async ({ where, data }: any) => {
    const hits = premios.filter(p => coincide(p, where))
    hits.forEach(p => Object.assign(p, data))
    return { count: hits.length }
  })
  prismaMock.stampReward.update.mockImplementation(async ({ where, data }: any) => {
    const p = premios.find(x => x.id === where.id)
    Object.assign(p!, data)
    return p
  })

  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE, name: 'Café de prueba', salesEnabled: true })
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: VENUE, active: true, staff: {} })
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.customer.findUnique.mockResolvedValue({ id: CLIENTE, venueId: VENUE, firstName: 'Ana', lastName: 'López', phone: null })
  // D19 (encargo 01765a): el descuento de cuenta de la mesa suma su uso (el tope lo prueba topeDeUsos.descuentoDeCuenta.test.ts).
  prismaMock.discount.findFirst.mockImplementation(async ({ where }: any) =>
    where.id === DESCUENTO_10 && where.venueId === VENUE
      ? { id: DESCUENTO_10, venueId: VENUE, name: '10% cliente frecuente', type: 'PERCENTAGE', value: 10, scope: 'ORDER', active: true }
      : null,
  )

  premios.push({
    id: PREMIO,
    stampCardId: 'cartilla-1',
    venueId: VENUE,
    customerId: CLIENTE,
    status: 'PENDING',
    rewardType: 'FIXED_AMOUNT',
    rewardValue: 30,
    rewardProductId: null,
    rewardLabel: '$30 de premio',
    expiresAt: null,
    orderDiscountId: null,
  })

  return {
    orden: (id: string) => ordenes.get(id)!,
    descuentos,
    descuentosDe: (orderId: string) => descuentos.filter(d => d.orderId === orderId),
  }
}

/** Una venta de $100 en una sola línea «Otro importe», con propina de $5. */
const venta = (extra: Fila = {}) =>
  ({
    staffId: 'staff-1',
    items: [{ name: 'Otro importe', quantity: 1, unitPrice: 10000 }],
    tip: 500,
    // D6 · B: la sesión tiene `discounts:apply` (el escritor juzga el descuento de cuenta).
    descuentoConPermisoPropio: true,
    ...extra,
  }) as any

/** ¿La cuenta queda PAGADA si el cliente paga `mercancia` + `propina` (pesos)? El mismo cálculo que usa el cobro. */
function cierraCon(orden: Fila, mercancia: number, propina: number) {
  return computeOrderBalance(orden as any, [{ amount: mercancia, tipAmount: propina, type: 'REGULAR' }])
}

// Cada escenario va en DOS pruebas: una normal que exige que el escenario de verdad ocurrió
// (si el doble o la venta se rompen, truena en rojo) y la 🔴 que sólo lee su resultado. Así
// la 🔴 no se confunde con algo AJENO que tronó antes de llegar al descuento — medido, cuando
// iba con `it.failing`: una columna nueva de otra sesión la hizo pasar en falso.
describe('el descuento de CUENTA sobrevive a los recálculos de la orden', () => {
  describe('premio de la cartilla canjeado al crear la venta', () => {
    let db: ReturnType<typeof baseEnMemoria>
    let ordenId: string

    beforeAll(() => {
      db = baseEnMemoria()
    })

    it('la venta nace con el descuento de cuenta y el premio aplicado', async () => {
      const creada = await createOrderWithItems(VENUE, venta({ discount: 2000, customerId: CLIENTE, stampRewardId: PREMIO }))

      expect((creada as any).stampReward).toEqual(expect.objectContaining({ applied: true, discountAmount: 30 }))
      ordenId = creada.id
    })

    it('🔴 el premio NO borra el descuento de cuenta', () => {
      // $100 − $20 de descuento de cuenta − $30 de premio = $50 de mercancía (+ $5 de propina aparte).
      const orden = db.orden(ordenId)
      expect(orden.discountAmount).toBe(50)
      // Lo que el cajero cobra según su carrito cierra la cuenta, sin saldo fantasma.
      const saldo = cierraCon(orden, 50, 5)
      expect(saldo.remainingBalance.toNumber()).toBe(0)
      expect(saldo.isFullyPaid).toBe(true)
      // B2: el premio FIJO es una fila de CUENTA con promociones, repartida por el recálculo de su canje.
      const premio = db.descuentosDe(ordenId).find(d => d.name === '$30 de premio')
      expect(premio?.reparto).toMatchObject({ alcance: 'CUENTA', conPromociones: true, renglones: { 'renglon-2': 3000 } })
    })
  })

  describe('otro descuento aplicado después', () => {
    let db: ReturnType<typeof baseEnMemoria>
    let ordenId: string

    beforeAll(() => {
      db = baseEnMemoria()
    })

    it('el segundo descuento se aplica sobre la venta con descuento de cuenta', async () => {
      const creada = await createOrderWithItems(VENUE, venta({ discount: 2000 }))
      const aplicado = await applyOrderDiscount(VENUE, creada.id, DESCUENTO_10, 'staff-1')

      expect(aplicado.amount).toBe(10)
      ordenId = creada.id
    })

    it('🔴 el segundo descuento NO borra el descuento de cuenta', () => {
      // $100 − $20 de cuenta − 10% ($10, sobre la mercancía) = $70 de mercancía.
      const orden = db.orden(ordenId)
      expect(orden.discountAmount).toBe(30)
      const saldo = cierraCon(orden, 70, 5)
      expect(saldo.remainingBalance.toNumber()).toBe(0)
      expect(saldo.isFullyPaid).toBe(true)
    })
  })

  // ── Regresión: lo que hoy funciona tiene que seguir igual ────────────────────
  it('sin descuento de cuenta, el premio baja la cuenta como hoy', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, venta({ customerId: CLIENTE, stampRewardId: PREMIO }))

    const orden = db.orden(creada.id)
    expect(orden.discountAmount).toBe(30)
    expect(cierraCon(orden, 70, 5).isFullyPaid).toBe(true)
  })

  it('sin nada más que el descuento de cuenta, la venta nace como hoy', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, venta({ discount: 2000 }))

    const orden = db.orden(creada.id)
    expect(orden.discountAmount).toBe(20)
    expect(cierraCon(orden, 80, 5).isFullyPaid).toBe(true)
  })
})

describe('el descuento de cuenta es su propia fila, con su reparto', () => {
  it('nace como fila FIJA de CUENTA y queda repartida sobre la venta', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, venta({ discount: 2000 }))
    const [fila] = db.descuentosDe(creada.id)
    expect(fila).toMatchObject({ type: 'FIXED_AMOUNT', name: 'Descuento de la cuenta', amount: 20, isManual: true, appliedById: 'sv-1' })
    expect(fila.reparto).toEqual({
      v: 1,
      alcance: 'CUENTA',
      conPromociones: true,
      espejo: false,
      renglones: { 'renglon-2': 2000 },
      sobreLoRebajado: true,
    })
    expect(db.orden(creada.id).discountAmount).toBe(20) // cabecera de hoy
  })
  it('un % aplicado después toma la regla del recálculo; la fila de cuenta conserva la suya, sin pasar la capacidad', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, venta({ discount: 2000 }))
    await applyOrderDiscount(VENUE, creada.id, DESCUENTO_10, 'staff-1')
    const [cuenta, diez] = db.descuentosDe(creada.id)
    expect(cuenta.reparto).toMatchObject({ alcance: 'CUENTA', conPromociones: true, renglones: { 'renglon-2': 2000 } })
    expect(diez).toMatchObject({ amount: 10, reparto: { alcance: 'CUENTA', conPromociones: false, renglones: { 'renglon-2': 1000 } } })
  })
  it('sin descuento de cuenta no se crea ninguna fila (regresión)', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, venta())
    expect(db.descuentosDe(creada.id)).toEqual([])
  })
})

// Deuda del 30-oct (revisión de D13): en una mesa el tope del catálogo (`maxDiscountAmount`) sólo topaba los %. Un fijo o una
// cortesía con tope descontaban de más. El tope vale para CUALQUIER tipo, como `calculateDiscountPesos` y el motor; el recálculo
// conserva el importe de un fijo, así que basta topar al aplicarlo.
describe('el tope del catálogo vale para cualquier tipo de descuento de cuenta en la mesa', () => {
  const conDescuento = (d: Fila) => {
    const db = baseEnMemoria()
    prismaMock.discount.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === d.id && where.venueId === VENUE ? { venueId: VENUE, scope: 'ORDER', active: true, maxDiscountAmount: null, ...d } : null,
    )
    return db
  }

  it('🔴 fijo de $30 con tope de $10 sobre $100 → descuenta $10', async () => {
    const db = conDescuento({ id: 'fijo-30-tope-10', name: '$30 tope 10', type: 'FIXED_AMOUNT', value: 30, maxDiscountAmount: 10 })
    const creada = await createOrderWithItems(VENUE, venta())
    const aplicado = await applyOrderDiscount(VENUE, creada.id, 'fijo-30-tope-10', 'staff-1')
    expect(aplicado.amount).toBe(10)
    expect(db.orden(creada.id).discountAmount).toBe(10)
  })

  it('🔴 tope de 0 → no descuenta nada (hz:a3cf9914:D18: y ya no se «aplica» por $0: aviso claro, sin fila)', async () => {
    const db = conDescuento({ id: 'fijo-tope-0', name: '$30 tope 0', type: 'FIXED_AMOUNT', value: 30, maxDiscountAmount: 0 })
    const creada = await createOrderWithItems(VENUE, venta())
    // Como Postgres: el rechazo de D18 ocurre dentro de la transacción, después del recálculo, y se lleva la fila y lo que el
    // recálculo escribió en la cuenta (totales y `version`; Codex r4 #3).
    prismaMock.$transaction.mockImplementation(async (cb: any) => {
      const antes = db.descuentos.map(f => ({ ...f }))
      const orden = { ...db.orden(creada.id) }
      try {
        return await cb(prismaMock)
      } catch (e) {
        db.descuentos.splice(0, db.descuentos.length, ...antes)
        const viva = db.orden(creada.id)
        for (const k of Object.keys(viva)) delete viva[k]
        Object.assign(viva, orden)
        throw e
      }
    })
    const cuentaAntes = { ...db.orden(creada.id) }
    await expect(applyOrderDiscount(VENUE, creada.id, 'fijo-tope-0', 'staff-1')).rejects.toThrow(
      'El descuento "$30 tope 0" no rebaja nada en esta cuenta, así que no se aplicó',
    )
    expect(db.descuentosDe(creada.id)).toEqual([])
    expect(db.orden(creada.id)).toEqual(cuentaAntes)
  })

  it('fijo sin tope descuenta su valor (regresión)', async () => {
    conDescuento({ id: 'fijo-30', name: '$30', type: 'FIXED_AMOUNT', value: 30 })
    const creada = await createOrderWithItems(VENUE, venta())
    expect((await applyOrderDiscount(VENUE, creada.id, 'fijo-30', 'staff-1')).amount).toBe(30)
  })

  it('fijo con tope mayor que su valor descuenta su valor (regresión)', async () => {
    conDescuento({ id: 'fijo-30-tope-50', name: '$30 tope 50', type: 'FIXED_AMOUNT', value: 30, maxDiscountAmount: 50 })
    const creada = await createOrderWithItems(VENUE, venta())
    expect((await applyOrderDiscount(VENUE, creada.id, 'fijo-30-tope-50', 'staff-1')).amount).toBe(30)
  })

  it('% con tope sigue topado y su tope viaja en el reparto (regresión R6)', async () => {
    const db = conDescuento({ id: 'pct-50-tope-10', name: '50% tope 10', type: 'PERCENTAGE', value: 50, maxDiscountAmount: 10 })
    const creada = await createOrderWithItems(VENUE, venta())
    expect((await applyOrderDiscount(VENUE, creada.id, 'pct-50-tope-10', 'staff-1')).amount).toBe(10)
    const [fila] = db.descuentosDe(creada.id)
    expect(fila.reparto).toMatchObject({ tope: 10 })
  })

  it('el fijo topado NO lleva tope en el reparto: el recálculo conserva su importe', async () => {
    const db = conDescuento({ id: 'fijo-30-tope-10b', name: '$30 tope 10', type: 'FIXED_AMOUNT', value: 30, maxDiscountAmount: 10 })
    const creada = await createOrderWithItems(VENUE, venta())
    await applyOrderDiscount(VENUE, creada.id, 'fijo-30-tope-10b', 'staff-1')
    const [fila] = db.descuentosDe(creada.id)
    expect(fila.amount).toBe(10)
    expect(fila.reparto?.tope).toBeUndefined()
  })
})

// D2 (pizarrón hz:dcc49fe5:D2, 12-nov): el % en centavos enteros, mitad hacia arriba, como la TPV y ANDROID. En pesos flotantes
// 2.135 × 100 = 213.49999999999997 y el 10 % de una cuenta de $21.35 daba $2.13.
describe('D2 — el % de cuenta en centavos: 10 % de $21.35 = $2.14 (antes $2.13)', () => {
  const ventaDe2135 = (extra: Fila = {}) => venta({ items: [{ name: 'Otro importe', quantity: 1, unitPrice: 2135 }], tip: 0, ...extra })

  it('🔴 mesa de ANDROID (catálogo en cuenta abierta): $2.14 en la fila y en la cuenta', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaDe2135())
    const aplicado = await applyOrderDiscount(VENUE, creada.id, DESCUENTO_10, 'staff-1')
    expect(aplicado.amount).toBe(2.14)
    expect(db.orden(creada.id).discountAmount).toBe(2.14)
  })

  it('🔴 venta sin red de la TPV con `orderDiscountId`: $2.14 y la cuenta cierra con los $19.21 que cobró la terminal', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaDe2135({ orderDiscountId: DESCUENTO_10, discount: 0, source: 'TPV' }))
    const orden = db.orden(creada.id)
    expect(orden.discountAmount).toBe(2.14)
    const saldo = cierraCon(orden, 19.21, 0)
    expect(saldo.remainingBalance.toNumber()).toBe(0)
    expect(saldo.isFullyPaid).toBe(true)
  })
})

// D2 · B (coordinador, 12-nov): la venta sin red registra lo que la TPV YA cobró. 2.16.0/2.16.1 truncan y no conocen el tope.
describe('D2 · B — venta sin red de la TPV con descuento de catálogo, según su versión', () => {
  const ventaSinRedDeTpv = (extra: Fila = {}) =>
    venta({
      items: [{ name: 'Otro importe', quantity: 1, unitPrice: 2135 }],
      tip: 0,
      orderDiscountId: DESCUENTO_10,
      discount: 0,
      source: 'TPV',
      isOfflineReplay: true,
      ...extra,
    })

  it('🔴 TPV 2.16.0: $2.13 (trunca), y la cuenta cierra con los $19.22 que cobró', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaSinRedDeTpv({ ventaDeTerminal: { truncaPorVersion: true, totalCents: 1922 } }))
    const orden = db.orden(creada.id)
    expect(orden.discountAmount).toBe(2.13)
    const saldo = cierraCon(orden, 19.22, 0)
    expect(saldo.remainingBalance.toNumber()).toBe(0)
    expect(saldo.isFullyPaid).toBe(true)
    expect(Number(orden.total)).toBeCloseTo(19.22, 2) // el doble en memoria no redondea como la columna Decimal(10,2)
  })

  it('🔴 Codex r3: TPV 2.16.0 con tope de $1 en el catálogo: $1.00 (el tope se respeta; esta excepción nunca descuenta más que la exacta)', async () => {
    const db = baseEnMemoria()
    prismaMock.discount.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === DESCUENTO_10
        ? {
            id: DESCUENTO_10,
            venueId: VENUE,
            name: '10% tope 1',
            type: 'PERCENTAGE',
            value: 10,
            scope: 'ORDER',
            active: true,
            maxDiscountAmount: 1,
          }
        : null,
    )
    const creada = await createOrderWithItems(VENUE, ventaSinRedDeTpv({ ventaDeTerminal: { truncaPorVersion: true, totalCents: 1922 } }))
    expect(db.orden(creada.id).discountAmount).toBe(1)
  })

  it('TPV 2.16.2 en adelante (sin la marca): $2.14 exacto, cierra con $19.21', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaSinRedDeTpv({ ventaDeTerminal: { truncaPorVersion: false, totalCents: 1921 } }))
    const orden = db.orden(creada.id)
    expect(orden.discountAmount).toBe(2.14)
    expect(cierraCon(orden, 19.21, 0).isFullyPaid).toBe(true)
  })

  it('control — la marca sólo vale en una venta sin red de la TPV: con otra fuente, exacto ($2.14)', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(
      VENUE,
      ventaSinRedDeTpv({ ventaDeTerminal: { truncaPorVersion: true, totalCents: 1922 }, source: 'AVOQADO_ANDROID' }),
    )
    expect(db.orden(creada.id).discountAmount).toBe(2.14)
  })

  it('🔴 Codex r2 #2: venta guardada por la 2.16.1 que sube ya actualizada (build ≥ 127): su total ($19.22) dice que truncó ⇒ $2.13', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaSinRedDeTpv({ ventaDeTerminal: { truncaPorVersion: false, totalCents: 1922 } }))
    const orden = db.orden(creada.id)
    expect(orden.discountAmount).toBe(2.13)
    expect(cierraCon(orden, 19.22, 0).isFullyPaid).toBe(true)
  })

  it('🔴 Codex r2 #1: sin el token de una terminal no hay excepción, aunque el cuerpo diga TPV sin red ($2.14, y con tope $1.00)', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaSinRedDeTpv())
    expect(db.orden(creada.id).discountAmount).toBe(2.14)
    const db2 = baseEnMemoria()
    prismaMock.discount.findFirst.mockImplementation(async ({ where }: any) =>
      where.id === DESCUENTO_10
        ? {
            id: DESCUENTO_10,
            venueId: VENUE,
            name: '10% tope 1',
            type: 'PERCENTAGE',
            value: 10,
            scope: 'ORDER',
            active: true,
            maxDiscountAmount: 1,
          }
        : null,
    )
    const otra = await createOrderWithItems(VENUE, ventaSinRedDeTpv())
    expect(db2.orden(otra.id).discountAmount).toBe(1)
  })

  it('🔴 Codex r4: con un tope inválido (negativo) la excepción tampoco da más que la regla exacta', async () => {
    const conTopeNegativo = () =>
      prismaMock.discount.findFirst.mockImplementation(async ({ where }: any) =>
        where.id === DESCUENTO_10
          ? {
              id: DESCUENTO_10,
              venueId: VENUE,
              name: 'tope -1',
              type: 'PERCENTAGE',
              value: 10,
              scope: 'ORDER',
              active: true,
              maxDiscountAmount: -1,
            }
          : null,
      )
    const dbExacta = baseEnMemoria()
    conTopeNegativo()
    const exacta = await createOrderWithItems(VENUE, ventaSinRedDeTpv())
    const dbVieja = baseEnMemoria()
    conTopeNegativo()
    const vieja = await createOrderWithItems(VENUE, ventaSinRedDeTpv({ ventaDeTerminal: { truncaPorVersion: true, totalCents: 2135 } }))
    expect(dbVieja.orden(vieja.id).discountAmount).toBe(dbExacta.orden(exacta.id).discountAmount)
  })

  it('control — terminal nueva sin versión vieja y con un total que no es el truncado: exacto ($2.14)', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaSinRedDeTpv({ ventaDeTerminal: { truncaPorVersion: false, totalCents: null } }))
    expect(db.orden(creada.id).discountAmount).toBe(2.14)
  })

  it('control — y no en línea: sin `isOfflineReplay`, exacto ($2.14)', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(
      VENUE,
      ventaSinRedDeTpv({ ventaDeTerminal: { truncaPorVersion: true, totalCents: 1922 }, isOfflineReplay: false }),
    )
    expect(db.orden(creada.id).discountAmount).toBe(2.14)
  })
})

// D652 (founder, 13-nov: «1, por cobrar»): la TPV 2.14.0–2.16.1 cobró $90 sin red de una cuenta de $100 con un cupón que no sabe
// identificar. El controlador ya volvió su `orderDiscountId: ""` «sin descuento» y marcó `cuponSinIdentificar` (sólo token de terminal).
describe('D652 — venta sin red de la TPV vieja con un cupón sin identificar', () => {
  /** Lo que llega al servicio desde el cuerpo real de `armarPedidoParaMobile` (v2.16.1), ya leído por el controlador. */
  const ventaConCuponSinId = (extra: Fila = {}) =>
    venta({
      externalId: 'llave-1',
      items: [{ externalId: 'llave-1:0', name: 'Otro importe', unitPrice: 10000, quantity: 1, modifierIds: [] }],
      tip: 0,
      discount: 0,
      orderDiscountId: null,
      source: 'TPV',
      orderType: 'TAKEOUT',
      isOfflineReplay: true,
      createdAtLocal: 1762990000000,
      terminalSerialNumber: 'AVQD-1',
      cuponSinIdentificar: { totalCents: 9000 },
      ...extra,
    })
  const anotaciones = () =>
    prismaMock.activityLog.create.mock.calls.map(([arg]: any) => arg.data).filter((d: any) => d.entity === 'VentaSinRed')
  const avisos = avisarVentaSinRed as jest.MockedFunction<typeof avisarVentaSinRed>

  beforeEach(() => avisos.mockClear())

  it('🔴 la orden nace a $100 sin descuento y, con los $90 que cobró la terminal, queda debiendo $10', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaConCuponSinId())
    const orden = db.orden(creada.id)
    expect(orden.total).toBe(100)
    expect(orden.discountAmount).toBe(0)
    expect(db.descuentosDe(creada.id)).toHaveLength(0) // nunca se inventa el descuento
    const saldo = cierraCon(orden, 90, 0)
    expect(saldo.remainingBalance.toNumber()).toBe(10)
    expect(saldo.isFullyPaid).toBe(false)
  })

  it('🔴 la bitácora de «precio cambiado sin red» queda en la transacción, con el motivo y los $10 que faltan', async () => {
    baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaConCuponSinId())
    expect(anotaciones()).toEqual([
      expect.objectContaining({
        venueId: VENUE,
        action: 'VENTA_SIN_RED_PRECIO_CAMBIADO',
        entityId: 'llave-1',
        data: expect.objectContaining({
          orderId: creada.id,
          terminalSerial: 'AVQD-1',
          montoCents: 9000,
          faltanCents: 1000,
          origen: 'CUPON_SIN_IDENTIFICAR',
          motivo: expect.stringContaining('cupón sin conexión que la terminal no pudo identificar'),
        }),
      }),
    ])
    expect(anotaciones()[0].data.motivo).toContain('revisa los $10.00 que faltan')
  })

  it('🔴 y avisa a dueño y admin después del commit, con la misma llave que usará el pago', async () => {
    baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaConCuponSinId())
    expect(avisos).toHaveBeenCalledTimes(1)
    expect(avisos).toHaveBeenCalledWith(
      VENUE,
      'PRECIO_CAMBIADO',
      expect.objectContaining({ externalId: 'llave-1', orderId: creada.id, montoCents: 9000, terminalSerial: 'AVQD-1' }),
    )
  })

  it('🔴 el reintento con el mismo cuerpo devuelve LA misma orden: una sola venta, una sola anotación, un solo aviso', async () => {
    baseEnMemoria()
    const primera = await createOrderWithItems(VENUE, ventaConCuponSinId())
    const reintento = await createOrderWithItems(VENUE, ventaConCuponSinId())
    expect(reintento.id).toBe(primera.id)
    expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
    expect(anotaciones()).toHaveLength(1)
    expect(avisos).toHaveBeenCalledTimes(1)
  })

  it('defensa: la marca sin el serial de una terminal (o fuera de la cola) no anota ni avisa', async () => {
    baseEnMemoria()
    await createOrderWithItems(VENUE, ventaConCuponSinId({ terminalSerialNumber: null }))
    await createOrderWithItems(VENUE, ventaConCuponSinId({ externalId: 'llave-2', isOfflineReplay: false }))
    expect(anotaciones()).toHaveLength(0)
    expect(avisos).not.toHaveBeenCalled()
  })

  it('regresión: la venta sin red sin la marca nace igual que hoy, sin anotación', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, ventaConCuponSinId({ cuponSinIdentificar: undefined }))
    expect(db.orden(creada.id).total).toBe(100)
    expect(anotaciones()).toHaveLength(0)
  })
})
