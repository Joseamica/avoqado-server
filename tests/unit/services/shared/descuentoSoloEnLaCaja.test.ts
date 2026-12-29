/**
 * hz:3d4be3d8:D3: qué descuento del catálogo puede ponerse solo en la caja (fase 1: un % de productos o de categorías, sin condiciones).
 */
import { Prisma } from '@prisma/client'

import { CAMPOS_PARA_ENTRAR_SOLO, motivoNoEntraSolo, MotivoNoEntraSolo, TEXTO_NO_ENTRA_SOLO } from '@/services/shared/descuentoSoloEnLaCaja'

type Fila = Parameters<typeof motivoNoEntraSolo>[0]

const D = (n: number) => new Prisma.Decimal(n)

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
    [{ type: 'FIXED_AMOUNT' }, 'TIPO'],
    [{ type: 'COMP' }, 'TIPO'],
    [{ value: D(0) }, 'PORCENTAJE'],
    [{ value: D(100) }, 'PORCENTAJE'],
    // La caja lo recibe firmado a 2 decimales: éstos llegarían como 100 % y 0 %.
    [{ value: D(99.996) }, 'PORCENTAJE'],
    [{ value: D(0.004) }, 'PORCENTAJE'],
    [{ scope: 'ORDER' }, 'ALCANCE'],
    [{ scope: 'QUANTITY' }, 'ALCANCE'],
    [{ minPurchaseAmount: D(100) }, 'COMPRA_MINIMA'],
    [{ maxDiscountAmount: D(50) }, 'TOPE_DE_PESOS'],
    [{ maxTotalUses: 10 }, 'TOPE_DE_USOS'],
    [{ maxUsesPerCustomer: 1 }, 'TOPE_DE_USOS'],
    [{ minQuantity: 2 }, 'CANTIDAD_MINIMA'],
    [{ customerGroupId: 'g' }, 'GRUPO'],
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
    expect(textos).toHaveLength(13)
    textos.forEach(texto => expect(texto.trim()).not.toBe(''))
  })
})
