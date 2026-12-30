/**
 * Lo que se guarda de cada pieza del borrador: sus datos contra los ajustes, sus fotos contra las suyas, y lo que no viene en el
 * cuerpo, de la versión anterior.
 */
import { Prisma, type WorkOrderQuoteItem, type WorkOrderSettings } from '@prisma/client'
import { BadRequestError, ConflictError, ForbiddenError } from '@/errors/AppError'
import { sinRepetir } from './reglas'
import type { BorradorInput, CampoDeAjustes, PiezaInput, PiezaVista } from './tipos'

export function exigirPermisoDeCostos({ pieces }: BorradorInput, { verCostos }: { verCostos: boolean }): void {
  if (!verCostos && pieces.some(p => p.costs))
    throw new ForbiddenError('No tienes permiso para poner costos ni ganancia.', 'WORK_ORDER_COSTS_FORBIDDEN')
}

/** La misma pieza en la versión anterior, o nada si es nueva. */
type PiezaAnterior = Pick<WorkOrderQuoteItem, 'itemId' | 'fields' | 'photoIds' | 'markupPercent' | 'costLines'> | undefined

/**
 * Nombre y visibilidad viajan como los enseñó la pantalla: si ya no son los de hoy, nada se guarda. Así nadie le enseña al cliente
 * un dato que vio privado. Un dato que ya no se pide se compara con el que esa pieza traía.
 */
function datosDe(pieza: PiezaInput, antes: PiezaAnterior, ajustes: WorkOrderSettings | null): PiezaVista['fields'] {
  if (!sinRepetir(pieza.fields.map(d => d.key))) throw new BadRequestError('Un dato de la pieza viene dos veces.')
  const conocidos = [...((ajustes?.fields ?? []) as unknown as CampoDeAjustes[]), ...((antes?.fields ?? []) as unknown as CampoDeAjustes[])]
  for (const dato of pieza.fields) {
    const conocido = conocidos.find(c => c.key === dato.key)
    if (!conocido)
      throw new BadRequestError(`El dato «${dato.label.slice(0, 60)}» ya no se pide en Configuración. Déjalo vacío y guarda otra vez.`)
    if (conocido.label !== dato.label || conocido.visibleToCustomer !== dato.visibleToCustomer)
      throw new ConflictError('Cambiaron los datos que se piden por pieza. Vuelve a abrir esta pantalla.', 'WORK_ORDER_SETTINGS_CHANGED')
  }
  return pieza.fields
}

function fotosDe(pieza: PiezaInput, antes: PiezaAnterior, suyas: string[]): string[] {
  if (!pieza.photoIds) return antes?.photoIds ?? []
  if (!sinRepetir(pieza.photoIds) || pieza.photoIds.some(id => !suyas.includes(id)))
    throw new BadRequestError('Una de las fotos no es de esta pieza. Vuelve a abrir el encargo.')
  return pieza.photoIds
}

/** Sin mandarlos se quedan como estaban, vea o no vea costos quien guarda; para quitarlos se mandan sin renglones. */
function costosDe({ costs }: PiezaInput, antes: PiezaAnterior) {
  const nuevos = costs?.lines.length ? { markupPercent: new Prisma.Decimal(costs.markupPercent), costLines: costs.lines } : undefined
  const quedan = costs ? nuevos : antes
  return {
    markupPercent: quedan?.markupPercent ?? null,
    costLines: (quedan?.costLines ?? Prisma.DbNull) as Prisma.InputJsonValue | typeof Prisma.DbNull,
  }
}

export const loQueSeGuarda = (
  pieza: PiezaInput,
  { antes, fotos, ajustes }: { antes: PiezaAnterior; fotos: string[]; ajustes: WorkOrderSettings | null },
) => ({
  title: pieza.title,
  fields: datosDe(pieza, antes, ajustes) as unknown as Prisma.InputJsonValue,
  photoIds: fotosDe(pieza, antes, fotos),
  ...costosDe(pieza, antes),
})
