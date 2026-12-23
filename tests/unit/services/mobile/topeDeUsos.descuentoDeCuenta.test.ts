/**
 * 🔴 DINERO (hz:e82938e1:D19, encargo 01765a): el tope de usos de un descuento (`Discount.maxTotalUses` / `currentUses`).
 *
 * (1) El descuento de cuenta del POS (Mesas de ANDROID/WINDOWS, `applyOrderDiscountInTransaction`) revisaba el tope pero NUNCA
 *     sumaba el uso: un «primeros 100» aplicado en Mesas no se acababa nunca. Ahora suma el uso EN LA MISMA transacción, con la
 *     condición del tope dentro del UPDATE (dos cajas con el último uso: pasa una sola). La fila queda marcada (`usoContado`) y
 *     quitarla devuelve ese uso; una fila vieja (sin marca) no resta lo que nunca sumó.
 * (4) La cola sin red nunca rechaza por tope lo que ya pasó frente al cliente: la venta de Mostrador ya cobrada y el descuento
 *     que la mesa ya dio. El uso cuenta igual (puede pasar del tope) y queda en el log.
 *
 * Doble EN MEMORIA con estado (como `descuentoConAprobacion.service.test.ts`): la creación y el descuento reales escriben y leen
 * las mismas filas, y el contador del catálogo sube y baja de verdad.
 */
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/mobile/avisoDeVentaSinRed', () => ({
  ...jest.requireActual('@/services/mobile/avisoDeVentaSinRed'),
  avisarVentaSinRed: jest.fn().mockResolvedValue(undefined),
}))

import { Prisma } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { validateDiscountActive } from '@/services/shared/discount.service'
import { devolverUsosDeCuentaQueSeBorraEnTx } from '@/services/shared/usoDelDescuento'
import { devolverCanjesDeVentaAnuladaEnTx } from '@/services/shared/orderCancelGuard'
import { nuevoRepartoDirigido } from '@/services/shared/repartoDescuento'
import {
  applyOrderDiscount,
  createOrderWithItems,
  removeOrderDiscount,
  terminarVentaDeMostrador,
} from '@/services/mobile/order.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

type Fila = Record<string, any>

const VENUE = 'venue-1'
const PROMO = 'desc-promo' // 10 %, «primeros N»
const SIN_TOPE = 'desc-sin-tope' // 10 %, sin tope

const aNumero = (v: any) => (v && typeof v === 'object' && typeof v.toNumber === 'function' ? v.toNumber() : v)

function coincide(fila: Fila, where: Fila = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    // El negocio de la cuenta (`order: { venueId }`): el doble tiene un solo negocio; la integración lo prueba contra Postgres.
    if (k === 'order') return true
    if (k === 'OR') return (v as Fila[]).some(rama => coincide(fila, rama))
    if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
      if ('not' in v && v.not === null) return fila[k] != null
      if (typeof v.gt === 'string') return fila[k] > v.gt
      if (Array.isArray(v.in)) return v.in.includes(fila[k])
      if (typeof v.lt === 'number') return fila[k] < v.lt
      if (typeof v.gt === 'number') return fila[k] > v.gt
      throw new Error(`doble en memoria: operador no soportado en where.${k}`)
    }
    return fila[k] === v
  })
}

function baseEnMemoria(catalogo: Record<string, Fila>) {
  const ordenes = new Map<string, Fila>()
  const renglones: Fila[] = []
  const descuentos: Fila[] = []
  let seq = 0
  const nuevoId = (p: string) => `${p}-${++seq}`
  const plano = (o: Fila) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, aNumero(v)]))
  const conRenglones = (o: Fila) => ({
    ...o,
    items: renglones.filter(r => r.orderId === o.id).map(r => ({ ...r, product: r.product ?? null, modifiers: [] })),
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
      o[k] = typeof v === 'object' && v && 'increment' in (v as Fila) ? (aNumero(o[k]) ?? 0) + aNumero((v as Fila).increment) : aNumero(v)
    return conRenglones(o)
  })
  prismaMock.$queryRaw.mockImplementation(async (strings: TemplateStringsArray, ...valores: any[]) => {
    // El candado del descuento y la pasada de filas `Discount` (VIGENTES: el catálogo en memoria, no la foto que leyó la caja).
    const sql = Array.isArray(strings) ? strings.join('?') : (strings as any).sql
    if (sql.includes('pg_advisory_xact_lock')) return [{}]
    // D17 r5 #1: la fila del importe libre con SKIP LOCKED; `estado.filaOcupada` simula otra caja que la tiene tomada.
    if (sql.includes('FROM "OrderDiscount"') && sql.includes('SKIP LOCKED')) {
      if (estado.etiquetarTruena) throw new Error('Transaction already closed: timeout')
      const [id, orderId] = valores
      return estado.filaOcupada
        ? []
        : descuentos.filter(d => d.id === id && d.orderId === orderId && d.discountId == null).map(d => ({ id: d.id }))
    }
    if (sql.includes('FROM "Discount"')) {
      const [venueId, ids] = valores
      return (ids as string[])
        .map(id => catalogo[id])
        .filter(d => d && d.venueId === venueId)
        .map(d => ({ id: d.id, name: d.name, currentUses: d.currentUses, maxTotalUses: d.maxTotalUses }))
    }
    // «Ya está aplicado» (`descuentoYaRebaja`): una fila de ese descuento con importe en la cuenta (aquí no hay vales V7).
    if (sql.includes('AS rebaja')) {
      const [orderId, discountId] = valores
      return [{ rebaja: descuentos.some(d => d.orderId === orderId && d.discountId === discountId && Number(d.amount) > 0) }]
    }
    // Los usos que un cupón del mismo descuento apartó en una venta sin pagar, contados por aplicación (`apartadosDeCupones`).
    if (sql.includes('count(DISTINCT COALESCE(od."aplicacionId"')) return [{ n: estado.apartados }]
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
    const fila = { id: nuevoId('od'), appliedToItemIds: [], discountId: null, usoContado: false, ...plano(data) }
    descuentos.push(fila)
    // Codex r6 #2: como Postgres, el alta devuelve una COPIA; el recálculo cambia la fila guardada, no lo que recibió el servicio.
    return { ...fila }
  })
  prismaMock.orderDiscount.update.mockImplementation(async ({ where, data }: any) => {
    const fila = descuentos.find(d => d.id === where.id)
    Object.assign(fila!, plano(data))
    return fila
  })
  prismaMock.orderDiscount.updateMany.mockImplementation(async ({ where, data }: any) => {
    const filas = descuentos.filter(d => coincide(d, where))
    for (const f of filas) Object.assign(f, plano(data))
    return { count: filas.length }
  })
  prismaMock.orderDiscount.delete.mockImplementation(async ({ where }: any) => {
    const i = descuentos.findIndex(d => d.id === where.id)
    return descuentos.splice(i, 1)[0]
  })
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE, name: 'Tienda de prueba', salesEnabled: true })
  prismaMock.staffVenue.findFirst.mockImplementation(async ({ where }: any) =>
    where.venueId === VENUE ? { id: `sv-${where.staffId}`, staffId: where.staffId, venueId: VENUE, active: true, staff: {} } : null,
  )
  prismaMock.shift.findFirst.mockResolvedValue(null)
  prismaMock.discount.findFirst.mockImplementation(async ({ where }: any) => {
    const d = catalogo[where.id]
    // hz:3f9045b4:D2: los cupones activos de ESE descuento (`cupones` del catálogo en memoria; ausente = ninguno).
    return d && d.venueId === where.venueId ? { ...d, value: new Prisma.Decimal(d.value), _count: { couponCodes: d.cupones ?? 0 } } : null
  })
  // El contador: `updateMany` con su `where` (incluido `currentUses: { lt }`), como Postgres tras esperar el candado de la fila.
  prismaMock.discount.updateMany.mockImplementation(async ({ where, data }: any) => {
    const filas = Object.values(catalogo).filter(d => coincide(d, where))
    for (const d of filas) {
      if (data.currentUses?.increment) d.currentUses += data.currentUses.increment
      if (data.currentUses?.decrement) d.currentUses -= data.currentUses.decrement
    }
    return { count: filas.length }
  })
  // La lectura del Mostrador después de sumar (para el rastro «sobre el tope»).
  prismaMock.discount.findMany.mockImplementation(async ({ where }: any) =>
    Object.values(catalogo)
      .filter(d => coincide(d, where))
      .map(d => ({ ...d })),
  )
  // El contador: `update` con increment (sumar) o con el valor ya calculado (devolver por lotes).
  prismaMock.discount.update.mockImplementation(async ({ where, data }: any) => {
    const d = catalogo[where.id]
    if (typeof data.currentUses === 'number') d.currentUses = data.currentUses
    else if (data.currentUses?.increment) d.currentUses += data.currentUses.increment
    return { ...d }
  })
  const estado: { apartados: number; filaOcupada?: boolean; etiquetarTruena?: boolean } = { apartados: 0 }
  return { descuentos, catalogo, estado, renglones, ordenes }
}

