/**
 * Qué descuento del catálogo puede ponerse solo en la caja (`Discount.autoApplyInPos`, hz:3d4be3d8:D3). La única respuesta, para el panel,
 * el POS, el MCP y la lista del catálogo: un % o un monto de productos o de categorías, para todos o para un grupo de clientes
 * (hz:2eb4740a:D14); lo demás lo escoge el equipo. Que un monto o uno de un grupo PUEDA ir solo no abre la puerta para prenderlo: ver `revisar`
 * en `descuentoSoloEnLaCajaTx.ts`.
 * Módulo puro. `isAutomatic` es otra cosa (la tienda en línea) y aquí no cuenta.
 */
import type { DiscountType, Prisma } from '@prisma/client'
import { MONTO_MAXIMO_CENTS, type ReglaDeCaja } from '@/security'
import { calculateDiscountCents } from './discount.service'
import { aCentavos } from './repartoDescuento'

export type MotivoNoEntraSolo =
  | 'APAGADO'
  | 'TIPO'
  | 'PORCENTAJE'
  | 'MONTO'
  | 'ALCANCE'
  | 'COMPRA_MINIMA'
  | 'TOPE_DE_PESOS'
  | 'TOPE_DE_USOS'
  | 'CANTIDAD_MINIMA'
  | 'GRUPO'
  | 'APROBACION'
  | 'CUPON'
  | 'CLIENTES'
  | 'REFERIDOS'

/** El `select` de `Discount` que pide `motivoNoEntraSolo`. */
export const CAMPOS_PARA_ENTRAR_SOLO = {
  active: true,
  type: true,
  value: true,
  scope: true,
  minPurchaseAmount: true,
  maxDiscountAmount: true,
  maxTotalUses: true,
  maxUsesPerCustomer: true,
  minQuantity: true,
  customerGroupId: true,
  customerGroup: { select: { active: true } },
  requiresApproval: true,
  source: true,
  couponCodes: { where: { active: true }, select: { id: true }, take: 1 },
  customerDiscounts: { where: { active: true }, select: { id: true }, take: 1 },
} satisfies Prisma.DiscountSelect

/** `null` = puede ponerse solo. */
export function motivoNoEntraSolo(d: Prisma.DiscountGetPayload<{ select: typeof CAMPOS_PARA_ENTRAR_SOLO }>): MotivoNoEntraSolo | null {
  // Primero lo que cambia CÓMO se usa: de un premio, un cupón o uno de ciertos clientes sería falso decir «tu equipo lo escoge al cobrar».
  if (d.source === 'REFERRAL_TIER') return 'REFERIDOS'
  if (d.couponCodes.length > 0) return 'CUPON'
  if (d.customerDiscounts.length > 0) return 'CLIENTES'
  if (d.type !== 'PERCENTAGE' && d.type !== 'FIXED_AMOUNT') return 'TIPO'
  // Como viaja a la caja, ya redondeado: un 99.996 % llegaría como 100 y $0.004 como $0.
  const firmado = loQueRebaja(d)
  if (esMonto(firmado)) {
    if (firmado.montoCents < 1 || firmado.montoCents > MONTO_MAXIMO_CENTS) return 'MONTO'
  } else if (firmado.value <= 0 || firmado.value >= 100) return 'PORCENTAJE'
  if (d.scope !== 'ITEM' && d.scope !== 'CATEGORY') return 'ALCANCE'
  if (d.minPurchaseAmount?.gt(0)) return 'COMPRA_MINIMA'
  // En los topes el 0 sí cuenta, como en el motor: rebaja $0 o ya no le quedan usos.
  if (d.maxDiscountAmount !== null) return 'TOPE_DE_PESOS'
  if (d.maxTotalUses !== null || d.maxUsesPerCustomer !== null) return 'TOPE_DE_USOS'
  if ((d.minQuantity ?? 0) > 1) return 'CANTIDAD_MINIMA'
  if (d.customerGroup?.active === false) return 'GRUPO' // eliminado: ya nadie es de él
  if (d.requiresApproval) return 'APROBACION'
  // Al final: es lo único pasajero. Así quien guarda un descuento apagado se entera de lo demás antes de prenderlo.
  if (!d.active) return 'APAGADO'
  return null
}

export const TEXTO_NO_ENTRA_SOLO: Record<MotivoNoEntraSolo, string> = {
  APAGADO: 'El descuento está apagado.',
  TIPO: 'Una cortesía no se pone sola en la caja: la escoge tu equipo al cobrar.',
  PORCENTAJE: 'El porcentaje debe ser mayor que 0 y menor que 100.',
  MONTO: 'El monto debe ser mayor que $0 y menor que $1,000,000.',
  ALCANCE: 'Por ahora sólo un descuento de productos o de categorías se pone solo en la caja: éste lo escoge tu equipo al cobrar.',
  COMPRA_MINIMA: 'Con compra mínima todavía no se pone solo en la caja: tu equipo lo escoge al cobrar.',
  TOPE_DE_PESOS: 'Con un máximo en pesos todavía no se pone solo en la caja: tu equipo lo escoge al cobrar.',
  TOPE_DE_USOS: 'Con un tope de usos todavía no se pone solo en la caja: tu equipo lo escoge al cobrar.',
  CANTIDAD_MINIMA: 'Con cantidad mínima todavía no se pone solo en la caja: tu equipo lo escoge al cobrar.',
  GRUPO: 'El grupo de clientes de este descuento ya no existe.',
  APROBACION: 'Pide la aprobación de un gerente, así que no se puede poner solo.',
  CUPON: 'Tiene un cupón: se pone con su código.',
  CLIENTES: 'Está asignado a clientes: se pone al elegir a uno de ellos.',
  REFERIDOS: 'Es un premio de referidos: se pone al usar el premio.',
}

