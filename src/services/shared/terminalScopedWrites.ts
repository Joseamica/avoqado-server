import { Prisma, TerminalStatus, type TpvCommandType } from '@prisma/client'

import { BadRequestError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { serieRetirada } from '../../utils/serieRetirada'
import { terminalIdentityKey } from '../../utils/terminalSerial'

/**
 * A qué negocio pertenece la terminal que se va a escribir.
 *
 * Quien lee una terminal dentro de su negocio y después la escribe debe escribirla con la MISMA condición. Si entre la
 * lectura y la escritura la terminal se mudó (una migración del dueño de la organización o del superadmin), la escritura
 * no debe caer en el negocio nuevo: un operador autorizado sólo en A terminaría modificando, borrando o dejándole sus
 * comercios de cobro a una terminal de B (auditorías de Codex del spec «pantalla del cliente», 2026-09-16/17).
 */
export type TerminalWriteScope = { venueId: string } | { organizationId: string }

/** La condición de una terminal dentro de su negocio. Sirve para leer y para escribir. */
export interface ScopedTerminalWhere {
  id: string
  venueId?: string
  venue?: { organizationId: string }
}

/**
 * Sin ámbito (el superadmin y los llamadores internos que ya resolvieron la terminal) filtra sólo por id, como siempre.
 * Con organización, el filtro va por el venue ACTUAL de la terminal, así que también la cubre si el venue entero pasó a
 * otra organización.
 */
export function scopedTerminalWhere(terminalId: string, scope?: TerminalWriteScope): ScopedTerminalWhere {
  if (!scope) return { id: terminalId }
  if ('venueId' in scope) return { id: terminalId, venueId: scope.venueId }
  return { id: terminalId, venue: { organizationId: scope.organizationId } }
}

/**
 * 🔴 EL CANDADO de la fila de una terminal. Lo toman guardar y restablecer el diseño de la pantalla del cliente, el gancho
 * que borra ese diseño cuando la terminal cambia de negocio (`customerDisplayVenueChange.ts`) y la revalidación G4 de
 * `migrateCancel`; copiar el diseño toma el MISMO candado de fila, el de varias terminales en una sola sentencia ordenada
 * por id. Vive aquí, y no en el servicio del diseño, porque el gancho y `migrateCancel` también lo usan: si cada uno
 * abriera el suyo, las operaciones creerían que se están serializando y no lo estarían.
 *
 * Devuelve el `venueId` LEÍDO BAJO EL CANDADO, que es lo único que sirve para revalidar: el que venía en la ruta pudo
 * quedar viejo mientras esperábamos.
 */
export async function lockTerminalRow(tx: Prisma.TransactionClient, terminalId: string): Promise<{ id: string; venueId: string } | null> {
  const filas = await tx.$queryRaw<{ id: string; venueId: string }[]>`
    SELECT id, "venueId" FROM "Terminal" WHERE id = ${terminalId} FOR UPDATE
  `
  return filas[0] ?? null
}

/**
 * Ejecuta una escritura acotada (`update` o `delete` con `scopedTerminalWhere`). Si la base no encuentra la terminal
 * en ese negocio (P2025), eso es «esta terminal ya no es tuya»: un 404, no un error del servidor.
 */
export async function writeScopedTerminal<T>(write: () => Promise<T>, notFoundMessage: string): Promise<T> {
  try {
    return await write()
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      throw new NotFoundError(notFoundMessage)
    }
    throw error
  }
}

/** Lo lee el dueño tal cual: al pedir el código, al activar a distancia y al cambiarle el estado. */
export const TERMINAL_RETIRADA = 'Esta terminal está retirada y ya no se puede activar. Si la vas a volver a usar, escríbenos a soporte.'
const RETIRADA_NO_CAMBIA_DE_SERIE =
  'Esta terminal está retirada y no se le puede cambiar la serie. Si la vas a volver a usar, escríbenos a soporte.'

/**
 * 🔴 RETIRED es la marca de robo: sólo la quita un superadmin de Avoqado (hz:7d798c6d:D3). Quien escriba otro `status` lleva esta
 * condición en el WHERE de la escritura, no en un `if` previo: así tampoco la quita quien leyó la terminal antes de que la retiraran.
 */
export const SI_NO_ESTA_RETIRADA = { status: { not: TerminalStatus.RETIRED } }

/**
 * Desde qué estado puede moverla el acuse de un comando (hz:4c6cc82a:D2). El acuse puede llegar tarde: si entre tanto alguien la puso
 * «Inactiva», ni entrar a mantenimiento ni salir de él se lo quitan. «Reactivar» sí: es justo lo que pide. «Activar a distancia» sólo
 * mueve a la que nunca se ha activado, que es a la única a la que se le puede pedir.
 */
export const siElComandoPuede = (comando: TpvCommandType) => {
  if (comando === 'EXIT_MAINTENANCE') return { status: TerminalStatus.MAINTENANCE }
  if (comando === 'MAINTENANCE_MODE') return { status: { notIn: [TerminalStatus.RETIRED, TerminalStatus.INACTIVE] } }
  if (comando === 'REMOTE_ACTIVATE') return { ...SI_NO_ESTA_RETIRADA, activatedAt: null }
  return SI_NO_ESTA_RETIRADA
}

