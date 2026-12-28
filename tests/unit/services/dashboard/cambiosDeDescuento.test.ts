/**
 * hz:2eb4740a:D3 (ronda 1): qué cambió en un descuento o un cupón, para la Bitácora. El panel pinta cada elemento de `changes` como
 * «Etiqueta: valor», con las etiquetas que ya tiene.
 */
import { Prisma } from '@prisma/client'
import { cambiosDeDescuento, CAMPOS_ANOTADOS, valorDeDescuento } from '@/services/dashboard/cambiosDeDescuento'
import { dondeEscribir } from '@/services/dashboard/reglasDeDescuento'

const D = (n: number) => new Prisma.Decimal(n)
const descuento = {
  id: 'd1',
  name: 'Martes',
  type: 'PERCENTAGE',
  value: D(10),
  scope: 'ORDER',
  targetItemIds: [] as string[],
  targetCategoryIds: [] as string[],
  targetModifierIds: [] as string[],
  targetModifierGroupIds: [] as string[],
  isAutomatic: false,
  minPurchaseAmount: null as Prisma.Decimal | null,
  maxDiscountAmount: D(200) as Prisma.Decimal | null,
  validFrom: null as Date | null,
  validUntil: new Date('2027-01-01T05:59:59.999Z') as Date | null,
  daysOfWeek: [] as number[],
  timeFrom: null as string | null,
  timeUntil: '22:00' as string | null,
  maxTotalUses: 5 as number | null,
  maxUsesPerCustomer: null as number | null,
  requiresApproval: false,
  active: true,
  priority: 0,
}
const cupon = {
  id: 'k1',
  code: 'PAN10',
  maxUses: null as number | null,
  maxUsesPerCustomer: 1 as number | null,
  minPurchaseAmount: D(100) as Prisma.Decimal | null,
  validFrom: null as Date | null,
  validUntil: null as Date | null,
  active: true,
}
/** Lo que se guardó = lo que había + el cambio, como lo hace la base. */
const alCambiar = (antes: Record<string, unknown>, cambio: Record<string, unknown>) =>
  cambiosDeDescuento(antes, { ...antes, ...cambio }, cambio)

describe('valorDeDescuento', () => {
  it.each([
    [{ type: 'PERCENTAGE', value: D(10) }, '10 %'],
    [{ type: 'PERCENTAGE', value: D(12.5) }, '12.5 %'],
    [{ type: 'FIXED_AMOUNT', value: D(1250) }, '$1,250.00'],
    [{ type: 'COMP', value: D(100) }, '100 %'],
  ])('%j se lee «%s»', (d, texto) => expect(valorDeDescuento(d)).toBe(texto))
})

