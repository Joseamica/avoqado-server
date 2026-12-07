/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4, S4): toda llegada deja la marca de su sello.
 *
 * Una llegada (`checkedInAt` con algo distinto de `null`) sólo la escriben tres lugares, y cada uno deja en el MISMO objeto la
 * marca que procesa el barrido (`stampEligibleAt`):
 *   · `checkIn.service.ts` — el check-in (kiosco, panel, POS, asistente, pase);
 *   · `undoNoShow.service.ts` — «Sí llegó», que corrige un «No asistió»;
 *   · `classSession.dashboard.service.ts` — agregar a alguien a la clase ya llegado.
 * Una llegada nueva que no deje la marca no sellaría nunca, sin que nadie lo note. Un escritor nuevo se agrega aquí A PROPÓSITO.
 * Código r3 #2: en ese mismo objeto sube también la generación (`stampGeneration: { increment: 1 }`; al crear la reserva, `1`),
 * que es la identidad del intento del barrido. Sin ella, un intento viejo decidiría sobre la llegada vuelta a marcar si el reloj
 * repite el milisegundo de la marca.
 *
 * Además, ningún archivo de `src/` nombra la columna como texto (`'checkedInAt'`): una llave calculada
 * (`{ [campo]: new Date() }`) escribiría la llegada sin que este detector la vea.
 */
import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'

const SRC = path.resolve(__dirname, '../../../src')
const PERMITIDOS = new Set([
  'services/reservation/checkIn.service.ts',
  'services/reservation/undoNoShow.service.ts',
  'services/dashboard/classSession.dashboard.service.ts',
])

function archivos(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivos(p) : p.endsWith('.ts') ? [p] : []
  })
}

const nombreDe = (p: ts.ObjectLiteralElementLike): string | null =>
  (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))
    ? p.name.text
    : null

/**
 * ¿El objeto escribe una llegada? `checkedInAt:` con un valor que puede no ser `null`. No cuentan: `null`, `true` (un `select`),
 * un objeto (un filtro `where`) ni lo que copia una llegada ya leída (`r.checkedInAt?.toISOString() ?? null`, una respuesta).
 */
function escribeLlegada(obj: ts.ObjectLiteralExpression): boolean {
  return obj.properties.some(p => {
    if (nombreDe(p) !== 'checkedInAt') return false
    if (ts.isShorthandPropertyAssignment(p)) return true
    const v = (p as ts.PropertyAssignment).initializer
    if (v.kind === ts.SyntaxKind.NullKeyword || v.kind === ts.SyntaxKind.TrueKeyword || ts.isObjectLiteralExpression(v)) return false
    return !/\.checkedInAt\b/.test(v.getText())
  })
}

/** ¿El objeto es el `data` de un `.create(…)`? Ahí la fila es nueva y la generación se escribe con su valor (`1`). */
const enCreate = (obj: ts.ObjectLiteralExpression): boolean => {
  const llamada = obj.parent?.parent?.parent
  return (
    !!llamada &&
    ts.isPropertyAssignment(obj.parent) &&
    nombreDe(obj.parent) === 'data' &&
    ts.isCallExpression(llamada) &&
    ts.isPropertyAccessExpression(llamada.expression) &&
    llamada.expression.name.text === 'create'
  )
}

/** ¿Sube la generación en el mismo objeto? `{ increment: 1 }`, o `1` si crea la reserva. */
function subeGeneracion(obj: ts.ObjectLiteralExpression): boolean {
  return obj.properties.some(p => {
    if (nombreDe(p) !== 'stampGeneration' || !ts.isPropertyAssignment(p)) return false
    const v = p.initializer
    if (ts.isNumericLiteral(v)) return v.text === '1' && enCreate(obj)
    return v.getText().replace(/\s+/g, ' ') === '{ increment: 1 }'
  })
}

/** Los objetos de un texto que escriben una llegada, y si cada uno deja también la marca del sello y sube su generación. */
function llegadasDe(texto: string): Array<{ linea: number; conMarca: boolean; conGeneracion: boolean }> {
  const sf = ts.createSourceFile('x.ts', texto, ts.ScriptTarget.Latest, true)
  const hallados: Array<{ linea: number; conMarca: boolean; conGeneracion: boolean }> = []
  const visitar = (n: ts.Node) => {
    if (ts.isObjectLiteralExpression(n) && escribeLlegada(n)) {
      hallados.push({
        linea: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
        conMarca: n.properties.some(p => nombreDe(p) === 'stampEligibleAt'),
        conGeneracion: subeGeneracion(n),
      })
    }
    ts.forEachChild(n, visitar)
  }
  visitar(sf)
  return hallados
}