/**
 * `writeScopedTerminal` para una edición que puede traer `status` o cambiar la serie: si no la pide un superadmin comprobado, no saca de
 * RETIRED ni le cambia la serie a una retirada (hz:7d798c6d:D7), y contesta por qué. Sin ninguno de los dos, o reenviando RETIRED, escribe
 * como siempre.
 */
export async function writeTerminalStatus<T>(
  donde: ScopedTerminalWhere,
  status: string | undefined,
  esSuperadmin: boolean,
  write: (where: Prisma.TerminalWhereUniqueInput) => Promise<T>,
  notFoundMessage: string,
  cambiaLaSerie = false,
): Promise<T> {
  const conGuarda = !esSuperadmin && (cambiaLaSerie || (!!status && status !== TerminalStatus.RETIRED))
  try {
    return await writeScopedTerminal(() => write(conGuarda ? { ...donde, ...SI_NO_ESTA_RETIRADA } : donde), notFoundMessage)
  } catch (error) {
    if (conGuarda && error instanceof NotFoundError) {
      const retirada = await prisma.terminal.findFirst({ where: { ...donde, status: TerminalStatus.RETIRED }, select: { id: true } })
      if (retirada) throw new BadRequestError(cambiaLaSerie ? RETIRADA_NO_CAMBIA_DE_SERIE : TERMINAL_RETIRADA)
    }
    throw error
  }
}

/** El final del aviso de una que no se borra. Lo leen la dueña, que no puede retirarla, y Avoqado, que sí: dice quién lo hace y cómo. */
export const comoDarDeBaja = (status: TerminalStatus): string =>
  status === TerminalStatus.RETIRED ? '' : ' Para dar de baja este aparato, Avoqado lo marca como «Retirado»: escríbenos a soporte.'

/**
 * El borrado de una terminal, acotado a su dueño. Si está RETIRED, un disparador (migración 20261225130000) guarda su serie como bloqueada
 * al borrarla; aquí se anota quién la borró, en la misma transacción: si falla una cosa, no se hace la otra.
 */
// el dueño puede borrar una retirada, pero su serie queda bloqueada (founder, 25-dic): hz:7d798c6d:D7
export function deleteScopedTerminal(
  borrar: (tx: Prisma.TransactionClient) => Promise<{ id: string }>,
  staffId: string | null | undefined,
  notFoundMessage: string,
): Promise<void> {
  return writeScopedTerminal(
    () =>
      prisma.$transaction(
        async tx => {
          const { id } = await borrar(tx)
          await tx.retiredTerminalSerial.updateMany({ where: { terminalId: id }, data: { deletedById: staffId ?? null } })
        },
        // Arrastra el historial del aparato (`TerminalHealth`, un renglón cada 5 min): con los 5 s de Prisma, una vieja no se borraría nunca.
        { timeout: 30_000, maxWait: 5_000 },
      ),
    notFoundMessage,
  )
}

/**
 * ¿Cuál de `series` es de una terminal retirada, siga en la lista o ya la hayan borrado? La regla es de la base, que la niega de todos modos
 * al escribir; esto sólo la adelanta donde el aviso debe decir cuál es, o salir antes que un «ya existe».
 */
export async function serieDeUnaRetirada(
  series: string[],
  db: Prisma.TransactionClient = prisma,
  exceptoId: string | null = null,
): Promise<string | undefined> {
  if (!series.length) return undefined
  const filas = await db.$queryRaw<{ serie: string }[]>`
    SELECT s AS serie FROM unnest(${series}::text[]) AS s WHERE "esSerieDeTerminalRetirada"(s, ${exceptoId}::text) LIMIT 1`
  return filas?.[0]?.serie
}

/** `serieDeUnaRetirada`, para quien da de alta o le cambia la serie a UNA terminal. */
export async function exigirSerieNoRetirada(serie: string, exceptoId?: string): Promise<void> {
  if (await serieDeUnaRetirada([serie], prisma, exceptoId)) throw serieRetirada()
}

/**
 * El renglón de una serie bloqueada (la borraron estando retirada), o null. Un aparato que sigue prendido recibe por ella lo mismo que
 * por una terminal RETIRED: borrarla no lo deja mejor que retirada.
 */
export const serieBloqueada = (serie: string) =>
  prisma.retiredTerminalSerial.findUnique({ where: { serialKey: terminalIdentityKey(serie) } })

/**
 * Cuántas terminales tocó un lote de `updateMany` acotados. Una terminal que se mudó entre la lectura y la escritura
 * cuenta cero: ya no es de ese negocio, así que se omite en vez de tumbar el guardado de las demás.
 */
export function countUpdatedTerminals(results: readonly unknown[]): number {
  return results.reduce<number>((total, result) => {
    const count = (result as { count?: unknown } | null)?.count
    return typeof count === 'number' ? total + count : total
  }, 0)
}
