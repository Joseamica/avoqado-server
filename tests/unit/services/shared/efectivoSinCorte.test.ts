/**
 * hz:de3ca3e4:D1 (plan v12 §4 + B6): «Efectivo sin corte», la lista. El total sale de la base aparte de la página; la página tiene tope
 * del servidor y cursor `(hora, llave)`; la fecha es un día de negocio.
 */
import { listarEfectivoSinCorte, SIN_CORTE_MAXIMO, sqlSinCorte } from '@/services/shared/efectivoSinCorte'
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'
const fila = (i: number, over: Record<string, unknown> = {}) => ({
  id: `p${i}`,
  llave: `srv-cash-sale:p${i}`,
  type: 'REGULAR',
  monto: new Prisma.Decimal('100.50'),
  hora: new Date(Date.UTC(2026, 11, 8, 20, 0, 60 - i)),
  createdAt: new Date(Date.UTC(2026, 11, 8, 21)),
  orderId: `o${i}`,
  aparato: 'Barra',
  nombre: 'Ana',
  apellido: null,
  ...over,
})

// `$queryRaw` es etiqueta de plantilla: llega (textos, ...valores); los fragmentos anidados se aplanan.
const comoSql = (call: any[]) => Prisma.sql(call[0] as TemplateStringsArray, ...call.slice(1))
const sqlDe = (call: any[]) => comoSql(call).sql
const valoresDe = (call: any[]) => comoSql(call).values

describe('listarEfectivoSinCorte', () => {
  let raw: jest.Mock
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prismaMock as any).venue = { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Mexico_City' }) }
    raw = jest.fn()
    ;(prismaMock as any).$queryRaw = raw
  })

  const responder = (filas: any[], total = '0', cuenta = 0) =>
    raw.mockImplementation(async (...call: any[]) => {
      return sqlDe(call).includes('COUNT(*)') ? [{ total: new Prisma.Decimal(total), cuenta: BigInt(cuenta) }] : filas
    })

  it('el total y la cuenta son los del día entero, aunque la página traiga menos', async () => {
    responder([fila(1)], '-250.00', 7)
    const r = await listarEfectivoSinCorte(VENUE, { fecha: '2026-12-08' })
    expect(r).toMatchObject({ fecha: '2026-12-08', totalCents: -25000, cuenta: 7, siguiente: null })
    expect(r.renglones).toEqual([
      expect.objectContaining({ paymentId: 'p1', tipo: 'VENTA', montoCents: 10050, aparato: 'Barra', cobradoPor: 'Ana', orderId: 'o1' }),
    ])
  })

  it('la devolución sale como DEVOLUCION y con signo', async () => {
    responder([fila(1, { type: 'REFUND', llave: 'srv-refund:p1', monto: new Prisma.Decimal('-40') })])
    const r = await listarEfectivoSinCorte(VENUE, { fecha: '2026-12-08' })
    expect(r.renglones[0]).toMatchObject({ tipo: 'DEVOLUCION', montoCents: -4000, llave: 'srv-refund:p1' })
  })

  it('🔴 el tope lo pone el servidor: un limite de 10,000 pide 101 filas (100 + 1 para saber si hay más)', async () => {
    responder([])
    await listarEfectivoSinCorte(VENUE, { fecha: '2026-12-08', limite: 10_000 })
    const lista = raw.mock.calls.find(c => !sqlDe(c).includes('COUNT(*)'))!
    expect(valoresDe(lista)).toContain(SIN_CORTE_MAXIMO + 1)
    expect(sqlDe(lista)).toMatch(/ORDER BY .* DESC, .* DESC/s)
  })

  it('con más filas que el límite da cursor, y la página siguiente lo usa como (hora, llave) <', async () => {
    responder([fila(1), fila(2), fila(3)])
    const r = await listarEfectivoSinCorte(VENUE, { fecha: '2026-12-08', limite: 2 })
    expect(r.renglones.map(x => x.paymentId)).toEqual(['p1', 'p2'])
    expect(r.siguiente).toEqual(expect.any(String))

    raw.mockClear()
    responder([fila(3)])
    const r2 = await listarEfectivoSinCorte(VENUE, { fecha: '2026-12-08', limite: 2, cursor: r.siguiente! })
    expect(r2.siguiente).toBeNull()
    const lista = raw.mock.calls.find(c => !sqlDe(c).includes('COUNT(*)'))!
    expect(valoresDe(lista)).toContain('srv-cash-sale:p2')
  })

  it('sin fecha usa el día de negocio de hoy en la zona de la sucursal', async () => {
    responder([])
    const r = await listarEfectivoSinCorte(VENUE)
    expect(r.fecha).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('fecha o cursor mal formados ⇒ 400 sin consultar', async () => {
    await expect(listarEfectivoSinCorte(VENUE, { fecha: '8-dic' })).rejects.toMatchObject({ statusCode: 400 })
    await expect(listarEfectivoSinCorte(VENUE, { cursor: 'no-es-cursor' })).rejects.toMatchObject({ statusCode: 400 })
    expect(raw).not.toHaveBeenCalled()
  })

  it('el filtro es un anti-join por la llave del componente (cualquier sucursal: no pregunta si tuvo caja)', () => {
    const sql = sqlSinCorte(VENUE, Prisma.sql`TRUE`).sql
    expect(sql).toContain(`'srv-cash-sale:' || p.id, 'srv-refund:' || p.id`)
    expect(sql).toContain('NOT EXISTS')
    expect(sql).not.toContain('CashDrawerSession')
  })
})
