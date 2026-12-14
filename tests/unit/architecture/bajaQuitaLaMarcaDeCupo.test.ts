/**
 * hz:4f44541a:D13: «Volver a activarlas» (`reactivateSeatCapSuspended`) ofrece a la dueña toda ficha con la marca
 * `deactivatedBySeatCap`. Si una baja a mano (quitar una tienda, sacar de la organización, borrar la cuenta) apaga la ficha y
 * deja la marca, la persona que se dio de baja sale en ese aviso y un toque le devuelve el acceso. Por eso toda escritura de `StaffVenue` que pone
 * `active: false` escribe también `deactivatedBySeatCap: false`. Sólo el tope del plan (`seatReconciliation.service.ts`, su
 * dueño) la pone en `true`.
 *
 * Lee `src/` y falla si una llamada a `staffVenue.update/updateMany/updateManyAndReturn/upsert` fuera de ese archivo:
 * - apaga una ficha en su `data` (o en el `update` de un upsert) sin escribir la marca: `active: false`, o un `active` que
 *   llega de fuera (`data.active`, `{ active }`);
 * - escribe la marca en otro valor que no sea `false`;
 * - arma su `data` antes de la llamada (`data: datos`, `{ data }`, `update(args)`): así nadie puede revisarlo (Codex c1 #6).
 * La marca en el `where` o en el `create` de un upsert no cuenta para la baja: el `create` nace sin la marca.
 */
import * as fs from 'fs'
import * as path from 'path'

const SRC = path.resolve(__dirname, '../../../src')
const DUENO_DE_LA_MARCA = path.join('services', 'dashboard', 'seatReconciliation.service.ts')

function archivos(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivos(p) : p.endsWith('.ts') ? [p] : []
  })
}

const LLAMADA = /staffVenue\s*\.\s*(?:update|updateMany|updateManyAndReturn|upsert)\s*\(/g
const ABRE = '({['
const CIERRA = ')}]'

/** Índice donde cierra el paréntesis/llave que abre en `desde` (cadenas saltadas). */
function cierre(texto: string, desde: number): number {
  let nivel = 0
  for (let i = desde; i < texto.length; i++) {
    const c = texto[i]
    if (c === "'" || c === '"' || c === '`') {
      i = finDeCadena(texto, i)
      continue
    }
    if (ABRE.includes(c)) nivel++
    else if (CIERRA.includes(c) && --nivel === 0) return i
  }
  return texto.length - 1
}

function finDeCadena(texto: string, desde: number): number {
  const q = texto[desde]
  for (let i = desde + 1; i < texto.length; i++) {
    if (texto[i] === '\\') i++
    else if (texto[i] === q) return i
  }
  return texto.length - 1
}

/** Cada `data`/`update`/`create` de primer nivel del argumento: su texto, o `null` si no es un objeto escrito ahí mismo. */
function valores(arg: string): Array<{ clave: string; texto: string | null }> {
  const out: Array<{ clave: string; texto: string | null }> = []
  const fin = cierre(arg, 0)
  for (let i = 1; i < fin; i++) {
    const c = arg[i]
    if (c === "'" || c === '"' || c === '`') {
      i = finDeCadena(arg, i)
      continue
    }
    if (ABRE.includes(c)) {
      i = cierre(arg, i)
      continue
    }
    const m = /^(data|update|create)\b\s*([:,}])/.exec(arg.slice(i))
    if (!m || !/[{,]\s*$/.test(arg.slice(0, i))) continue
    if (m[2] !== ':') {
      out.push({ clave: m[1], texto: null })
      continue
    }
    let j = i + m[0].length
    while (/\s/.test(arg[j])) j++
    if (arg[j] !== '{') {
      out.push({ clave: m[1], texto: null })
      continue
    }
    const k = cierre(arg, j)
    out.push({ clave: m[1], texto: arg.slice(j, k + 1) })
    i = k
  }
  return out
}

/** Las líneas de las escrituras de StaffVenue que rompen la regla de la marca (una vez por llamada). */
function bajasSinMarca(texto: string): number[] {
  const out: number[] = []
  for (const m of texto.matchAll(LLAMADA)) {
    const linea = texto.slice(0, m.index).split('\n').length
    let j = m.index! + m[0].length
    while (/\s/.test(texto[j])) j++
    if (texto[j] !== '{') {
      out.push(linea) // `staffVenue.update(args)`: el argumento entero viene armado de antes
      continue
    }
    const mal = valores(texto.slice(j)).some(({ clave, texto: v }) => {
      if (v === null) return clave !== 'create' // `data: datos` o `{ data }`: no se puede revisar
      const marca = /\bdeactivatedBySeatCap\b\s*:?\s*([^,}\s]*)/.exec(v)
      if (marca && marca[1] !== 'false') return true // sólo el tope del plan la pone en true
      if (clave === 'create') return false // nace sin la marca
      // `active: false`, o un `active` que llega de fuera; prender con `active: true` no le devuelve a nadie lo que se quitó.
      const apaga = /\bactive\b\s*(?::(?!\s*true\b)|[,}])/.test(v)
      return apaga && !marca
    })
    if (mal) out.push(linea)
  }
  return out
}

