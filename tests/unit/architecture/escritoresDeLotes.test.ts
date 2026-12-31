/**
 * 🔴 Los ESCRITORES de los lotes de insumo y de su importe (hz:77bc0e80:D41, «lotes con importe», F1).
 *
 * El importe de un lote (`StockBatch.remainingValue`) sólo cuadra al centavo si TODA salida y entrada pasa por las reglas de
 * `src/services/inventory/importeDelLote.ts` y respeta el interruptor (apagado = exactamente lo de hoy). Un escritor nuevo que se
 * las salte deja un lote con cantidad e importe que ya no se corresponden, en silencio. Por eso esta prueba falla si aparece, fuera
 * de la lista de abajo:
 *  - un `stockBatch.create|createMany|update|updateMany|upsert|delete|deleteMany(…)` (también sus variantes `…AndReturn`), o la
 *    misma escritura ANIDADA en otro modelo por una de sus relaciones con el lote (`batches: { create: … }`);
 *  - una escritura de `remainingValue`, `priceMissing`, `valueDispatched`, `cogsCredit`, `cogsCreditQuantity`, `cogsCreditAfterReversal` o
 *    `valuedAtLineRate`;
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
  'src/services/inventory/deudaConValor.ts',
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
  // el regreso de un reembolso (E15/E16): guarda el crédito de la venta nueva en su movimiento, y su lector (L1) lo suma en SQL
  'src/services/inventory/regresoConImporte.ts',
  // vales por área del POS (salidas de sus lotes)
  'src/services/mobile/areaTicketV7.mobile.service.ts',
  // borrado de la sucursal (sus lotes se van con ella)
  'src/services/dashboard/venue.dashboard.service.ts',
  // limpieza de las demos
  'src/services/onboarding/demoCleanup.service.ts',
  // semillas y demos (E24, T9b): TODAS escriben sus lotes por esta función, que decide con la marca de la base (apagado = lo de hoy).
  // Las semillas ya no crean lotes por su cuenta: `negociosDemo` y `demoSeed` salieron de la lista; las otras dos se quedan sólo por
  // su borrado (`stockBatch.deleteMany` al limpiar o reiniciar la siembra), que no escribe importe.
  'src/services/inventory/loteDeSemilla.ts',
  'prisma/seed.ts',
  'scripts/seed-la-ribera-demo.ts',
  // reparaciones de datos a mano
  'scripts/recover-inventory-units.ts',
  'scripts/recover-cost-per-unit.ts',
])

const COLUMNAS = [
  'remainingValue',
  'priceMissing',
  'valueDispatched',
  'cogsCredit',
  'cogsCreditQuantity',
  'cogsCreditAfterReversal',
  'valuedAtLineRate',
]

/** Las llaves bajo las que `columna: true|false` es leer: un `select`/`omit` y la forma del `omit` global por modelo (T2). */
const LLAVES_DE_LECTURA = new Set([
  'select',
  'omit',
  'stockBatch',
  'interVenueTransferAllocation',
  'rawMaterialMovement',
  'purchaseOrderItem',
])

/** La llave cuyo objeto abre la `{` que encierra la posición `i` (`select` en `select: { … }`), o null. */
function llaveQueEncierra(t: string, i: number): string | null {
  let nivel = 0
  for (let j = i - 1; j >= 0; j--) {
    if (t[j] === '}') nivel++
    else if (t[j] === '{') {
      if (nivel === 0) return /(\w+)\s*:\s*$/.exec(t.slice(Math.max(0, j - 80), j))?.[1] ?? null
      nivel--
    }
  }
  return null
}

/** La mención de la columna `c` en `t[i]` es una lectura: `objeto.c` sin asignarla, o `c: true|false` dentro de un select u omit. */
function esLectura(t: string, i: number, c: string): boolean {
  const despues = t.slice(i + c.length, i + c.length + 40)
  // `+=`, `-=`, `??=`… también asignan; `==`/`===` no
  if (t[i - 1] === '.') return !/^\s*(\?\?|\|\||&&|[+\-*/%])?=(?!=)/.test(despues)
  if (/^\s*:\s*(true|false)\b/.test(despues)) return LLAVES_DE_LECTURA.has(llaveQueEncierra(t, i) ?? '')
  return false
}

