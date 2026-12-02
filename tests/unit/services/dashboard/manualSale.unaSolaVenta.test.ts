/**
 * Una SIM, una venta en «Subir ventas fuera de TPV» (hz:0b19f986:D5).
 *
 * Tres caminos que vendían dos veces la misma SIM:
 *   1. Dos peticiones iguales a la vez (doble clic, dos pestañas, el reintento de red del dashboard): las dos leían la SIM
 *      AVAILABLE y las dos escribían.
 *   2. La SIM con dos fichas (la de organización y la de una sucursal): `markAsSold` vende la de la sucursal y la de
 *      organización, que es la que lee la carga, seguía AVAILABLE: se podía volver a vender en otra carga.
 *   3. El reintento tras una conexión perdida en el COMMIT: si el intento anterior sí se guardó, la fila salía «omitida»
 *      aunque la venta sí se creó.
 * Ahora cada transacción toma el candado de ESA SIM en la organización (`pg_advisory_xact_lock`) y, ya con él, lee TODAS sus
 * fichas: si alguna está vendida (o ligada a una venta) es «ICCID ya vendido» (o, en un reintento, la venta del intento anterior
 * si es la suya). Codex r1: un `FOR UPDATE` no veía una ficha de sucursal creada mientras esperaba (#2), ni una vendida y luego
 * marcada dañada (#3); el folio tenía 4 caracteres al azar (#4) y el reintento perdía de quién salió la SIM (#5).
 *
 * Aquí se prueba el contrato con la transacción simulada; la carrera de verdad, contra Postgres, vive en
 * `tests/integration/dashboard/manualSale.unaSolaVenta.integration.test.ts`.
 */
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $transaction: jest.fn(),
    serializedItemCustodyEvent: { create: jest.fn() },
  },
}))

const resolveIccidMock = jest.fn()
jest.mock('@/services/dashboard/manualSale.resolvers', () => {
  const real = jest.requireActual('@/services/dashboard/manualSale.resolvers')
  return {
    __esModule: true,
    resolveIccid: (...a: any[]) => resolveIccidMock(...a),
    resolveVenue: async () => ({
      venue: { id: 'store-venue-1', name: 'Tienda (898)', slug: 'tienda-898', timezone: 'America/Mexico_City' },
    }),
    resolveStaffByCode: async () => ({ staff: { id: 'seller-1', firstName: 'Ana', lastName: 'López', employeeCode: 'P123' } }),
    resolveCategory: async () => ({ categoryId: 'cat-1' }),
    mapPaymentForm: real.mapPaymentForm,
    parseAmount: real.parseAmount,
    mapSaleStatus: real.mapSaleStatus,
  }
})

const markAsSoldMock = jest.fn()
jest.mock('@/services/serialized-inventory/serializedInventory.service', () => ({
  __esModule: true,
  serializedInventoryService: { markAsSold: (...a: any[]) => markAsSoldMock(...a) },
}))
const logActionMock = jest.fn().mockResolvedValue(undefined)
jest.mock('@/services/dashboard/activity-log.service', () => ({
  __esModule: true,
  logAction: (...a: any[]) => logActionMock(...a),
}))

import { createOneManualSale, bulkManualSales, llaveDeLaSim } from '@/services/dashboard/manualSale.service'
import prisma from '@/utils/prismaClient'
import type { ManualSaleRowInput } from '@/schemas/dashboard/manualSale.schema'

const prismaMock = prisma as jest.Mocked<typeof prisma>
const OPCIONES = { requireLinkingNumber: false }

const fila: ManualSaleRowInput = {
  iccid: ' 8952140064323812041f ',
  promoterCode: 'P123',
  promoterName: 'Ana López',
  storeId: '898',
  storeName: 'Tienda (898)',
  saleDate: '2026-04-24',
  saleType: 'Línea nueva',
  paymentForm: 'Efectivo',
  amount: 150,
  simType: 'SIM de Evento',
}

type Ficha = { id: string; status: string; orderItemId: string | null }
const disponible: Ficha = { id: 'sim-org', status: 'AVAILABLE', orderItemId: null }

/** La transacción simulada; `fichas` es lo que encuentra la lectura con las fichas apartadas. */
function transaccion(fichas: Ficha[]) {
  return {
    // El candado no devuelve nada que se use; la lectura de las fichas, lo que haya.
    $queryRaw: jest
      .fn()
      .mockImplementation(async (sql: TemplateStringsArray) =>
        sql.join('?').includes('pg_advisory_xact_lock') ? [{ pg_advisory_xact_lock: '' }] : fichas,
      ),
    order: { create: jest.fn().mockResolvedValue({ id: 'order-1' }) },
    orderItem: { create: jest.fn().mockResolvedValue({ id: 'orderitem-1' }), findUnique: jest.fn() },
    payment: { create: jest.fn().mockResolvedValue({ id: 'payment-1' }) },
    saleVerification: { create: jest.fn().mockResolvedValue({ id: 'verification-1' }) },
  }
}
let tx: ReturnType<typeof transaccion>
function usar(fichas: Ficha[]) {
  tx = transaccion(fichas)
  ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (cb: any) => cb(tx))
}

