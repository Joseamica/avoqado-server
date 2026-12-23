import type { Prisma } from '@prisma/client'
import { ConflictError } from '../../errors/AppError'
import { sinCategoriaDelNegocio } from '../dashboard/menu.dashboard.service'

/**
 * La categoría donde cae un producto que llega sin categoría desde las apps.
 *
 * Cada producto vive en una categoría y una cuenta nueva nace sin ninguna: su primer producto rebotaba con
 * «No hay categorías» (14-oct-2026, Novedades coral: 5 intentos; ninguno de los 15 negocios nuevos de 3 semanas
 * tenía categorías). Square deja el producto «Sin categoría»; aquí se crea «General» una sola vez por negocio, igual
 * que una categoría hecha a mano en la app (sin menú: la caja no filtra por menú). Va dentro de la transacción del
 * producto, así que si el alta se rechaza tampoco queda la categoría.
 */
export async function categoriaParaProductoSinCategoria(
  tx: Prisma.TransactionClient,
  venueId: string,
): Promise<{ id: string; creada: boolean }> {
  // Una eliminada (19-nov) no cuenta: el producto quedaría donde el dueño ya no ve nada. Una apagada tampoco: lo suyo no se vende
  // en la caja ni en la terminal (hz:d5513640:D1).
  const primera = () =>
    tx.menuCategory.findFirst({
      where: { venueId, deletedAt: null, active: true },
      orderBy: { displayOrder: 'asc' },
      select: { id: true },
    })

  const existente = await primera()
  if (existente) return { id: existente.id, creada: false }

  // Dos altas a la vez en un negocio sin categorías crearían dos «General».
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`categoria-general:${venueId}`}))::text`
  const trasEsperar = await primera()
  if (trasEsperar) return { id: trasEsperar.id, creada: false }

  // `skipDuplicates`: una «General» hecha a mano en el mismo instante no toma este candado; chocar con el único
  // (venueId, slug) abortaría la transacción del producto. Si ya estaba, se usa ésa.
  const { count } = await tx.menuCategory.createMany({ data: [{ venueId, name: 'General', slug: 'general' }], skipDuplicates: true })
  const general = await tx.menuCategory.findUnique({
    where: { venueId_slug: { venueId, slug: 'general' } },
    select: { id: true, active: true, deletedAt: true },
  })
  if (!general) throw new Error(`No se pudo leer la categoría General del negocio ${venueId}`)
  if (general.active && !general.deletedAt) return { id: general.id, creada: count === 1 }

  // Apagada con productos no se prende: volvería a vender lo que el dueño apagó. El nuevo va a «Sin categoría», que nace a la venta.
  if (!general.deletedAt && (await tx.product.count({ where: { venueId, categoryId: general.id, deletedAt: null } })) > 0) {
    const sin = await sinCategoriaDelNegocio(tx, venueId)
    if (!sin.active) throw new ConflictError('Todas tus categorías están desactivadas. Activa una en el panel y vuelve a intentarlo.')
    return { id: sin.id, creada: sin.creada }
  }
  // La que el dueño eliminó, o la apagada y vacía, vuelve a verse prendida: si no, el validador del alta la rechaza por eliminada y el
  // producto sin categoría ya no se podría dar de alta (Codex r3 B7), o quedaría dado de alta sin poder venderse.
  await tx.menuCategory.update({ where: { id: general.id }, data: { active: true, deletedAt: null } })
  return { id: general.id, creada: count === 1 }
}
