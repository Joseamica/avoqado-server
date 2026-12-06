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
import { ForbiddenError } from '@/errors/AppError'
import { avisarVentaSinRed } from '@/services/mobile/avisoDeVentaSinRed'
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
    const creada = await createOrderWithItems(VENUE, venta({ discount: 1000, descuentoDeCatalogoId: LIBRE, performedBy: 'sesion-1' }))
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

// D6 (hz:1d10e3f9:D6): el descuento de cuenta de quien no tiene «Aplicar descuentos». La ruta acredita el PIN del cuerpo (lo reclama
// ESTA venta en su transacción), el gerente del PIN por encabezado o la venta de la cola sin permiso; el servicio guarda quién lo puso,
// quién lo autorizó y el rastro.
describe('D6 · descuento de cuenta con el PIN pedido al tocarlo, por encabezado o de la cola sin permiso', () => {
  const conDescuento = (extra: Fila = {}) => venta({ discount: 1000, performedBy: 'sesion-1', ...extra })
  const bitacora = (accion: string) =>
    (prismaMock.activityLog.create as jest.Mock).mock.calls.map(c => c[0].data).filter((d: Fila) => d.action === accion)
  const PIN = { token: 'pin-1', autorizadoPor: 'sv-gerente', pidio: 'sv-mesero' }
  /** La tabla de PINs: `reclamado` = ya lo usó otra venta. Las membresías vivas: todas salvo `borradas`. */
  const pines = (reclamado = false, borradas: string[] = []) => {
    const reclamos: Fila[] = []
    prismaMock.permissionOverride.updateMany.mockImplementation(async (args: any) => {
      reclamos.push(args)
      return { count: reclamado ? 0 : 1 }
    })
    prismaMock.staffVenue.findMany.mockImplementation(async ({ where }: any) =>
      (where.id.in as string[]).filter(id => !borradas.includes(id)).map(id => ({ id })),
    )
    return reclamos
  }

  it('🔴 con el PIN del cuerpo: la venta lo reclama para SU orden; la fila lleva a quien lo pidió y al gerente; DISCOUNT_APPLIED', async () => {
    const db = baseEnMemoria()
    const reclamos = pines()
    const creada = await createOrderWithItems(VENUE, conDescuento({ descuentoDeCuentaPin: PIN }))
    expect(reclamos).toEqual([
      {
        where: { token: 'pin-1', venueId: VENUE, consumedAt: null },
        data: { consumedAt: expect.any(Date), consumedRoute: `venta:${creada.id}` },
      },
    ])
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

  it('🔴 en línea, el PIN que ya usó OTRA venta: 403 y la venta no nace (la transacción se revierte)', async () => {
    const db = baseEnMemoria()
    pines(true)
    await expect(createOrderWithItems(VENUE, conDescuento({ descuentoDeCuentaPin: PIN }))).rejects.toMatchObject({
      statusCode: 403,
      code: 'DESCUENTO_DE_CUENTA_SIN_AUTORIZACION',
    })
    expect(bitacora('DISCOUNT_APPLIED')).toEqual([])
    void db
  })

  it('🔴 de la cola, el PIN ya usado: entra (ya se cobró), sin autorizador y marcada', async () => {
    const db = baseEnMemoria()
    pines(true)
    const creada = await createOrderWithItems(
      VENUE,
      conDescuento({ descuentoDeCuentaPin: PIN, isOfflineReplay: true, externalId: 'cola-pin' }),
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
    pines(false, ['sv-gerente'])
    const creada = await createOrderWithItems(
      VENUE,
      conDescuento({ descuentoDeCuentaPin: PIN, isOfflineReplay: true, externalId: 'cola-2' }),
    )
    const [fila] = db.descuentos.filter(d => d.orderId === creada.id)
    expect(fila.authorizedById ?? null).toBeNull()
    expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toHaveLength(1)
  })

  it('quien pidió el PIN ya no existe: lo puso la sesión, autorizado por el gerente', async () => {
    const db = baseEnMemoria()
    pines(false, ['sv-mesero'])
    const creada = await createOrderWithItems(VENUE, conDescuento({ descuentoDeCuentaPin: PIN }))
    expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ appliedById: 'sv-sesion-1', authorizedById: 'sv-gerente' })
  })

  it('el descuento del CATÁLOGO por id también lleva al gerente y su DISCOUNT_APPLIED (Codex r2 #10)', async () => {
    const db = baseEnMemoria()
    pines()
    const creada = await createOrderWithItems(VENUE, venta({ orderDiscountId: LIBRE, performedBy: 'sesion-1', descuentoDeCuentaPin: PIN }))
    expect(db.descuentos.filter(d => d.orderId === creada.id)).toEqual([
      expect.objectContaining({ discountId: LIBRE, appliedById: 'sv-mesero', authorizedById: 'sv-gerente' }),
    ])
    expect(bitacora('DISCOUNT_APPLIED')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ discountId: LIBRE, autorizadoPor: 'sv-gerente' }) }),
    ])
  })

  it('con el PIN por encabezado: la sesión lo puso y el gerente lo autorizó (no hay token que reclamar)', async () => {
    const db = baseEnMemoria()
    const reclamos = pines()
    const creada = await createOrderWithItems(VENUE, conDescuento({ descuentoDeCuentaAutorizadoPor: 'sv-gerente' }))
    expect(reclamos).toEqual([])
    expect(db.descuentos.find(d => d.orderId === creada.id)).toMatchObject({ appliedById: 'sv-sesion-1', authorizedById: 'sv-gerente' })
  })

  it('🔴 de la cola sin permiso ni PIN: entra, a nombre de la sesión, sin autorizador y con su rastro', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(
      VENUE,
      conDescuento({ isOfflineReplay: true, externalId: 'cola-1', descuentoDeCuentaSinPermisoEnLaCola: true }),
    )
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

  it('con el permiso propio: la fila es la de siempre (el vendedor), sin autorizador; su DISCOUNT_APPLIED dice quién lo hizo (la sesión, Codex r4 #8)', async () => {
    const db = baseEnMemoria()
    const creada = await createOrderWithItems(VENUE, conDescuento())
    const [fila] = db.descuentos.filter(d => d.orderId === creada.id)
    expect(fila).toMatchObject({ amount: 10, appliedById: 'sv-staff-1' })
    expect(fila.authorizedById ?? null).toBeNull()
    expect(bitacora('DISCOUNT_APPLIED')).toEqual([
      expect.objectContaining({ data: expect.objectContaining({ amount: 10, aplicadoPor: 'sv-sesion-1', autorizadoPor: null }) }),
    ])
    expect(bitacora('DESCUENTO_SIN_PERMISO_SIN_RED')).toEqual([])
  })

  it('Mesas: el gerente del PIN de discounts:apply queda como autorizador de la fila (Codex r1 #12)', async () => {
    const db = baseEnMemoria()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, LIBRE, 'sesion-1', false, undefined, {}, { autorizadoPor: 'sv-gerente' })
    expect(cuenta.filas()).toEqual([expect.objectContaining({ appliedById: 'sv-sesion-1', authorizedById: 'sv-gerente' })])
  })
})
