// Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
import { Prisma } from '@prisma/client'
import { aCentavos, porcentajeEnCentavos, type RepartoDescuento } from './repartoDescuento'

/** Un renglón cobra su parte de un cargo separado si no está en cortesía (la única definición: recálculos, separar y su cuadre). */
export const cobraElCargo = (renglon: { isCortesia?: boolean | null }) => !renglon.isCortesia
/** La misma regla, como filtro de Prisma. */
export const RENGLON_QUE_COBRA_EL_CARGO = { isCortesia: false } as const

/**
 * Lo que cada renglón que cobra pone como base de un cargo por servicio, en centavos: su total menos lo que le dio cada fila de descuento,
 * también las que duplican su descuento propio. La única definición (recálculos y separar), en el orden de `renglones`.
 */
export function baseDelCargo(
  renglones: Array<{ id: string; total: unknown; isCortesia?: boolean | null }>,
  repartos: Iterable<RepartoDescuento | null | undefined>,
): Record<string, number> {
  const quita = new Map<string, number>()
  for (const r of repartos) for (const [id, c] of Object.entries(r?.renglones ?? {})) quita.set(id, (quita.get(id) ?? 0) + c)
  return Object.fromEntries(
    renglones.filter(cobraElCargo).map(x => [x.id, Math.max(0, aCentavos(x.total) - (quita.get(x.id) ?? 0))] as const),
  )
}

/**
 * ¿El cargo se quita solo cuando bajan los comensales? El automático de una cuenta que ya se separó, no (repartir 6 en 3 y 3 se lo quitaría a
 * las dos): lo quita una persona.
 */
export const seRetiraSolo = (cargo: { isAutomatic: boolean; aplicacionId: string | null }): boolean =>
  cargo.isAutomatic && !cargo.aplicacionId

/**
 * Lo que las lecturas mandan en `isAutomatic`, siempre: con `true`, las tablets y terminales ya instaladas esconden «Quitar», y cualquier
 * cargo se puede quitar (hz:bbceb700:D9). En la base la columna sigue diciendo si se puso solo.
 */
export const SE_LEE_COMO_AUTOMATICO = false

/** Lo que un cargo separado guarda de cada renglón: sus centavos y lo que el renglón valía entonces. `base: null` = no depende de eso. */
export type CentavosDelCargo = Record<string, { cents: number; base: number | null }>

/** ¿Los centavos guardados siguen siendo lo suyo? Un monto fijo, siempre; un %, mientras el renglón valga lo mismo que al guardarlos. */
export const sigueSiendoLoSuyo = (cargo: { type: unknown }, suyo: { base: number | null }, hoy: number): boolean =>
  cargo.type !== 'PERCENTAGE' || suyo.base === null || suyo.base === hoy

/**
 * El importe de un cargo partido. Un % : lo guardado que sigue valiendo más el % de los demás, con un solo redondeo. Un monto fijo: todo lo
 * guardado, cobre o no su renglón; es de toda la cuenta, así que no baja si cancelan o regalan un producto, igual que sin separar.
 */
export function centavosDelCargoPartido(
  cargo: { type: unknown; value: unknown; renglones: Record<string, unknown> },
  base: Record<string, number>,
): number {
  if (cargo.type !== 'PERCENTAGE') return Object.values(cargo.renglones as CentavosDelCargo).reduce((s, x) => s + x.cents, 0)
  let guardado = 0
  let agregado = 0
  for (const [id, hoy] of Object.entries(base)) {
    const suyo = (cargo.renglones as CentavosDelCargo)[id]
    if (suyo === undefined || !sigueSiendoLoSuyo(cargo, suyo, hoy)) agregado += hoy
    else guardado += suyo.cents
  }
  return guardado + porcentajeEnCentavos(agregado, cargo.value)
}

/**
 * El importe de un cargo por servicio que ya guarda sus centavos por renglón (`centavosDelCargoPartido`). Si cambió, se escribe en la fila,
 * para que quien lee `amount` (el IVA del cargo en la factura, las comisiones) vea lo mismo que el total. Un cargo sin renglones (los de
 * siempre) no se toca: se devuelve su importe. `renglones` no se reescribe aquí: si le quitan el descuento que había cambiado un renglón,
 * sus centavos guardados vuelven a valer, exactos. En un %, los de un renglón nunca pasan a otro; los de uno en cortesía se quedan guardados
 * y vuelven si le quitan la cortesía; uno anulado o movido ya no está en la cuenta, así que no cobra (y al separar otra vez, sólo viaja lo
 * de los renglones de cada cuenta). `base`: `baseDelCargo` de TODA la cuenta. Corre en la transacción y bajo el candado de la cuenta de quien
 * llama.
 */
export async function guardarCargoPorRenglonesEnTx(
  tx: Pick<Prisma.TransactionClient, 'orderServiceCharge'>,
  cargo: { id: string; type: string; value: unknown; amount: Prisma.Decimal | number | string; renglones: unknown },
  base: Record<string, number>,
): Promise<Prisma.Decimal> {
  const actual = new Prisma.Decimal(cargo.amount)
  const renglones = cargo.renglones
  if (renglones == null || typeof renglones !== 'object' || Array.isArray(renglones)) return actual
  const nuevo = new Prisma.Decimal(centavosDelCargoPartido({ ...cargo, renglones: renglones as Record<string, unknown> }, base)).div(100)
  if (!nuevo.equals(actual)) await tx.orderServiceCharge.update({ where: { id: cargo.id }, data: { amount: nuevo } })
  return nuevo
}

/** Cuántos cobros por servicio caben en el catálogo de una sucursal (lo hace cumplir `serviceCharge.dashboard.service.ts`). */
export const TOPE_POR_SUCURSAL = 50

/** Cuándo se abrió la cuenta de verdad: la hora del aparato si nació sin red (`createdAt` es la de llegada). Decide qué reglas le tocan. */
export const horaDeApertura = (o: { createdAt: Date; clientCreatedAt?: Date | null }): Date => o.clientCreatedAt ?? o.createdAt

/**
 * Lo que hereda una cuenta que sale de otra (separar, por puesto, ronda tardía) en `cobrosPorServicioQuitados`: lo que ya le quitaron a la
 * de origen y las reglas que a ésa no le tocan por ser posteriores (la nueva nace ahora y, si no, parecería abierta después de ellas).
 */
export async function cobrosQueNoVuelvenEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  origen: { createdAt: Date; clientCreatedAt: Date | null; cobrosPorServicioQuitados: string[] },
): Promise<string[]> {
  const posteriores = await tx.serviceCharge.findMany({
    where: { venueId, autoApplyMinCovers: { not: null }, updatedAt: { gt: horaDeApertura(origen) } },
    select: { id: true },
    take: TOPE_POR_SUCURSAL,
  })
  return [...new Set([...origen.cobrosPorServicioQuitados, ...posteriores.map(r => r.id)])]
}
