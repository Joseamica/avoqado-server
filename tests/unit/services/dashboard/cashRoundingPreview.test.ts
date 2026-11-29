/**
 * Redondeo de efectivo (Task 6): la vista previa del ajuste con las ventas del propio negocio («Al configurar se ve con sus propias
 * ventas»). UNA agregación SQL acotada a 30 días que devuelve grupos por resto de 50¢ (nunca filas de cobros); la regla la aplica la
 * MISMA función pura del POS (`redondearEfectivo`), así la vista previa no puede contradecir al cobro.
 *
 * `examples[].DOWN/NEAREST/UP` son el AJUSTE en centavos con signo (como `redondearEfectivo`), y `byMode[x].sum` la suma en pesos.
 * Codex final #3: `byMode[x].changed` (cuántos cobros cambian con ese modo) y `byMode[x].examples` (los que ESE modo sí cambia).
 */
import prisma from '@/utils/prismaClient'
import { getCashRoundingPreview } from '@/services/dashboard/cashRoundingPreview.dashboard.service'

const prismaMock = prisma as any
/** Lo que devuelve la agregación: un renglón por (resto, ¿menos de 50¢?), con su conteo y hasta 3 importes reales. */
const grupo = (resto: number, chico: boolean, cobros: number, ejemplos: number[]) => ({ resto, chico, cobros, ejemplos })

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockReset()
})