// Sin comillas invertidas: en los comentarios la columna se cita así (`checkedInAt`).
const COLUMNA_COMO_TEXTO = /['"]checkedInAt['"]/
/** Una línea de SQL que sólo LEE la columna: entre comillas dobles y, si va con `=`, como condición (`AND`/`WHERE`/`OR`). */
const esLecturaSql = (l: string) =>
  !/'checkedInAt'/.test(l) && (!/"checkedInAt"\s*=/.test(l) || /\b(AND|WHERE|OR)\s+"checkedInAt"\s*=/i.test(l))

describe('S4 · toda llegada deja la marca de su sello', () => {
  it('el detector ve las llegadas escritas de las formas que hay en el código', () => {
    // agregar a la clase ya llegada (`status: targetStatus` y la llegada condicional)
    expect(llegadasDe('x({ data: { status: targetStatus, checkedInAt: data.checkInImmediately ? new Date() : null } })')).toEqual([
      { linea: 1, conMarca: false, conGeneracion: false },
    ])
    // «Sí llegó» con la hora del kiosco
    expect(llegadasDe('x({ data: { status: "CHECKED_IN", checkedInAt: cmd.arrivedAt ?? now } })')).toEqual([
      { linea: 1, conMarca: false, conGeneracion: false },
    ])
    expect(llegadasDe('x({ data: { checkedInAt: cmd.now, stampEligibleAt: cmd.now } })')).toEqual([
      { linea: 1, conMarca: true, conGeneracion: false },
    ])
    expect(llegadasDe('const checkedInAt = new Date(); x({ data: { checkedInAt } })')).toEqual([
      { linea: 1, conMarca: false, conGeneracion: false },
    ])
    // la generación (código r3 #2): sube con la marca; en una reserva nueva se escribe 1; nunca un valor fijo al actualizar
    const conMarcaY = (gen: string, llamada = 'tx.reservation.updateMany') =>
      llegadasDe(`${llamada}({ data: { checkedInAt: cmd.now, stampEligibleAt: new Date(), stampGeneration: ${gen} } })`)
    expect(conMarcaY('{ increment: 1 }')).toEqual([{ linea: 1, conMarca: true, conGeneracion: true }])
    expect(conMarcaY('1', 'tx.reservation.create')).toEqual([{ linea: 1, conMarca: true, conGeneracion: true }])
    expect(conMarcaY('1')).toEqual([{ linea: 1, conMarca: true, conGeneracion: false }])
    expect(conMarcaY('{ increment: 0 }')).toEqual([{ linea: 1, conMarca: true, conGeneracion: false }])
    expect(conMarcaY('gen + 1')).toEqual([{ linea: 1, conMarca: true, conGeneracion: false }])
    // lo que NO es escribir una llegada
    expect(llegadasDe('x({ data: { checkedInAt: null } })')).toEqual([])
    expect(llegadasDe('x({ select: { checkedInAt: true } })')).toEqual([])
    expect(llegadasDe('x({ where: { checkedInAt: { not: null } } })')).toEqual([])
    expect(llegadasDe('return { checkedInAt: r.checkedInAt?.toISOString() ?? null }')).toEqual([])
    // la llave calculada
    expect(COLUMNA_COMO_TEXTO.test("const campo = { CHECKED_IN: 'checkedInAt' }")).toBe(true)
    expect(COLUMNA_COMO_TEXTO.test('SELECT "checkedInAt" FROM "Reservation"')).toBe(true)
    expect(COLUMNA_COMO_TEXTO.test('data: { checkedInAt: null }')).toBe(false)
    expect(esLecturaSql('SELECT "customerId", "checkedInAt" FROM "Reservation"')).toBe(true)
    expect(esLecturaSql('   AND "checkedInAt" = ${utcTs(generacion)}')).toBe(true)
    expect(esLecturaSql('   SET status = \'CHECKED_IN\', "checkedInAt" = NOW()')).toBe(false)
    expect(esLecturaSql("const campo = { CHECKED_IN: 'checkedInAt' }")).toBe(false)
  })

  const fuentes = archivos(SRC).map(f => ({ rel: path.relative(SRC, f).split(path.sep).join('/'), texto: fs.readFileSync(f, 'utf8') }))

  it('sólo los tres escritores de la llegada la escriben', () => {
    const fuera = fuentes
      .filter(f => !PERMITIDOS.has(f.rel) && f.texto.includes('checkedInAt'))
      .flatMap(f => llegadasDe(f.texto).map(h => `${f.rel}:${h.linea}`))
    expect(fuera).toEqual([])
  })

  it('cada llegada de los tres deja la marca del sello y sube su generación en el MISMO objeto', () => {
    const sinMarca = fuentes
      .filter(f => PERMITIDOS.has(f.rel))
      .flatMap(f =>
        llegadasDe(f.texto)
          .filter(h => !h.conMarca || !h.conGeneracion)
          .map(h => `${f.rel}:${h.linea}${h.conMarca ? '' : ' sin marca'}${h.conGeneracion ? '' : ' sin generación'}`),
      )
    expect(sinMarca).toEqual([])
  })

  it('ningún archivo escribe la llegada por una llave calculada ni por SQL crudo', () => {
    // El SQL crudo la nombra entre comillas dobles para LEERLA (el sello de llegada: `SELECT … "checkedInAt"`; una condición
    // `AND "checkedInAt" = …` también es lectura); lo que no sea eso es una llave de texto o una asignación de un UPDATE.
    const sospechosos = fuentes.flatMap(f =>
      f.texto
        .split('\n')
        .map((l, i) => ({ l, i }))
        .filter(({ l }) => COLUMNA_COMO_TEXTO.test(l) && !esLecturaSql(l))
        .map(({ i }) => `${f.rel}:${i + 1}`),
    )
    expect(sospechosos).toEqual([])
  })

  it('la lista es real: los tres permitidos existen y escriben una llegada', () => {
    for (const f of PERMITIDOS) expect(llegadasDe(fs.readFileSync(path.join(SRC, f), 'utf8')).length).toBeGreaterThan(0)
  })
})