/**
 * Lo que en `texto` escribe un lote o su importe. Leer está permitido: `columna: true|false` dentro de un `select`/`omit` (y el `omit`
 * global de T2) y `objeto.columna` sin asignarla. Cualquier otra mención de una columna nueva (una llave de `data`, aunque valga
 * `true`, su forma corta, SQL) cuenta como escritura: así un escritor nuevo se detiene aquí aunque sea una lectura rara, y se decide a
 * mano.
 */
function escriturasDeLotes(texto: string): string[] {
  const limpio = sinComentarios(texto)
  const prisma = [
    ...limpio.matchAll(
      /\bstockBatch\.(create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany)\(/g,
    ),
  ].map(m => m[0])
  // Las relaciones con `StockBatch` (RawMaterial.stockBatches, batches de dos modelos, batch, sourceBatch y destinationBatch): una
  // escritura anidada crea o cambia lotes sin pasar por `stockBatch.<op>(`. `connect`, `select` e `include` no escriben el lote.
  const anidadas = [
    ...limpio.matchAll(
      /\b(stockBatches|batches|batch|sourceBatch|destinationBatch)\s*:\s*\{\s*(create|createMany|connectOrCreate|update|updateMany|upsert|delete|deleteMany)\s*:/g,
    ),
  ].map(m => `${m[1]}: { ${m[2]}`)
  const sql = [...limpio.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"StockBatch"/gi)].map(m => m[0])
  const columnas = COLUMNAS.filter(c => [...limpio.matchAll(new RegExp(`\\b${c}\\b`, 'g'))].some(m => !esLectura(limpio, m.index!, c)))
  return [...prisma, ...anidadas, ...sql, ...columnas]
}

/** «Ver costos y márgenes» (hz:e255fb63:D1): nombran la columna para taparla o negarla a quien no ve costos; no la escriben. */
const SOLO_LA_NOMBRAN = new Set([
  'src/lib/costosOcultos.ts: remainingValue',
  'src/lib/costosOcultos.ts: cogsCredit',
  'src/services/dashboard/text-to-sql-assistant.service.ts: remainingValue',
])

describe('escritores de los lotes de insumo y de su importe', () => {
  it('nadie fuera de los escritores escribe un lote ni su importe', () => {
    const malas = FUENTES.filter(({ f }) => !ESCRITORES.has(f)).flatMap(({ f, texto }) => escriturasDeLotes(texto).map(e => `${f}: ${e}`))
    expect(malas.filter(m => !SOLO_LA_NOMBRAN.has(m))).toEqual([])
    expect([...SOLO_LA_NOMBRAN].filter(m => !malas.includes(m))).toEqual([])
  })

  it('la lista nombra escritores que existen', () => {
    const existen = new Set(FUENTES.map(({ f }) => f))
    const faltan = [...ESCRITORES].filter(f => !existen.has(f))
    expect(faltan).toEqual([])
  })

  // F1b: la memoria del proceso puede no saber que los lotes ya guardan su importe (otra instancia, un script, la operación que empezó un
  // instante antes). Quien calcula lee la base en su propia transacción, con `modoDeLotesEnTx`.
  it('🔴 nadie calcula con el modo que hay en memoria', () => {
    const lectores = FUENTES.filter(({ texto }) => /\binterruptorDeLotes\b/.test(sinComentarios(texto))).map(({ f }) => f)
    expect(lectores.sort()).toEqual(['src/app.ts', 'src/services/inventory/importeDelLote.ts', 'src/services/inventory/modoDeLotes.ts'])
  })

  // Lo vendido sin existencia se registra a un costo provisional y la entrada que lo repone lo corrige. Una entrada nueva que baje la
  // deuda sin corregirla deja dinero fuera del costo de ventas y del inventario, en silencio.
  it('🔴 toda entrada que paga lo vendido sin existencia corrige su costo (`corregirAlPagarDeudaEnTx`)', () => {
    const llamadas = (funcion: string) =>
      Object.fromEntries(
        FUENTES.map(({ f, texto }) => [
          f.replace('src/services/', ''),
          [...sinComentarios(texto).matchAll(new RegExp(`(?<!function )\\b${funcion}\\(`, 'g'))].length,
        ]).filter(([, n]) => n),
      )
    const corrigen = {
      'dashboard/fifoBatch.service.ts': 2, // `crearLoteEnTx` (ajuste, conteo, producción, compra…) y liberar un lote retenido
      'dashboard/purchaseOrder.service.ts': 1, // corregir lo recibido de una orden
      'dashboard/interVenueTransfer.service.ts': 1, // recibir un traslado
      'inventory/reverseSalePosting.service.ts': 1, // cancelar una venta
    }
    expect(llamadas('corregirAlPagarDeudaEnTx')).toEqual(corrigen)
    // Una más en `fifoBatch`: `costoPromedioAlEntrar`, que sólo pregunta cuánto quedaría en el lote y no paga nada.
    expect(llamadas('pagarDeudaAlEntrar')).toEqual({ ...corrigen, 'dashboard/fifoBatch.service.ts': 3 })
  })

  it('sólo `deudaConValor.ts` escribe lo que se debe', () => {
    const nombran = FUENTES.filter(({ texto }) => /\bnegativeStock(Quantity|Value)\b/.test(sinComentarios(texto))).map(({ f }) => f)
    expect(nombran.sort()).toEqual(['src/services/inventory/deudaConValor.ts', 'src/utils/prismaClient.ts'])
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
      'cogsCreditAfterReversal',
    ])
    expect(escriturasDeLotes('data: { cogsCreditAfterReversal: true }')).toEqual(['cogsCreditAfterReversal'])
    expect(escriturasDeLotes('tx.purchaseOrderItem.update({ data: { valuedAtLineRate: true } })')).toEqual(['valuedAtLineRate'])
    expect(escriturasDeLotes('lote.remainingValue += x')).toEqual(['remainingValue'])
    expect(escriturasDeLotes('lote.remainingValue -= x')).toEqual(['remainingValue'])
    expect(escriturasDeLotes('lote.remainingValue ??= x')).toEqual(['remainingValue'])
    // escrituras anidadas por las relaciones con el lote (también partidas en dos líneas)
    expect(escriturasDeLotes('tx.rawMaterial.update({ data: { batches: { create: { quantity } } } })')).toEqual(['batches: { create'])
    expect(escriturasDeLotes('data: { stockBatches: {\n  updateMany: { where, data } } }')).toEqual(['stockBatches: { updateMany'])
    expect(
      escriturasDeLotes('data: { batch: { upsert: x }, sourceBatch: { delete: true }, destinationBatch: { connectOrCreate: y } }'),
    ).toEqual(['batch: { upsert', 'sourceBatch: { delete', 'destinationBatch: { connectOrCreate'])
    expect(escriturasDeLotes('SET "cogsCreditAfterReversal" = true')).toEqual(['cogsCreditAfterReversal'])
    expect(escriturasDeLotes('lote.remainingValue = nuevo')).toEqual(['remainingValue'])
    // lecturas y comentarios: no cuentan
    expect(escriturasDeLotes('// stockBatch.update( y remainingValue\n/* UPDATE "StockBatch" */')).toEqual([])
    expect(escriturasDeLotes('omit: { remainingValue: true }, select: { valueDispatched: false }')).toEqual([])
    expect(escriturasDeLotes('const v = lote.remainingValue ?? 0; if (a.cogsCredit === b) {}')).toEqual([])
    expect(escriturasDeLotes('SELECT * FROM "StockBatch" sb JOIN x ON true; tx.stockBatch.findMany({})')).toEqual([])
    expect(escriturasDeLotes('if (lote.remainingValue == null || a.valuedAtLineRate === true) {}')).toEqual([])
    expect(
      escriturasDeLotes('const omitir = { stockBatch: { remainingValue: true }, purchaseOrderItem: { valuedAtLineRate: true } }'),
    ).toEqual([])
    expect(escriturasDeLotes('select: { id: true, valuedAtLineRate: true, item: { select: { cogsCredit: true } } }')).toEqual([])
    expect(escriturasDeLotes('data: { batch: { connect: { id } } }, include: { batch: { select: { batchNumber: true } } }')).toEqual([])
    expect(escriturasDeLotes("where: { batch: { operation: 'X' } }, orderBy: [{ batch: { updatedAt: 'desc' } }]")).toEqual([])
  })
})
