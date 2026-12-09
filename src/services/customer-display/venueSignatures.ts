// src/services/customer-display/venueSignatures.ts
import { createHash } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  RECEIPT_ASSOCIATION_COLUMNS,
  RECEIPT_EMISOR_COLUMNS,
  RECEIPT_VENUE_SELECT,
} from '@/services/dashboard/receiptLayout/devicePayload.service'
import { effectiveLayout } from '@/services/shared/receiptLayout/parseLayoutTolerant'

/**
 * Las firmas del venue que alimentan la huella `settings` (spec §5.7.4), en UNA sola sentencia con subconsultas
 * escalares: Prisma no tiene `relationJoins`, así que un select anidado serían varias consultas por poll.
 *
 * Índices que usa (existen): `Venue` PK, `VenueSettings.venueId` único, `ReceiptLayout.venueId` único,
 * `FiscalEmisor(venueId)` y `MerchantFiscalConfig(fiscalEmisorId)`. El plan se mide en la Task 13.
 *
 * 🔴 Por qué un hash del CONTENIDO y no `count + max(updatedAt)` (hallazgo E3 de la 5ª ronda): `@updatedAt` lo pone el
 * reloj de la aplicación; una transacción que confirma tarde puede no mover el máximo, y una baja más un alta conservan el
 * conteo. El hash depende de lo que hay: detecta altas, bajas, ediciones, reasignaciones y borrados en cascada.
 */

export interface VenueSignatures {
  /** `Venue.updatedAt` (cubre nombre, logo, dirección, zona horaria, RFC legado). */
  venueAt: string
  /** `VenueSettings.updatedAt`. */
  settingsAt: string | null
  /** `"id:revision"` — el id importa: restablecer el ticket BORRA la fila y la nueva vuelve a la revisión 1. */
  receiptLayout: string | null
  /** md5 del contenido de los emisores que consume el recibo, en su orden total. */
  emisores: string
  /** md5 de las asociaciones comercio-emisor de ESOS emisores. */
  asociaciones: string
}

const IDENTIFICADOR = /^[A-Za-z][A-Za-z0-9]*$/

/** Columnas CONSTANTES del código, nunca del cliente; aun así se validan, porque van crudas al texto de la sentencia. */
function columnas(alias: 'e' | 'm' | 'v', nombres: readonly string[]): Prisma.Sql {
  for (const nombre of nombres) if (!IDENTIFICADOR.test(nombre)) throw new Error(`venueSignatures: columna inválida «${nombre}»`)
  return Prisma.raw(nombres.map(nombre => `${alias}."${nombre}"`).join(', '))
}

/**
 * Cada emisor: lo que consume el recibo MÁS `createdAt`, que decide el orden y con él el emisor PRINCIPAL.
 * `json_build_array` distingue null de vacío y no depende de separadores.
 */
const COLUMNAS_DEL_EMISOR = columnas('e', ['id', 'createdAt', ...RECEIPT_EMISOR_COLUMNS.filter(c => c !== 'id')])
/** Cada asociación: su id, su emisor (una reasignación cambia la firma) y lo que consume el recibo. */
const COLUMNAS_DE_LA_ASOCIACION = columnas('m', ['id', 'fiscalEmisorId', ...RECEIPT_ASSOCIATION_COLUMNS])

/** 🔴 El orden TOTAL de los emisores — el mismo del recibo (`RECEIPT_VENUE_SELECT`, Task 2). */
export const ORDEN_DE_EMISORES = Prisma.sql`e."createdAt", e.id`

/** Las tres partes del recibo que comparten la firma del venue y la del ticket de la TPV (subconsultas sobre `v`). */
const FIRMA_DEL_DISENO = Prisma.sql`(SELECT r.id || ':' || r.revision FROM "ReceiptLayout" r WHERE r."venueId" = v.id)`
const FIRMA_DE_LOS_EMISORES = Prisma.sql`(SELECT md5(coalesce(string_agg(json_build_array(${COLUMNAS_DEL_EMISOR})::text, ',' ORDER BY ${ORDEN_DE_EMISORES}), ''))
         FROM "FiscalEmisor" e WHERE e."venueId" = v.id)`