const descuento = (id: string, extra: Fila = {}): Fila => ({
  id,
  venueId: VENUE,
  name: id === PROMO ? 'Primeros 100' : '10% siempre',
  type: 'PERCENTAGE',
  value: 10,
  scope: 'ORDER',
  active: true,
  requiresApproval: false,
  maxTotalUses: null,
  currentUses: 0,
  ...extra,
})

/** Una venta de $100 en un renglón «Otro importe». */
// D6 · B: la sesión tiene `discounts:apply` (el escritor juzga el descuento de cuenta).
const venta = (extra: Fila = {}) =>
  ({
    staffId: 'staff-1',
    items: [{ name: 'Otro importe', quantity: 1, unitPrice: 10000 }],
    descuentoConPermisoPropio: true,
    ...extra,
  }) as any

async function cuentaAbierta(db: ReturnType<typeof baseEnMemoria>) {
  const creada = await createOrderWithItems(VENUE, venta())
  return { id: creada.id, filas: () => db.descuentos.filter(d => d.orderId === creada.id) }
}

beforeEach(() => {
  jest.clearAllMocks()
})

describe('(1) Mesas del POS: el descuento de cuenta SUMA su uso', () => {
  it('🔴 aplicar un «primeros 100» sube el contador y marca la fila', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 5 }) })
    const cuenta = await cuentaAbierta(db)

    const r = await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')

    expect(r.amount).toBe(10)
    expect(db.catalogo[PROMO].currentUses).toBe(6)
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: PROMO, usoContado: true })])
  })

  it('🔴 el último uso: dos cuentas lo piden y sólo una lo gana (la condición del tope va dentro del UPDATE)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 99 }) })
    const a = await cuentaAbierta(db)
    const b = await cuentaAbierta(db)
    // Las dos leen 99 (antes de que la otra escriba): la lectura de la segunda se queda con la foto vieja.
    const foto = { ...db.catalogo[PROMO] }
    prismaMock.discount.findFirst.mockImplementation(async () => ({ ...foto, value: new Prisma.Decimal(10) }))

    await applyOrderDiscount(VENUE, a.id, PROMO, 'sesion-1')
    await expect(applyOrderDiscount(VENUE, b.id, PROMO, 'sesion-2')).rejects.toThrow(/usage limit|límite de usos/i)

    expect(db.catalogo[PROMO].currentUses).toBe(100)
    expect(a.filas()).toHaveLength(1)
    // El UPDATE va ANTES de crear la fila: el rechazo no deja la fila (en Postgres, además, la transacción se revierte).
    expect(b.filas()).toEqual([])
  })

  it('regresión: con el tope ya lleno se rechaza como siempre y el contador no se mueve', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 100 }) })
    const cuenta = await cuentaAbierta(db)

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toBeInstanceOf(BadRequestError)
    expect(db.catalogo[PROMO].currentUses).toBe(100)
    expect(cuenta.filas()).toEqual([])
  })

  it('🔴 Codex r1 #2: el gerente bajó el tope mientras la caja aplicaba: manda el tope VIGENTE, no el que leyó', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 2, currentUses: 1 }) })
    const cuenta = await cuentaAbierta(db)
    const foto = { ...db.catalogo[PROMO] } // la caja leyó tope 2
    prismaMock.discount.findFirst.mockImplementation(async () => ({ ...foto, value: new Prisma.Decimal(10) }))
    db.catalogo[PROMO].maxTotalUses = 1 // el gerente lo bajó antes del UPDATE

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow(/usage limit/)
    expect(db.catalogo[PROMO].currentUses).toBe(1)
  })

  it('🔴 Codex r1 #3: el último uso ya lo apartó un cupón en un pedido sin pagar: Mesas no lo toma', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 1, currentUses: 0 }) })
    db.estado.apartados = 1
    const cuenta = await cuentaAbierta(db)

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow(/usage limit/)
    expect(db.catalogo[PROMO].currentUses).toBe(0)
  })

  it('un descuento sin tope también cuenta su uso (como el motor de la TPV y el Mostrador)', async () => {
    const db = baseEnMemoria({ [SIN_TOPE]: descuento(SIN_TOPE, { currentUses: 7 }) })
    const cuenta = await cuentaAbierta(db)

    await applyOrderDiscount(VENUE, cuenta.id, SIN_TOPE, 'sesion-1')

    expect(db.catalogo[SIN_TOPE].currentUses).toBe(8)
  })
})

describe('(1) quitarlo devuelve SÓLO el uso que sumó', () => {
  it('🔴 aplicar y quitar deja el contador como estaba (y se puede volver a aplicar)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 99 }) })
    const cuenta = await cuentaAbierta(db)

    const r = await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')
    expect(db.catalogo[PROMO].currentUses).toBe(100)
    await removeOrderDiscount(VENUE, cuenta.id, r.orderDiscountId as string, 'sesion-1')
    expect(db.catalogo[PROMO].currentUses).toBe(99)

    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')
    expect(db.catalogo[PROMO].currentUses).toBe(100)
  })

  it('🔴 una fila vieja (de antes del arreglo, sin marca) se quita sin restar lo que nunca sumó', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 40 }) })
    const cuenta = await cuentaAbierta(db)
    db.descuentos.push({
      id: 'od-vieja',
      orderId: cuenta.id,
      discountId: PROMO,
      type: 'PERCENTAGE',
      name: 'Primeros 100',
      value: 10,
      amount: 10,
      appliedToItemIds: [],
      reparto: null,
      usoContado: false,
      loyaltyTransactionId: null,
    })

    await removeOrderDiscount(VENUE, cuenta.id, 'od-vieja', 'sesion-1')

    expect(db.catalogo[PROMO].currentUses).toBe(40)
    expect(cuenta.filas()).toEqual([])
  })
})