describe('cambiosDeDescuento', () => {
  it('🔴 de 10 % a 50 %: sólo eso, con el antes y el después', () => {
    expect(alCambiar(descuento, { value: 50 })).toEqual([{ value: '10 % → 50 %' }])
  })

  it('lo que se manda igual a lo guardado no es un cambio (Decimal contra número, fecha contra fecha, listas en otro orden)', () => {
    const antes = { ...descuento, targetItemIds: ['p1', 'p2'], daysOfWeek: [1, 2] }
    const mismo = {
      name: 'Martes',
      type: 'PERCENTAGE',
      value: 10,
      maxDiscountAmount: 200,
      validUntil: new Date('2027-01-01T05:59:59.999Z'),
      targetItemIds: ['p2', 'p1'],
      targetCategoryIds: [],
      daysOfWeek: [2, 1],
      active: true,
    }
    expect(alCambiar(antes, mismo)).toEqual([])
  })

  it('🔴 lo que otra persona cambió en medio no se le cuelga a ésta: sólo cuenta lo que trae su cambio', () => {
    expect(cambiosDeDescuento(descuento, { ...descuento, value: D(50), active: false }, { active: false })).toEqual([{ active: false }])
  })

  it('volverlo cortesía o monto fijo dice el tipo nuevo y el valor, aunque sólo se haya mandado el tipo', () => {
    expect(cambiosDeDescuento(descuento, { ...descuento, type: 'COMP', value: D(100) }, { type: 'COMP' })).toEqual([
      { tipo: 'CORTESIA' },
      { value: '10 % → 100 %' },
    ])
    expect(alCambiar(descuento, { type: 'FIXED_AMOUNT', value: 10 })).toEqual([{ tipo: 'FIXED_AMOUNT' }, { value: '10 % → $10.00' }])
  })

  it('todo lo demás de un descuento, con las etiquetas que el panel ya conoce', () => {
    expect(
      alCambiar(
        { ...descuento, targetItemIds: ['p1', 'p2'] },
        {
          name: 'Miércoles',
          active: false,
          scope: 'ITEM',
          targetItemIds: ['p2', 'p3', 'p4'],
          targetCategoryIds: ['c1'],
          targetModifierIds: ['m1'],
          targetModifierGroupIds: ['g1'],
          minPurchaseAmount: 100,
          maxDiscountAmount: null,
          maxTotalUses: null,
          maxUsesPerCustomer: 1,
          validFrom: new Date('2026-12-28T06:00:00.000Z'),
          validUntil: null,
          daysOfWeek: [2, 1],
          timeFrom: '18:00',
          timeUntil: null,
          requiresApproval: true,
          isAutomatic: true,
        },
      ),
    ).toEqual([
      { name: 'Martes → Miércoles' },
      { active: false },
      { scope: 'ITEM' },
      { productIds: '2 → 3 (+2 −1)' },
      { categoryIds: '0 → 1 (+1)' },
      { modifier: '0 → 1 (+1)' },
      { grupo: '0 → 1 (+1)' },
      { minSpend: '— → $100.00' },
      { maxAmount: '$200.00 → —' },
      { tope: '5 → —' },
      { maxUsesPerCustomer: '— → 1' },
      { startsAt: { antes: null, despues: '2026-12-28T06:00:00.000Z' } },
      { endsAt: { antes: '2027-01-01T05:59:59.999Z', despues: null } },
      { daysOfWeek: 'todos → lun, mar' },
      { timeFrom: '— → 18:00' },
      { timeUntil: '22:00 → —' },
      { requiresApproval: true },
      { isAutomatic: true },
    ])
  })

  it('un cupón: código, prendido, topes, mínimo y fechas', () => {
    expect(
      alCambiar(cupon, {
        code: 'PAN20',
        active: false,
        maxUses: 50,
        maxUsesPerCustomer: null,
        minPurchaseAmount: 0,
        validUntil: new Date('2027-01-01T05:59:59.999Z'),
      }),
    ).toEqual([
      { code: 'PAN10 → PAN20' },
      { active: false },
      { minSpend: '$100.00 → $0.00' },
      { tope: '— → 50' },
      { maxUsesPerCustomer: '1 → —' },
      { endsAt: { antes: null, despues: '2027-01-01T05:59:59.999Z' } },
    ])
  })

  it('una lista NULL en la base cuenta como vacía', () => {
    expect(alCambiar({ ...descuento, targetItemIds: null, daysOfWeek: null }, { targetItemIds: [], daysOfWeek: [] })).toEqual([])
  })

  it('lo que no se anota (prioridad, descripción…) no inventa un cambio', () => {
    expect(alCambiar(descuento, { priority: 3, description: 'x' })).toEqual([])
  })

  it('🔴 todo lo que se anota se escribe sólo si sigue como se leyó: el «antes» no puede ser falso', () => {
    const fila: Record<string, unknown> = { ...descuento, ...cupon }
    expect(CAMPOS_ANOTADOS.filter(campo => !(campo in fila))).toEqual([])
    for (const campo of CAMPOS_ANOTADOS) {
      const where = JSON.stringify(dondeEscribir('x', fila, { [campo]: 'lo que sea' }))
      expect([campo, where.includes(`"${campo}"`)]).toEqual([campo, true])
    }
  })
})
