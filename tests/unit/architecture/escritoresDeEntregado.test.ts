/**
 * Tienda híbrida T9b (decisión 18, R28): «Entregado» (`OnlineOrder.COMPLETED`) de un folio (`requiresAcceptance = false`) lo escribe
 * SÓLO una persona (`DELIVER` de `casTransitionInTx`), el fin del día del negocio (`cerrarFoliosDelDiaTerminado`) o (D661, Task 5) el
 * cierre «Devuelto» de un pedido con tarjeta de «Nadie» (`cerrarComoDevueltoEnTx`). Los cierres automáticos de «Mi equipo»
 * (`paidPickupSync`, la rama de `conciliarPedidoEnLinea`) filtran `requiresAcceptance: true` EN SU `where`.
 * hz:433063d4:D18: y hay un cuarto camino automático, el de un folio SÓLO de paquetes (nada que preparar): lo deja «Entregado» al
 * quedar pagado por sus tres entradas (aceptar, el barrido de folios cerrados, la reapertura dentro del cobro). Ese estado viaja en una
 * variable (`estadoDeFolioPagado(items)`), así que el detector de abajo (`lineasQueEscribenPorPaquete`) reconoce LA FUNCIÓN: quien la
 * llame para escribir el estado de un folio entra a `PAQUETE_PERMITIDAS` a propósito.
 * hz:be9ff982:D1: y otra persona, el dueño desde el panel (`DELIVER_LATE`, «Ya se entregó»), con uno pagado con tarjeta que venció sin llegada.
 * hz:a5bfc2b4:D1: y el quinto, «aceptar» un pedido de salida cuya venta se devolvió completa: queda «Devuelto», sin prepararse.
 *
 * Inventario cerrado: lee `src/` y falla si aparece otra escritura de `COMPLETED` sobre un pedido en línea, o si una de las
 * permitidas pierde su filtro. Una escritura nueva se agrega aquí A PROPÓSITO, con su razón.
 */
import * as fs from 'fs'
import * as path from 'path'

const SRC = path.resolve(__dirname, '../../../src')

function archivos(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivos(p) : p.endsWith('.ts') ? [p] : []
  })
}

/**
 * Detector: líneas (0-based) donde un texto pone `COMPLETED` en el `status` de un pedido en línea, en cualquier forma que lo escriba:
 * `data: { status: … }`, `status:` en su propia línea (prettier), otro orden de llaves, `update:` de un upsert, `status: { set: … }`,
 * una rama del ternario puesto directo en el objeto y `to:` (la tabla de transiciones). El enum `OnlineOrderStatus.COMPLETED` siempre es del pedido; el texto `'COMPLETED'` (que también
 * usan Order y Payment) sólo cuenta si una escritura de `onlineOrder` está a ±20 líneas. Se ignoran los `return { outcome: … }` de
 * `transitions.service.ts` (devuelven el estado, no lo escriben). SQL crudo: `UPDATE (public.)?"OnlineOrder"` con COMPLETED.
 */
