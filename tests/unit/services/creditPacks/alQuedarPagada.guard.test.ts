/**
 * hz:433063d4:D18 (diseño §3.2): dos lectores únicos, mirando sólo el texto de `src/`.
 *  · Toda cuenta que queda pagada pasa por `alQuedarPagadaEnTx` (activa los sobres Y entrega los paquetes): nadie más llama
 *    `activarSobresDeCuentaPagadaEnTx(` directo. Un camino nuevo que lo llame suelto activaría las tarjetas y dejaría las clases sin
 *    entregar.
 *  · La titular de un renglón de paquete se lee en UN lugar (`titularDelRenglonEnTx`, en `creditPacksOnPaidOrder.ts`): la entrega, el
 *    retiro y el saldo a favor de la devolución deben contestar lo mismo. Crearla (al nacer el folio) no es leerla.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const RAIZ = join(__dirname, '../../../..')

function archivos(dir: string): string[] {
  return readdirSync(join(RAIZ, dir), { withFileTypes: true }).flatMap(e => {
    const ruta = join(dir, e.name)
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'generated' ? [] : archivos(ruta)
    return /\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name) ? [ruta] : []
  })
}

/** `archivo:línea` de cada aparición de un patrón en `src/`, sin contar comentarios. */
function apariciones(patron: RegExp): string[] {
  return archivos('src').flatMap(archivo =>
    readFileSync(join(RAIZ, archivo), 'utf8')
      .split('\n')
      .flatMap((linea, i) => (patron.test(linea) && !/^\s*(\/\/|\*|\/\*)/.test(linea) ? [`${archivo}:${i + 1}`] : [])),
  )
}
const deArchivo = (sitio: string) => sitio.split(':')[0]

describe('alQuedarPagadaEnTx: la única puerta de «la cuenta quedó pagada»', () => {
  const PERMITIDOS = ['src/services/giftCards/giftCardLedger.ts', 'src/services/creditPacks/entregaDelFolio.ts']

  it('ningún flujo llama activarSobres… directo: va por alQuedarPagadaEnTx', () => {
    expect(apariciones(/activarSobresDeCuentaPagadaEnTx\(/).filter(f => !PERMITIDOS.includes(deArchivo(f)))).toEqual([])
  })

  it('los escritores que dejan la cuenta pagada sí llaman alQuedarPagadaEnTx (el inventario no está vacío)', () => {
    expect(new Set(apariciones(/alQuedarPagadaEnTx\(tx,/).map(deArchivo)).size).toBeGreaterThanOrEqual(12)
  })
})

describe('titularDelRenglonEnTx: el lector único de la titular del paquete', () => {
  const LECTOR = 'src/services/shared/creditPacksOnPaidOrder.ts'

  it('sólo creditPacksOnPaidOrder.ts lee creditPackLineTitular', () => {
    const lecturas = [
      ...apariciones(/creditPackLineTitular\s*\.\s*(find\w*|count|aggregate|groupBy)\s*\(/),
      ...apariciones(/(include|select)\s*:\s*\{[^}]*\bcreditPackLineTitular\b/),
      ...apariciones(/"CreditPackLineTitular"/),
    ]
    expect(lecturas.filter(f => deArchivo(f) !== LECTOR)).toEqual([])
  })

  it('la prueba ve al lector (no pasa por no encontrar nada)', () => {
    expect(apariciones(/creditPackLineTitular\s*\.\s*findUnique\s*\(/).map(deArchivo)).toEqual([LECTOR])
  })
})
