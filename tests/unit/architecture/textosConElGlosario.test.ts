/**
 * Un mismo nombre para cada cosa (glosario del 12-dic, hz:a08efaeb:D7): los textos en español que arma el SERVIDOR dicen «sucursal»,
 * «producto», «insumo» y «negocio». Los avisos viejos se escapaban del barrido a mano ronda tras ronda; aquí se leen con el compilador.
 *
 * ¿Te frenó? Cambia la palabra del texto. Sólo va a `textosConElGlosario.reviewed.json` lo que NO se puede cambiar (una app vieja compara
 * ese texto exacto, es un nombre oficial, o no lo lee nadie del negocio), con su porqué. La lista sólo baja: una excepción que ya no
 * existe en el código también frena.
 */
import fs from 'fs'
import path from 'path'
import ts from 'typescript'
import revisados from './textosConElGlosario.reviewed.json'

const RAIZ = path.resolve(__dirname, '../../..')
const FUERA = ['src/mcp/', 'src/assets/']
const LOGS = new Set(['logger', 'log', 'console'])
const { archivosInternos, textos } = revisados as {
  archivosInternos: Record<string, string>
  textos: { archivo: string; texto: string; porque: string }[]
}

const sinAcentosHtml = (t: string) =>
  t
    .replace(/&([aeiou])acute;/gi, '$1')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
// Con la palabra suelta: ni llaves (`venueId`, `items:`), ni rutas (`/venues/`), ni `interpolaciones`.
const VIEJA = /(?<![\w.$/`«-])(venues?|articulos?|platillos?|establecimientos?)(?![\w/`=-])/i
const LOCAL = /\b(este|ese|del|el|al|un|otro|tu|su|sin) local\b(?! y )/i
const MATERIA = /\bmaterias? primas?\b/i // glosario: «insumo»
const ITEM_CON_ACENTO = /(?<![\p{L}\w])ítems?(?![\p{L}\w])/iu
const ITEM = /\b(un|el|cada|por|de|del|los|algun|ningun) items?\b(?! of\b)/i
const ORGANIZACION = /\borganizacion(es)?\b/i
// El SUPERADMIN sí administra «organizaciones» (glosario): ahí la palabra se queda.
const ES_DEL_SUPERADMIN =
  /superadmin|\/crm|launchCampaigns|masterCatalogControl|demo\/|normalizarIvaDeProducto|document-requests|platform|terminal-migration/i
const SQL = /\b(SELECT|UPDATE|DELETE)\b[\s\S]*\b(FROM|SET)\b/
// «Venue» suelto no: es el nombre de la entidad en la bitácora (`entity: 'Venue'`).
const UNA_PALABRA = /^(articulos?|platillos?|establecimientos?|organizacion(es)?)[:.]?$/i
const ESPANOL = /[áéíóúñ¿¡]|&[a-z]acute;|\b(el|la|los|las|de|del|un|una|que|para|con|por|este|esta|tu|ya|al|se|sin|su|es|en)\b/i

/** El texto que leería una persona: sin etiquetas HTML ni sus atributos, y `${}` en lugar de cada valor. */
const visible = (t: string) =>
  t
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

export function palabraVieja(texto: string, archivo = ''): string | null {
  if (SQL.test(texto)) return null
  const v = visible(texto)
  if (
    UNA_PALABRA.test(sinAcentosHtml(v)) &&
    /^[A-Z][a-zí]/.test(v) &&
    !(ES_DEL_SUPERADMIN.test(archivo) && ORGANIZACION.test(sinAcentosHtml(v)))
  ) {
    return v
  }
  const conAcento = ITEM_CON_ACENTO.exec(v)
  if (conAcento) return conAcento[0]
  if (!/\s/.test(v) && !/>[^<]+</.test(texto)) return null
  if (!ESPANOL.test(texto)) return null
  const plano = sinAcentosHtml(v)
  const reglas = ES_DEL_SUPERADMIN.test(archivo) ? [VIEJA, LOCAL, ITEM, MATERIA] : [VIEJA, LOCAL, ITEM, MATERIA, ORGANIZACION]
  for (const r of reglas) {
    const m = r.exec(plano)
    if (m) return m[0]
  }
  return null
}

const sinParentesis = (n: ts.Node): ts.Node => (ts.isParenthesizedExpression(n) ? sinParentesis(n.expression) : n)
const esSuma = (n: ts.Node): n is ts.BinaryExpression => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken

/** El texto de un literal, una plantilla o una suma de ellos (`'El ' + 'venue'` es una sola frase). */
const textoDe = (nodo: ts.Node): string | null => {
  const n = sinParentesis(nodo)
  if (!esSuma(n)) return literal(n)
  const [a, b] = [textoDe(n.left), textoDe(n.right)]
  return a === null && b === null ? null : (a ?? '${}') + (b ?? '${}')
}

const literal = (n: ts.Node): string | null =>
  ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)
    ? n.text
    : ts.isTemplateExpression(n)
      ? n.head.text + n.templateSpans.map(s => '${}' + s.literal.text).join('')
      : null

