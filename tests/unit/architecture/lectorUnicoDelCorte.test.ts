/**
 * 🔴 El LECTOR ÚNICO del corte de caja (hz:de3ca3e4:D1, plan v11 C).
 *
 * Un `CashDrawerEvent` con `posteriorAlCierre = true` nunca entra al esperado de su sesión ni a la lista de movimientos que leen las
 * apps. Todo lector de `CashDrawerEvent` en `src/` (find*, aggregate, groupBy, count, `include/select: { events }` por relación y SQL
 * crudo sobre "CashDrawerEvent") lleva el filtro del corte (`DEL_CORTE` / `eventosDelCorte`, de `src/services/shared/eventosDelCorte.ts`)
 * o está en la LISTA BLANCA: una marca `ve-posteriores: <razón>` en la línea anterior (búsquedas por llave, acuse de /sync, «Sin caja»,
 * conciliador). La lista blanca es un inventario por archivo: sube sólo a propósito, con su razón.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const RAIZ = join(__dirname, '../../..')
const AYUDANTE = 'src/services/shared/eventosDelCorte.ts'

function archivos(dir: string): string[] {
  return readdirSync(join(RAIZ, dir), { withFileTypes: true }).flatMap(e => {
    const ruta = join(dir, e.name)
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'generated' ? [] : archivos(ruta)
    return /\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name) ? [ruta] : []
  })
}

/** Los lectores: llamadas de lectura del modelo, la relación `events` con forma de lectura y el SQL crudo sobre la tabla. */
const LECTORES = [
  /\bcashDrawerEvent\s*\.\s*(findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|aggregate|groupBy|count)\s*\(/g,
  /\bevents\s*:\s*(true\b|\{\s*(select|orderBy|where|take|skip|cursor|include|distinct)\b)/g,
  /"CashDrawerEvent"/g,
]
const CON_FILTRO = /DEL_CORTE|eventosDelCorte\s*\(/
const MARCA = 've-posteriores:'

/** Los lectores sin filtro ni marca de un texto (con la ruta, para el mensaje). */
function lectoresSinFiltro(archivo: string, texto: string): string[] {
  const lineas = texto.split('\n')
  const inicioDeLinea: number[] = []
  let acc = 0
  for (const l of lineas) {
    inicioDeLinea.push(acc)
    acc += l.length + 1
  }
  const lineaDe = (i: number) => {
    let n = 0
    while (n + 1 < inicioDeLinea.length && inicioDeLinea[n + 1] <= i) n++
    return n
  }
  const malos: string[] = []
  for (const patron of LECTORES) {
    for (const m of texto.matchAll(patron)) {
      const n = lineaDe(m.index!)
      const linea = lineas[n].trim()
      if (/^(\/\/|\*|\/\*)/.test(linea)) continue // un comentario que lo nombra
      if (CON_FILTRO.test(texto.slice(m.index!, m.index! + 300))) continue
      if (lineas.slice(Math.max(0, n - 3), n + 1).some(l => l.includes(MARCA))) continue
      malos.push(`${archivo}:${n + 1}  ${linea.slice(0, 120)}`)
    }
  }
  return malos
}

/** Inventario de la lista blanca (marcas `ve-posteriores:` por archivo). Sólo cambia a propósito. */
const LISTA_BLANCA: Record<string, number> = {
  // conciliador: anti-joins por llave (la caja ya no la decide él: v12 §3)
  'src/jobs/cash-drawer-reconciler.job.ts': 3,
  // búsqueda por llave de la apertura
  'src/services/shared/paymentShiftClaim.ts': 1,
  'src/services/shared/turnoDeCaja.ts': 2,
  // búsquedas por llave y anti-joins del cobro; v12 §3: el otro componente ya anotado y la sesión que adoptó la venta del reembolso
  'src/services/shared/cashDrawerPosting.ts': 7,
  // «Efectivo sin corte» (y el «Sin caja» del Cierre del día, que usa el mismo filtro): el anti-join sí ve lo posterior
  'src/services/shared/efectivoSinCorte.ts': 1,
  // Avisos de caja (v12 §8, B4): el barrido y su relectura bajo candado leen SÓLO los posteriores pendientes; y si ya avisaron
  'src/services/shared/avisosDeCaja.ts': 2,
  // «Métodos de pago» al firmar (v12 §6, B8): lee el evento para saber qué pagos son de la gaveta, sólo los del corte
  'src/services/shared/desgloseAlFirmar.ts': 1,
  // «Ventas por categoría» de un corte firmado (hz:310453f8:D3): los mismos pagos de la gaveta que su foto, sólo los del corte
  'src/services/mobile/categoriasDelCorte.service.ts': 1,
  // Cierre del día (v12 §7): el corte y, aparte, lo que llegó después de cada sesión; y lo de hoy en cortes de otro día
  'src/services/mobile/end-of-day.mobile.service.ts': 2,
  // ecos por llave, duplicados y acuse de /sync («Métodos de pago» sin foto ya usa el filtro del corte: Codex v12 r1 #6; y v12.3 B3
  // lee sus posteriores para sacar su pago de la ventana)
  'src/services/mobile/cash-drawer.mobile.service.ts': 9,
  // búsqueda por llave: si la salida de una devolución recién hecha quedó anotada (hz:39ee10e9:D9)
  'src/mcp/tools/payments.ts': 1,
  // búsquedas por llave: el movimiento del anticipo de una cita, para repetir la respuesta o decir en qué caja quedó (hz:0e9fdf20:D24)
  'src/services/reservation/anticipoEnLaCaja.ts': 2,
  // búsqueda por llave: en qué apertura entró el abono de un encargo que se corrige
  'src/services/workOrders/dinero.ts': 1,
}

const FUENTES = archivos('src')
  .filter(f => f !== AYUDANTE)
  .map(f => ({ f, texto: readFileSync(join(RAIZ, f), 'utf8') }))

describe('lector único del corte de caja', () => {
  it('🔴 ningún lector de CashDrawerEvent sin el filtro del corte ni marca de la lista blanca', () => {
    expect(FUENTES.flatMap(({ f, texto }) => lectoresSinFiltro(f, texto))).toEqual([])
  })

  it('la lista blanca es la del inventario (una marca nueva se agrega aquí, con su razón)', () => {
    const marcas = Object.fromEntries(
      FUENTES.map(({ f, texto }) => [f, texto.split('\n').filter(l => l.includes(MARCA)).length] as const).filter(([, n]) => n > 0),
    )
    expect(marcas).toEqual(LISTA_BLANCA)
  })

  it('el detector muerde: un lector nuevo sin filtro falla, con filtro o con marca pasa', () => {
    const sinFiltro = `const e = await prisma.cashDrawerEvent.findMany({ where: { sessionId } })`
    const relacion = `prisma.cashDrawerSession.findFirst({ include: { events: { orderBy: { createdAt: 'asc' } } } })`
    const crudo = 'prisma.$queryRaw`SELECT sum(amount) FROM "CashDrawerEvent" WHERE "sessionId" = ${id}`'
    expect(lectoresSinFiltro('x.ts', sinFiltro)).toHaveLength(1)
    expect(lectoresSinFiltro('x.ts', relacion)).toHaveLength(1)
    expect(lectoresSinFiltro('x.ts', crudo)).toHaveLength(1)
    expect(lectoresSinFiltro('x.ts', `prisma.cashDrawerEvent.findMany({ where: { sessionId, ...DEL_CORTE } })`)).toEqual([])
    expect(lectoresSinFiltro('x.ts', `include: { events: eventosDelCorte({ orderBy: { createdAt: 'asc' } }) }`)).toEqual([])
    expect(lectoresSinFiltro('x.ts', `// ${MARCA} por llave\nprisma.cashDrawerEvent.findFirst({ where: { venueId, localId } })`)).toEqual(
      [],
    )
    // Una escritura anidada no es lectura.
    expect(lectoresSinFiltro('x.ts', `data: { events: { create: { type: 'OPEN' } } }`)).toEqual([])
  })
})
