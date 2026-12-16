import { type Prisma, type PrismaClient } from '@prisma/client'

/**
 * hz:eee2741e:D2: con qué nombre se vendió cada combo de estos renglones (`OrderPromotion.snapshotJson.name`, tal como se cobró; nunca el
 * del catálogo, que pudo cambiar). Sólo consulta si hay combos.
 */
export async function nombresDeLosCombos(
  db: Prisma.TransactionClient | PrismaClient,
  renglones: readonly { orderPromotionId?: string | null }[],
): Promise<Map<string, string>> {
  const ids = [...new Set(renglones.flatMap(r => r.orderPromotionId ?? []))]
  if (!ids.length) return new Map()
  const filas = await db.orderPromotion.findMany({ where: { id: { in: ids } }, select: { id: true, snapshotJson: true }, take: ids.length })
  return new Map(
    filas.map(f => {
      const nombre = (f.snapshotJson as { name?: unknown } | null)?.name
      return [f.id, (typeof nombre === 'string' && nombre.trim()) || 'Combo']
    }),
  )
}

/**
 * Los renglones de un comprobante con sus combos agrupados, como el papel del cobro (`ComboPrintLines.receipt` de ANDROID): el nombre del
 * combo con la suma de sus piezas, en el lugar de la primera, y debajo las piezas en $0 marcadas `pieza`. La suma no cambia.
 * A `pieza` le llega el sufijo de una pieza regalada: sin importe, «(Cortesía)» es lo único que lo dice.
 */
export function agruparCombos<T>(
  renglones: readonly { combo?: string | null; cortesia?: boolean | null; total: number; renglon: T }[],
  nombres: ReadonlyMap<string, string>,
  encabezado: (nombre: string, total: number) => T,
  pieza: (renglon: T, sufijo: string) => T,
): T[] {
  const vistos = new Set<string>()
  return renglones.flatMap(({ combo, renglon }) => {
    const nombre = combo && nombres.get(combo)
    if (!nombre) return [renglon]
    if (vistos.has(combo)) return []
    vistos.add(combo)
    const suyos = renglones.filter(r => r.combo === combo)
    const centavos = suyos.reduce((s, r) => s + Math.round(r.total * 100), 0)
    return [encabezado(nombre, centavos / 100), ...suyos.map(r => pieza(r.renglon, r.cortesia ? ' (Cortesía)' : ''))]
  })
}