function dentroDeUnLog(n: ts.Node): boolean {
  for (let p = n.parent; p && !ts.isStatement(p) && !ts.isFunctionLike(p); p = p.parent) {
    if (ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression)) {
      if (LOGS.has(p.expression.expression.getText().split('.').pop() ?? '')) return true
    }
  }
  return false
}

export function textosViejos(codigo: string, archivo: string): { texto: string; linea: number; palabra: string }[] {
  const sf = ts.createSourceFile(archivo, codigo, ts.ScriptTarget.Latest, true)
  const hallados: { texto: string; linea: number; palabra: string }[] = []
  const ve = (n: ts.Node) => {
    const t = textoDe(n)
    const palabra = t === null ? null : palabraVieja(t, archivo)
    if (palabra && !dentroDeUnLog(n)) {
      hallados.push({ texto: visible(t!).slice(0, 160), linea: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1, palabra })
    }
    if (esSuma(n)) return dentroDeLaSuma(n)
    ts.forEachChild(n, ve)
  }
  // La suma ya se leyó entera: de sus partes sólo interesa lo que va adentro (los `${…}` de una plantilla, una llamada).
  const dentroDeLaSuma = (n: ts.Node): void => {
    for (const parte of esSuma(n) ? [n.left, n.right].map(sinParentesis) : []) {
      if (esSuma(parte)) dentroDeLaSuma(parte)
      else if (literal(parte) === null) ve(parte)
      else ts.forEachChild(parte, ve)
    }
  }
  ve(sf)
  return hallados
}

function archivos(dir: string): string[] {
  return fs.readdirSync(path.join(RAIZ, dir), { withFileTypes: true }).flatMap(e => {
    const r = `${dir}/${e.name}`
    if (e.isDirectory()) return FUERA.some(f => `${r}/`.startsWith(f)) ? [] : archivos(r)
    return /(?<!\.d|\.test)\.ts$/.test(e.name) ? [r] : []
  })
}

describe('los textos en español del SERVIDOR usan las palabras del glosario', () => {
  const hallados = archivos('src').flatMap(a =>
    textosViejos(fs.readFileSync(path.join(RAIZ, a), 'utf8'), a).map(h => ({ archivo: a, ...h })),
  )
  const interno = (a: string) => Object.keys(archivosInternos).some(p => a.startsWith(p))
  const llave = (x: { archivo: string; texto: string }) => `${x.archivo} | ${x.texto}`
  const permitidos = new Set(textos.map(llave))

  it('no entra ningún texto nuevo con «venue», «artículo», «platillo», «establecimiento», «local», «item», «materia prima» u «organización»', () => {
    const nuevos = hallados.filter(h => !interno(h.archivo) && !permitidos.has(llave(h)))
    expect(nuevos.map(h => `${h.archivo}:${h.linea} «${h.palabra}» → ${h.texto}`)).toEqual([])
  })

  it('la lista de excepciones sólo baja: cada una sigue en el código y dice por qué', () => {
    const vivos = new Set(hallados.map(llave))
    expect(textos.filter(t => !vivos.has(llave(t))).map(llave)).toEqual([])
    expect(Object.keys(archivosInternos).filter(p => !hallados.some(h => h.archivo.startsWith(p)))).toEqual([])
    expect([...textos.map(t => t.porque), ...Object.values(archivosInternos)].every(p => p.trim().length > 10)).toBe(true)
  })

  it('la regla sí muerde, y no confunde llaves, logs ni inglés', () => {
    const de = (c: string) => textosViejos(c, 'src/x.ts').map(h => h.palabra.toLowerCase())
    expect(de("throw new E('La mesa no pertenece a este venue')")).toEqual(['venue'])
    expect(de('const m = `Ya se devolvió este artículo: ${n}`')).toEqual(['articulo'])
    expect(de('const h = `<td>Articulo</td><p style="x">de ${a}</p>`')).toEqual(['articulo'])
    expect(de("const m = 'El nombre de la materia prima es obligatorio'")).toEqual(['materia prima'])
    expect(de("const m = 'Este local no tiene RFC'")).toEqual(['este local'])
    expect(de("const m = 'Se requiere al menos un item'")).toEqual(['un item'])
    expect(de("const m = 'Pertenece a otra organización'")).toEqual(['organizacion'])
    expect(de("const m = 'El ' + 'venue' + ' no existe'")).toEqual(['venue'])
    expect(de("const m = 'El ' + ('venue' + ' no existe'); const r = 'Artículo' + ':'")).toEqual(['venue', 'artículo:'])
    expect(de("const m = 'Ítem inválido'; const r = 'Organización'")).toEqual(['ítem', 'organización'])
    expect(de("const columna = 'Artículo'; const enumerado = 'ARTICULO'")).toEqual(['artículo'])
    expect(de("logger.warn('El venue no existe')")).toEqual([])
    expect(de("const m = 'Venue not found'; const k = 'venueId'; const r = 'la ruta /venues/:venueId'")).toEqual([])
    expect(de("const m = 'Conecta la impresora a la red local del negocio'")).toEqual([])
    expect(textosViejos("const m = 'Elige la organización'", 'src/routes/superadmin/x.ts')).toEqual([])
  })
})
