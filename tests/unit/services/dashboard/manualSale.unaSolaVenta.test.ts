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
 * Ahora cada transacción aparta TODAS las fichas del ICCID (`FOR UPDATE`) antes de leer nada: si alguna está vendida es
 * «ICCID ya vendido» (o, en un reintento, la venta del intento anterior si es la suya).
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

import { createOneManualSale, bulkManualSales } from '@/services/dashboard/manualSale.service'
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
    $queryRaw: jest.fn().mockResolvedValue(fichas),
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
  it('aparta TODAS las fichas del ICCID en la organización (FOR UPDATE, por id) antes de leer la SIM y de escribir', async () => {
    usar([disponible])

    const resultado = await createOneManualSale('org-1', 'actor-1', fila, OPCIONES)

    expect(resultado.ok).toBe(true)
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
    const llamada = tx.$queryRaw.mock.calls[0]
    const sql = sqlDe(llamada)
    expect(sql).toMatch(/FROM "SerializedItem"/)
    // La de organización y las de sus sucursales.
    expect(sql).toMatch(/"organizationId" = \?/)
    expect(sql).toMatch(/"venueId" IN \(SELECT/)
    expect(sql).toMatch(/ORDER BY si\."id"/)
    expect(sql).toMatch(/FOR UPDATE/)
    // El ICCID tal cual (sin espacios), en mayúsculas y en minúsculas; y la organización.
    expect(valoresDe(llamada)).toEqual(expect.arrayContaining(['8952140064323812041f', '8952140064323812041F', 'org-1']))
    // Antes de leer la SIM (así la lee ya con lo guardado por la otra carga) y antes de crear la orden.
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(resolveIccidMock.mock.invocationCallOrder[0])
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.order.create.mock.invocationCallOrder[0])
  })

  it.each<[string, Ficha[]]>([
    ['la otra petición ya la vendió', [{ ...disponible, status: 'SOLD', orderItemId: 'otro-renglon' }]],
    [
      'su ficha de SUCURSAL ya está vendida aunque la de organización siga AVAILABLE',
      [disponible, { id: 'sim-tienda', status: 'SOLD', orderItemId: 'otro-renglon' }],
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
  /** Primer intento: se guarda y se pierde la respuesta. Segundo: encuentra la SIM vendida por el renglón `deQuien`. */
  function commitPerdido(deQuien: 'propia' | 'ajena') {
    const primero = transaccion([disponible])
    const segundo = transaccion([{ ...disponible, status: 'SOLD', orderItemId: 'orderitem-1' }])
    segundo.orderItem.findUnique.mockImplementation(async () => ({
      productSku: '8952140064323812041F',
      order: {
        id: 'order-1',
        venueId: 'store-venue-1',
        orderNumber: deQuien === 'propia' ? primero.order.create.mock.calls[0][0].data.orderNumber : 'ORD-EXT-de-otra-carga',
        total: { toString: () => '150' },
        servedById: 'seller-1',
        payments: [{ saleVerification: { id: 'verification-1', status: 'COMPLETED' } }],
      },
    }))
    ;(prismaMock.$transaction as jest.Mock)
      .mockImplementationOnce(async (cb: any) => {
        await cb(primero)
        throw Object.assign(new Error('Server has closed the connection.'), { code: 'P1017' })
      })
      .mockImplementationOnce(async (cb: any) => cb(segundo))
    return { primero, segundo }
  }

  it('si la vendió el intento anterior (su folio), la fila es esa venta, no «omitida», y escribe su bitácora una vez', async () => {
    const { segundo } = commitPerdido('propia')

    const resultado = await createOneManualSale('org-1', 'actor-1', fila, OPCIONES)

    expect(resultado).toEqual({
      ok: true,
      orderId: 'order-1',
      verificationId: 'verification-1',
      venueId: 'store-venue-1',
      saleStatus: 'COMPLETED',
    })
    expect(segundo.orderItem.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'orderitem-1' } }))
    expect(segundo.order.create).not.toHaveBeenCalled()
    expect(logActionMock).toHaveBeenCalledTimes(1)
    expect(logActionMock.mock.calls[0][0]).toMatchObject({ action: 'MANUAL_SALE_CREATED', entityId: 'order-1', venueId: 'store-venue-1' })
    expect(prismaMock.serializedItemCustodyEvent.create as jest.Mock).toHaveBeenCalledTimes(1)
  })

  it('si la vendió OTRA carga entre los dos intentos, es «ICCID ya vendido» y no se crea nada', async () => {
    const { segundo } = commitPerdido('ajena')

    const resultado = await createOneManualSale('org-1', 'actor-1', fila, OPCIONES)

    expect(resultado).toEqual({ ok: false, error: 'ICCID ya vendido' })
    expect(segundo.order.create).not.toHaveBeenCalled()
    expect(logActionMock).not.toHaveBeenCalled()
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
