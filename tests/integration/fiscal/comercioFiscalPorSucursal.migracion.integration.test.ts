/**
 * hz:9d7aece9:D2: la migración `comercio_fiscal_por_sucursal` sobre filas de ANTES, en un esquema propio que se deshace al terminar. Lo que
 * importa: ninguna venta cambia al publicar (el interruptor del negocio queda como hoy le resulta a lo cobrado sin terminal).
 */
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'

const MIGRACIONES = join(__dirname, '../../../prisma/migrations')
const SQL = readFileSync(
  join(MIGRACIONES, readdirSync(MIGRACIONES).find(n => n.endsWith('_comercio_fiscal_por_sucursal'))!, 'migration.sql'),
  'utf8',
)
const sentencias = SQL.split('\n')
  .filter(l => !l.startsWith('--'))
  .join('\n')
  .split(';')
  .map(s => s.trim())
  .filter(Boolean)

type Fila = [comercio: string, factura: boolean, qr: boolean]
/** Los RFC de antes: su interruptor y sus comercios. `queda` = lo que hoy ofrece lo cobrado sin terminal. */
const RFCS: Array<{ id: string; sucursal?: string; interruptor: boolean; comercios: Fila[]; queda: boolean }> = [
  { id: 'todos-con-qr', interruptor: false, comercios: [['a', true, true], ['b', true, true]], queda: true }, // prettier-ignore
  { id: 'uno-sin-qr', interruptor: false, comercios: [['c', true, true], ['d', true, false]], queda: false }, // prettier-ignore
  { id: 'el-apagado-no-cuenta', interruptor: false, comercios: [['e', true, true], ['f', false, false]], queda: true }, // prettier-ignore
  { id: 'ninguno-factura', interruptor: false, comercios: [['g', false, true]], queda: false },
  { id: 'prendido-de-mas', interruptor: true, comercios: [['h', true, false]], queda: false },
  { id: 'sin-comercios-prendido', interruptor: true, comercios: [], queda: true },
  { id: 'sin-comercios-apagado', interruptor: false, comercios: [], queda: false },
  { id: 'uno-de-dos-rfc', sucursal: 'dos-rfc', interruptor: false, comercios: [['i', true, true]], queda: false },
  { id: 'otro-de-dos-rfc', sucursal: 'dos-rfc', interruptor: false, comercios: [['j', true, true]], queda: false },
]

describe('migración: la configuración fiscal del comercio es de una sucursal', () => {
  afterAll(() => prisma.$disconnect())

  it('🔴 conserva lo que hoy resulta en cada negocio, y cada fila queda en la sucursal de su RFC', async () => {
    const esquema = `mig_${randomUUID().replace(/-/g, '')}`
    const DESHACER = new Error('deshacer')
    const vistos: { interruptores?: unknown; sucursales?: unknown; ajena?: string; repetida?: string; compartida?: string } = {}
    const falla = async (tx: any, sql: string) => {
      await tx.$executeRawUnsafe('SAVEPOINT s')
      try {
        await tx.$executeRawUnsafe(sql)
        return 'entró'
      } catch (e) {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT s')
        return String(e).includes('23503') ? 'llave foránea' : String(e).includes('23505') ? 'repetida' : String(e)
      }
    }
    await prisma
      .$transaction(async tx => {
        await tx.$executeRawUnsafe(`CREATE SCHEMA "${esquema}"`)
        await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${esquema}"`)
        await tx.$executeRawUnsafe(
          `CREATE TABLE "FiscalEmisor" ("id" TEXT PRIMARY KEY, "venueId" TEXT NOT NULL, "autofacturaSinComercio" BOOLEAN NOT NULL DEFAULT false)`,
        )
        await tx.$executeRawUnsafe(`CREATE TABLE "MerchantFiscalConfig" ("id" TEXT PRIMARY KEY, "merchantAccountId" TEXT, "ecommerceMerchantId" TEXT,
          "fiscalEmisorId" TEXT NOT NULL, "facturacionEnabled" BOOLEAN NOT NULL, "autofacturaEnabled" BOOLEAN NOT NULL,
          CONSTRAINT "MerchantFiscalConfig_fiscalEmisorId_fkey" FOREIGN KEY ("fiscalEmisorId") REFERENCES "FiscalEmisor"("id") ON DELETE RESTRICT)`)
        await tx.$executeRawUnsafe(
          `CREATE UNIQUE INDEX "MerchantFiscalConfig_merchantAccountId_key" ON "MerchantFiscalConfig"("merchantAccountId")`,
        )
        await tx.$executeRawUnsafe(
          `CREATE UNIQUE INDEX "MerchantFiscalConfig_ecommerceMerchantId_key" ON "MerchantFiscalConfig"("ecommerceMerchantId")`,
        )
        for (const r of RFCS) {
          await tx.$executeRawUnsafe(`INSERT INTO "FiscalEmisor" VALUES ($1, $2, $3)`, r.id, `v-${r.sucursal ?? r.id}`, r.interruptor)
          for (const [c, factura, qr] of r.comercios)
            await tx.$executeRawUnsafe(`INSERT INTO "MerchantFiscalConfig" VALUES ($1, $1, NULL, $2, $3, $4)`, c, r.id, factura, qr)
        }

        for (const s of sentencias) await tx.$executeRawUnsafe(s)

        vistos.interruptores = await tx.$queryRawUnsafe(
          `SELECT "id", "autofacturaSinComercio" AS "queda" FROM "FiscalEmisor" ORDER BY "id"`,
        )
        vistos.sucursales = await tx.$queryRawUnsafe(
          `SELECT count(*)::int AS n FROM "MerchantFiscalConfig" c JOIN "FiscalEmisor" e ON e."id" = c."fiscalEmisorId" AND e."venueId" = c."venueId"`,
        )
        const nueva = (id: string, comercio: string, rfc: string, venue: string) =>
          `INSERT INTO "MerchantFiscalConfig" ("id","merchantAccountId","fiscalEmisorId","facturacionEnabled","autofacturaEnabled","venueId") VALUES ('${id}','${comercio}','${rfc}',true,true,'${venue}')`
        vistos.ajena = await falla(tx, nueva('x1', 'z', 'uno-sin-qr', 'v-todos-con-qr'))
        vistos.repetida = await falla(tx, nueva('x2', 'a', 'todos-con-qr', 'v-todos-con-qr'))
        vistos.compartida = await falla(tx, nueva('x3', 'a', 'uno-sin-qr', 'v-uno-sin-qr'))
        throw DESHACER
      })
      .catch(e => {
        if (e !== DESHACER) throw e
      })

    expect(vistos.interruptores).toEqual(RFCS.map(({ id, queda }) => ({ id, queda })).sort((a, b) => (a.id < b.id ? -1 : 1)))
    expect(vistos.sucursales).toEqual([{ n: RFCS.flatMap(r => r.comercios).length }])
    expect(vistos).toMatchObject({ ajena: 'llave foránea', repetida: 'repetida', compartida: 'entró' })
  })
})
