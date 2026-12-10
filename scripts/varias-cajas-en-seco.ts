/**
 * Varias cajas por sucursal (hz:de3ca3e4:D1, Task 10, D-M18) — MEDICIÓN EN SECO, no reparación.
 *
 *   npx tsx scripts/varias-cajas-en-seco.ts                         # por sucursal: cuántos aparatos quedan en principal y en «Ninguna»
 *   npx tsx scripts/varias-cajas-en-seco.ts --sin-efectivo-30-dias  # POS de sucursales con caja sin un cobro en efectivo suyo en 30 días
 *
 * 🔴 SÓLO LECTURA POR CONSTRUCCIÓN: todo corre en una transacción `READ ONLY` (Postgres rechaza cualquier escritura) y sólo emite
 * `SELECT`. No hay `--apply`: pasar un POS a «Ninguna» es `setCajaDelAparato` (con su ActivityLog), y sólo con el sí del founder.
 * Se corre contra producción con permiso del founder; la PRIMERA línea dice a qué base se conectó, preguntada al SERVIDOR
 * (`inet_server_addr()`), no a la `DATABASE_URL` (un túnel en `localhost` puede ser producción).
 *
 *  - Sin bandera: la MISMA regla que `cajaPorDefectoDelNegocio` y que la migración `…_varias_cajas_arranque` (por sucursal: POS →
 *    principal si la sucursal usó caja en 30 días; TPV y lo demás → principal). Se corre ANTES de publicar: dice cómo quedaría.
 *  - `--sin-efectivo-30-dias`: a partir del 30-dic (la columna `Payment.createdByDeviceUid` nació el 30-nov sin relleno; antes de
 *    30 días de datos la lista sale inflada). Un POS sin `deviceUid` no se puede medir y sale marcado aparte.
 * El corte de 30 días va en UTC explícito: las columnas guardan UTC y la sesión local está en America/Mexico_City (Codex r1 #10).
 */
import 'dotenv/config'
import { Prisma } from '@prisma/client'
import prisma from '../src/utils/prismaClient'
import { sqlEsEfectivoDelCajon } from '../src/services/shared/tenderSemantics'

type Db = Prisma.TransactionClient

const DESDE = Prisma.sql`(NOW() AT TIME ZONE 'UTC') - INTERVAL '30 days'`
const TIPOS_POS = Prisma.sql`('POS_ANDROID', 'POS_IOS', 'POS_DESKTOP')`
const USO_CAJA = (venue: Prisma.Sql) => Prisma.sql`EXISTS (
  SELECT 1 FROM "CashDrawerSession" s
  WHERE s."venueId" = ${venue} AND (s."status" = 'OPEN' OR s."openedAt" >= ${DESDE} OR s."closedAt" >= ${DESDE}))`
/** La columna nació el 30-nov-2026: antes de esta fecha no hay 30 días de datos. */
export const SIN_EFECTIVO_CONFIABLE_DESDE = new Date('2026-12-30T06:00:00.000Z')

export interface FilaPorSucursal {
  venueId: string
  sucursal: string
  usaCaja: boolean
  principal: number
  ninguna: number
  otraCaja: number
}

/** Por sucursal con aparatos: cómo quedan con la regla de arranque (los que ya tienen caja elegida, como están). */
export async function porSucursal(db: Db): Promise<FilaPorSucursal[]> {
  const filas = await db.$queryRaw<Array<FilaPorSucursal & { principal: bigint; ninguna: bigint; otraCaja: bigint }>>(Prisma.sql`
    SELECT v."id" AS "venueId", v."name" AS "sucursal", ${USO_CAJA(Prisma.sql`v."id"`)} AS "usaCaja",
      COUNT(*) FILTER (WHERE t."cashRegisterId" IS NULL AND NOT t."sinCaja"
                         AND NOT (t."type" IN ${TIPOS_POS} AND NOT ${USO_CAJA(Prisma.sql`v."id"`)})) AS "principal",
      COUNT(*) FILTER (WHERE t."cashRegisterId" IS NULL AND (t."sinCaja"
                         OR (t."type" IN ${TIPOS_POS} AND NOT ${USO_CAJA(Prisma.sql`v."id"`)}))) AS "ninguna",
      COUNT(*) FILTER (WHERE t."cashRegisterId" IS NOT NULL) AS "otraCaja"
    FROM "Terminal" t JOIN "Venue" v ON v."id" = t."venueId"
    GROUP BY v."id", v."name"
    ORDER BY v."name", v."id"`)
  return filas.map(f => ({ ...f, principal: Number(f.principal), ninguna: Number(f.ninguna), otraCaja: Number(f.otraCaja) }))
}

