/**
 * hz:05efe1a4:D2 · un paquete sirve para clases, para citas o para las dos, y lo que lee una persona usa SU palabra. Sale del tipo de los
 * productos del paquete, no del giro del negocio. El DASHBOARD y la página de reservas tienen la misma regla: si cambia aquí, cambia allá.
 */
import type { ProductType } from '@prisma/client'

/** Lo que se reserva: clase, servicio de cita o evento. */
export const SE_RESERVA: ProductType[] = ['CLASS', 'APPOINTMENTS_SERVICE', 'EVENT']

/** `null` o ausente = no se sabe. */
export type Tipo = ProductType | null | undefined
type Renglon = {
  product?: { type?: Tipo } | null
  alsoCovers?: { product: { type?: Tipo } }[]
  covers?: { type?: Tipo }[]
}

/** Los tipos de TODO lo que cubren esos renglones, sin repetir: como los lee la base (`alsoCovers`) o como salen en una respuesta (`covers`). */
export const tiposDe = (renglones: Renglon[]): Tipo[] => [
  ...new Set(renglones.flatMap(r => r.covers?.map(c => c.type) ?? [r.product?.type, ...(r.alsoCovers ?? []).map(o => o.product.type)])),
]

/**
 * `reserva`: con qué empieza a contar («primera clase», «primera cita», «primera clase o cita»). Lo que no se reserva (un shake) no decide.
 * `unidad`: en qué se cuenta el saldo; «clases» sólo si todo es clase.
 */
export function palabrasDelPaquete(tipos: Tipo[]): { reserva: 'clase' | 'cita' | 'clase o cita'; unidad: 'clases' | 'créditos' } {
  const reservables = tipos.filter(t => !t || SE_RESERVA.includes(t))
  const todosSon = (tipo: ProductType, lista: Tipo[]) => lista.length > 0 && lista.every(t => t === tipo)
  return {
    reserva: todosSon('CLASS', reservables) ? 'clase' : todosSon('APPOINTMENTS_SERVICE', reservables) ? 'cita' : 'clase o cita',
    unidad: todosSon('CLASS', tipos) ? 'clases' : 'créditos',
  }
}
