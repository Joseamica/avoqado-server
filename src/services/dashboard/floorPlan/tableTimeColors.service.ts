import { Prisma } from '@prisma/client'
import prisma from '../../../utils/prismaClient'
import { BadRequestError, ConflictError } from '../../../errors/AppError'
import { logAction } from '../activity-log.service'

export interface TableTimeColors {
  enabled: boolean
  orangeMinutes: number
  redMinutes: number
  revision: number
}

/** De fábrica (también sin fila de VenueSettings): prendido, naranja 45 min, rojo 90 min. */
export const TABLE_TIME_COLORS_DEFAULT: TableTimeColors = { enabled: true, orangeMinutes: 45, redMinutes: 90, revision: 0 }

export const TABLE_TIME_ORANGE_MAX = 720
export const TABLE_TIME_RED_MAX = 1440

const CONFLICT_MESSAGE = 'Alguien más cambió los colores. Recarga la página.'

const SELECT = {
  tableTimeColorsEnabled: true,
  tableTimeOrangeMinutes: true,
  tableTimeRedMinutes: true,
  tableTimeColorsRevision: true,
} as const

export async function getTableTimeColors(venueId: string): Promise<TableTimeColors> {
  const row = await prisma.venueSettings.findUnique({ where: { venueId }, select: SELECT })
  if (!row) return { ...TABLE_TIME_COLORS_DEFAULT }
  return {
    enabled: row.tableTimeColorsEnabled,
    orangeMinutes: row.tableTimeOrangeMinutes,
    redMinutes: row.tableTimeRedMinutes,
    revision: row.tableTimeColorsRevision,
  }
}

/** Único escritor (lo usan el PUT del dashboard y el MCP): valida aunque el cuerpo no venga del esquema HTTP. */
function validarMinutosDeColores(input: TableTimeColors): void {
  const { enabled, orangeMinutes: o, redMinutes: r, revision } = input
  if (typeof enabled !== 'boolean') throw new BadRequestError('Indica si los colores están prendidos o apagados')
  if (!Number.isInteger(o) || o < 1 || o > TABLE_TIME_ORANGE_MAX)
    throw new BadRequestError(`El naranja debe ser un número entero de minutos entre 1 y ${TABLE_TIME_ORANGE_MAX}`)
  if (!Number.isInteger(r) || r > TABLE_TIME_RED_MAX)
    throw new BadRequestError(`El rojo debe ser un número entero de minutos, de ${TABLE_TIME_RED_MAX} como máximo`)
  if (r <= o) throw new BadRequestError('El rojo debe ser mayor que el naranja')
  if (!Number.isInteger(revision) || revision < 0) throw new BadRequestError('La revisión no es válida')
}

async function guardar(venueId: string, input: TableTimeColors): Promise<TableTimeColors> {
  validarMinutosDeColores(input)
  const { enabled, orangeMinutes, redMinutes, revision } = input
  const saved: TableTimeColors = { enabled, orangeMinutes, redMinutes, revision: revision + 1 }

  const actualizar = async (): Promise<TableTimeColors> => {
    const { count } = await prisma.venueSettings.updateMany({
      where: { venueId, tableTimeColorsRevision: revision },
      data: {
        tableTimeColorsEnabled: enabled,
        tableTimeOrangeMinutes: orangeMinutes,
        tableTimeRedMinutes: redMinutes,
        tableTimeColorsRevision: { increment: 1 },
      },
    })
    if (count === 0) throw new ConflictError(CONFLICT_MESSAGE)
    return saved
  }

  const existing = await prisma.venueSettings.findUnique({ where: { venueId }, select: { id: true } })
  if (existing) return actualizar()

  // Sin fila: sólo una primera vez (revisión 0) puede crearla.
  if (revision !== 0) throw new ConflictError(CONFLICT_MESSAGE)
  try {
    await prisma.venueSettings.create({
      data: {
        venueId,
        tableTimeColorsEnabled: enabled,
        tableTimeOrangeMinutes: orangeMinutes,
        tableTimeRedMinutes: redMinutes,
        tableTimeColorsRevision: 1,
      },
    })
    return saved
  } catch (error) {
    // Otro guardado (o cualquier lectura que crea la fila) ganó: UNA vez por el camino de actualizar con la misma revisión.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return actualizar()
    throw error
  }
}

/**
 * Guarda y deja rastro en ActivityLog (crear, actualizar y el reintento por carrera); un 400/409 no deja nada.
 * `procedencia` (p. ej. la del MCP: `source` y la app) va al final de los datos de esa MISMA fila.
 */
export async function setTableTimeColors(
  venueId: string,
  input: TableTimeColors,
  staffId?: string,
  procedencia?: Record<string, string>,
): Promise<TableTimeColors> {
  const saved = await guardar(venueId, input)
  void logAction({
    staffId: staffId ?? null,
    venueId,
    action: 'TABLE_TIME_COLORS_UPDATED',
    entity: 'VenueSettings',
    entityId: venueId,
    data: {
      enabled: saved.enabled,
      orangeMinutes: saved.orangeMinutes,
      redMinutes: saved.redMinutes,
      revision: saved.revision,
      ...procedencia,
    },
  })
  return saved
}