export interface PosSinEfectivo {
  venueId: string
  sucursal: string
  terminalId: string
  aparato: string
  deviceUid: string | null
}

/** POS en la principal, de sucursales que usan caja, sin un cobro en efectivo con su `createdByDeviceUid` en 30 días. */
export async function posSinEfectivo30Dias(db: Db): Promise<PosSinEfectivo[]> {
  return db.$queryRaw<PosSinEfectivo[]>(Prisma.sql`
    SELECT v."id" AS "venueId", v."name" AS "sucursal", t."id" AS "terminalId", t."name" AS "aparato", t."deviceUid" AS "deviceUid"
    FROM "Terminal" t JOIN "Venue" v ON v."id" = t."venueId"
    WHERE t."type" IN ${TIPOS_POS} AND t."cashRegisterId" IS NULL AND NOT t."sinCaja"
      AND ${USO_CAJA(Prisma.sql`t."venueId"`)}
      AND NOT EXISTS (
        SELECT 1 FROM "Payment" p
        WHERE p."venueId" = t."venueId" AND p."createdByDeviceUid" = t."deviceUid"
          AND p."status" = 'COMPLETED' AND p."type" IS DISTINCT FROM 'REFUND'
          AND p."createdAt" >= ${DESDE} AND ${Prisma.raw(sqlEsEfectivoDelCajon('p'))})
    ORDER BY v."name", v."id", t."name", t."id"`)
}

/** Corre `fn` en una transacción de sólo lectura: Postgres rechaza cualquier escritura que se cuele. */
export function enSoloLectura<T>(fn: (db: Db) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async tx => {
      await tx.$executeRawUnsafe('SET TRANSACTION READ ONLY')
      return fn(tx)
    },
    { timeout: 120_000 },
  )
}

async function main() {
  const [proc] = await prisma.$queryRaw<Array<{ servidor: string; base: string }>>(Prisma.sql`
    SELECT host(COALESCE(inet_server_addr(), '127.0.0.1'::inet)) AS "servidor", current_database() AS "base"`)
  console.log(`Base: ${proc.base} en ${proc.servidor} (sólo lectura)\n`)

  if (process.argv.includes('--sin-efectivo-30-dias')) {
    if (new Date() < SIN_EFECTIVO_CONFIABLE_DESDE) {
      console.log('⚠️  Antes del 30-dic no hay 30 días de `createdByDeviceUid`: la lista sale inflada. Sólo de referencia.\n')
    }
    const filas = await enSoloLectura(posSinEfectivo30Dias)
    for (const f of filas)
      console.log(`${f.sucursal} · ${f.aparato} (${f.terminalId})${f.deviceUid ? '' : ' · SIN deviceUid: no se puede medir'}`)
    console.log(`\n${filas.length} POS sin cobro en efectivo suyo en 30 días (candidatos a «Ninguna», sólo con el sí del founder).`)
    return
  }

  const filas = await enSoloLectura(porSucursal)
  let principal = 0
  let ninguna = 0
  let otra = 0
  for (const f of filas) {
    principal += f.principal
    ninguna += f.ninguna
    otra += f.otraCaja
    console.log(
      `${f.sucursal} (${f.venueId}) · ${f.usaCaja ? 'usó caja' : 'sin caja en 30 días'} · principal ${f.principal} · Ninguna ${f.ninguna} · otra caja ${f.otraCaja}`,
    )
  }
  console.log(`\n${filas.length} sucursales · principal ${principal} · Ninguna ${ninguna} · otra caja ${otra}`)
}

if (require.main === module) {
  main()
    .catch(e => {
      console.error(e)
      process.exitCode = 1
    })
    .finally(() => prisma.$disconnect())
}