/** Cuántos descuentos marcados y activos puede tener un negocio. */
export const TOPE_DE_AUTOMATICOS = 200

/** El `select` de `Discount` que pide `loQueSeFirma`. */
export const CAMPOS_QUE_SE_FIRMAN = {
  id: true,
  name: true,
  type: true,
  value: true,
  customerGroupId: true,
  validFrom: true,
  validUntil: true,
  daysOfWeek: true,
  timeFrom: true,
  timeUntil: true,
} satisfies Prisma.DiscountSelect

/** La regla como viaja firmada a la caja. Al volver con la venta se compara contra esto mismo, para saber si el dueño cambió algo. */
export const loQueSeFirma = (d: Prisma.DiscountGetPayload<{ select: typeof CAMPOS_QUE_SE_FIRMAN }>) => ({
  id: d.id,
  name: d.name,
  ...(d.customerGroupId ? laDelGrupo(d.customerGroupId, loQueRebaja(d)) : loQueRebaja(d)),
  validFrom: d.validFrom?.toISOString() ?? null,
  validUntil: d.validUntil?.toISOString() ?? null,
  daysOfWeek: [...d.daysOfWeek].sort(),
  timeFrom: d.timeFrom || null,
  timeUntil: d.timeUntil || null,
})

/** Lo que rebaja una regla: un % o un monto por pieza (o por kilo). */
export type Rebaja = { value: number } | { montoCents: number }
export type Cantidad = { piezas: number; gramos?: number | null }
export const esMonto = (r: Rebaja): r is { montoCents: number } => 'montoCents' in r

/** Como se firma. El monto pasa a centavos UNA vez, desde el Decimal: $1.005 son 101, y con ése se decide y se cobra. */
export const loQueRebaja = (d: { type: DiscountType; value: Prisma.Decimal }): Rebaja =>
  d.type === 'FIXED_AMOUNT' ? { montoCents: aCentavos(d.value) } : { value: d.value.toDecimalPlaces(2).toNumber() }

/** Sin `value`: lo que no conoce los grupos no encuentra cuánto rebaja y no la pone a todos (hz:2eb4740a:D14). */
const laDelGrupo = (customerGroupId: string, r: Rebaja) => ({
  customerGroupId,
  requiere: ['GRUPO'] as ['GRUPO'],
  ...(esMonto(r) ? r : { porcentaje: r.value }),
})

/** Lo que rebaja una regla, sea de todos o de un grupo. Es el único lugar que lee `porcentaje`. */
export const rebajaDe = (r: Rebaja | { porcentaje: number }): Rebaja =>
  'montoCents' in r ? { montoCents: r.montoCents } : { value: 'porcentaje' in r ? r.porcentaje : r.value }
/** El grupo de clientes de la regla. `null`: es de todos. */
export const grupoDe = (r: ReglaDeCaja): string | null => ('customerGroupId' in r ? r.customerGroupId : null)

/** Como se guarda en `OrderDiscount`: el monto va en pesos, por pieza. */
export const tipoYValor = (r: Rebaja) =>
  esMonto(r) ? { type: 'FIXED_AMOUNT' as const, value: r.montoCents / 100 } : { type: 'PERCENTAGE' as const, value: r.value }

export function rebajaDelAutomaticoCents(r: Rebaja, baseCents: number, cantidad: Cantidad): number {
  if (!esMonto(r)) return calculateDiscountCents({ type: 'PERCENTAGE', value: r.value }, baseCents)
  const monto = cantidad.gramos != null ? Math.floor((r.montoCents * cantidad.gramos + 500) / 1000) : r.montoCents * cantidad.piezas
  return Math.max(0, Math.min(monto, baseCents))
}

export type ReglaQueCompite = (Rebaja | { porcentaje: number }) & { id: string; priority: number }

/** Negativo si `a` gana. `precioCents`: una pieza (o un kilo), sin extras. Todo en enteros para que caja y SERVIDOR elijan igual. */
export function compararReglas(a: ReglaQueCompite, b: ReglaQueCompite, precioCents: number): number {
  // Al menos 1 ¢: con precio $0 la mayor sigue ganando.
  const p = Math.max(precioCents, 1)
  const fuerza = (regla: ReglaQueCompite) => {
    const r = rebajaDe(regla)
    return esMonto(r) ? Math.min(r.montoCents, p) * 10000 : p * Math.round(r.value * 100)
  }
  return b.priority - a.priority || fuerza(b) - fuerza(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}