describe('autoprueba del detector', () => {
  it('marca una baja sin la marca, también en varias líneas', () => {
    expect(bajasSinMarca('await tx.staffVenue.updateMany({\n  where: { staffId },\n  data: { active: false, pin: null },\n})')).toEqual([1])
    expect(bajasSinMarca('x\nawait prisma.staffVenue.update({ where: { id: f(a) }, data: {\n active: false } })')).toEqual([2])
  })
  it('marca la llamada partida en dos líneas (`prisma.staffVenue\n  .update(`, Codex c2 #6 y p2 #1)', () => {
    expect(
      bajasSinMarca('await prisma.staffVenue\n    .update({\n      where,\n      data: { active: false, pin: null },\n    })'),
    ).toEqual([1])
  })
  it('marca un estado que llega de fuera (`active: data.active` o `{ active }`)', () => {
    expect(bajasSinMarca('prisma.staffVenue.update({ where, data: { ...(x && { active: data.active }) } })')).toEqual([1])
    expect(bajasSinMarca('tx.staffVenue.updateMany({ where, data: { active } })')).toEqual([1])
  })
  it('marca un dato armado antes de la llamada (Codex c1 #6)', () => {
    expect(bajasSinMarca('const data = { active: false }\ntx.staffVenue.updateMany({ where, data })')).toEqual([2])
    expect(bajasSinMarca('tx.staffVenue.update({ where, data: datos })')).toEqual([1])
    expect(bajasSinMarca('tx.staffVenue.update(args)')).toEqual([1])
  })
  it('la marca en el where o en el create no salva a la baja (Codex c1 #6)', () => {
    expect(bajasSinMarca('tx.staffVenue.updateMany({ where: { deactivatedBySeatCap: true }, data: { active: false } })')).toEqual([1])
    expect(
      bajasSinMarca('tx.staffVenue.upsert({ where, update: { active: false }, create: { active: false, deactivatedBySeatCap: false } })'),
    ).toEqual([1])
  })
  it('marca la marca puesta en true fuera del tope del plan (Codex c1 #6)', () => {
    expect(bajasSinMarca('tx.staffVenue.updateMany({ where, data: { active: false, deactivatedBySeatCap: true } })')).toEqual([1])
    expect(bajasSinMarca('tx.staffVenue.updateMany({ where, data: { active: false, deactivatedBySeatCap: x } })')).toEqual([1])
  })
  it('no marca la que sí la escribe, ni la que prende, ni un where con active: false', () => {
    expect(bajasSinMarca('tx.staffVenue.updateMany({ where, data: { active: false, deactivatedBySeatCap: false } })')).toEqual([])
    expect(bajasSinMarca('tx.staffVenue.updateMany({ where: { active: false }, data: { active: true } })')).toEqual([])
    expect(bajasSinMarca("tx.staffVenue.upsert({ where, update: { active: true, role: 'x' }, create: { active: true } })")).toEqual([])
    expect(bajasSinMarca('tx.staffVenue.updateMany({ where, data: { pin: null, deactivatedBySeatCap: false } })')).toEqual([])
  })
})

describe('🔴 toda baja de una ficha escribe la marca de «suspendida por cupo» (hz:4f44541a:D13)', () => {
  it('ninguna escritura de StaffVenue en src/ (salvo el tope del plan) apaga una ficha sin escribir deactivatedBySeatCap: false', () => {
    const sinMarca = archivos(SRC)
      .filter(f => path.relative(SRC, f) !== DUENO_DE_LA_MARCA)
      .flatMap(f => bajasSinMarca(fs.readFileSync(f, 'utf8')).map(linea => `${path.relative(SRC, f)}:${linea}`))
    expect(sinMarca).toEqual([])
  })
  it('el dueño de la marca sigue siendo el único que la escribe en true', () => {
    const conTrue = archivos(SRC).filter(f => /data:\s*\{[^}]*deactivatedBySeatCap:\s*true/.test(fs.readFileSync(f, 'utf8')))
    expect(conTrue.map(f => path.relative(SRC, f))).toEqual([DUENO_DE_LA_MARCA])
  })
})
