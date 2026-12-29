// Reporte «Descuentos» (encargo f998c8): agrupado por motivo exacto en la base + lista paginada con tope del servidor.
import { Decimal } from '@prisma/client/runtime/library'
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import { AUTOMATICO, listarDescuentosAplicados, PAGINA_MAXIMA, SIN_MOTIVO } from '@/services/dashboard/descuentosAplicados.service'

const db = prismaMock as any

// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): los totales y los motivos cuentan APLICACIONES, en la base. Dos
// agregados: el del GROUP BY (motivos) y el de totales.
const conAgregados = (grupos: Array<{ reason: string | null; automatico: boolean; cuantos: number; importe: Decimal }>) =>
  db.$queryRaw
    .mockReset()
    .mockImplementation(async (sql: string[]) =>
      sql.join('?').includes('GROUP BY') ? grupos : [{ cuantos: 3, importe: new Decimal('45.5') }],
    )

beforeEach(() => {
  jest.clearAllMocks()
  db.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  conAgregados([
    { reason: 'Queja del cliente', automatico: false, cuantos: 2, importe: new Decimal('30') },
    { reason: null, automatico: false, cuantos: 1, importe: new Decimal('15.5') },
  ])
  db.orderDiscount.count = jest.fn().mockResolvedValue(3)
  db.orderDiscount.findMany = jest.fn().mockResolvedValue([
    {
      id: 'od-1',
      createdAt: new Date('2026-11-16T18:00:00Z'),
      orderId: 'o-1',
      name: 'Ajuste de precio',
      type: 'FIXED_AMOUNT',
      amount: new Decimal('20'),
      reason: 'Queja del cliente',
      reasonComment: 'tardó',
      isAutomatic: false,
      order: { orderNumber: 'A-12', createdAt: new Date('2026-11-16T17:40:00Z'), clientCreatedAt: null },
      appliedBy: { staff: { firstName: 'Ana', lastName: 'López' } },
      authorizedBy: { staff: { firstName: 'Beto', lastName: null } },
    },
  ])
})

