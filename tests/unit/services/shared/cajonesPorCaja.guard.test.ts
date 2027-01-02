/**
 * Varias cajas (hz:de3ca3e4:D1, Task 5): candado estático. Con varias cajas por sucursal ya no existe «LA caja abierta de la sucursal»:
 * cada una tiene la suya (`CashDrawerSession_cashRegisterId_open_key`). Una consulta de sesiones de caja con `status: 'OPEN'` que no
 * dice de QUÉ caja (`cashRegisterId`), ni es por id, toma la abierta de otra caja: el efectivo de Barra caería en la principal.
 *
 * Mira cada `cashDrawerSession.findFirst|findFirstOrThrow|findMany|updateMany|count(...)` de `src/`: dentro de su `where`, todo objeto
 * con `status: 'OPEN'` debe tener (él o un objeto que lo contenga) la llave `cashRegisterId` o `id`, o venir de `sesionAbiertaWhere`.
 * Las excepciones son a propósito y con su porqué: miran TODAS las cajas de la sucursal.
 */
import * as fs from 'fs'
import * as path from 'path'

const SRC = path.resolve(__dirname, '../../../../src')

/** Archivo → porqué. Sólo puede encoger. */
const EXCEPCIONES: Record<string, string> = {
  // El barrido de las 04:00 cierra TODAS las cajas viejas de la sucursal, de cualquier caja.
  'services/shared/cashDrawerAutoClose.ts': 'barrido de todas las cajas',
  // La anomalía «dos abiertas de la MISMA caja» necesita ver todas las abiertas para agruparlas por caja.
  'services/dashboard/cashDrawer.dashboard.service.ts': 'anomalías: agrupa las abiertas por caja',
  // El cierre del día enseña como pendiente CADA caja abierta de la sucursal.
  'services/mobile/end-of-day.mobile.service.ts': 'cierre del día: todas las cajas abiertas',
  // El barrido de parejas busca por la LIGA turno ↔ gaveta (`shiftId`), no «la abierta»; los turnos vivos van por caja.
  'services/shared/parejaDeCierre.ts': 'barrido por liga turno ↔ gaveta',
  // El sondeo de los aparatos: las abiertas de TODAS las cajas de la sucursal en una consulta, que cada aparato reparte por su caja.
  'services/shared/cajasAbiertasEnMemoria.ts': 'sondeo: las abiertas de todas las cajas de la sucursal, una consulta',
  // La caja con la que NACE un POS: «¿esta sucursal usó caja?» = una sesión de CUALQUIER caja (abierta, o de los últimos 30 días).
  // No elige a qué sesión va el efectivo; sólo decide principal o «Ninguna». Filtrar por la principal dejaría en «Ninguna» al POS
  // nuevo de una sucursal que sólo usa otra caja (vc-r1 #11), y la migración `…_varias_cajas_arranque` aplica la misma regla en SQL.
  'services/shared/cajaPorDefecto.ts': 'caja con la que nace un POS: ¿la sucursal usó alguna caja?',
  // Quien recibe un abono en el panel escoge a cuál de las abiertas entra el efectivo: con más de una, nunca se escoge por él.
  'services/workOrders/abonar.service.ts': 'encargos: las cajas abiertas para escoger una',
}

function archivos(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return archivos(p)
    return e.name.endsWith('.ts') ? [p] : []
  })
}

/** Índice del cierre que empareja la apertura en `i` (`{`, `[` o `(`), sin entrar a cadenas. */
function cierre(texto: string, i: number): number {
  let prof = 0
  for (let j = i; j < texto.length; j++) {
    const c = texto[j]
    if (c === "'" || c === '"' || c === '`') {
      const fin = texto.indexOf(c, j + 1)
      j = fin < 0 ? texto.length : fin
      continue
    }
    if (c === '{' || c === '[' || c === '(') prof++
    else if (c === '}' || c === ']' || c === ')') {
      prof--
      if (prof === 0) return j
    }
  }
  return texto.length
}