const ESCRIBE_ENUM = /\b(?:status|to):\s*(?:\{\s*set:\s*)?(?:[^,\n{]*\?(?:[^,\n{]*:)?\s*)?OnlineOrderStatus\.COMPLETED\b/
const ESCRIBE_TEXTO = /\b(?:status|to):\s*(?:\{\s*set:\s*)?(?:'COMPLETED'|"COMPLETED")/
/**
 * Y el que se le pone a una variable, se llame como se llame, directo o por una rama de su ternario, también partido por prettier (el
 * renglón termina en `=`, `&&` o `||`, o el de abajo empieza con `?` o `:`). Compararlo o listarlo no es ponerlo.
 */
const ASIGNA_ENUM =
  /\b\w+(?::[^=;\n]+)?\s*=(?![=>])(?!\s*(?:new Set\(\s*)?\[)(?:.|(?<=[=&|])\n|\n\s*[?:])*?(?<![=!]=\s*)OnlineOrderStatus\.COMPLETED\b/g
const ESCRITURA_DE_PEDIDO = /onlineOrder\.(?:update|updateMany|upsert|create|createMany)\b/
const SQL_CRUDO = /UPDATE\s+(?:public\.)?"OnlineOrder"/i
function lineasQueEscribenCompleted(texto: string): number[] {
  const lineas = texto.split('\n')
  const cerca = (i: number) => lineas.slice(Math.max(0, i - 20), i + 21).join('\n')
  const asignan = new Set([...texto.matchAll(ASIGNA_ENUM)].map(m => texto.slice(0, m.index).split('\n').length - 1))
  const out: number[] = []
  lineas.forEach((l, i) => {
    if (/\boutcome:/.test(l) || /^\s*(?:\/\/|\*)/.test(l)) return
    if (ESCRIBE_ENUM.test(l) || asignan.has(i) || (ESCRIBE_TEXTO.test(l) && ESCRITURA_DE_PEDIDO.test(cerca(i)))) out.push(i)
  })
  return out
}
/**
 * hz:433063d4:D18: el «Entregado» de un folio sólo de paquetes no escribe `COMPLETED` literal: lo calcula `estadoDeFolioPagado(items)`
 * (ACCEPTED si algo se prepara, COMPLETED si no). Cada llamada de código a esa función es un escritor del estado del folio.
 */
const LLAMA_AL_ESTADO = /\bestadoDeFolioPagado\(/
function lineasQueEscribenPorPaquete(texto: string): number[] {
  const out: number[] = []
  texto.split('\n').forEach((l, i) => {
    if (!/^\s*(?:\/\/|\*)/.test(l) && LLAMA_AL_ESTADO.test(l)) out.push(i)
  })
  return out
}
describe('autoprueba del detector (un escritor nuevo SÍ lo hace fallar)', () => {
  it('reconoce quien llama a estadoDeFolioPagado, no su definición ni un comentario', () => {
    expect(lineasQueEscribenPorPaquete('const to = estadoDeFolioPagado(items)\n')).toHaveLength(1)
    expect(lineasQueEscribenPorPaquete('export const estadoDeFolioPagado = (items: X) =>\n')).toEqual([])
    expect(lineasQueEscribenPorPaquete('// usa estadoDeFolioPagado(items)\n * estadoDeFolioPagado(items)\n')).toEqual([])
  })
  const pedido = (data: string) => `await tx.onlineOrder.updateMany({\n  where: { id },\n  data: ${data},\n})\n`
  it.each([
    ['status en su propia línea (prettier)', pedido('{\n    completedAt: now,\n    status: OnlineOrderStatus.COMPLETED,\n  }')],
    ['otro orden de llaves', pedido('{ completedAt: now, status: OnlineOrderStatus.COMPLETED }')],
    ['update de un upsert', 'await prisma.onlineOrder.upsert({\n  update: {\n    status: OnlineOrderStatus.COMPLETED,\n  },\n})\n'],
    ['status: { set: … }', pedido('{ status: { set: OnlineOrderStatus.COMPLETED } }')],
    ["texto 'COMPLETED' en su línea", pedido("{\n    status:\n 'COMPLETED',\n  }").replace('status:\n ', 'status: ')],
    ['el enum en una tabla de transiciones', 'X: {\n  to: OnlineOrderStatus.COMPLETED,\n}\n'],
    [
      'una variable, por una rama del ternario',
      '  const to = devuelto ? OnlineOrderStatus.COMPLETED : espera ? OnlineOrderStatus.READY : pagado\n',
    ],
    [
      'una variable con otro nombre y tipo unión',
      '  const estadoDelFolio: OnlineOrderStatus | null = devuelto ? OnlineOrderStatus.COMPLETED : null\n',
    ],
    [
      'una variable, partida por prettier',
      '  let estado: OnlineOrderStatus =\n    deSalida &&\n    devuelto\n      ? OnlineOrderStatus.COMPLETED\n      : pagado\n',
    ],
    ['un ternario puesto directo en el objeto', pedido('{ status: devuelto ? OnlineOrderStatus.COMPLETED : pagado }')],
    ['un ternario directo, por su rama de «no»', pedido('{ status: espera ? pagado : OnlineOrderStatus.COMPLETED }')],
    ['un ternario directo dentro de `set`', pedido('{ status: { set: devuelto ? OnlineOrderStatus.COMPLETED : pagado } }')],
  ])('%s', (_n, texto) => {
    expect(lineasQueEscribenCompleted(texto).length).toBe(1)
  })
  it('no marca el estado de otro modelo ni un return', () => {
    expect(lineasQueEscribenCompleted("await tx.payment.update({ data: { status: 'COMPLETED' } })\n")).toEqual([])
    expect(lineasQueEscribenCompleted("return { outcome: 'OK', status: OnlineOrderStatus.COMPLETED }\n")).toEqual([])
    expect(lineasQueEscribenCompleted('return devuelto ? OnlineOrderStatus.COMPLETED : pagado\n')).toEqual([])
  })
  it('no marca una comparación, aunque su resultado se guarde en un `status`', () => {
    expect(lineasQueEscribenCompleted("const status = fila.status === OnlineOrderStatus.COMPLETED ? 'YA' : 'NO'\n")).toEqual([])
    expect(lineasQueEscribenCompleted("res.json({ status: fila.status === OnlineOrderStatus.COMPLETED ? 'YA' : 'NO' })\n")).toEqual([])
  })
})

const ANTES = 14 // líneas hacia atrás donde debe estar el filtro del `where`

/** Archivo (relativo a `src/`) → cuántas escrituras tiene y qué filtro debe verse justo antes de cada una. */
const PERMITIDAS: Record<string, { veces: number; filtro: RegExp }> = {
  // Una persona: `DELIVER` (`to: COMPLETED`) pasa por `casTransitionInTx`; los folios entran porque una persona lo pidió.
  // `DELIVER_LATE` (hz:be9ff982:D1) también es una persona: el dueño, con «Ya se entregó».
  // Y ahí mismo `ACCEPT` (hz:a5bfc2b4:D1): devuelta completa la venta de uno de salida, y sólo de salida, ya no hay qué preparar.
  'services/online-ordering/transitions.service.ts': { veces: 3, filtro: /DELIVER: \{|DELIVER_LATE: \{|\bdeSalida &&/ },
  // El fin del día del negocio: sólo folios.
  'services/online-ordering/folios.service.ts': { veces: 1, filtro: /requiresAcceptance: false/ },
  // D661 (Task 5): el cierre «Devuelto» (diseño aprobado por el founder: `COMPLETED` + `refundedAt`, sin cancelar nada; lo comparten
  // los dos destinos de la devolución). Sólo un pedido con tarjeta de «Nadie» con su devolución RESERVADA (y anotada en el libro, que
  // también repite el `where`): las tres condiciones deben verse en el `where` de la escritura.
  'services/online-ordering/card/devuelto.ts': {
    veces: 1,
    filtro:
      /^(?=[\s\S]*requiresAcceptance: false)(?=[\s\S]*paymentMode: OnlineOrderPaymentMode\.CARD_ONLINE)(?=[\s\S]*refundRequestedAt: \{ not: null \})/,
  },
  // «Mi equipo»: nunca un folio.
  'services/online-ordering/paidPickupSync.ts': { veces: 1, filtro: /requiresAcceptance: true/ },
  'services/shared/cuentaCancelada.ts': { veces: 1, filtro: /requiresAcceptance: true/ },
}

/** Los escritores del estado de un folio sólo de paquetes: archivo → cuántos, y que su filtro de folio (`requiresAcceptance` falso) se vea cerca. */
const PAQUETE_PERMITIDAS: Record<string, number> = {
  // La aceptación de un folio (`ACCEPT`, `requiresAcceptance === false`): bajo el candado de la orden.
  'services/online-ordering/transitions.service.ts': 1,
  // La reapertura dentro del cobro (`conciliarPedidoEnLinea`, sólo folios) y el barrido de folios cerrados (`revivirFolioSaldadoEnTx`).
  'services/shared/cuentaCancelada.ts': 2,
}

describe('hz:433063d4:D18 · quién deja «Entregado» a un folio sólo de paquetes (estadoDeFolioPagado)', () => {
  const llamadas = archivos(SRC).flatMap(archivo => {
    const texto = fs.readFileSync(archivo, 'utf8')
    const lineas = texto.split('\n')
    return lineasQueEscribenPorPaquete(texto).map(i => ({ rel: path.relative(SRC, archivo), i, lineas }))
  })
  it('sólo las llamadas de la lista, cada una las veces que dice', () => {
    const porArchivo: Record<string, number> = {}
    for (const h of llamadas) porArchivo[h.rel] = (porArchivo[h.rel] ?? 0) + 1
    expect(porArchivo).toEqual(PAQUETE_PERMITIDAS)
  })
  it('cada llamada va ligada a un folio (`requiresAcceptance` en su `where` o su condición, cerca)', () => {
    for (const h of llamadas) {
      const ventana = h.lineas.slice(Math.max(0, h.i - ANTES), h.i + 9).join('\n')
      expect(ventana).toMatch(/requiresAcceptance(?: === false|: false)/)
    }
  })
})

describe('quién escribe «Entregado» en un pedido en línea', () => {
  const hallazgos = archivos(SRC).flatMap(archivo => {
    const texto = fs.readFileSync(archivo, 'utf8')
    if (!/onlineOrder|OnlineOrder/.test(texto)) return []
    const lineas = texto.split('\n')
    return lineasQueEscribenCompleted(texto).map(i => ({ rel: path.relative(SRC, archivo), i, lineas }))
  })

  it('sólo las escrituras de la lista, cada una una sola vez', () => {
    const porArchivo: Record<string, number> = {}
    for (const h of hallazgos) porArchivo[h.rel] = (porArchivo[h.rel] ?? 0) + 1
    const esperado = Object.fromEntries(Object.entries(PERMITIDAS).map(([k, v]) => [k, v.veces]))
    expect(porArchivo).toEqual(esperado)
  })

  it.each(Object.keys(PERMITIDAS))('%s: su escritura lleva su filtro en el `where` (no se confía en la lectura)', rel => {
    const { filtro } = PERMITIDAS[rel]
    for (const h of hallazgos.filter(x => x.rel === rel)) {
      const ventana = h.lineas.slice(Math.max(0, h.i - ANTES), h.i + 1).join('\n')
      expect(ventana).toMatch(filtro)
    }
  })

  it('ningún SQL crudo escribe OnlineOrder', () => {
    const crudos = archivos(SRC).filter(a => {
      const t = fs.readFileSync(a, 'utf8')
      return SQL_CRUDO.test(t) && /COMPLETED/.test(t)
    })
    expect(crudos.map(a => path.relative(SRC, a))).toEqual([])
  })
})