describe('(4) la cola sin red nunca rechaza por tope lo que ya pasó', () => {
  it('validateDiscountActive: en la cola el tope no rechaza; vencido o apagado sí, como siempre', () => {
    const lleno = descuento(PROMO, { maxTotalUses: 100, currentUses: 100 })
    expect(() => validateDiscountActive(lleno)).toThrow(/usage limit/)
    expect(() => validateDiscountActive(lleno, { enLaCola: true })).not.toThrow()
    expect(() => validateDiscountActive({ ...lleno, active: false }, { enLaCola: true })).toThrow(/inactive/)
    expect(() => validateDiscountActive({ ...lleno, validUntil: new Date(Date.now() - 60_000) }, { enLaCola: true })).toThrow(/expired/)
  })

  it('🔴 Mostrador: la venta en efectivo de la cola con un «primeros 100» ya lleno ENTRA, con su descuento, y el uso cuenta', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 100 }) })

    const creada = await createOrderWithItems(
      VENUE,
      venta({ isOfflineReplay: true, createdAtLocal: Date.now(), performedBy: 'sesion-1', orderDiscountId: PROMO }),
    )

    expect(db.descuentos.filter(d => d.orderId === creada.id)).toEqual([expect.objectContaining({ discountId: PROMO, amount: 10 })])
    expect(db.catalogo[PROMO].currentUses).toBe(101)
    // Codex r1 #1 y #7, r2 #3: queda el rastro para el dueño, en la MISMA transacción que la venta (una caída no lo pierde).
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'DESCUENTO_SOBRE_TOPE',
        entityId: creada.id,
        staffId: null,
        data: expect.objectContaining({
          discountId: PROMO,
          usos: 101,
          tope: 100,
          camino: 'mostrador',
          sinRed: true,
          subidaPor: 'sesion-1',
        }),
      }),
    })
  })

  it('regresión: Mostrador de la cola DEBAJO del tope no deja rastro de «sobre el tope»', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 10 }) })
    await createOrderWithItems(
      VENUE,
      venta({ isOfflineReplay: true, createdAtLocal: Date.now(), performedBy: 'sesion-1', orderDiscountId: PROMO }),
    )
    expect(db.catalogo[PROMO].currentUses).toBe(11)
    expect(prismaMock.activityLog.create).not.toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'DESCUENTO_SOBRE_TOPE' }) })
  })

  it('🔴 decisión «A» (19-nov): Mostrador EN LÍNEA con el último uso a la vez: la segunda venta (ya cobrada) ENTRA, queda un uso arriba y avisa', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 1, currentUses: 0 }) })
    // Las dos cajas validaron con la misma foto (0 de 1) antes de que la otra escribiera.
    const foto = { ...db.catalogo[PROMO] }
    prismaMock.discount.findFirst.mockImplementation(async () => ({ ...foto, value: new Prisma.Decimal(10) }))
    const primera = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', orderDiscountId: PROMO }))
    expect(db.catalogo[PROMO].currentUses).toBe(1)
    expect(prismaMock.activityLog.create).not.toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'DESCUENTO_SOBRE_TOPE' }) })

    const segunda = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-2', orderDiscountId: PROMO }))

    expect(db.catalogo[PROMO].currentUses).toBe(2)
    expect(db.descuentos.filter(d => d.orderId === primera.id)).toHaveLength(1)
    expect(db.descuentos.filter(d => d.orderId === segunda.id)).toEqual([expect.objectContaining({ discountId: PROMO, amount: 10 })])
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'DESCUENTO_SOBRE_TOPE',
        entityId: segunda.id,
        data: expect.objectContaining({ discountId: PROMO, usos: 2, tope: 1, camino: 'mostrador', sinRed: false, subidaPor: 'sesion-2' }),
      }),
    })
  })

  it('🔴 Codex r3 #3–#5 / r4 #4–#6: el uso se suma DESPUÉS de guardar la venta, en su propia transacción y sin el candado del cupón', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 3 }) })
    const transacciones = prismaMock.$transaction as jest.Mock
    await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', orderDiscountId: PROMO }))
    expect(db.catalogo[PROMO].currentUses).toBe(4)
    const ultimo = (m: jest.Mock) => Math.max(0, ...m.mock.invocationCallOrder)
    const suma = (prismaMock.discount.update as jest.Mock).mock.invocationCallOrder[0]
    expect(suma).toBeGreaterThan(ultimo(prismaMock.order.create as jest.Mock))
    expect(suma).toBeGreaterThan(ultimo(prismaMock.orderDiscount.create as jest.Mock))
    // Dos transacciones: la venta y, después, la suma.
    expect(transacciones.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(suma).toBeGreaterThan(transacciones.mock.invocationCallOrder[0])
    const consultas = (prismaMock.$queryRaw as jest.Mock).mock.calls.map(([q]) => (Array.isArray(q) ? q.join('?') : String(q?.sql ?? q)))
    expect(consultas.some(q => q.includes('pg_advisory_xact_lock'))).toBe(false)
  })

  it('regresión: Mostrador EN LÍNEA con el tope lleno se sigue rechazando', async () => {
    baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 100 }) })
    await expect(createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', orderDiscountId: PROMO }))).rejects.toThrow(/usage limit/)
  })

  it('🔴 Mesas: el descuento que la mesa ya dio sin red entra al reproducirse aunque el tope se haya llenado, y cuenta', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 100 }) })
    const cuenta = await cuentaAbierta(db)

    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { enLaCola: true })

    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: PROMO, usoContado: true })])
    expect(db.catalogo[PROMO].currentUses).toBe(101)
    // Codex r1 #7: medido bajo el candado (después de sumar), no con la foto que se leyó antes.
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'DESCUENTO_SOBRE_TOPE',
        entityId: cuenta.id,
        data: expect.objectContaining({ discountId: PROMO, usos: 101, tope: 100, camino: 'mesa', sinRed: true }),
      }),
    })
  })

  it('regresión: la cola de Mesas debajo del tope suma sin rastro', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 3 }) })
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { enLaCola: true })
    expect(db.catalogo[PROMO].currentUses).toBe(4)
    expect(prismaMock.activityLog.create).not.toHaveBeenCalledWith({ data: expect.objectContaining({ action: 'DESCUENTO_SOBRE_TOPE' }) })
  })
})

describe('Codex r3 #1: el descuento de cuenta que ANDROID manda como importe + `descuentoDeCatalogoId` también gasta su uso', () => {
  it('🔴 la etiqueta con importe cuenta UN uso (antes nunca contaba: un «primeros 1» se daba en todas las cajas)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 1, currentUses: 0 }) })

    await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    expect(db.catalogo[PROMO].currentUses).toBe(1)

    // La segunda caja (ya cobró): entra igual, queda arriba y avisa (decisión «A»).
    const segunda = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-2', discount: 1000, descuentoDeCatalogoId: PROMO }))
    expect(db.catalogo[PROMO].currentUses).toBe(2)
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'DESCUENTO_SOBRE_TOPE',
        entityId: segunda.id,
        data: expect.objectContaining({ discountId: PROMO, usos: 2, tope: 1, camino: 'mostrador' }),
      }),
    })
  })

  it('regresión: sin importe, o con una etiqueta de otro negocio, no cuenta nada', async () => {
    const db = baseEnMemoria({
      [PROMO]: descuento(PROMO, { maxTotalUses: 10, currentUses: 2 }),
      ajeno: descuento('ajeno', { venueId: 'otro-negocio', currentUses: 0 }),
    })
    await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', descuentoDeCatalogoId: PROMO }))
    await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: 'ajeno' }))
    expect(db.catalogo[PROMO].currentUses).toBe(2)
    expect(db.catalogo.ajeno.currentUses).toBe(0)
  })

  it('regresión: con `orderDiscountId` manda el de catálogo y la etiqueta no suma un segundo uso', async () => {
    const db = baseEnMemoria({
      [PROMO]: descuento(PROMO, { maxTotalUses: 10, currentUses: 2 }),
      [SIN_TOPE]: descuento(SIN_TOPE, { currentUses: 0 }),
    })
    await createOrderWithItems(
      VENUE,
      venta({ performedBy: 'sesion-1', orderDiscountId: PROMO, discount: 1000, descuentoDeCatalogoId: SIN_TOPE }),
    )
    expect(db.catalogo[PROMO].currentUses).toBe(3)
    expect(db.catalogo[SIN_TOPE].currentUses).toBe(0)
  })
})

