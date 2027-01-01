/**
 * hz:3d4be3d8:D3: qué descuento del catálogo puede ponerse solo en la caja: un % o un monto de productos o de categorías, para todos o para un
 * grupo de clientes (hz:2eb4740a:D14). Quién puede PRENDER uno de monto o de un grupo lo decide la puerta: `discount.autoApplyInPos.test.ts`.
 */
import { Prisma } from '@prisma/client'

import {
  CAMPOS_PARA_ENTRAR_SOLO,
  grupoDe,
  loQueSeFirma,
  motivoNoEntraSolo,
  MotivoNoEntraSolo,
  rebajaDe,
  TEXTO_NO_ENTRA_SOLO,
} from '@/services/shared/descuentoSoloEnLaCaja'

type Fila = Parameters<typeof motivoNoEntraSolo>[0]

const D = (n: number | string) => new Prisma.Decimal(n)

const valida: Fila = {
  active: true,
  type: 'PERCENTAGE',
  value: D(20),
  scope: 'ITEM',
  minPurchaseAmount: null,
  maxDiscountAmount: null,
  maxTotalUses: null,
  maxUsesPerCustomer: null,
  minQuantity: null,
  customerGroupId: null,
  customerGroup: null,
  requiresApproval: false,
  source: null,
  couponCodes: [],
  customerDiscounts: [],
}

