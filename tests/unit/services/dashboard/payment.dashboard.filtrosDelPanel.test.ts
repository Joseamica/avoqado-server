/**
 * hz:fe08a09c:D1 — los filtros de importe, internacional, marca y pestaña llegan a la lista de pagos.
 *
 * Que traigan los pagos correctos se prueba contra Postgres (`listSummary-sql-parity.integration.test.ts`). Aquí va lo que esa base
 * no tiene: el negocio con cobros del sistema anterior de QR (viven en otra base y se mezclan antes de cortar la página), y que la
 * ruta no tire los parámetros.
 */
jest.mock('@/services/legacy/legacyPool', () => require('@tests/__helpers__/puenteQrLegacy').moduloLegacyPool)

import { prismaMock } from '@tests/__helpers__/setup'
import { MINDFORM, PUENTE_CAIDO, TAMANO_DE_PAGINA, cobrosLegacy, puenteContesta } from '@tests/__helpers__/puenteQrLegacy'
import { fetchPaymentsExportPage, getPaymentsData } from '@/services/dashboard/payment.dashboard.service'
import { getPaymentsData as rutaDeLaLista } from '@/controllers/dashboard/payment.dashboard.controller'
import { PaymentsListQuerySchema } from '@/schemas/dashboard/listSummary.schema'

/** 600 cobros QR de $100 + $10; el 2.º, el 550.º y el 551.º valen $300 + $10. Van en dos páginas del puente. */
const historia = () => cobrosLegacy(600).map((c, i) => (i === 1 || i === 549 || i === 550 ? { ...c, amount: '30000' } : c))
const enDosPaginas = () => puenteContesta(historia().slice(0, TAMANO_DE_PAGINA), historia().slice(TAMANO_DE_PAGINA))
/** Un cobro de Avoqado que pasa el filtro, entre el 2.º y el 550.º de QR. */
const NATIVO = { id: 'cnativo', createdAt: new Date(Date.UTC(2026, 9, 20, 11, 59, 0)) }
const CAROS = { total: { operator: 'gt' as const, value: 200 } }

beforeEach(() => {
  ;(prismaMock.$queryRaw as jest.Mock).mockReset().mockImplementation(async (sql: TemplateStringsArray | { sql: string }) => {
    const texto = 'sql' in sql ? sql.sql : sql.join('?')
    return texto.includes('COUNT(*)') ? [{ total: 1 }] : [NATIVO]
  })
  ;(prismaMock.payment.count as jest.Mock).mockReset().mockResolvedValue(77)
  ;(prismaMock.payment.findMany as jest.Mock).mockReset().mockResolvedValue([{ ...NATIVO, venueId: MINDFORM }])
})

describe('negocio con cobros del sistema anterior de QR', () => {
  it('🔴 filtra también los de QR antes de cortar la página, y el total cuenta sólo los que pasan', async () => {
    enDosPaginas()
    const uno = await getPaymentsData(MINDFORM, 1, 2, CAROS)
    expect(uno.data.map((p: any) => p.id)).toEqual(['legacy-pi_00001', 'cnativo'])
    expect(uno.meta).toMatchObject({ total: 4, pageCount: 2 })
    expect(uno.meta).not.toHaveProperty('legacyUnavailable')

    enDosPaginas()
    const dos = await getPaymentsData(MINDFORM, 2, 2, CAROS)
    expect(dos.data.map((p: any) => p.id)).toEqual(['legacy-pi_00549', 'legacy-pi_00550'])
    expect(dos.meta.total).toBe(4)
  })

  it('los de Avoqado se releen por id, sólo los de esa página y siempre con su sucursal', async () => {
    enDosPaginas()
    await getPaymentsData(MINDFORM, 1, 2, CAROS)
    expect((prismaMock.payment.findMany as jest.Mock).mock.calls[0][0]).toMatchObject({
      where: { venueId: MINDFORM, id: { in: ['cnativo'] } },
    })
  })

  it('la pestaña y la marca también valen para los de QR (un cobro QR aceptado es «Completado» y nunca «Reembolsado»)', async () => {
    enDosPaginas()
    expect((await getPaymentsData(MINDFORM, 1, 2, { statusTab: 'refunded' })).meta.total).toBe(1)
    enDosPaginas()
    expect((await getPaymentsData(MINDFORM, 1, 2, { statusTab: 'completed', cardBrands: ['VISA'] })).meta.total).toBe(601)
  })

  it('en «Completadas» sin otro filtro pasan todos: se pide sólo la ventana, sin recorrer su historial en cada página', async () => {
    puenteContesta(historia().slice(0, TAMANO_DE_PAGINA), PUENTE_CAIDO) // la segunda página de su historial no se pide
    const r = await getPaymentsData(MINDFORM, 1, 2, { statusTab: 'completed' })
    expect(r.data.map((p: any) => p.id)).toEqual(['legacy-pi_00000', 'legacy-pi_00001'])
    expect(r.meta).not.toHaveProperty('legacyUnavailable')
  })

  it('en «Reembolsadas» no se recorren los de QR: ninguno puede salir ahí', async () => {
    puenteContesta(PUENTE_CAIDO)
    expect((await getPaymentsData(MINDFORM, 1, 2, { statusTab: 'refunded' })).meta).not.toHaveProperty('legacyUnavailable')
  })

  it('🔴 elegir el origen «QR» trae los de QR y ninguno de Avoqado: ese origen no existe en Postgres y la lista tronaba', async () => {
    puenteContesta(cobrosLegacy(2))
    await getPaymentsData(MINDFORM, 1, 2, { sources: ['QR_LEGACY'] })
    expect((prismaMock.payment.findMany as jest.Mock).mock.calls[0][0].where.source).toEqual({ in: [] })
  })

  it('si el puente se cae a media lectura, lo dice', async () => {
    puenteContesta(historia().slice(0, TAMANO_DE_PAGINA), PUENTE_CAIDO)
    const r = await getPaymentsData(MINDFORM, 1, 2, CAROS)
    expect(r.meta).toMatchObject({ total: 2, legacyUnavailable: true })
  })
})

