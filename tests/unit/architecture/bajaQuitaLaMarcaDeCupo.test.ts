/**
 * hz:4f44541a:D13: volver a un plan de pago (`reactivateSeatCapDeactivated` / `…UpTo`) prende TODA ficha con la marca
 * `deactivatedBySeatCap`. Si una baja a mano (quitar una tienda, sacar de la organización, borrar la cuenta) apaga la ficha y
 * deja la marca, el plan de pago le devuelve el acceso a quien se dio de baja. Por eso toda escritura de `StaffVenue` que pone
 * `active: false` escribe también `deactivatedBySeatCap`: `false` en una baja a mano, `true` sólo en el tope del plan Gratis.
 *
 * Lee `src/` y falla si una llamada a `staffVenue.update/updateMany/updateManyAndReturn/upsert` escribe `active: false` (o un
 * `active` que llega de fuera, como `data.active`) sin `deactivatedBySeatCap`. Crear una ficha no cuenta: nace sin la marca.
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

const LLAMADA = /staffVenue\.(?:update|updateMany|updateManyAndReturn|upsert)\s*\(/g

/** El argumento de cada llamada (paréntesis balanceados) que apaga una ficha sin escribir la marca, con su línea. */
function bajasSinMarca(texto: string): number[] {
  const out: number[] = []
  for (const m of texto.matchAll(LLAMADA)) {
    let i = m.index! + m[0].length
    let nivel = 1
    while (i < texto.length && nivel > 0) {
      if (texto[i] === '(') nivel++
      else if (texto[i] === ')') nivel--
      i++
    }
    // Sólo lo que se ESCRIBE (desde `data:`, o `update:`/`create:` de un upsert): un `where: { active: false }` no es una baja.
    const arg = texto.slice(m.index!, i)
    const escrito = arg.slice(Math.max(0, arg.search(/\b(?:data|update|create):/)))
    // `active: false`, o un valor que llega de fuera (`active: data.active`, `{ active }`): un apagado a mano posible. Prender con
    // `active: true` no cuenta (no le devuelve a nadie lo que se quitó).
    const apaga = /\bactive\b\s*(?::(?!\s*true\b)|[,}])/.test(escrito)
    if (apaga && !/\bdeactivatedBySeatCap\b/.test(escrito)) out.push(texto.slice(0, m.index).split('\n').length)
  }
  return out
}

describe('autoprueba del detector', () => {
  it('marca una baja sin la marca, también en varias líneas', () => {
    expect(bajasSinMarca('await tx.staffVenue.updateMany({\n  where: { staffId },\n  data: { active: false, pin: null },\n})')).toEqual([1])
    expect(bajasSinMarca('x\nawait prisma.staffVenue.update({ where: { id: f(a) }, data: {\n active: false } })')).toEqual([2])
  })
  it('marca un estado que llega de fuera (`active: data.active` o `{ active }`)', () => {
    expect(bajasSinMarca('prisma.staffVenue.update({ where, data: { ...(x && { active: data.active }) } })')).toEqual([1])
    expect(bajasSinMarca('tx.staffVenue.updateMany({ where, data: { active } })')).toEqual([1])
  })
  it('no marca la que sí la escribe, ni la que prende', () => {
    expect(bajasSinMarca('tx.staffVenue.updateMany({ where, data: { active: false, deactivatedBySeatCap: false } })')).toEqual([])
    expect(bajasSinMarca('tx.staffVenue.updateMany({ where: { active: false }, data: { active: true } })')).toEqual([])
  })
})

describe('🔴 toda baja de una ficha escribe la marca de «suspendida por cupo» (hz:4f44541a:D13)', () => {
  it('ninguna escritura de StaffVenue en src/ apaga una ficha sin escribir deactivatedBySeatCap', () => {
    const sinMarca = archivos(SRC).flatMap(f => bajasSinMarca(fs.readFileSync(f, 'utf8')).map(linea => `${path.relative(SRC, f)}:${linea}`))
    expect(sinMarca).toEqual([])
  })
})