describe('Codex r5: la etiqueta de renglón no cuenta, y un aviso que falla no borra los usos de los otros descuentos', () => {
  it('🔴 r5 #2: una etiqueta que es un descuento POR RENGLÓN no gasta su cupo con una rebaja de cuenta', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { scope: 'ITEM', maxTotalUses: 10, currentUses: 2 }) })
    await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    expect(db.catalogo[PROMO].currentUses).toBe(2)
  })

  it('🔴 r6 #1: de la cola sin red, la etiqueta cuenta aunque el dueño ya la haya cambiado a POR RENGLÓN (la venta ya se cobró)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { scope: 'ITEM', maxTotalUses: 10, currentUses: 2 }) })
    await createOrderWithItems(
      VENUE,
      venta({ isOfflineReplay: true, createdAtLocal: Date.now(), performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }),
    )
    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })

  it('🔴 r5 #3 y #4: cada descuento se suma en su propia transacción; si falla el aviso de uno, el otro conserva su uso', async () => {
    const db = baseEnMemoria({
      [PROMO]: descuento(PROMO, { maxTotalUses: 1, currentUses: 1 }), // va a quedar arriba ⇒ aviso
      [SIN_TOPE]: descuento(SIN_TOPE, { currentUses: 5 }),
    })
    // El aviso de PROMO falla (la transacción de PROMO se revierte en Postgres; aquí basta con que no tumbe la otra).
    prismaMock.activityLog.create.mockRejectedValueOnce(new Error('se venció la transacción'))
    const transacciones = prismaMock.$transaction as jest.Mock
    const antes = transacciones.mock.calls.length
    await terminarVentaDeMostrador(
      VENUE,
      {
        order: { id: 'orden-x', orderNumber: 'X' } as any,
        promotionTotals: null,
        venta: { subtotal: 100, discountDecimal: 10, total: 90, discounts: [], cambiosDePrecio: [] },
        usosPorSumar: { ids: [SIN_TOPE, PROMO, PROMO], quien: 'sesion-1' },
      } as any,
      { tipDecimal: 0, promocionesUnicas: [], descuentoDelCliente: null, enLaCola: false } as any,
    )
    expect(transacciones.mock.calls.length - antes).toBe(2) // una por descuento, sin repetir PROMO
    expect(db.catalogo[SIN_TOPE].currentUses).toBe(6)
  })
})

describe('Codex r1 #4 / r2 #6: la cuenta vacía que se borra devuelve TODOS los usos que sus filas sumaron', () => {
  it('por páginas (más de 200 filas), una sola vez por descuento y sin bajar de 0', async () => {
    const db = baseEnMemoria({
      [PROMO]: descuento(PROMO, { maxTotalUses: 500, currentUses: 250 }),
      [SIN_TOPE]: descuento(SIN_TOPE, { currentUses: 0 }),
    })
    const filas = [
      ...Array.from({ length: 201 }, (_, i) => ({ id: `od-${String(i).padStart(3, '0')}`, discountId: PROMO, usoContado: true })),
      { id: 'od-zzz', discountId: SIN_TOPE, usoContado: true },
    ]
    prismaMock.orderDiscount.findMany.mockImplementation(async ({ where, take }: any) => {
      expect(where).toMatchObject({
        orderId: 'orden-vacia',
        order: { venueId: VENUE },
        discountId: { not: null },
        OR: [{ usoContado: true }, { aplicacionId: { not: null } }],
      })
      return filas.filter(f => !where.id?.gt || f.id > where.id.gt).slice(0, take)
    })

    const n = await devolverUsosDeCuentaQueSeBorraEnTx(prismaMock as any, VENUE, 'orden-vacia')

    // D24 (Codex r1 #3): cuenta lo que de verdad bajó; el contador que ya estaba en 0 no suma.
    expect(n).toBe(201)
    expect(db.catalogo[PROMO].currentUses).toBe(49)
    expect(db.catalogo[SIN_TOPE].currentUses).toBe(0)
  })
})

describe('🔴 hz:e82938e1:D24: ANULAR la cuenta sin cobrar devuelve el uso que su descuento de cuenta sumó', () => {
  /** La anulación lee los canjes con SQL crudo; aquí no hay canjes (ni puntos ni premio de sellos). */
  function sinCanjes() {
    const antes = prismaMock.$queryRaw.getMockImplementation()!
    prismaMock.$queryRaw.mockImplementation(async (strings: any, ...valores: any[]) => {
      const sql = Array.isArray(strings) ? strings.join('?') : String(strings?.sql ?? strings)
      if (sql.includes('FROM "OrderDiscount" od')) return [] as any
      return antes(strings, ...valores)
    })
    // La marca se suelta con `updateMany` sobre las filas de la cuenta.
    prismaMock.orderDiscount.updateMany.mockImplementation(async ({ where, data }: any) => {
      const filas = filasDe!().filter(d => coincide(d, where))
      for (const f of filas) Object.assign(f, data)
      return { count: filas.length }
    })
  }
  let filasDe: (() => Fila[]) | null = null

  it('🔴 aplicar y anular deja el contador como estaba; la fila se queda como historia, sin marca', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 99 }) })
    filasDe = () => db.descuentos
    sinCanjes()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')
    expect(db.catalogo[PROMO].currentUses).toBe(100)

    const r = await devolverCanjesDeVentaAnuladaEnTx(prismaMock as any, { venueId: VENUE, orderId: cuenta.id, camino: 'cancelOrder' })

    expect(db.catalogo[PROMO].currentUses).toBe(99)
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: PROMO, usoContado: false, usoDevueltoAlAnular: true })])
    // No es un canje: no cuenta como fila quitada (el barrido de vacías sigue borrando en vez de anular).
    expect(r.filasQuitadas).toBe(0)
    expect(r.usosDevueltos).toBe(1)
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'ORDER_CANCEL_DISCOUNT_USES_RETURNED',
        entity: 'Order',
        entityId: cuenta.id,
        venueId: VENUE,
        data: expect.objectContaining({ camino: 'cancelOrder', usosDevueltos: 1 }),
      }),
    })
  })

  it('🔴 una segunda anulación (reintento) o el barrido de vacías después no devuelven otra vez', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 10 }) })
    filasDe = () => db.descuentos
    sinCanjes()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')
    expect(db.catalogo[PROMO].currentUses).toBe(11)

    await devolverCanjesDeVentaAnuladaEnTx(prismaMock as any, { venueId: VENUE, orderId: cuenta.id, camino: 'cancelOrder' })
    const otra = await devolverCanjesDeVentaAnuladaEnTx(prismaMock as any, { venueId: VENUE, orderId: cuenta.id, camino: 'cancelOrder' })
    await devolverUsosDeCuentaQueSeBorraEnTx(prismaMock as any, VENUE, cuenta.id)

    expect(otra.usosDevueltos).toBe(0)
    expect(db.catalogo[PROMO].currentUses).toBe(10)
  })

  it('regresión: una fila vieja (sin marca) no resta lo que nunca sumó, y sin usos no queda bitácora', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 40 }) })
    filasDe = () => db.descuentos
    sinCanjes()
    const cuenta = await cuentaAbierta(db)
    db.descuentos.push({ id: 'od-vieja', orderId: cuenta.id, discountId: PROMO, amount: 10, usoContado: false, loyaltyTransactionId: null })

    const r = await devolverCanjesDeVentaAnuladaEnTx(prismaMock as any, { venueId: VENUE, orderId: cuenta.id, camino: 'cancelOrder' })

    expect(r.usosDevueltos).toBe(0)
    expect(db.catalogo[PROMO].currentUses).toBe(40)
    expect(prismaMock.activityLog.create).not.toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'ORDER_CANCEL_DISCOUNT_USES_RETURNED' }),
    })
  })

  it('nunca baja de 0 (el dueño reinició el contador a mano mientras la cuenta seguía abierta)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 0 }) })
    filasDe = () => db.descuentos
    sinCanjes()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')
    db.catalogo[PROMO].currentUses = 0

    const r = await devolverCanjesDeVentaAnuladaEnTx(prismaMock as any, { venueId: VENUE, orderId: cuenta.id, camino: 'cancelOrder' })

    expect(db.catalogo[PROMO].currentUses).toBe(0)
    // Codex D24 r1 #3: un contador que ya estaba en 0 no «devuelve» nada: ni cuenta ni bitácora; la fila igual queda marcada.
    expect(r.usosDevueltos).toBe(0)
    expect(prismaMock.activityLog.create).not.toHaveBeenCalledWith({
      data: expect.objectContaining({ action: 'ORDER_CANCEL_DISCOUNT_USES_RETURNED' }),
    })
    expect(cuenta.filas()).toEqual([expect.objectContaining({ usoContado: false, usoDevueltoAlAnular: true })])
  })

  it('Codex D24 r1 #4: la fila cuyo descuento se borró del catálogo pierde la marca sin tocar ningún contador', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 7 }) })
    filasDe = () => db.descuentos
    sinCanjes()
    const cuenta = await cuentaAbierta(db)
    db.descuentos.push({
      id: 'od-huerfana',
      orderId: cuenta.id,
      discountId: null,
      amount: 10,
      usoContado: true,
      loyaltyTransactionId: null,
    })

    const r = await devolverCanjesDeVentaAnuladaEnTx(prismaMock as any, { venueId: VENUE, orderId: cuenta.id, camino: 'cancelOrder' })

    expect(r.usosDevueltos).toBe(0)
    expect(db.catalogo[PROMO].currentUses).toBe(7)
    expect(cuenta.filas()).toEqual([expect.objectContaining({ id: 'od-huerfana', usoContado: false })])
  })

  it('Codex D24 r2 #4: un contador que otro camino dejó abajo de 0 queda en 0 (el piso de siempre), sin decir que devolvió', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 3 }) })
    filasDe = () => db.descuentos
    sinCanjes()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')
    db.catalogo[PROMO].currentUses = -1

    const r = await devolverCanjesDeVentaAnuladaEnTx(prismaMock as any, { venueId: VENUE, orderId: cuenta.id, camino: 'cancelOrder' })

    expect(db.catalogo[PROMO].currentUses).toBe(0)
    expect(r.usosDevueltos).toBe(0)
  })

  it('🔴 orden de candados: la fila Discount se toma ANTES de leer los canjes (Order → Discount → Customer/StampReward, como quitar)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 5 }) })
    filasDe = () => db.descuentos
    sinCanjes()
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')
    ;(prismaMock.$queryRaw as jest.Mock).mockClear()

    await devolverCanjesDeVentaAnuladaEnTx(prismaMock as any, { venueId: VENUE, orderId: cuenta.id, camino: 'cancelOrder' })

    const consultas = (prismaMock.$queryRaw as jest.Mock).mock.calls.map(([q]) => (Array.isArray(q) ? q.join('?') : String(q?.sql ?? q)))
    const discount = consultas.findIndex(q => q.includes('FROM "Discount"') && q.includes('FOR NO KEY UPDATE'))
    const canjes = consultas.findIndex(q => q.includes('FROM "OrderDiscount" od'))
    expect(discount).toBeGreaterThanOrEqual(0)
    expect(canjes).toBeGreaterThan(discount)
  })
})