describe('la ruta de la lista', () => {
  it('deja pasar los filtros del panel y rechaza una pestaña que no existe', () => {
    const query = {
      subtotalOp: 'gt',
      subtotalValue: 10,
      tipOp: 'eq',
      tipValue: 0,
      totalOp: 'between',
      totalValue: 1,
      totalValue2: 2.5,
      international: 'yes',
      cardBrands: 'VISA',
      statusTab: 'pending',
    }
    expect(PaymentsListQuerySchema.parse({ query }).query).toMatchObject(query)
    expect(PaymentsListQuerySchema.safeParse({ query: { statusTab: 'otra' } }).success).toBe(false)
  })
})

describe('el archivo', () => {
  it('las dos lecturas del archivo ven la misma foto: corregir o borrar un pago en medio no lo cuela ni acorta la página', async () => {
    const foto = {
      $queryRaw: jest.fn().mockResolvedValue([NATIVO]),
      payment: { findMany: jest.fn().mockResolvedValue([{ ...NATIVO, venueId: 'venue-1' }]) },
    }
    const abrir = (prismaMock.$transaction as jest.Mock).mockImplementationOnce((leer: any) => leer(foto))
    const filas = await fetchPaymentsExportPage('venue-1', CAROS, new Date(), {}, 500)
    expect(filas.map(f => f.id)).toEqual(['cnativo'])
    expect(abrir.mock.lastCall![1]).toMatchObject({ isolationLevel: 'RepeatableRead' })
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.payment.findMany).not.toHaveBeenCalled()
  })
})

describe('sin esos filtros', () => {
  it('🔴 un espacio en «Buscar» es no buscar: escondía los pagos sin tarjeta, referencia ni empleado, que el archivo sí traía', async () => {
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (ops: unknown[]) => Promise.all(ops))
    const res: any = { status: () => res, json: jest.fn() }
    await rutaDeLaLista({ params: { venueId: 'venue-1' }, query: { search: ' ' } } as any, res, e => {
      throw e
    })
    expect((prismaMock.payment.findMany as jest.Mock).mock.calls[0][0].where).not.toHaveProperty('OR')
  })

  it('la lista sigue por el camino de siempre: Prisma, sin SQL propio', async () => {
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (ops: unknown[]) => Promise.all(ops))
    const r = await getPaymentsData('venue-1', 3, 20, { methods: ['CASH'], international: ['yes', 'no'], cardBrands: [] })
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect((prismaMock.payment.findMany as jest.Mock).mock.calls[0][0]).toMatchObject({
      skip: 40,
      take: 20,
      where: { method: { in: ['CASH'] } },
    })
    expect(r.meta.total).toBe(77)
  })
})
