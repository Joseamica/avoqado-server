/**
 * 🔴 Lo que se valida es lo que se usa (hz:77bc0e80:D41, «lotes con importe», F1, T10).
 *
 * `rechazarSiExcedeLaPrecision` decide con los 15 dígitos de un `number`: 1.4999999999999996 pasa como 1.500. Si después el código
 * convierte, compara o multiplica el número ORIGINAL, prendido calcula con otro número que el validado (Codex r1 #5 en el importe,
 * r2 #1 en la conversión g → kg del renglón de compra: 0.001 kg contra 0.002). Por eso esta prueba falla si un archivo de `src/`
 * valida una cantidad y no la vuelve a escribir con 3 decimales: `cantidadDelInventario(prendido, <la misma expresión>)` o
 * `Decimal(<la misma expresión>).toDecimalPlaces(3)`. Es texto, no un analizador: la expresión que se valida debe aparecer igual en
 * el redondeo. Los que no calculan con ella están en la lista de abajo con su razón; la lista sólo puede encoger.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const RAIZ = join(__dirname, '../../..')
const DEFINICION = 'src/services/inventory/precisionDelInventario.ts'

function archivos(dir: string): string[] {
  return readdirSync(join(RAIZ, dir), { withFileTypes: true }).flatMap(e => {
    const ruta = join(dir, e.name)
    if (e.isDirectory()) return e.name !== 'node_modules' && e.name !== 'generated' ? archivos(ruta) : []
    return /\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name) ? [ruta] : []
  })
}
const sinComentarios = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
const escapar = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Los que validan sin volver a escribir la cantidad: sólo la guardan y la comparan a 3 decimales. Sólo puede encoger. */
const SIN_REDONDEO: Record<string, string> = {
  // el conteo del POS sólo guarda `counted` (la columna Decimal(12,3) redondea) y lo compara a 3 decimales (`mismaCantidad` y
  // `horaDeLaLinea` en stockCountBase.ts); el ajuste se calcula al aplicar, desde lo guardado.
  'src/services/mobile/inventory.mobile.service.ts': 'sólo guarda y compara a 3 decimales',
}

/** Las expresiones que `texto` valida (el 2º argumento de cada llamada) y que nunca vuelve a escribir con 3 decimales. */
function validadasSinRedondeo(texto: string): string[] {
  const limpio = sinComentarios(texto)
  const validadas = [...limpio.matchAll(/\brechazarSiExcedeLaPrecision\(\s*[^,]+,\s*([\w.]+)/g)].map(m => m[1])
  return [...new Set(validadas)].filter(
    x =>
      !new RegExp(`\\bcantidadDelInventario\\([^,()]+,\\s*${escapar(x)}\\s*\\)`).test(limpio) &&
      !new RegExp(`\\bDecimal\\(\\s*${escapar(x)}\\s*\\)\\.toDecimalPlaces\\(3\\b`).test(limpio),
  )
}

const QUE_VALIDAN = archivos('src')
  .filter(f => f !== DEFINICION)
  .map(f => ({ f, texto: readFileSync(join(RAIZ, f), 'utf8') }))
  .filter(({ texto }) => /\brechazarSiExcedeLaPrecision\(/.test(sinComentarios(texto)))

describe('lotes con importe: la cantidad validada es la que se usa', () => {
  it('todo archivo que valida una cantidad la vuelve a escribir con 3 decimales (o está en la lista)', () => {
    const malos = QUE_VALIDAN.filter(({ f }) => !(f in SIN_REDONDEO)).flatMap(({ f, texto }) =>
      validadasSinRedondeo(texto).map(x => `${f}: ${x}`),
    )
    expect(malos).toEqual([])
  })

  it('la lista sólo encoge y nombra archivos que todavía validan sin redondear', () => {
    expect(Object.keys(SIN_REDONDEO).length).toBeLessThanOrEqual(1)
    const sobran = Object.keys(SIN_REDONDEO).filter(f => {
      const a = QUE_VALIDAN.find(x => x.f === f)
      return !a || validadasSinRedondeo(a.texto).length === 0
    })
    expect(sobran).toEqual([])
  })

  it('la guardia ve los llamadores de hoy', () => {
    expect(QUE_VALIDAN.length).toBeGreaterThanOrEqual(5)
  })

  it('control: acepta los dos redondeos de la MISMA expresión y no el de otra', () => {
    const valida = 'rechazarSiExcedeLaPrecision(prendido, data.quantity, nombre)\n'
    expect(validadasSinRedondeo(valida + 'const q = convertir(data.quantity)')).toEqual(['data.quantity'])
    expect(validadasSinRedondeo(valida + 'data = { ...data, quantity: cantidadDelInventario(prendido, data.quantity) }')).toEqual([])
    expect(validadasSinRedondeo(valida + 'const q = new Decimal(data.quantity).toDecimalPlaces(3)')).toEqual([])
    expect(validadasSinRedondeo(valida + 'x = cantidadDelInventario(prendido, otro.quantity)')).toEqual(['data.quantity'])
    expect(validadasSinRedondeo('// rechazarSiExcedeLaPrecision(prendido, data.quantity)')).toEqual([])
  })
})
