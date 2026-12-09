/**
 * 🔴 Los ESCRITORES de los lotes de insumo y de su importe (hz:77bc0e80:D41, «lotes con importe», F1).
 *
 * El importe de un lote (`StockBatch.remainingValue`) sólo cuadra al centavo si TODA salida y entrada pasa por las reglas de
 * `src/services/inventory/importeDelLote.ts` y respeta el interruptor (apagado = exactamente lo de hoy). Un escritor nuevo que se
 * las salte deja un lote con cantidad e importe que ya no se corresponden, en silencio. Por eso esta prueba falla si aparece, fuera
 * de la lista de abajo:
 *  - un `stockBatch.create|createMany|update|updateMany|upsert|delete|deleteMany(…)` (también sus variantes `…AndReturn`);
 *  - una escritura de `remainingValue`, `valueDispatched`, `cogsCredit`, `cogsCreditQuantity` o `cogsCreditAfterReversal`;
 *  - SQL crudo que escriba `"StockBatch"` (`INSERT INTO`, `UPDATE`, `DELETE FROM`).
 * Si agregas un escritor, conéctalo a las reglas y agrégalo aquí con su porqué.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const RAIZ = join(__dirname, '../../..')

function archivos(dir: string, recursivo = true): string[] {
  return readdirSync(join(RAIZ, dir), { withFileTypes: true }).flatMap(e => {
    const ruta = join(dir, e.name)
    if (e.isDirectory()) return recursivo && e.name !== 'node_modules' && e.name !== 'generated' ? archivos(ruta) : []
    return /\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name) ? [ruta] : []
  })
}
const FUENTES = [...archivos('src'), ...archivos('scripts'), ...archivos('prisma', false)].map(f => ({
  f,
  texto: readFileSync(join(RAIZ, f), 'utf8'),
}))
/** El texto sin comentarios (los comentarios pueden nombrar las columnas para explicarlas). */
const sinComentarios = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

/** Los escritores de hoy (con las semillas, E24) y la carga del encendido. */
const ESCRITORES = new Set([
  // las reglas puras: nombran las columnas en sus tipos y resultados
  'src/services/inventory/importeDelLote.ts',
  // la carga del encendido (T11): calcula el importe de todos los lotes
  'src/services/inventory/cargaDelEncendido.ts',
  // FIFO: altas de lote por compra o ajuste, salidas por venta, merma, caducidad, cuarentena y liberación
  'src/services/dashboard/fifoBatch.service.ts',
  // recepción y corrección de órdenes de compra
  'src/services/dashboard/purchaseOrder.service.ts',
  // traslados entre sucursales: despacho del origen y recepción en el destino
  'src/services/dashboard/interVenueTransfer.service.ts',
  // reversa de la salida de una venta cancelada (regresa a sus lotes)
  'src/services/inventory/reverseSalePosting.service.ts',
  // vales por área del POS (salidas de sus lotes)
  'src/services/mobile/areaTicketV7.mobile.service.ts',
  // borrado de la sucursal (sus lotes se van con ella)
  'src/services/dashboard/venue.dashboard.service.ts',
  // limpieza de las demos
  'src/services/onboarding/demoCleanup.service.ts',
  // semillas (E24)
  'src/services/demo/negociosDemo.service.ts',
  'src/services/onboarding/demoSeed.service.ts',
  'prisma/seed.ts',
  'scripts/seed-la-ribera-demo.ts',
  // reparaciones de datos a mano
  'scripts/recover-inventory-units.ts',
  'scripts/recover-cost-per-unit.ts',
])

const COLUMNAS = ['remainingValue', 'valueDispatched', 'cogsCredit', 'cogsCreditQuantity', 'cogsCreditAfterReversal']

/**
 * Lo que en `texto` escribe un lote o su importe. Leer está permitido: `select`/`omit` con `true`/`false` (el `omit` global de T2) y
 * `objeto.columna` sin asignarla. Cualquier otra mención de una columna nueva (una llave de `data`, su forma corta, SQL) cuenta como
 * escritura: así un escritor nuevo se detiene aquí aunque sea una lectura rara, y se decide a mano.
 */
function escriturasDeLotes(texto: string): string[] {
  const limpio = sinComentarios(texto)
  const prisma = [
    ...limpio.matchAll(
      /\bstockBatch\.(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)\(/g,
    ),
  ].map(m => m[0])
  const sql = [...limpio.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"StockBatch"/gi)].map(m => m[0])
  const columnas = COLUMNAS.flatMap(c =>
    [
      ...limpio
        .replace(new RegExp(`\\.${c}\\b(?!\\s*=[^=])`, 'g'), '')
        .replace(new RegExp(`\\b${c}\\s*:\\s*(true|false)\\b`, 'g'), '')
        .matchAll(new RegExp(`\\b${c}\\b`, 'g')),
    ].map(() => c),
  )
  return [...prisma, ...sql, ...new Set(columnas)]
}

describe('escritores de los lotes de insumo y de su importe', () => {
  it('nadie fuera de los escritores escribe un lote ni su importe', () => {
    const malas = FUENTES.filter(({ f }) => !ESCRITORES.has(f)).flatMap(({ f, texto }) => escriturasDeLotes(texto).map(e => `${f}: ${e}`))
    expect(malas).toEqual([])
  })

  it('la lista nombra escritores que existen (salvo la carga, que llega con T11)', () => {
    const existen = new Set(FUENTES.map(({ f }) => f))
    const faltan = [...ESCRITORES].filter(f => f !== 'src/services/inventory/cargaDelEncendido.ts' && !existen.has(f))
    expect(faltan).toEqual([])
  })

  it('control: ve un escritor de Prisma, de SQL y de cada columna nueva, e ignora comentarios y lecturas', () => {
    expect(escriturasDeLotes('await tx.stockBatch.update({ where, data })')).toEqual(['stockBatch.update('])
    expect(escriturasDeLotes('await tx.stockBatch.createManyAndReturn({ data })')).toEqual(['stockBatch.createManyAndReturn('])
    expect(escriturasDeLotes('tx.$executeRaw`UPDATE "StockBatch" SET x = 1`')).toEqual(['UPDATE "StockBatch"'])
    expect(escriturasDeLotes('tx.$executeRaw`delete from\n  "StockBatch" WHERE id = 1`')).toEqual(['delete from\n  "StockBatch"'])
    expect(escriturasDeLotes('data: { remainingQuantity, remainingValue }')).toEqual(['remainingValue'])
    expect(escriturasDeLotes('data: { valueDispatched: t }')).toEqual(['valueDispatched'])
    expect(escriturasDeLotes('data: { cogsCredit: a, cogsCreditQuantity: q, cogsCreditAfterReversal: true }')).toEqual([
      'cogsCredit',
      'cogsCreditQuantity',
    ])
    expect(escriturasDeLotes('SET "cogsCreditAfterReversal" = true')).toEqual(['cogsCreditAfterReversal'])
    expect(escriturasDeLotes('lote.remainingValue = nuevo')).toEqual(['remainingValue'])
    // lecturas y comentarios: no cuentan
    expect(escriturasDeLotes('// stockBatch.update( y remainingValue\n/* UPDATE "StockBatch" */')).toEqual([])
    expect(escriturasDeLotes('omit: { remainingValue: true }, select: { valueDispatched: false }')).toEqual([])
    expect(escriturasDeLotes('const v = lote.remainingValue ?? 0; if (a.cogsCredit === b) {}')).toEqual([])
    expect(escriturasDeLotes('SELECT * FROM "StockBatch" sb JOIN x ON true; tx.stockBatch.findMany({})')).toEqual([])
  })
})
