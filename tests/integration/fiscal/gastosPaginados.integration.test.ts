/**
 * Con más gastos de los que caben en una página, el resumen los suma TODOS y las páginas los recorren sin saltarse ninguno (hz:5c5a6715:D5).
 *
 * 🔴 POR QUÉ EXISTE: el Buzón leía 200 filas y sumaba ésas, sin decir que había más. Contra PostgreSQL real: el desempate de muchas facturas
 * del mismo día y la suma de más de 2^31 centavos ($21 millones) no los prueba un mock.
 */
import { listExpenses, type ListExpensesFilters } from '@/services/fiscal/expense.service'
import prisma from '@/utils/prismaClient'
import { limpiarNegocios, nuevoNegocio, type Negocio } from './exclusionContable.fixtures'

const PENDIENTES = 30

describe('gastos: más de una página', () => {
  let x: Negocio
  beforeAll(async () => {
    x = await nuevoNegocio({ contabilidad: false })
    const fila = (i: number) => ({
      organizationId: x.organizationId,
      rfc: x.rfc,
      venueId: x.venueId,
      proveedorRfc: 'AAA010101AAA',
      proveedorNombre: `Proveedor ${i}`,
      // 230 el mismo día: sin desempate, dos páginas podrían repetir unas y saltarse otras.
      fechaEmision: new Date(i < 230 ? '2026-06-10T12:00:00.000Z' : '2026-06-09T12:00:00.000Z'),
      subtotalCents: 10_000_000,
      ivaCents: 1_600_000,
      iepsCents: 5,
      descuentoCents: 2,
      totalCents: 11_600_003,
      deducible: i % 10 !== 0,
      paymentStatus: i < PENDIENTES ? ('UNPAID' as const) : ('PAID' as const),
      dedupeKey: `P-${i}`,
    })
    await prisma.expense.createMany({ data: Array.from({ length: 250 }, (_, i) => fila(i)) })
    // Lo que no es de este mes, o está cancelado, no cuenta.
    await prisma.expense.createMany({
      data: [
        { ...fila(900), fechaEmision: new Date('2026-05-31T12:00:00.000Z') },
        { ...fila(901), status: 'CANCELLED' as const },
      ],
    })
  })
  afterAll(async () => {
    if (!x) return
    await prisma.expense.deleteMany({ where: { organizationId: x.organizationId } })
    await limpiarNegocios()
  })

  const recorrer = async (filtros: ListExpensesFilters) => {
    const paginas = []
    let cursor: string | undefined
    do {
      const r = await listExpenses(x.venueId, { period: '2026-06', ...filtros, cursor })
      paginas.push(r)
      cursor = r.nextCursor ?? undefined
    } while (cursor && paginas.length < 50)
    return paginas
  }

  it('sin pedir página: 200 filas, el resumen de las 250 y cómo seguir', async () => {
    const [primera, segunda, ...mas] = await recorrer({})
    const todo = { count: 250, totalCents: 250 * 11_600_003, ivaCents: 250 * 1_600_000, deducibleCents: 225 * 10_000_003 }
    expect(todo.totalCents).toBeGreaterThan(2 ** 31)
    expect(primera.expenses).toHaveLength(200)
    expect(primera.summary).toEqual(todo)
    expect(segunda.expenses).toHaveLength(50)
    expect(segunda.summary).toEqual(todo)
    expect(segunda.nextCursor).toBeNull()
    expect(mas).toHaveLength(0)
  })

  it('página por página salen todas una sola vez, de la más nueva a la más vieja', async () => {
    const paginas = await recorrer({ limit: 50 })
    const filas = paginas.flatMap(p => p.expenses)
    expect(paginas).toHaveLength(5) // 250 justos: la última página llena no promete otra vacía
    expect(new Set(filas.map(f => f.id)).size).toBe(250)
    const fechas = filas.map(f => f.fechaEmision)
    expect(fechas).toEqual([...fechas].sort().reverse())
  })

  it('mientras entran facturas, cada respuesta trae tantas como dice su resumen', async () => {
    const mes = {
      organizationId: x.organizationId,
      rfc: x.rfc,
      venueId: x.venueId,
      proveedorRfc: 'AAA010101AAA',
      proveedorNombre: 'Entrando',
      paymentStatus: 'PAID' as const,
    }
    let sigue = true
    const altas = (async () => {
      for (let i = 0; sigue && i < 400; i++)
        await prisma.expense.create({
          data: {
            ...mes,
            fechaEmision: new Date('2026-07-10T12:00:00.000Z'),
            subtotalCents: 1,
            ivaCents: 0,
            totalCents: 1,
            dedupeKey: `J-${i}`,
          },
        })
    })()
    for (let i = 0; i < 60; i++) {
      const r = await listExpenses(x.venueId, { period: '2026-07', limit: 500 })
      expect(r.summary.count).toBe(r.expenses.length)
    }
    sigue = false
    await altas
  })

  it('si la última de la página se paga mientras tanto, la siguiente no se salta', async () => {
    const primera = await listExpenses(x.venueId, { paymentStatus: 'UNPAID', limit: 10 })
    expect(primera.summary.count).toBe(PENDIENTES)
    await prisma.expense.update({ where: { id: primera.expenses[9].id }, data: { paymentStatus: 'PAID' } })
    const resto = await listExpenses(x.venueId, { paymentStatus: 'UNPAID', cursor: primera.nextCursor! })
    expect(resto.expenses).toHaveLength(PENDIENTES - 10)
    expect(resto.nextCursor).toBeNull()
  })
})