/** El texto SQL de una llamada a `$queryRaw` como plantilla etiquetada, y sus valores (con `Prisma.join` aplanado). */
const sqlDe = (llamada: unknown[]) => (llamada[0] as TemplateStringsArray).join('?')
const valoresDe = (llamada: unknown[]) => llamada.slice(1).flatMap(v => ((v as { values?: unknown[] })?.values ?? [v]) as unknown[])

beforeEach(() => {
  jest.clearAllMocks()
  logActionMock.mockResolvedValue(undefined)
  markAsSoldMock.mockResolvedValue({ item: { id: 'sim-org' } })
  resolveIccidMock.mockResolvedValue({
    item: {
      id: 'sim-org',
      serialNumber: '8952140064323812041F',
      categoryId: 'cat-1',
      custodyState: 'SUPERVISOR_HELD',
      assignedSupervisorId: 'sup-1',
    },
  })
})

describe('createOneManualSale — una SIM, una venta (D5)', () => {
  it('primero el candado de ESA SIM en la organización; con él lee todas sus fichas; todo antes de leer la SIM y de escribir', async () => {
    usar([disponible])

    const resultado = await createOneManualSale('org-1', 'actor-1', fila, OPCIONES)

    expect(resultado.ok).toBe(true)
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2)
    const [candado, lectura] = tx.$queryRaw.mock.calls
    expect(sqlDe(candado)).toMatch(/SELECT pg_advisory_xact_lock\(hashtextextended\(\?, 0\)\)/)
    expect(valoresDe(candado)).toEqual([llaveDeLaSim('org-1', '8952140064323812041F')])
    const sql = sqlDe(lectura)
    expect(sql).toMatch(/FROM "SerializedItem"/)
    // La de organización y las de sus sucursales.
    expect(sql).toMatch(/"organizationId" = \?/)
    expect(sql).toMatch(/"venueId" IN \(SELECT/)
    // El ICCID tal cual (sin espacios), en mayúsculas y en minúsculas; y la organización.
    expect(valoresDe(lectura)).toEqual(expect.arrayContaining(['8952140064323812041f', '8952140064323812041F', 'org-1']))
    // Candado → fichas → la SIM → la orden: así cada lectura ya ve lo que guardó la otra carga de la misma SIM.
    const orden = tx.$queryRaw.mock.invocationCallOrder
    expect(orden[0]).toBeLessThan(orden[1])
    expect(orden[1]).toBeLessThan(resolveIccidMock.mock.invocationCallOrder[0])
    expect(orden[1]).toBeLessThan(tx.order.create.mock.invocationCallOrder[0])
  })

  it('la misma SIM tecleada con espacios o en minúsculas toma el MISMO candado; otra organización, otro', () => {
    expect(llaveDeLaSim('org-1', ' 8952140064323812041f ')).toBe(llaveDeLaSim('org-1', '8952140064323812041F'))
    expect(llaveDeLaSim('org-1', '8952140064323812041F')).not.toBe(llaveDeLaSim('org-2', '8952140064323812041F'))
  })

  it('el folio lleva 10 caracteres al azar: dos cargas en el mismo milisegundo no comparten folio (Codex r1, #4)', async () => {
    usar([disponible])

    await createOneManualSale('org-1', 'actor-1', fila, OPCIONES)

    expect(tx.order.create.mock.calls[0][0].data.orderNumber).toMatch(/^ORD-EXT-\d+-[0-9A-F]{10}$/)
  })

  it.each<[string, Ficha[]]>([
    ['la otra petición ya la vendió', [{ ...disponible, status: 'SOLD', orderItemId: 'otro-renglon' }]],
    [
      'su ficha de SUCURSAL ya está vendida aunque la de organización siga AVAILABLE',
      [disponible, { id: 'sim-tienda', status: 'SOLD', orderItemId: 'otro-renglon' }],
    ],
    [
      'su ficha se vendió y después la marcaron dañada (sigue ligada a su venta; Codex r1, #3)',
      [disponible, { id: 'sim-tienda', status: 'DAMAGED', orderItemId: 'otro-renglon' }],
    ],
  ])('si %s, regresa «ICCID ya vendido» y no escribe NADA', async (_caso, fichas) => {
    usar(fichas)

    const resultado = await createOneManualSale('org-1', 'actor-1', fila, OPCIONES)

    expect(resultado).toEqual({ ok: false, error: 'ICCID ya vendido' })
    expect(resolveIccidMock).not.toHaveBeenCalled()
    expect(tx.order.create).not.toHaveBeenCalled()
    expect(tx.orderItem.create).not.toHaveBeenCalled()
    expect(tx.payment.create).not.toHaveBeenCalled()
    expect(tx.saleVerification.create).not.toHaveBeenCalled()
    expect(markAsSoldMock).not.toHaveBeenCalled()
    // En el primer intento ni siquiera se busca de quién es: sólo un reintento puede ser la venta propia.
    expect(tx.orderItem.findUnique).not.toHaveBeenCalled()
    expect(logActionMock).not.toHaveBeenCalled()
    expect(prismaMock.serializedItemCustodyEvent.create as jest.Mock).not.toHaveBeenCalled()
  })

  it('sin ninguna ficha vendida, lo demás lo decide la lectura de la SIM ya apartada (regresión: «ICCID no existe»)', async () => {
    usar([])
    resolveIccidMock.mockResolvedValue({ error: 'ICCID no existe' })

    const resultado = await createOneManualSale('org-1', 'actor-1', fila, OPCIONES)

    expect(resultado).toEqual({ ok: false, error: 'ICCID no existe' })
    expect(tx.order.create).not.toHaveBeenCalled()
  })
})

