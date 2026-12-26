/**
 * 🔴 Los procesos con cliente de Prisma PROPIO no piden las columnas nuevas del importe (hz:77bc0e80:D41, «lotes con importe», F1).
 *
 * El omit global de `src/utils/prismaClient.ts` esconde las columnas nuevas de F1 en el servidor: apagado, ninguna consulta las pide
 * (I8), y un `--dry-run` sigue sirviendo en una base sin la migración. Un script, semilla o job que abre su `new PrismaClient(` no
 * tiene ese omit: su `findMany`/`create`/`update` (y el `include` de una relación) las trae en el SELECT o en el RETURNING (Codex r1
 * #1 en la semilla, r2 #2 en las dos reparaciones). Por eso esta prueba falla si un archivo con cliente propio nombra un modelo con
 * columna nueva (su delegado, `prisma.stockBatch.…`, o una relación que lo carga, `batches: true`) y su texto no trae el omit de ese
 * modelo con las MISMAS llaves que el global, salvo que esté en la lista de abajo con su razón. La lista sólo puede encoger.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const RAIZ = join(__dirname, '../../..')

function archivos(dir: string): string[] {
  return readdirSync(join(RAIZ, dir), { withFileTypes: true }).flatMap(e => {
    const ruta = join(dir, e.name)
    if (e.isDirectory()) return e.name !== 'node_modules' && e.name !== 'generated' ? archivos(ruta) : []
    return /\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name) ? [ruta] : []
  })
}
const sinComentarios = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** El omit global, la fuente de las llaves (no se importa: crearía el cliente). */
const GLOBAL = 'src/utils/prismaClient.ts'
const omitGlobal = /const serverOnlyOmit = (\{[\s\S]*?\n\}) as const/.exec(readFileSync(join(RAIZ, GLOBAL), 'utf8'))?.[1] ?? ''

/** Los modelos con columnas nuevas de F1 y las relaciones que los cargan en un `include`/`select`. */
const MODELOS: Record<string, string[]> = {
  stockBatch: ['stockBatches', 'batches', 'batch', 'sourceBatch', 'destinationBatch', 'transferAllocations'],
  rawMaterialMovement: ['rawMaterialMovements', 'rawMovements', 'movements'],
  purchaseOrderItem: ['purchaseOrderItems'],
  interVenueTransferAllocation: ['transferAllocationsOut', 'transferAllocationsIn'],
}
const llavesEn = (bloque: string) => [...bloque.matchAll(/(\w+)\s*:\s*true\b/g)].map(m => m[1]).sort()
const llavesGlobales = (modelo: string) => llavesEn(new RegExp(`\\b${modelo}:\\s*\\{([^}]*)\\}`).exec(omitGlobal)?.[1] ?? '')

/**
 * Los que nombran un modelo con columna nueva sin construir su cliente con el omit. Sólo puede encoger: el tope de abajo lo vigila.
 */
const SIN_OMIT_EN_EL_CLIENTE: Record<string, string> = {
  // su único alta de lote pasa por `sembrarLote`, que apagado lleva el omit en cada `create` (Codex r1 #1); lo demás es `deleteMany`
  // y `createMany`, que no devuelven filas (sin RETURNING). Un omit en su cliente cambiaría el tipo de la transacción que le pasa.
  'prisma/seed.ts': 'sembrarLote lleva el omit por llamada; deleteMany/createMany no devuelven filas',
}

/** Los modelos con columna nueva que nombra `texto`: por su delegado (`.stockBatch.`) o por una relación cargada (`batches: true|{`). */
function modelosQueNombra(texto: string): string[] {
  return Object.entries(MODELOS)
    .filter(
      ([modelo, relaciones]) =>
        new RegExp(`\\.${modelo}\\.`).test(texto) || new RegExp(`\\b(${relaciones.join('|')})\\s*:\\s*(true\\b|\\{)`).test(texto),
    )
    .map(([modelo]) => modelo)
}

/** Los modelos de `modelos` cuyo omit no está en `texto` con al menos las llaves del global. */
function sinSuOmit(texto: string, modelos: string[]): string[] {
  return modelos.filter(modelo => {
    const globales = llavesGlobales(modelo)
    return ![...texto.matchAll(new RegExp(`\\b${modelo}\\s*:\\s*\\{([^}]*)\\}`, 'g'))].some(m =>
      globales.every(l => llavesEn(m[1]).includes(l)),
    )
  })
}

const CON_CLIENTE_PROPIO = [...archivos('src'), ...archivos('scripts'), ...archivos('prisma')]
  .filter(f => f !== GLOBAL)
  .map(f => ({ f, texto: sinComentarios(readFileSync(join(RAIZ, f), 'utf8')) }))
  .filter(({ texto }) => /new PrismaClient\(/.test(texto))

describe('procesos con cliente de Prisma propio y las columnas nuevas del importe', () => {
  it('el omit global sigue escondiendo las columnas de F1 de los cuatro modelos', () => {
    expect(Object.fromEntries(Object.keys(MODELOS).map(m => [m, llavesGlobales(m)]))).toEqual({
      stockBatch: ['priceMissing', 'remainingValue'],
      rawMaterialMovement: ['cogsCredit', 'cogsCreditAfterReversal', 'cogsCreditQuantity'],
      purchaseOrderItem: ['valuedAtLineRate'],
      interVenueTransferAllocation: ['valueDispatched'],
    })
  })

  it('todo cliente propio que nombra uno de esos modelos lo construye con su omit (o está en la lista)', () => {
    const malos = CON_CLIENTE_PROPIO.filter(({ f }) => !(f in SIN_OMIT_EN_EL_CLIENTE)).flatMap(({ f, texto }) =>
      sinSuOmit(texto, modelosQueNombra(texto)).map(m => `${f}: ${m}`),
    )
    expect(malos).toEqual([])
  })

  it('la lista sólo encoge y nombra archivos que todavía la necesitan', () => {
    expect(Object.keys(SIN_OMIT_EN_EL_CLIENTE).length).toBeLessThanOrEqual(1)
    const sobran = Object.keys(SIN_OMIT_EN_EL_CLIENTE).filter(f => {
      const a = CON_CLIENTE_PROPIO.find(x => x.f === f)
      return !a || sinSuOmit(a.texto, modelosQueNombra(a.texto)).length === 0
    })
    expect(sobran).toEqual([])
  })

  it('control: ve el delegado y la relación, ignora una anotación de tipo y acepta el omit con las llaves del global', () => {
    expect(modelosQueNombra('await prisma.stockBatch.findMany({ where })')).toEqual(['stockBatch'])
    expect(modelosQueNombra('prisma.rawMaterial.findMany({ include: { batches: { where } } })')).toEqual(['stockBatch'])
    expect(modelosQueNombra('async function f(batch: T[]) {}')).toEqual([])
    const sinOmit = 'const prisma = new PrismaClient()\nprisma.stockBatch.findMany()'
    expect(sinSuOmit(sinOmit, modelosQueNombra(sinOmit))).toEqual(['stockBatch'])
    const conOmit = 'new PrismaClient({ omit: { stockBatch: { priceMissing: true, remainingValue: true } } }).stockBatch.findMany()'
    expect(sinSuOmit(conOmit, modelosQueNombra(conOmit))).toEqual([])
    const otraLlave = 'new PrismaClient({ omit: { stockBatch: { costPerUnit: true } } }).stockBatch.findMany()'
    expect(sinSuOmit(otraLlave, modelosQueNombra(otraLlave))).toEqual(['stockBatch'])
  })
})