const FIRMA_DE_LAS_ASOCIACIONES = Prisma.sql`(SELECT md5(coalesce(string_agg(json_build_array(${COLUMNAS_DE_LA_ASOCIACION})::text, ','
                    ORDER BY m."fiscalEmisorId", m."merchantAccountId", m.id), ''))
         FROM "MerchantFiscalConfig" m JOIN "FiscalEmisor" e ON e.id = m."fiscalEmisorId"
        WHERE e."venueId" = v.id)`

export function venueSignaturesSql(venueId: string): Prisma.Sql {
  return Prisma.sql`
    SELECT
      v."updatedAt" AS venue_at,
      (SELECT s."updatedAt" FROM "VenueSettings" s WHERE s."venueId" = v.id) AS settings_at,
      ${FIRMA_DEL_DISENO} AS receipt_layout,
      ${FIRMA_DE_LOS_EMISORES} AS emisores,
      ${FIRMA_DE_LAS_ASOCIACIONES} AS asociaciones
    FROM "Venue" v
    WHERE v.id = ${venueId}
  `
}

/**
 * hz:41d22374:D2 · B (founder, 9-dic; Codex r8): las columnas del Venue que imprime el encabezado del ticket. Entran por su
 * CONTENIDO, no por `Venue.updatedAt`: otro cambio del venue no debe hacer que todas sus terminales bajen el ticket.
 */
export const COLUMNAS_DEL_VENUE_EN_EL_TICKET = Object.keys(RECEIPT_VENUE_SELECT).filter(c => c !== 'fiscalEmisors')
const COLUMNAS_DEL_VENUE = columnas('v', COLUMNAS_DEL_VENUE_EN_EL_TICKET)

/** La firma del ticket de los aparatos en UNA sentencia indexada (`Venue` PK y los `venueId` de las demás). */
export function receiptSignatureSql(venueId: string): Prisma.Sql {
  return Prisma.sql`
    SELECT md5(json_build_array(${COLUMNAS_DEL_VENUE}, ${FIRMA_DEL_DISENO}, ${FIRMA_DE_LOS_EMISORES}, ${FIRMA_DE_LAS_ASOCIACIONES})::text) AS firma
    FROM "Venue" v
    WHERE v.id = ${venueId}
  `
}

/** El diseño de fábrica vive en el código: si una versión del SERVIDOR lo cambia, la huella cambia con ella. */
const DEL_CODIGO = createHash('sha256')
  .update(JSON.stringify(effectiveLayout(null).blocks))
  .digest('hex')

/**
 * hz:41d22374:D2 · B: la huella del ticket que viaja en el latido de 30 s de la TPV y en su `GET tpv/venues/:id`. La terminal la
 * compara con la del ticket que guardó y, si cambió, lo vuelve a bajar: lo que el DUEÑO cambia en el panel se imprime en unos
 * 30 s. Es UNA consulta barata, sin armar el ticket (Codex r8 #1 y #3: ya no hace falta memoria compartida ni tope de 1 s).
 * Un cambio de código en cómo se arma el ticket (fuera del diseño de fábrica) llega al siguiente PIN o Inicio, no por aquí.
 *
 * @returns 16 hex, o `null` si el venue no existe.
 */
export async function huellaDelTicket(venueId: string): Promise<string | null> {
  const [fila] = await prisma.$queryRaw<{ firma: string }[]>(receiptSignatureSql(venueId))
  return fila ? createHash('sha256').update(`${fila.firma}|${DEL_CODIGO}`).digest('hex').slice(0, 16) : null
}

interface FilaDeFirmas {
  venue_at: Date
  settings_at: Date | null
  receipt_layout: string | null
  emisores: string
  asociaciones: string
}

/**
 * ⚠️ `Venue.updatedAt` y `VenueSettings.updatedAt` son `@updatedAt` de Prisma: un `UPDATE` escrito a mano no los mueve
 * (declarado en el spec §5.7.4). Para UNA sola fila basta `updatedAt` porque se compara por igualdad, no por orden.
 *
 * @returns `null` si el venue no existe.
 */
export async function readVenueSignatures(venueId: string): Promise<VenueSignatures | null> {
  const [fila] = await prisma.$queryRaw<FilaDeFirmas[]>(venueSignaturesSql(venueId))
  if (!fila) return null
  return {
    venueAt: fila.venue_at.toISOString(),
    settingsAt: fila.settings_at ? fila.settings_at.toISOString() : null,
    receiptLayout: fila.receipt_layout,
    emisores: fila.emisores,
    asociaciones: fila.asociaciones,
  }
}