describe('getCashRoundingPreview', () => {
  it('🔴 3 cobros en efectivo (3992, 4000, 3962): 2 con centavos; arriba +0.46, abajo −0.54, al más cercano −0.04', async () => {
    prismaMock.$queryRaw.mockResolvedValue([grupo(42, false, 1, [3992]), grupo(0, false, 1, [4000]), grupo(12, false, 1, [3962])])
    const r = await getCashRoundingPreview('venue-1', new Date('2026-11-27T18:00:00.000Z'))
    expect(r).toEqual({
      days: 30,
      cashPayments: 3,
      withOddCents: 2,
      byMode: {
        DOWN: {
          sum: -0.54,
          changed: 2,
          examples: [
            { dueCents: 3992, r: -42 },
            { dueCents: 3962, r: -12 },
          ],
        },
        NEAREST: {
          sum: -0.04,
          changed: 2,
          examples: [
            { dueCents: 3992, r: 8 },
            { dueCents: 3962, r: -12 },
          ],
        },
        UP: {
          sum: 0.46,
          changed: 2,
          examples: [
            { dueCents: 3992, r: 8 },
            { dueCents: 3962, r: 38 },
          ],
        },
      },
      examples: [
        { dueCents: 3992, DOWN: -42, NEAREST: 8, UP: 8 },
        { dueCents: 3962, DOWN: -12, NEAREST: -12, UP: 38 },
      ],
    })
    // Una sola consulta agregada: nunca se traen los cobros.
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    expect(prismaMock.payment.findMany).not.toHaveBeenCalled()
  })

  it('«nunca a $0»: lo debido menor que 50¢ no baja (2¢ abajo = 0); el conteo multiplica por grupo; máx. 3 ejemplos', async () => {
    prismaMock.$queryRaw.mockResolvedValue([grupo(2, true, 4, [2]), grupo(42, false, 10, [3992, 1042, 542]), grupo(25, false, 2, [3925])])
    const r = await getCashRoundingPreview('venue-1', new Date('2026-11-27T18:00:00.000Z'))
    expect(r.cashPayments).toBe(16)
    expect(r.withOddCents).toBe(16)
    // 2¢: abajo 0 y cercano 0 (nunca a $0), arriba +48. 42¢ ×10: −42 / +8 / +8. 25¢ ×2: −25 / +25 / +25 (el empate sube).
    expect([r.byMode.DOWN.sum, r.byMode.NEAREST.sum, r.byMode.UP.sum]).toEqual([-4.7, 1.3, 3.22])
    // Los 4 cobros de 2¢ no cambian «Hacia abajo» ni «Al más cercano».
    expect([r.byMode.DOWN.changed, r.byMode.NEAREST.changed, r.byMode.UP.changed]).toEqual([12, 12, 16])
    expect(r.examples).toHaveLength(3)
    expect(r.examples[0]).toEqual({ dueCents: 3992, DOWN: -42, NEAREST: 8, UP: 8 })
  })

  it('sin cobros en efectivo: todo en cero', async () => {
    prismaMock.$queryRaw.mockResolvedValue([])
    expect(await getCashRoundingPreview('venue-1')).toEqual({
      days: 30,
      cashPayments: 0,
      withOddCents: 0,
      byMode: {
        DOWN: { sum: 0, changed: 0, examples: [] },
        NEAREST: { sum: 0, changed: 0, examples: [] },
        UP: { sum: 0, changed: 0, examples: [] },
      },
      examples: [],
    })
  })

  it('la consulta va acotada al negocio y a 30 días con `utcTs`, agrupada (sin traer filas)', async () => {
    prismaMock.$queryRaw.mockResolvedValue([])
    await getCashRoundingPreview('venue-1', new Date('2026-11-27T18:00:00.000Z'))
    const consulta = prismaMock.$queryRaw.mock.calls[0][0]
    const sql = consulta.strings.join('?')
    expect(sql).toContain('GROUP BY')
    expect(sql).toContain(`"venueId" =`)
    expect(consulta.values).toContain('venue-1')
    expect(sql).toContain(`AT TIME ZONE 'UTC'`)
    expect(consulta.values.some((v: unknown) => v instanceof Date && v.toISOString() === '2026-10-28T18:00:00.000Z')).toBe(true)
  })

  // Codex código r1 #8: los ejemplos no juntan todos los importes de cada grupo (antes `array_agg(...)[1:3]` sobre TODO el grupo).
  it('🔴 los ejemplos van acotados: sin `[1:3]` sobre el grupo entero, a lo más 3 importes por grupo con resto ≠ 0', async () => {
    prismaMock.$queryRaw.mockResolvedValue([])
    await getCashRoundingPreview('venue-1', new Date('2026-11-27T18:00:00.000Z'))
    const consulta = prismaMock.$queryRaw.mock.calls[0][0]
    const sql = consulta.strings.join('?')
    expect(sql).not.toContain('[1:3]')
    expect(sql).toContain('ROW_NUMBER() OVER (PARTITION BY')
    expect(sql).toContain('FILTER (WHERE r.resto <> 0 AND r.n <= ?)')
    expect(consulta.values.filter((v: unknown) => v === 3)).toHaveLength(1)
  })

  // Codex código r3 #4: un cobro de $21,474,836.48 son 2,147,483,648 centavos, uno más que un int4: la conversión va en bigint, y
  // los importes de ejemplo llegan como BigInt de Postgres y se enseñan como número.
  it('🔴 los centavos se calculan en bigint (nunca ::int) y un ejemplo BigInt sale como número', async () => {
    prismaMock.$queryRaw.mockResolvedValue([grupo(48, false, 1, [BigInt(2147483648)] as unknown as number[])])
    const r = await getCashRoundingPreview('venue-1', new Date('2026-11-27T18:00:00.000Z'))
    const sql = prismaMock.$queryRaw.mock.calls[0][0].strings.join('?')
    expect(sql).toContain('::bigint AS due')
    expect(sql).not.toContain('* 100)::int')
    expect(r.examples).toEqual([{ dueCents: 2147483648, DOWN: -48, NEAREST: 2, UP: 2 }])
    expect(() => JSON.stringify(r)).not.toThrow()
  })

  // Codex final #3: los 3 grupos más comunes son de $0.10, $0.15 y $0.20, que «Hacia abajo» no cambia (nunca a $0). Antes los ejemplos
  // eran sólo de ellos y el DASHBOARD, al quitarlos, no enseñaba ninguno aunque el cobro de $39.92 sí baja $0.42.
  it('🔴 cada modo trae SUS ejemplos y cuántos cobros cambia: «Hacia abajo» enseña $39.92 → $39.50 y 1 cobro', async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      grupo(10, true, 9, [10]),
      grupo(15, true, 8, [15]),
      grupo(20, true, 7, [20]),
      grupo(42, false, 1, [3992]),
    ])
    const r = await getCashRoundingPreview('venue-1', new Date('2026-11-27T18:00:00.000Z'))
    expect(r.byMode.DOWN).toEqual({ sum: -0.42, changed: 1, examples: [{ dueCents: 3992, r: -42 }] })
    expect(r.byMode.NEAREST).toEqual({ sum: 0.08, changed: 1, examples: [{ dueCents: 3992, r: 8 }] })
    expect(r.byMode.UP.changed).toBe(25)
    expect(r.byMode.UP.examples).toEqual([
      { dueCents: 10, r: 40 },
      { dueCents: 15, r: 35 },
      { dueCents: 20, r: 30 },
    ])
    // `examples` se queda como estaba: los de los 3 grupos más comunes.
    expect(r.examples.map(e => e.dueCents)).toEqual([10, 15, 20])
  })

  it('un grupo sin ejemplos (fuera de los 3 primeros) sí cuenta en las sumas', async () => {
    prismaMock.$queryRaw.mockResolvedValue([grupo(42, false, 10, [3992]), grupo(12, false, 1, null as unknown as number[])])
    const r = await getCashRoundingPreview('venue-1', new Date('2026-11-27T18:00:00.000Z'))
    expect(r.withOddCents).toBe(11)
    expect(r.examples).toEqual([{ dueCents: 3992, DOWN: -42, NEAREST: 8, UP: 8 }])
  })
})