describe('motivoNoEntraSolo', () => {
  it('un % de productos sin condiciones entra solo, y uno de categorías también', () => {
    expect(motivoNoEntraSolo(valida)).toBeNull()
    expect(motivoNoEntraSolo({ ...valida, scope: 'CATEGORY' })).toBeNull()
  })

  it.each<[Partial<Fila>, MotivoNoEntraSolo]>([
    [{ active: false }, 'APAGADO'],
    [{ type: 'COMP' }, 'TIPO'],
    // Uno que todavía no existe no pasa como %: su valor podría ser otra cosa.
    [{ type: 'NUEVO' as Fila['type'] }, 'TIPO'],
    [{ value: D(0) }, 'PORCENTAJE'],
    [{ value: D(100) }, 'PORCENTAJE'],
    // La caja lo recibe firmado a 2 decimales: éstos llegarían como 100 % y 0 %.
    [{ value: D(99.996) }, 'PORCENTAJE'],
    [{ value: D(0.004) }, 'PORCENTAJE'],
    [{ scope: 'ORDER' }, 'ALCANCE'],
    [{ scope: 'QUANTITY' }, 'ALCANCE'],
    // El monto se mira como se firma, en centavos: $0.00 y $1,000,000.00.
    [{ type: 'FIXED_AMOUNT', value: D(0) }, 'MONTO'],
    [{ type: 'FIXED_AMOUNT', value: D('0.004') }, 'MONTO'],
    [{ type: 'FIXED_AMOUNT', value: D('999999.995') }, 'MONTO'],
    [{ type: 'FIXED_AMOUNT', value: D(10), scope: 'ORDER' }, 'ALCANCE'],
    [{ type: 'FIXED_AMOUNT', value: D(10), minPurchaseAmount: D(100) }, 'COMPRA_MINIMA'],
    [{ minPurchaseAmount: D(100) }, 'COMPRA_MINIMA'],
    [{ maxDiscountAmount: D(50) }, 'TOPE_DE_PESOS'],
    [{ maxTotalUses: 10 }, 'TOPE_DE_USOS'],
    [{ maxUsesPerCustomer: 1 }, 'TOPE_DE_USOS'],
    [{ minQuantity: 2 }, 'CANTIDAD_MINIMA'],
    [{ customerGroupId: 'g', customerGroup: { active: false } }, 'GRUPO'], // eliminado
    [{ requiresApproval: true }, 'APROBACION'],
    [{ couponCodes: [{ id: 'c' }] }, 'CUPON'],
    [{ customerDiscounts: [{ id: 'a' }] }, 'CLIENTES'],
    // Para el motor un tope en 0 sí es tope (rebaja $0 o ya no le quedan usos).
    [{ maxDiscountAmount: D(0) }, 'TOPE_DE_PESOS'],
    [{ maxTotalUses: 0 }, 'TOPE_DE_USOS'],
    [{ maxUsesPerCustomer: 0 }, 'TOPE_DE_USOS'],
  ])('con %o no entra solo: %s', (cambio, motivo) => {
    expect(motivoNoEntraSolo({ ...valida, ...cambio })).toBe(motivo)
  })

  it('cero y vacío no son condición', () => {
    expect(motivoNoEntraSolo({ ...valida, minPurchaseAmount: D(0), minQuantity: 1 })).toBeNull()
  })

  it.each([0.01, 99.99, 99.994, 0.005])('un %s % entra solo', porcentaje => {
    expect(motivoNoEntraSolo({ ...valida, value: D(porcentaje) })).toBeNull()
  })

  // $1.005 es 1.00499… en un número flotante: se redondea desde lo que guarda la base.
  it.each([
    ['10', 1000],
    ['150', 15000], // en pesos sí puede pasar de 100
    ['0.005', 1],
    ['1.005', 101],
    ['999999.994', 99_999_999],
  ])('🔴 un monto de $%s entra solo, y se firma en centavos: %i', (pesos, montoCents) => {
    const monto = { ...valida, type: 'FIXED_AMOUNT' as const, value: D(pesos) }
    expect(motivoNoEntraSolo(monto)).toBeNull()
    expect(motivoNoEntraSolo({ ...monto, scope: 'CATEGORY' })).toBeNull()
    const firmado = loQueSeFirma({
      ...monto,
      id: 'd1',
      name: 'Café',
      validFrom: null,
      validUntil: null,
      daysOfWeek: [],
      timeFrom: null,
      timeUntil: null,
    })
    expect(firmado).toMatchObject({ montoCents })
    expect(firmado).not.toHaveProperty('value')
  })

  it('🔴 el de un grupo de clientes entra solo, y se firma con su grupo y sin `value`', () => {
    const deGrupo = { ...valida, customerGroupId: 'g-1', customerGroup: { active: true } }
    expect(motivoNoEntraSolo(deGrupo)).toBeNull()
    const vigencia = { validFrom: null, validUntil: null, daysOfWeek: [], timeFrom: null, timeUntil: null }
    const firma = (cambio: Partial<Fila>) => loQueSeFirma({ ...deGrupo, id: 'd1', name: 'Café', ...vigencia, ...cambio })
    const base = { id: 'd1', name: 'Café', customerGroupId: 'g-1', requiere: ['GRUPO'], ...vigencia }
    const [pct, monto] = [firma({ value: D('12.345') }), firma({ type: 'FIXED_AMOUNT', value: D('1.005') })]
    expect(pct).toStrictEqual({ ...base, porcentaje: 12.35 })
    expect(monto).toStrictEqual({ ...base, montoCents: 101 })
    expect([pct, monto].map(grupoDe)).toEqual(['g-1', 'g-1'])
    expect([pct, monto].map(rebajaDe)).toStrictEqual([{ value: 12.35 }, { montoCents: 101 }])
  })

  it('el de todos no dice ningún grupo, y su rebaja es la que trae', () => {
    const vigencia = { validFrom: null, validUntil: null, daysOfWeek: [], timeFrom: null, timeUntil: null }
    const pct = loQueSeFirma({ ...valida, id: 'd1', name: 'Café', ...vigencia })
    expect(pct).toStrictEqual({ id: 'd1', name: 'Café', value: 20, ...vigencia })
    expect(grupoDe(pct)).toBeNull()
    expect(rebajaDe(pct)).toStrictEqual({ value: 20 })
  })

  // Las filas como las crean de verdad: traen alcance de cuenta, topes y cupón, pero lo que hay que decir es cómo se usan.
  it('un premio de referidos se dice como premio, no por su alcance, sus topes ni su cupón', () => {
    const premio: Fila = {
      ...valida,
      source: 'REFERRAL_TIER',
      scope: 'ORDER',
      maxTotalUses: 1,
      maxUsesPerCustomer: 1,
      couponCodes: [{ id: 'c' }],
    }
    expect(motivoNoEntraSolo(premio)).toBe('REFERIDOS')
  })

  it('uno de toda la cuenta con cupón se dice como cupón: no lo escoge el equipo, se pone con su código', () => {
    expect(motivoNoEntraSolo({ ...valida, scope: 'ORDER', couponCodes: [{ id: 'c' }] })).toBe('CUPON')
  })

  it('uno asignado a clientes lo dice antes que sus demás condiciones, y después del cupón', () => {
    const asignado: Fila = { ...valida, scope: 'ORDER', customerDiscounts: [{ id: 'a' }] }
    expect(motivoNoEntraSolo(asignado)).toBe('CLIENTES')
    expect(motivoNoEntraSolo({ ...asignado, couponCodes: [{ id: 'c' }] })).toBe('CUPON')
  })

  it('una asignación apagada no estorba: sólo se leen las activas', () => {
    expect(CAMPOS_PARA_ENTRAR_SOLO.customerDiscounts).toEqual({ where: { active: true }, select: { id: true }, take: 1 })
  })

  it('APAGADO sólo sale cuando no hay nada más: apagado y con compra mínima dice la compra mínima', () => {
    expect(motivoNoEntraSolo({ ...valida, active: false, minPurchaseAmount: D(100) })).toBe('COMPRA_MINIMA')
  })

  it('cada motivo tiene su texto', () => {
    const textos = Object.values(TEXTO_NO_ENTRA_SOLO)
    expect(textos).toHaveLength(14)
    textos.forEach(texto => expect(texto.trim()).not.toBe(''))
    expect(TEXTO_NO_ENTRA_SOLO.MONTO).toBe('El monto debe ser mayor que $0 y menor que $1,000,000.')
    expect(TEXTO_NO_ENTRA_SOLO.GRUPO).toBe('El grupo de clientes de este descuento ya no existe.')
    expect(TEXTO_NO_ENTRA_SOLO.TIPO).toBe('Una cortesía no se pone sola en la caja: la escoge tu equipo al cobrar.')
  })
})