describe('🔴 hz:b0c28cec:D17: la fila del importe libre lleva la etiqueta del catálogo que eligió la cajera', () => {
  const filasDe = (db: ReturnType<typeof baseEnMemoria>, orderId: string) => db.descuentos.filter(d => d.orderId === orderId)
  afterEach(() => prismaMock.$transaction.mockImplementation((cb: any) => cb(prismaMock)))
  // Por si alguna escritura queda después de la respuesta: se deja asentar antes de leer la fila.
  const asentar = () => new Promise(r => setTimeout(r, 0))

  it('🔴 «Otro importe» con un descuento del catálogo: la fila dice su nombre y su id (no «Descuento de la cuenta» manual), y cuenta UN uso', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 10, currentUses: 2 }) })
    const orden = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    await asentar()
    const filas = filasDe(db, orden.id)
    expect(filas).toHaveLength(1)
    expect(filas[0]).toEqual(
      expect.objectContaining({ discountId: PROMO, name: 'Primeros 100', isManual: false, type: 'FIXED_AMOUNT', amount: 10 }),
    )
    expect(filas[0].isAutomatic).not.toBe(true)
    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })

  it('regresión: una etiqueta de otro negocio o que no existe sigue como «Descuento de la cuenta» manual, sin id y sin uso', async () => {
    const db = baseEnMemoria({ ajeno: descuento('ajeno', { venueId: 'otro-negocio', currentUses: 0 }) })
    for (const id of ['ajeno', 'no-existe']) {
      const orden = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: id }))
      await asentar()
      expect(filasDe(db, orden.id)).toEqual([
        expect.objectContaining({ discountId: null, name: 'Descuento de la cuenta', isManual: true, amount: 10 }),
      ])
    }
    expect(db.catalogo.ajeno.currentUses).toBe(0)
  })

  it('regresión: en línea, una etiqueta POR RENGLÓN no cuenta, así que tampoco etiqueta la fila (fila con id ⇔ uso contado)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { scope: 'ITEM', currentUses: 2 }) })
    const orden = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    await asentar()
    expect(filasDe(db, orden.id)).toEqual([expect.objectContaining({ discountId: null, name: 'Descuento de la cuenta' })])
    expect(db.catalogo[PROMO].currentUses).toBe(2)
  })

  it('🔴 de la cola sin red la etiqueta cuenta y la fila la lleva (aunque el dueño la haya pasado a POR RENGLÓN)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { scope: 'ITEM', currentUses: 2 }) })
    const orden = await createOrderWithItems(
      VENUE,
      venta({ isOfflineReplay: true, createdAtLocal: Date.now(), performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }),
    )
    expect(filasDe(db, orden.id)).toEqual([expect.objectContaining({ discountId: PROMO, name: 'Primeros 100', isManual: false })])
    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })

  /**
   * v2 (Codex r4 #1 y #2, founder «B»): el id se escribe en la MISMA transacción que suma el uso (después del commit), así que fila con
   * id ⇔ uso contado. Este doble deshace las filas y el catálogo si la transacción truena, como Postgres, y deja intervenir justo antes
   * de la transacción del uso (la segunda: la primera es la venta).
   */
  function conTransaccionesQueSeDeshacen(db: ReturnType<typeof baseEnMemoria>, antesDeLaSuma?: () => void) {
    let llamadas = 0
    prismaMock.$transaction.mockImplementation(async (cb: any) => {
      if (++llamadas === 2) antesDeLaSuma?.()
      const filas = db.descuentos.map(f => ({ ...f }))
      const catalogo = Object.fromEntries(Object.entries(db.catalogo).map(([k, v]) => [k, { ...v }]))
      try {
        return await cb(prismaMock)
      } catch (e) {
        db.descuentos.splice(0, db.descuentos.length, ...filas)
        for (const k of Object.keys(db.catalogo)) delete db.catalogo[k]
        Object.assign(db.catalogo, catalogo)
        throw e
      }
    })
  }

  it('🔴 v2 (Codex r4 #1): si la suma del uso truena, la fila queda con el nombre y SIN id (quitar en la TPV no resta lo que no se contó)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 10, currentUses: 2 }) })
    conTransaccionesQueSeDeshacen(db)
    prismaMock.discount.update.mockRejectedValue(new Error('se cayó la base'))
    const orden = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    await asentar()
    expect(filasDe(db, orden.id)).toEqual([expect.objectContaining({ discountId: null, name: 'Primeros 100', amount: 10 })])
    expect(filasDe(db, orden.id)[0].isManual).not.toBe(false)
    expect(db.catalogo[PROMO].currentUses).toBe(2)
  })

  it('🔴 v2 (Codex r1 #1): el dueño lo borró antes de la suma: la fila queda con el nombre, sin id y sin uso; la venta nunca truena', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { currentUses: 2 }) })
    conTransaccionesQueSeDeshacen(db, () => delete db.catalogo[PROMO])
    const orden = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    await asentar()
    expect(filasDe(db, orden.id)).toEqual([expect.objectContaining({ discountId: null, name: 'Primeros 100', amount: 10 })])
  })

  it('🔴 r5 #1: otra caja tiene la fila tomada: la suma no la espera, cuenta el uso como develop y la fila queda sin id', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { currentUses: 2 }) })
    db.estado.filaOcupada = true
    const orden = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    await asentar()
    expect(filasDe(db, orden.id)).toEqual([expect.objectContaining({ discountId: null, name: 'Primeros 100' })])
    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })

  it('🔴 r8 #2: al responder la venta, la fila ya trae su id (el tope por clienta ya la cuenta)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { currentUses: 2 }) })
    const orden = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    expect(filasDe(db, orden.id)).toEqual([expect.objectContaining({ discountId: PROMO, isManual: false })])
    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })

  it('🔴 r8 #1: el id se pone DESPUÉS de sumar todos los descuentos de la venta (no compite con la suma de otro)', async () => {
    const db = baseEnMemoria({
      [PROMO]: descuento(PROMO, { currentUses: 2 }),
      [SIN_TOPE]: descuento(SIN_TOPE, { scope: 'ITEM', currentUses: 7 }),
    })
    await createOrderWithItems(
      VENUE,
      venta({
        performedBy: 'sesion-1',
        discount: 500,
        descuentoDeCatalogoId: PROMO,
        items: [{ name: 'Otro importe', quantity: 1, unitPrice: 10000, discountId: SIN_TOPE }],
      }),
    )
    expect([db.catalogo[PROMO].currentUses, db.catalogo[SIN_TOPE].currentUses]).toEqual([3, 8])
    const raw = prismaMock.$queryRaw as jest.Mock
    const ponerId = raw.mock.calls.flatMap((c, i) =>
      String((c[0] as any)?.join?.('?') ?? '').includes('SKIP LOCKED') ? [raw.mock.invocationCallOrder[i]] : [],
    )
    expect(ponerId).toHaveLength(1)
    expect(Math.max(...(prismaMock.discount.update as jest.Mock).mock.invocationCallOrder)).toBeLessThan(ponerId[0])
  })

  it('🔴 r6 #1: si poner el id truena (la base tarda y vence), el uso ya quedó sumado como en develop y la fila queda sin id', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { currentUses: 2 }) })
    conTransaccionesQueSeDeshacen(db)
    db.estado.etiquetarTruena = true
    const orden = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    await asentar()
    expect(filasDe(db, orden.id)).toEqual([expect.objectContaining({ discountId: null, name: 'Primeros 100' })])
    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })

  it('r5 #4: si la fila ya no está (la quitaron antes de la suma), el uso cuenta igual que en develop y no se crea ninguna fila', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { currentUses: 2 }) })
    conTransaccionesQueSeDeshacen(db, () => db.descuentos.splice(0, db.descuentos.length))
    const orden = await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    await asentar()
    expect(filasDe(db, orden.id)).toEqual([])
    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })

  it('🔴 v2: la venta misma nunca escribe el id (lo escribe sólo la transacción del uso)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { currentUses: 2 }) })
    const enLaVenta: any[] = []
    prismaMock.orderDiscount.create.mockImplementation(async ({ data }: any) => {
      enLaVenta.push({ ...data })
      const fila = {
        id: `od-${enLaVenta.length}`,
        appliedToItemIds: [],
        discountId: null,
        usoContado: false,
        ...data,
        amount: Number(data.amount),
      }
      db.descuentos.push(fila)
      return fila
    })
    await createOrderWithItems(VENUE, venta({ performedBy: 'sesion-1', discount: 1000, descuentoDeCatalogoId: PROMO }))
    await asentar()
    expect(enLaVenta).toEqual([expect.objectContaining({ name: 'Primeros 100' })])
    expect(enLaVenta[0].discountId ?? null).toBeNull()
    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })

  it('🔴 Codex r1 #3: si un renglón ya trae ese mismo descuento, la etiqueta no da una segunda fila con su id (un uso, una fila)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { scope: 'ITEM', currentUses: 2 }) })
    const orden = await createOrderWithItems(
      VENUE,
      venta({
        isOfflineReplay: true,
        createdAtLocal: Date.now(),
        performedBy: 'sesion-1',
        discount: 500,
        descuentoDeCatalogoId: PROMO,
        items: [{ name: 'Otro importe', quantity: 1, unitPrice: 10000, discountId: PROMO }],
      }),
    )
    const conId = filasDe(db, orden.id).filter(f => f.discountId === PROMO)
    expect(conId).toHaveLength(1)
    expect(filasDe(db, orden.id)).toContainEqual(expect.objectContaining({ discountId: null, name: 'Descuento de la cuenta' }))
    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })
})