describe('listarDescuentosAplicados', () => {
  it('días del negocio: 15-nov en México = 06:00 UTC a 05:59:59.999 UTC del día siguiente', async () => {
    const r = await listarDescuentosAplicados('venue-1', { from: '2026-11-15', to: '2026-11-15' })
    expect(r.from.toISOString()).toBe('2026-11-15T06:00:00.000Z')
    expect(r.to.toISOString()).toBe('2026-11-16T05:59:59.999Z')
    // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): sólo de ese negocio, de cuentas vivas, por aplicación y en
    // el periodo de la hora real de la venta (el rango en UTC).
    for (const [sql, ...valores] of db.$queryRaw.mock.calls) {
      const armada = Prisma.sql(sql, ...valores)
      expect(armada.sql).toMatch(/count\(\*\) FILTER \(WHERE od\."aplicacionId" IS NULL.*\) \+ count\(DISTINCT od\."aplicacionId"\)/)
      expect(armada.sql).toMatch(/NOT IN \('CANCELLED', 'DELETED'\)/)
      expect(armada.values[0]).toBe('venue-1')
      expect(armada.values).toContainEqual(r.from)
      expect(armada.values).toContainEqual(r.to)
    }
  })

  it('totales y agrupado por motivo salen de la base (exactos), en pesos, con «Sin motivo» como null', async () => {
    const r = await listarDescuentosAplicados('venue-1')
    expect(r.totales).toEqual({ count: 3, amount: 45.5 })
    expect(r.porMotivo).toEqual([
      { reason: 'Queja del cliente', isAutomatic: false, count: 2, amount: 30 },
      { reason: null, isAutomatic: false, count: 1, amount: 15.5 },
    ])
    expect(r.motivosRecortados).toBe(false)
  })

  it('lo que se puso solo (hz:3d4be3d8:D3) va en su propio grupo, marcado en su fila y con su filtro: no tapa a los que alguien dio sin motivo', async () => {
    conAgregados([
      { reason: null, automatico: true, cuantos: 40, importe: new Decimal('400') },
      { reason: null, automatico: false, cuantos: 1, importe: new Decimal('15.5') },
    ])
    const [fila] = await db.orderDiscount.findMany()
    db.orderDiscount.findMany.mockReset().mockResolvedValue([
      { ...fila, reason: null, isAutomatic: true, appliedBy: null },
      { ...fila, reason: null, isAutomatic: false, appliedBy: null },
      { ...fila, reason: null, isAutomatic: true }, // automático en la tienda en línea, pero aquí lo escogió una persona
    ])
    const r = await listarDescuentosAplicados('venue-1', { reason: AUTOMATICO })
    expect(r.porMotivo).toEqual([
      { reason: null, isAutomatic: true, count: 40, amount: 400 },
      { reason: null, isAutomatic: false, count: 1, amount: 15.5 },
    ])
    expect(r.rows.map(f => f.isAutomatic)).toEqual([true, false, false])
    const nadie = { isAutomatic: true, appliedById: null }
    expect(db.orderDiscount.findMany.mock.calls[0][0].where).toMatchObject({ reason: null, ...nadie })
    await listarDescuentosAplicados('venue-1', { reason: SIN_MOTIVO })
    expect(db.orderDiscount.findMany.mock.calls[1][0].where).toMatchObject({ reason: null, NOT: nadie })
  })

  it('la fila trae folio, motivo, comentario y los nombres de quien aplicó y aprobó', async () => {
    const r = await listarDescuentosAplicados('venue-1')
    expect(r.rows[0]).toEqual(
      expect.objectContaining({
        orderNumber: 'A-12',
        // D4: la fecha de la VENTA (la cuenta), la misma que filtra el periodo, no la del renglón del descuento.
        createdAt: new Date('2026-11-16T17:40:00Z'),
        amount: 20,
        reason: 'Queja del cliente',
        reasonComment: 'tardó',
        appliedBy: 'Ana López',
        authorizedBy: 'Beto',
      }),
    )
  })

  it(`tope del servidor: pageSize 5000 ⇒ ${PAGINA_MAXIMA}; orden estable createdAt e id; el total viaja`, async () => {
    const r = await listarDescuentosAplicados('venue-1', { pageSize: 5000, page: 2 })
    const args = db.orderDiscount.findMany.mock.calls[0][0]
    expect(args.take).toBe(PAGINA_MAXIMA)
    expect(args.skip).toBe(PAGINA_MAXIMA)
    expect(args.orderBy).toEqual([{ order: { createdAt: 'desc' } }, { createdAt: 'desc' }, { id: 'desc' }])
    expect(r.pagination).toEqual({ page: 2, pageSize: PAGINA_MAXIMA, total: 3, totalPages: 1 })
  })

  it('filtro por motivo exacto y por «Sin motivo»; el agrupado NO se filtra (siempre todo el periodo)', async () => {
    await listarDescuentosAplicados('venue-1', { reason: 'Queja del cliente' })
    expect(db.orderDiscount.findMany.mock.calls[0][0].where.reason).toBe('Queja del cliente')
    // El agrupado va sin el filtro de motivo (la lista lleva el suyo).
    for (const [sql, ...valores] of db.$queryRaw.mock.calls) expect(Prisma.sql(sql, ...valores).values).not.toContain('Queja del cliente')
    await listarDescuentosAplicados('venue-1', { reason: SIN_MOTIVO })
    expect(db.orderDiscount.findMany.mock.calls[1][0].where.reason).toBeNull()
    expect(db.orderDiscount.count.mock.calls[1][0].where.reason).toBeNull()
  })

  it('el agrupado tiene tope y avisa si se recortó', async () => {
    conAgregados(Array.from({ length: 101 }, (_, i) => ({ reason: `m${i}`, automatico: false, cuantos: 1, importe: new Decimal(1) })))
    const r = await listarDescuentosAplicados('venue-1')
    expect(r.porMotivo).toHaveLength(100)
    expect(r.motivosRecortados).toBe(true)
  })

  it('negocio que no existe: 404', async () => {
    db.venue.findUnique.mockResolvedValue(null)
    await expect(listarDescuentosAplicados('venue-x')).rejects.toThrow(/No encontramos/)
  })
})
