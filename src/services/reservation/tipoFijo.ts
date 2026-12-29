import type { ProductType } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { SE_RESERVA } from '@/services/credits/palabrasDelPaquete'

export const TIPO_FIJO = 'TIPO_FIJO'

/**
 * Lo que se agenda (`SERVICE` es el tipo viejo de una cita) no cambia de tipo, tenga o no algo agendado. Como Square (founder, 29-dic, «A»):
 * docs/decisiones-de-producto/precedentes.md, hz:3b3000c9:D4. La agenda cuenta por el tipo de HOY del producto: al cambiarlo, sus citas
 * dejaban de ocupar la hora y entraba otra encima. De `SERVICE` a cita sí: desde ahí ya la ocupan.
 */
export const puedeCambiarDeTipo = (actual: ProductType, nuevo: ProductType): boolean =>
  nuevo === actual || (actual === 'SERVICE' ? nuevo === 'APPOINTMENTS_SERVICE' : !SE_RESERVA.includes(actual))

/** Lo llama toda puerta que escribe `Product.type` de un producto que ya existe; importar el menú conserva el tipo en vez de rechazar. */
export function exigirTipoFijo(producto: { name: string; type: ProductType }, tipoNuevo: ProductType | null | undefined): void {
  if (!tipoNuevo || puedeCambiarDeTipo(producto.type, tipoNuevo)) return
  throw new ConflictError(`A «${producto.name}» no se le puede cambiar el tipo. Crea otro producto con el tipo correcto.`, TIPO_FIJO)
}