describe('🔴 hz:a3cf9914:D17: el descuento que la mesa dio sin red se mide a la hora del toque, no a la de llegada', () => {
  const haceMin = (min: number) => new Date(Date.now() - min * 60_000)

  it('🔴 venció entre el toque y la reconexión: entra con su descuento y cuenta el uso', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { validUntil: haceMin(1), maxTotalUses: 100, currentUses: 2 }) })
    const cuenta = await cuentaAbierta(db)

    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { enLaCola: true, horaDelToque: haceMin(10) })

    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: PROMO, usoContado: true })])
    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })

  it('regresión: ya estaba vencido cuando la mesa lo tocó: se rechaza y no gasta uso', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { validUntil: haceMin(30), maxTotalUses: 100, currentUses: 2 }) })
    const cuenta = await cuentaAbierta(db)

    await expect(
      applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { enLaCola: true, horaDelToque: haceMin(10) }),
    ).rejects.toThrow(/expired/)
    expect(cuenta.filas()).toEqual([])
    expect(db.catalogo[PROMO].currentUses).toBe(2)
  })

  it('regresión: EN LÍNEA la hora del toque no cuenta (sólo la cola la trae)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { validUntil: haceMin(1) }) })
    const cuenta = await cuentaAbierta(db)
    await expect(
      applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { horaDelToque: haceMin(10) }),
    ).rejects.toThrow(/expired/)
  })

  it('🔴 Codex r2 #2: no estaba vigente ni al tocarlo (empezó después) ni ahora (ya venció): se rechaza, como hoy', async () => {
    const db = baseEnMemoria({
      [PROMO]: descuento(PROMO, { validFrom: haceMin(8), validUntil: haceMin(2), maxTotalUses: 100, currentUses: 2 }),
    })
    const cuenta = await cuentaAbierta(db)

    await expect(
      applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { enLaCola: true, horaDelToque: haceMin(10) }),
    ).rejects.toThrow(/expired/)
    expect(cuenta.filas()).toEqual([])
    expect(db.catalogo[PROMO].currentUses).toBe(2)
  })

  it('regresión: empezó después del toque pero sigue vigente al llegar: entra, como hoy', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { validFrom: haceMin(5), maxTotalUses: 100, currentUses: 2 }) })
    const cuenta = await cuentaAbierta(db)

    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { enLaCola: true, horaDelToque: haceMin(10) })

    expect(db.catalogo[PROMO].currentUses).toBe(3)
  })

  it('regresión: de la cola SIN hora (app vieja) se mide a la llegada, como siempre', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { validUntil: haceMin(1) }) })
    const cuenta = await cuentaAbierta(db)
    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { enLaCola: true })).rejects.toThrow(
      /expired/,
    )
  })
})