/** Las llaves (o spreads) del primer nivel del objeto que abre en `inicio`. */
function llavesDelObjeto(texto: string, inicio: number): string[] {
  const fin = cierre(texto, inicio)
  const llaves: string[] = []
  let prof = 0
  let token = ''
  let enValor = false
  for (let j = inicio + 1; j < fin; j++) {
    const c = texto[j]
    if (c === "'" || c === '"' || c === '`') {
      const finCadena = texto.indexOf(c, j + 1)
      j = finCadena < 0 ? fin : finCadena
      continue
    }
    if (c === '{' || c === '[' || c === '(') {
      // Un spread con llamada: `...sesionAbiertaWhere(` cuenta como su nombre.
      if (prof === 0 && !enValor && token.trim()) llaves.push(token.trim())
      prof++
      continue
    }
    if (c === '}' || c === ']' || c === ')') {
      prof--
      continue
    }
    if (prof !== 0) continue
    if (c === ':') {
      if (!enValor && token.trim()) llaves.push(token.trim())
      token = ''
      enValor = true
      continue
    }
    if (c === ',') {
      if (!enValor && token.trim()) llaves.push(token.trim())
      token = ''
      enValor = false
      continue
    }
    if (!enValor) token += c
  }
  if (!enValor && token.trim()) llaves.push(token.trim())
  return llaves
}

/** Las aperturas `{` que contienen la posición `pos` dentro de [desde, pos), de la más interna a la más externa. */
function objetosQueContienen(texto: string, desde: number, pos: number): number[] {
  const pila: number[] = []
  for (let j = desde; j < pos; j++) {
    const c = texto[j]
    if (c === "'" || c === '"' || c === '`') {
      const fin = texto.indexOf(c, j + 1)
      j = fin < 0 ? pos : fin
      continue
    }
    if (c === '{' || c === '[' || c === '(') pila.push(j)
    else if (c === '}' || c === ']' || c === ')') pila.pop()
  }
  return pila.filter(j => texto[j] === '{').reverse()
}

const DICE_LA_CAJA = (llave: string) => llave === 'id' || llave === 'cashRegisterId' || /^\.\.\.\s*sesionAbiertaWhere\b/.test(llave)

function violaciones(rel: string, texto: string): string[] {
  const fuera: string[] = []
  const llamada = /cashDrawerSession\.(findFirst|findFirstOrThrow|findMany|updateMany|count)\(/g
  for (let m = llamada.exec(texto); m; m = llamada.exec(texto)) {
    const abre = m.index + m[0].length - 1
    const fin = cierre(texto, abre)
    const args = texto.slice(abre, fin + 1)
    const abierta = /status:\s*'OPEN'/g
    for (let s = abierta.exec(args); s; s = abierta.exec(args)) {
      const ok = objetosQueContienen(args, 0, s.index).some(o => llavesDelObjeto(args, o).some(DICE_LA_CAJA))
      if (!ok) fuera.push(`${rel}:${texto.slice(0, m.index).split('\n').length}`)
    }
  }
  return fuera
}

describe('cajones por caja — nadie busca «la abierta de la sucursal»', () => {
  it('🔴 toda consulta de sesiones de caja con OPEN dice de qué caja (o es por id)', () => {
    const fuera = archivos(SRC).flatMap(f => {
      const rel = path.relative(SRC, f).split(path.sep).join('/')
      if (EXCEPCIONES[rel]) return []
      return violaciones(rel, fs.readFileSync(f, 'utf8'))
    })
    expect(fuera).toEqual([])
  })

  it('las excepciones existen y de verdad consultan sesiones abiertas (la lista sólo encoge)', () => {
    for (const rel of Object.keys(EXCEPCIONES)) {
      const texto = fs.readFileSync(path.join(SRC, rel), 'utf8')
      expect({ rel, consulta: /cashDrawerSession\.(findFirst|findMany|updateMany|count)\(/.test(texto) && /'OPEN'/.test(texto) }).toEqual({
        rel,
        consulta: true,
      })
    }
  })

  it('el detector ve lo que debe ver (prueba del propio candado)', () => {
    expect(violaciones('x.ts', `db.cashDrawerSession.findFirst({ where: { venueId, status: 'OPEN' }, select: { id: true } })`)).toEqual([
      'x.ts:1',
    ])
    expect(violaciones('x.ts', `db.cashDrawerSession.findFirst({ where: { venueId, cashRegisterId: null, status: 'OPEN' } })`)).toEqual([])
    expect(violaciones('x.ts', `db.cashDrawerSession.findFirst({ where: { id, venueId, status: 'OPEN' } })`)).toEqual([])
    expect(
      violaciones('x.ts', `db.cashDrawerSession.findFirst({ where: { id, OR: [{ status: 'OPEN' }, { status: 'CLOSED' }] } })`),
    ).toEqual([])
    expect(
      violaciones('x.ts', `db.cashDrawerSession.findFirst({ where: a ? { id: a, status: 'OPEN' } : { venueId, status: 'OPEN' } })`),
    ).toEqual(['x.ts:1'])
    expect(
      violaciones('x.ts', `db.cashDrawerSession.findFirst({ where: { ...sesionAbiertaWhere(venueId, caja), status: 'OPEN' } })`),
    ).toEqual([])
  })
})
