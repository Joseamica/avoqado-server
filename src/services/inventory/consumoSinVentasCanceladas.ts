/**
 * Consumo de un insumo que SÍ fue demanda: sin las salidas de ventas que después se cancelaron.
 *
 * Una venta de delivery cancelada deja sus salidas `USAGE` en el kardex y `reverseSalePosting` escribe aparte un vale
 * `CANCELLATION` gemelo (mismo `venueId`, `sourceKind`, `sourceId`) con un `ADJUSTMENT` positivo que regresa el stock.
 * Para el STOCK eso cuadra, pero quien suma sólo las `USAGE` para estimar la demanda (reabasto sugerido, días de
 * cobertura) contaba como consumida comida que nunca se hizo (hz:7dc9092c:D6): pedía de más y decía menos días.
 *
 * Aquí la regla es «el pedido cancelado nunca contó como demanda»: se excluye la salida, en la fecha en que salió, si su
 * venta ya tiene la reversa y la salida es anterior a ella (la reversa devuelve las salidas que existían al cancelar).
 * Para un pronóstico es lo correcto con cualquier dirección que se elija para el costo de ventas (hz:a66e7173:D3,
 * pregunta A/B abierta): la ventana termina «ahora», así que nunca toca un periodo cerrado, y restar la devolución el día
 * que se cancela daría consumo de menos si la venta salió antes de la ventana.
 *
 * Una salida sin `postingLineId` (anterior al 14-ago-2026, o de un ajuste manual) no se pudo revertir con
 * `reverseSalePosting`, que lee justo esa liga: sigue contando, como antes.
 */
import { Prisma } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'

/**
 * Condición SQL: el movimiento `<alias>` NO es la salida de una venta cuya reversa (vale CANCELLATION) ya existe.
 * Se apoya en índices existentes: `postingLineId` → la línea → su vale → el UNIQUE (venueId, sourceKind, sourceId,
 * effectKind) para encontrar el gemelo.
 */
export function noEsDeVentaCancelada(alias = 'rmm'): Prisma.Sql {
  // El alias va crudo al SQL: sólo un identificador simple.
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) throw new Error(`Alias de SQL inválido: ${alias}`)
  const a = Prisma.raw(alias)
  return Prisma.sql`NOT EXISTS (
    SELECT 1
    FROM "InventoryPostingLine" pl_venta
    JOIN "InventoryPosting" venta ON venta.id = pl_venta."postingId" AND venta."effectKind" = 'SALE'
    JOIN "InventoryPosting" reversa
      ON reversa."venueId" = venta."venueId"
      AND reversa."sourceKind" = venta."sourceKind"
      AND reversa."sourceId" = venta."sourceId"
      AND reversa."effectKind" = 'CANCELLATION'
    WHERE pl_venta.id = ${a}."postingLineId"
      -- Sólo lo que la reversa alcanzó a devolver: lee las salidas que existían al cancelar. Una salida escrita DESPUÉS
      -- (un renglón que falló y el barrido reintentó con la venta ya cancelada) nunca regresó y sigue siendo consumo.
      AND ${a}."createdAt" <= reversa."createdAt"
  )`
}

/**
 * Cuánto se usó de un insumo en ventas (`USAGE`) entre `desde` y `hasta`, en su unidad, sin las ventas canceladas.
 * Suma en Postgres: no trae una fila por movimiento.
 */
export async function consumoDeVentasDelInsumo(venueId: string, rawMaterialId: string, desde: Date, hasta: Date): Promise<Decimal> {
  const [fila] = await prisma.$queryRaw<Array<{ total: Prisma.Decimal | null }>>`
    SELECT COALESCE(SUM(ABS(rmm.quantity)), 0) AS total
    FROM "RawMaterialMovement" rmm
    WHERE rmm."venueId" = ${venueId}
      AND rmm."rawMaterialId" = ${rawMaterialId}
      AND rmm.type = 'USAGE'
      AND rmm."createdAt" >= ${utcTs(desde)}
      AND rmm."createdAt" <= ${utcTs(hasta)}
      AND ${noEsDeVentaCancelada('rmm')}
  `
  return new Decimal(fila?.total ?? 0)
}