describe('🔴 hz:a3cf9914:D18: un % de cuenta que no rebaja nada (cuenta de puros combos) no gasta el uso', () => {
  /** Codex r7: el aviso no adivina la causa (cuatro rondas la adivinaron mal); la guía del soporte explica las posibles. */
  const noRebaja = (nombre: string) => `El descuento "${nombre}" no rebaja nada en esta cuenta, así que no se aplicó`
  /** Una cuenta abierta con un «Otro importe» de $100 y otro de $90 que se marca como renglón de combo. */
  async function cuentaConCombo(db: ReturnType<typeof baseEnMemoria>, conPlatillo: boolean) {
    const items = [
      ...(conPlatillo ? [{ name: 'Otro importe', quantity: 1, unitPrice: 10000 }] : []),
      { name: 'Combo', quantity: 1, unitPrice: 9000 },
    ]
    const creada = await createOrderWithItems(VENUE, venta({ items }))
    for (const r of db.renglones) if (r.orderId === creada.id && Number(r.total) === 90) r.orderPromotionId = 'combo-1'
    return { id: creada.id, filas: () => db.descuentos.filter(d => d.orderId === creada.id) }
  }

  /**
   * Como Postgres: si la transacción truena, TODO vuelve a como estaba (el rechazo de D18 ocurre DENTRO de ella, después del
   * recálculo): las filas, el contador, la cabecera de la cuenta (totales y `version`) y sus renglones (Codex r4 #3).
   */
  function deshacerSiTruena(db: ReturnType<typeof baseEnMemoria>) {
    prismaMock.$transaction.mockImplementation(async (cb: any) => {
      const filas = db.descuentos.map(f => ({ ...f }))
      const catalogo = Object.fromEntries(Object.entries(db.catalogo).map(([k, v]) => [k, { ...v }]))
      const ordenes = [...db.ordenes].map(([k, v]) => [k, { ...v }] as const)
      const renglones = db.renglones.map(r => ({ ...r }))
      try {
        return await cb(prismaMock)
      } catch (e) {
        db.descuentos.splice(0, db.descuentos.length, ...filas)
        Object.assign(db.catalogo, catalogo)
        for (const [k, v] of ordenes) db.ordenes.set(k, v)
        db.renglones.splice(0, db.renglones.length, ...renglones)
        throw e
      }
    })
  }
  /** La cabecera de la cuenta tal como está (para comprobar que el rechazo la deja idéntica, `version` incluida). */
  const cabecera = (db: ReturnType<typeof baseEnMemoria>, id: string) => ({ ...db.ordenes.get(id)! })

  it('🔴 un 10 % sobre una cuenta de puro combo: rechazo con aviso claro, sin fila y el «primeros N» conserva su uso', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 5 }) })
    deshacerSiTruena(db)
    const cuenta = await cuentaConCombo(db, false)
    const antes = cabecera(db, cuenta.id)

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow(noRebaja('Primeros 100'))
    expect(cuenta.filas()).toEqual([])
    expect(db.catalogo[PROMO].currentUses).toBe(5)
    expect(cabecera(db, cuenta.id)).toEqual(antes)
  })

  it('🔴 de la cola sin red tampoco gasta el uso (el importe es $0: no hay nada que honrar)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 5 }) })
    deshacerSiTruena(db)
    const cuenta = await cuentaConCombo(db, false)
    const antes = cabecera(db, cuenta.id)

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { enLaCola: true })).rejects.toThrow(
      BadRequestError,
    )
    expect(cuenta.filas()).toEqual([])
    expect(db.catalogo[PROMO].currentUses).toBe(5)
    expect(cabecera(db, cuenta.id)).toEqual(antes)
  })

  it('regresión: con un platillo además del combo, el % rebaja sólo el platillo y cuenta un uso', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 5 }) })
    const cuenta = await cuentaConCombo(db, true)

    const r = await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')

    expect(r.amount).toBe(10)
    expect(db.catalogo[PROMO].currentUses).toBe(6)
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: PROMO, usoContado: true })])
  })

  it('🔴 Codex r2 #1: si el recálculo deja la fila en $0 (el dueño cambió el platillo a la mitad), se deshace todo y no gasta uso', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 5 }) })
    deshacerSiTruena(db)
    const cuenta = await cuentaConCombo(db, true)
    // Al crear la fila, el platillo deja de llevar descuento de cuenta (lo que leerá el recálculo).
    const crear = prismaMock.orderDiscount.create.getMockImplementation()!
    prismaMock.orderDiscount.create.mockImplementation(async (args: any) => {
      const fila = await crear(args)
      for (const r of db.renglones) if (r.orderId === cuenta.id) r.orderPromotionId = 'combo-1'
      return fila
    })

    const antes = cabecera(db, cuenta.id)
    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow(/no rebaja nada/)
    expect(cuenta.filas()).toEqual([])
    expect(db.catalogo[PROMO].currentUses).toBe(5)
    expect(cabecera(db, cuenta.id)).toEqual(antes)
  })

  it('🔴 la cuenta ya no tiene nada por descontar (otro descuento la dejó en $0): rechazo y sin gastar uso', async () => {
    const db = baseEnMemoria({
      [SIN_TOPE]: descuento(SIN_TOPE, { type: 'FIXED_AMOUNT', value: 100 }),
      [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 5 }),
    })
    deshacerSiTruena(db)
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, SIN_TOPE, 'sesion-1')
    const antes = cabecera(db, cuenta.id)

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow(/nada por descontar/)
    expect(db.catalogo[PROMO].currentUses).toBe(5)
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: SIN_TOPE })])
    expect(cabecera(db, cuenta.id)).toEqual(antes)
  })

  it('🔴 Codex r4 #2 / r5 #3: el dueño mueve la bebida a la categoría que ya tenía descuento: el aviso dice que no queda nada, no culpa a los combos', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { maxTotalUses: 100, currentUses: 5 }) })
    deshacerSiTruena(db)
    // Platillo de $90 (categoría A) y bebida de $10 (categoría B), con un 100 % del motor sólo para la categoría A ($90).
    const items = [
      { name: 'Platillo', quantity: 1, unitPrice: 9000 },
      { name: 'Bebida', quantity: 1, unitPrice: 1000 },
    ]
    const creada = await createOrderWithItems(VENUE, venta({ items }))
    const [platillo, bebida] = db.renglones.filter(r => r.orderId === creada.id)
    Object.assign(platillo, { productId: 'p-platillo', product: { categoryId: 'cat-A' } })
    Object.assign(bebida, { productId: 'p-bebida', product: { categoryId: 'cat-B' } })
    db.descuentos.push({
      id: 'od-categoria',
      orderId: creada.id,
      discountId: null,
      type: 'PERCENTAGE',
      value: 100,
      amount: 90,
      appliedToItemIds: [],
      usoContado: false,
      createdAt: new Date(Date.now() - 60_000),
      reparto: nuevoRepartoDirigido(90, { [platillo.id]: 90 }, { espejo: false, ambito: { productos: [], categorias: ['cat-A'] } }),
    })
    Object.assign(db.ordenes.get(creada.id)!, { discountAmount: 90, total: 10, remainingBalance: 10 })
    const antes = cabecera(db, creada.id)
    // Mientras el 10 % se aplica, el DUEÑO pasa la bebida a la categoría A desde el panel: el recálculo extiende el 100 % a toda la
    // cuenta y el 10 % queda en $0. Sin el cambio de categoría el 10 % rebajaría $10 (se calcula sobre platillo + bebida).
    const crear = prismaMock.orderDiscount.create.getMockImplementation()!
    prismaMock.orderDiscount.create.mockImplementation(async (args: any) => {
      const fila = await crear(args)
      // Como Postgres: la hora del alta, en la fila GUARDADA (el doble no la pone y devuelve una copia).
      db.descuentos.find(d => d.id === fila.id)!.createdAt = new Date()
      bebida.product = { categoryId: 'cat-A' }
      return fila
    })

    await expect(applyOrderDiscount(VENUE, creada.id, PROMO, 'sesion-1')).rejects.toThrow('La cuenta ya no tiene nada por descontar')
    expect(db.catalogo[PROMO].currentUses).toBe(5)
    expect(db.descuentos.filter(d => d.orderId === creada.id).map(d => d.id)).toEqual(['od-categoria'])
    expect(cabecera(db, creada.id)).toEqual(antes)
  })

  it('🔴 Codex r5 #2 / r7: un 0 % sin tope se rechaza sin afirmar una causa (ni el tope ni los combos) y no gasta el uso', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { value: 0, maxTotalUses: 100, currentUses: 5 }) })
    deshacerSiTruena(db)
    const cuenta = await cuentaAbierta(db)
    const antes = cabecera(db, cuenta.id)

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow(noRebaja('Primeros 100'))
    expect(db.catalogo[PROMO].currentUses).toBe(5)
    expect(cuenta.filas()).toEqual([])
    expect(cabecera(db, cuenta.id)).toEqual(antes)
  })

  it('🔴 Codex r7 #1: un 0.004 % sobre puro combo no dice «vale 0 %» (no lo vale): el aviso no adivina la causa', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { value: 0.004, maxTotalUses: 100, currentUses: 5 }) })
    deshacerSiTruena(db)
    const cuenta = await cuentaConCombo(db, false)

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow(noRebaja('Primeros 100'))
    expect(db.catalogo[PROMO].currentUses).toBe(5)
    expect(cuenta.filas()).toEqual([])
  })
})

