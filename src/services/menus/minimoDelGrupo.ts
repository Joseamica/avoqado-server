import type { Prisma } from '@prisma/client'
import { BadRequestError } from '../../errors/AppError'

/**
 * hz:5fad4f26:D8 (founder «Aquí», 1-dic-2026). Un grupo obligatorio cuyo mínimo la caja no puede cumplir deja SIN VENDER todos
 * los productos que lo llevan: «Leches» obligatorio con una sola opción y «Mín 2» → la cajera elige «Entera» y le sale «Falta
 * elegir». El POS no lo puede revisar solo (no ve si una opción se repite), así que lo revisa el SERVIDOR, para todos los caminos:
 * POS, DASHBOARD y MCP.
 *
 * Cuenta como la caja: `ProductDetailPanel.kt` exige `minSelections` sólo si el grupo es obligatorio, y `SeleccionDeExtras.kt`
 * deja elegir una sola opción si el grupo no es de varias, cada opción una vez si no se repite, o hasta su `maxQuantity` (null =
 * sin tope propio) si se repite; el máximo del grupo manda sobre todo. Sólo cuentan las opciones activas (las que la caja ofrece).
 */

export interface ReglaDelGrupo {
  required: boolean
  allowMultiple: boolean
  allowRepeat: boolean
  minSelections: number
  maxSelections: number | null
}

export interface OpcionDelGrupo {
  active: boolean
  maxQuantity: number | null
}

/** Cuántas veces se puede elegir en la caja con estas opciones. PURA. */
export function seleccionesPosibles(grupo: ReglaDelGrupo, opciones: readonly OpcionDelGrupo[]): number {
  const activas = opciones.filter(o => o.active)
  if (activas.length === 0) return 0
  let posibles: number
  if (!grupo.allowMultiple) posibles = 1
  else if (!grupo.allowRepeat) posibles = activas.length
  else posibles = activas.some(o => o.maxQuantity == null) ? Infinity : activas.reduce((suma, o) => suma + (o.maxQuantity ?? 0), 0)
  return grupo.maxSelections != null ? Math.min(posibles, grupo.maxSelections) : posibles
}

/** Lo que la caja exige elegir: el mínimo, sólo si el grupo es obligatorio. PURA. */
export function minimoExigido(grupo: ReglaDelGrupo): number {
  return grupo.required ? grupo.minSelections : 0
}

/** `null` si la caja puede cumplir el mínimo; si no, por qué, en español y con qué hacer. PURA. */
export function motivoDeMinimoInalcanzable(grupo: ReglaDelGrupo, opciones: readonly OpcionDelGrupo[]): string | null {
  const minimo = minimoExigido(grupo)
  const posibles = seleccionesPosibles(grupo, opciones)
  if (minimo <= posibles) return null
  if (posibles === 0) {
    return 'Un grupo obligatorio necesita al menos una opción activa: sin ella la caja no puede vender los productos que lo llevan.'
  }
  return (
    `La caja no podría vender los productos con este grupo: pide elegir ${minimo} y con estas opciones sólo se pueden elegir ` +
    `${posibles}. Agrega opciones o baja el mínimo.`
  )
}

/**
 * El motivo para RECHAZAR el cambio, o `null`. Sólo se rechaza lo que deja el grupo PEOR: un grupo que ya estaba mal (datos de
 * antes de esta regla) se puede seguir editando —cambiarle el nombre, subirle opciones— mientras no exija más ni deje elegir menos.
 * PURA.
 */
export function rechazoPorMinimo(
  antes: { grupo: ReglaDelGrupo; opciones: readonly OpcionDelGrupo[] },
  despues: { grupo: ReglaDelGrupo; opciones: readonly OpcionDelGrupo[] },
): string | null {
  const motivo = motivoDeMinimoInalcanzable(despues.grupo, despues.opciones)
  if (!motivo) return null
  const minimoAntes = minimoExigido(antes.grupo)
  const posiblesAntes = seleccionesPosibles(antes.grupo, antes.opciones)
  const yaEstabaMal = minimoAntes > posiblesAntes
  const empeora =
    !yaEstabaMal || minimoExigido(despues.grupo) > minimoAntes || seleccionesPosibles(despues.grupo, despues.opciones) < posiblesAntes
  return empeora ? motivo : null
}

/**
 * Revisa el cambio de un grupo BAJO SU CANDADO (`FOR UPDATE` en la fila del grupo), dentro de la transacción que va a escribirlo:
 * dos cambios a la vez (subir el mínimo y apagar una opción) no pueden pasar cada uno por su lado y dejar el grupo imposible.
 * `cambiar` describe el estado después, a partir del de antes. Lanza 400 con el motivo si lo empeora.
 */
export async function revisarMinimoBajoCandado(
  tx: Prisma.TransactionClient,
  groupId: string,
  cambiar: (antes: { grupo: ReglaDelGrupo; opciones: Array<OpcionDelGrupo & { id: string }> }) => {
    grupo: ReglaDelGrupo
    opciones: readonly OpcionDelGrupo[]
  },
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "ModifierGroup" WHERE id = ${groupId} FOR UPDATE`
  const grupo = await tx.modifierGroup.findUnique({
    where: { id: groupId },
    select: { required: true, allowMultiple: true, allowRepeat: true, minSelections: true, maxSelections: true },
  })
  if (!grupo) return
  const opciones = (await tx.modifier.findMany({ where: { groupId }, select: { id: true, active: true, maxQuantity: true } })) ?? []
  const antes = { grupo, opciones }
  const motivo = rechazoPorMinimo(antes, cambiar(antes))
  if (motivo) throw new BadRequestError(motivo)
}