describe('createOneManualSale — reintento tras perder la conexión en el COMMIT (D5)', () => {
  /**
   * Primer intento: se guarda (su renglón es `orderitem-1`) y se pierde la respuesta. Segundo: encuentra las fichas `fichas`.
   * La venta propia se reconoce por el id del renglón que creó el intento anterior, no por el folio (Codex r1 #4 y r2).
   */
  function commitPerdido(fichas: Ficha[]) {
    const primero = transaccion([disponible])
    const segundo = transaccion(fichas)
    ;(prismaMock.$transaction as jest.Mock)
      .mockImplementationOnce(async (cb: any) => {
        await cb(primero)
        throw Object.assign(new Error('Server has closed the connection.'), { code: 'P1017' })
      })
      .mockImplementationOnce(async (cb: any) => cb(segundo))
    return { primero, segundo }
  }

  it.each<[string, Ficha[]]>([
    ['la ficha de organización', [{ ...disponible, status: 'SOLD', orderItemId: 'orderitem-1' }]],
    [
      'la ficha de SUCURSAL (la que vende `markAsSold` si existe)',
      [disponible, { id: 'sim-tienda', status: 'SOLD', orderItemId: 'orderitem-1' }],
    ],
  ])(
    'si el intento anterior la vendió por %s, la fila es esa venta, no «omitida», con su bitácora y su custodia una vez',
    async (_caso, fichas) => {
      const { segundo } = commitPerdido(fichas)

      const resultado = await createOneManualSale('org-1', 'actor-1', fila, OPCIONES)

      expect(resultado).toEqual({
        ok: true,
        orderId: 'order-1',
        verificationId: 'verification-1',
        venueId: 'store-venue-1',
        saleStatus: 'COMPLETED',
      })
      expect(segundo.order.create).not.toHaveBeenCalled()
      expect(logActionMock).toHaveBeenCalledTimes(1)
      expect(logActionMock.mock.calls[0][0]).toMatchObject({ action: 'MANUAL_SALE_CREATED', entityId: 'order-1', venueId: 'store-venue-1' })
      expect(prismaMock.serializedItemCustodyEvent.create as jest.Mock).toHaveBeenCalledTimes(1)
      // La misma bitácora que habría escrito el intento que se guardó: su ficha y de quién salió la SIM (Codex r1 #5 y r2).
      expect((prismaMock.serializedItemCustodyEvent.create as jest.Mock).mock.calls[0][0].data).toMatchObject({
        serializedItemId: 'sim-org',
        fromState: 'SUPERVISOR_HELD',
        fromStaffId: 'sup-1',
        toState: 'SOLD',
      })
    },
  )

  it('si la vendió OTRA carga entre los dos intentos (otro renglón), es «ICCID ya vendido» aunque su folio fuera igual', async () => {
    const { segundo } = commitPerdido([{ ...disponible, status: 'SOLD', orderItemId: 'renglon-de-otra-carga' }])
    // Aunque la otra carga hubiera sacado el mismo folio, no es esta venta: su renglón es otro.
    segundo.orderItem.findUnique.mockResolvedValue({ order: { orderNumber: 'cualquiera' } })

    const resultado = await createOneManualSale('org-1', 'actor-1', fila, OPCIONES)

    expect(resultado).toEqual({ ok: false, error: 'ICCID ya vendido' })
    expect(segundo.order.create).not.toHaveBeenCalled()
    expect(logActionMock).not.toHaveBeenCalled()
    expect(prismaMock.serializedItemCustodyEvent.create as jest.Mock).not.toHaveBeenCalled()
  })
})

describe('bulkManualSales — la fila que perdió la carrera va a «Omitidas», no a «Errores» (D5)', () => {
  it('apply=true: la SIM que la otra petición ya vendió sale en omitir con «ICCID ya vendido»', async () => {
    usar([{ ...disponible, status: 'SOLD', orderItemId: 'otro-renglon' }])

    const resultado = await bulkManualSales('org-1', 'actor-1', [fila], true, OPCIONES)

    expect(resultado.crear).toEqual([])
    expect(resultado.error).toEqual([])
    expect(resultado.omitir).toEqual([{ index: 0, iccid: fila.iccid, storeName: fila.storeName, motivo: 'ICCID ya vendido' }])
    expect(resultado.created).toBe(0)
  })
})