describe('Codex D17/D18 r1 #3: la respuesta dice lo que la fila quedó valiendo después del recálculo', () => {
  it('🔴 otra caja ya dio un % que el recálculo ordena DESPUÉS (su fila quedó más nueva): la respuesta trae el importe guardado', async () => {
    const B80 = 'desc-b80'
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { value: 50 }), [B80]: descuento(B80, { value: 80 }) })
    // Como Postgres con `select`: `create` devuelve una COPIA, no la fila viva que luego cambia el recálculo.
    const crear = prismaMock.orderDiscount.create.getMockImplementation()!
    prismaMock.orderDiscount.create.mockImplementation(async (args: any) => ({ ...(await crear(args)) }))
    const cuenta = await cuentaAbierta(db)
    await applyOrderDiscount(VENUE, cuenta.id, B80, 'sesion-2')
    // La fila de la otra caja quedó con un `createdAt` más nuevo que el de la nuestra (la hora de su alta; p. ej. por el reloj).
    db.descuentos.find(d => d.discountId === B80)!.createdAt = new Date(Date.now() + 60_000)

    const r = await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')

    const guardada = db.descuentos.find(d => d.discountId === PROMO)!
    expect(r.amount).toBe(Number(guardada.amount))
    expect(r.amount).toBeGreaterThan(0)
  })
})

/**
 * hz:3f9045b4:D2: en Mesas del POS (ANDROID/WINDOWS), un descuento con un cupón activo sólo se da con su código (la regla «a» del
 * founder del 8-dic, la misma de la TPV en D4). En línea se rechaza por su id, salvo el asignado que la clienta de la cuenta puede usar
 * hoy; lo que la mesa ya dio sin red (la cola) entra igual, nunca va a cuarentena.
 */
describe('hz:3f9045b4:D2: descuento con cupón en Mesas del POS', () => {
  it('🔴 en línea, por su id, se rechaza con qué hacer y no deja fila', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { cupones: 1 }) })
    const cuenta = await cuentaAbierta(db)

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow(/pide el código al cliente/)
    expect(cuenta.filas()).toEqual([])
    expect(db.catalogo[PROMO].currentUses).toBe(0)
  })

  it('🔴 la cola sin red lo aplica igual (la mesa ya lo dio)', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { cupones: 1 }) })
    const cuenta = await cuentaAbierta(db)

    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { enLaCola: true })
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: PROMO })])
  })

  it('🔴 el asignado que la clienta de la cuenta puede usar hoy sí entra', async () => {
    const db = baseEnMemoria({ [PROMO]: descuento(PROMO, { cupones: 1 }) })
    const cuenta = await cuentaAbierta(db)
    db.ordenes.get(cuenta.id)!.customerId = 'cliente-1'
    prismaMock.customerDiscount.findMany.mockResolvedValue([
      {
        discountId: PROMO,
        customerId: 'cliente-1',
        maxUses: null,
        usageCount: 0,
        discount: { ...db.catalogo[PROMO], priority: 0, maxUsesPerCustomer: null, minPurchaseAmount: null },
      },
    ] as never)

    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: PROMO })])
  })

  it('regresión: uno sin cupón se aplica como siempre', async () => {
    const db = baseEnMemoria({ [SIN_TOPE]: descuento(SIN_TOPE) })
    const cuenta = await cuentaAbierta(db)

    await applyOrderDiscount(VENUE, cuenta.id, SIN_TOPE, 'sesion-1')
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: SIN_TOPE })])
  })
})

/**
 * hz:9520ac8a:D4: el premio de referidos (origen REFERRAL_TIER; el «permanente» no tiene cupón) es de UNA clienta. En Mesas del POS
 * (ANDROID/WINDOWS), ponerlo por su id en la cuenta de otra persona se rechaza en línea; a su dueña sí, y lo que la mesa ya dio sin red
 * (la cola) entra igual: nunca va a cuarentena (la misma regla que el cupón de D2).
 */
describe('hz:9520ac8a:D4: premio de referidos en Mesas del POS', () => {
  const premio = () => descuento(PROMO, { source: 'REFERRAL_TIER', name: 'Referral TIER_3 permanent discount — Ana Refiere' })
  const deAna = (db: ReturnType<typeof baseEnMemoria>) =>
    prismaMock.customerDiscount.findMany.mockImplementation(async ({ where }: any) =>
      where.customerId === 'ana'
        ? ([
            {
              discountId: PROMO,
              customerId: 'ana',
              maxUses: null,
              usageCount: 0,
              discount: { ...db.catalogo[PROMO], priority: 0, maxUsesPerCustomer: null, minPurchaseAmount: null },
            },
          ] as never)
        : ([] as never),
    )

  it('🔴 en la cuenta de otra clienta se rechaza con qué hacer y no deja fila', async () => {
    const db = baseEnMemoria({ [PROMO]: premio() })
    deAna(db)
    const cuenta = await cuentaAbierta(db)
    db.ordenes.get(cuenta.id)!.customerId = 'beto'

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow(/premio de referidos/)
    expect(cuenta.filas()).toEqual([])
  })

  it('🔴 en una cuenta sin clienta también se rechaza', async () => {
    const db = baseEnMemoria({ [PROMO]: premio() })
    deAna(db)
    const cuenta = await cuentaAbierta(db)

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow(/premio de referidos/)
    expect(cuenta.filas()).toEqual([])
  })

  it('en la cuenta de su dueña sí entra', async () => {
    const db = baseEnMemoria({ [PROMO]: premio() })
    deAna(db)
    const cuenta = await cuentaAbierta(db)
    db.ordenes.get(cuenta.id)!.customerId = 'ana'

    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: PROMO })])
  })

  it('🔴 la cola sin red lo aplica igual (la mesa ya lo dio)', async () => {
    const db = baseEnMemoria({ [PROMO]: premio() })
    deAna(db)
    const cuenta = await cuentaAbierta(db)
    db.ordenes.get(cuenta.id)!.customerId = 'beto'

    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1', false, undefined, {}, { enLaCola: true })
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: PROMO })])
  })

  it('🔴 Codex r1 #3: ya puesto (la cuenta era de Ana y otra caja cambió la clienta), el reenvío dice «ya está aplicado», no que elija a la clienta', async () => {
    const db = baseEnMemoria({ [PROMO]: premio() })
    deAna(db)
    const cuenta = await cuentaAbierta(db)
    db.ordenes.get(cuenta.id)!.customerId = 'ana'
    await applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')
    db.ordenes.get(cuenta.id)!.customerId = 'beto'

    await expect(applyOrderDiscount(VENUE, cuenta.id, PROMO, 'sesion-1')).rejects.toThrow('Ese descuento ya está aplicado a la cuenta')
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: PROMO })])
  })

  it('regresión: una promoción del negocio sin origen se sigue dando en cualquier cuenta', async () => {
    const db = baseEnMemoria({ [SIN_TOPE]: descuento(SIN_TOPE, { source: null }) })
    const cuenta = await cuentaAbierta(db)
    db.ordenes.get(cuenta.id)!.customerId = 'beto'

    await applyOrderDiscount(VENUE, cuenta.id, SIN_TOPE, 'sesion-1')
    expect(cuenta.filas()).toEqual([expect.objectContaining({ discountId: SIN_TOPE })])
  })
})
