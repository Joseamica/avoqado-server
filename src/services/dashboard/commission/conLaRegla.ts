import { Prisma, type TierPeriod, type TierType } from '@prisma/client'
import prisma from '../../../utils/prismaClient'
import { ConflictError } from '../../../errors/AppError'

/**
 * Escribir los niveles o las excepciones de una regla con la regla tomada: lo que se revisa es lo que se guarda. Si «Duplicar con cambios» ya
 * la reemplazó, no: quien tenía la ventana abierta creía excluir a alguien y la regla nueva le seguía pagando (hz:15ec4b14:D15).
 */
export function conLaRegla<T>(configId: string, escribir: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(async tx => {
    const [regla] = await tx.$queryRaw<Array<{ active: boolean }>>(
      Prisma.sql`SELECT active FROM "CommissionConfig" WHERE id = ${configId} FOR UPDATE`,
    )
    // Una que el dueño sólo apagó sí se corrige antes de volver a prenderla.
    if (regla && !regla.active) {
      const reemplazada = await tx.activityLog.findFirst({
        where: { entity: 'CommissionConfig', entityId: configId, data: { path: ['reemplazadoPor'], not: Prisma.AnyNull } },
        select: { id: true },
      })
      if (reemplazada) {
        throw new ConflictError(
          'Esta regla ya la reemplazó otra, así que no se guardó. Haz el cambio en la que está activa.',
          'ESQUEMA_YA_INACTIVO',
        )
      }
    }
    return escribir(tx)
  })
}

/** Lo que se edita sigue como lo vio quien guarda. Dos ventanas abiertas a la vez dejaban una mezcla que nadie eligió. */
export function exigirLoQueSeVio(hoy: { updatedAt: Date }, expectedUpdatedAt?: string): void {
  if (expectedUpdatedAt && hoy.updatedAt.toISOString() !== expectedUpdatedAt) {
    throw new ConflictError(
      'Cambió mientras lo tenías abierto, así que no se guardó. Ya ves cómo quedó: ábrelo otra vez si todavía quieres cambiarlo.',
      'CAMBIO_MIENTRAS_EDITABAS',
    )
  }
}

/**
 * Al pagar, el tipo y el periodo de toda la regla son los de su primer nivel. Si alguien los cambió, o agregó un nivel, mientras otra persona tenía
 * esta ventana abierta, guardar dejaría un nivel que dice «Mensual» y se paga con la meta semanal.
 */
export async function exigirMismaMedida(
  tx: Prisma.TransactionClient,
  configId: string,
  nivel: { tierType?: TierType; period?: TierPeriod },
  tierId?: string,
): Promise<void> {
  if (!nivel.tierType && !nivel.period) return
  const primero = await tx.commissionTier.findFirst({
    where: { configId, active: true, id: { not: tierId } },
    orderBy: { tierLevel: 'asc' },
    select: { tierType: true, tierPeriod: true },
  })
  if (
    primero &&
    ((nivel.tierType ?? primero.tierType) !== primero.tierType || (nivel.period ?? primero.tierPeriod) !== primero.tierPeriod)
  ) {
    throw new ConflictError(
      'Los niveles de una comisión se miden igual, y los demás tienen otro tipo o periodo. No se guardó: ábrelo otra vez para ver cómo quedaron.',
      'CAMBIO_MIENTRAS_EDITABAS',
    )
  }
}
