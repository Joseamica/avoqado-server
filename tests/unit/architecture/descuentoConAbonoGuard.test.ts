/**
 * D1 (hz:bfdfe409:D1, Codex r5 #1 y r6 #1): «con abono, ningún descuento nuevo entra por ningún camino». Dos rondas seguidas apareció
 * un escritor que no preguntaba (el premio de sellos, luego los puntos). Esta prueba hace que la regla tenga UN dueño: toda función de
 * `src/` que CREA un descuento de cuenta (`orderDiscount.create | createMany | upsert`) pregunta por el abono (`tieneAbonoEnTx`, o la
 * guarda del premio o del canje que lo envuelve) o está en `EXENTOS` con su razón revisada. Una función nueva que crea descuentos y no pregunta
 * truena aquí antes de llegar a una cuenta con dinero cobrado.
 *
 * Qué garantiza: (1) cada sitio que crea un descuento está guardado o exento, por el nombre de la función que lo encierra (un callback
 * anónimo, como el de `$transaction`, cuenta como parte de su función); (2) cada exento sigue existiendo y sigue sin guarda (la lista sólo
 * encoge); (3) los sitios guardados medidos siguen apareciendo (una refactorización que los saque del alcance truena).
 * Codex r7 #5: también cuenta como creación la escritura ANIDADA de Prisma (`orderDiscounts: { create … }`, por cualquier relación del
 * esquema que apunte a `OrderDiscount`) y el SQL crudo `INSERT INTO "OrderDiscount"`; la última prueba demuestra que las tres formas se
 * detectan.
 * Qué NO garantiza: que la guarda corra ANTES de la escritura ni en el mismo camino; eso lo prueban las pruebas de comportamiento
 * (`discount.atomic`, `descuentoConAprobacion`, `descuentoManualDeMesa`, `mobileWriters.atomic`, `redeemStampReward`).
 */
import fs from 'fs'
import path from 'path'
import ts from 'typescript'

const SRC = path.join(__dirname, '../../../src')
const GUARDAS = new Set([
  'tieneAbonoEnTx',
  'abonoDeLaCuentaEnTx',
  'rechazarSiTieneAbonoEnTx',
  'rechazarPremioConAbonoOCobro',
  // hz:26a49023:D1: la del canje de puntos (la comparte con su vista previa); envuelve `abonoDeLaCuentaEnTx`.
  'dineroQueImpideElCanje',
])
const CREAN = new Set(['create', 'createMany', 'upsert'])
const CREAN_ANIDADO = new Set([...CREAN, 'connectOrCreate'])
/** Las relaciones del esquema que apuntan a `OrderDiscount` (`orderDiscounts`, `orderDiscountsApplied`…), leídas del esquema. */
const RELACIONES = new Set(
  [
    ...fs
      .readFileSync(path.join(__dirname, '../../../prisma/schema.prisma'), 'utf8')
      .matchAll(/^[ \t]+(\w+)[ \t]+OrderDiscount(\[\]|\?)?[ \t]*(@|$)/gm),
  ].map(m => m[1]),
)
const SQL_QUE_CREA = /insert\s+into\s+(?:"?public"?\s*\.\s*)?"?orderdiscount"?[\s(]/i

type Funcion =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration

function esFuncion(n: ts.Node): n is Funcion {
  return (
    ts.isFunctionDeclaration(n) ||
    ts.isFunctionExpression(n) ||
    ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n) ||
    ts.isConstructorDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) ||
    ts.isSetAccessorDeclaration(n)
  )
}

function funcionQueEncierra(n: ts.Node): Funcion | undefined {
  for (let p = n.parent; p; p = p.parent) if (esFuncion(p)) return p
  return undefined
}

function textoDeNombre(name: ts.PropertyName): string {
  return ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)
    ? name.text
    : name.getText()
}

/** Quién sostiene un objeto literal o una clase: `const servicio = {…}` → `servicio`. */
function nombreDelContenedor(n: ts.Node): string {
  if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
    if (n.name) return n.name.text
    return ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name) ? n.parent.name.text : '(clase)'
  }
  if (ts.isObjectLiteralExpression(n)) {
    const p = n.parent
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text
    if (ts.isPropertyAssignment(p)) return `${nombreDelContenedor(p.parent)}.${textoDeNombre(p.name)}`
    const fuera = funcionQueEncierra(n)
    return fuera ? nombreDe(fuera) : '(objeto)'
  }
  return '(?)'
}

/** El nombre del sitio. Un callback anónimo (el de `prisma.$transaction`, por ejemplo) es parte de la función que lo encierra. */
function nombreDe(f: Funcion): string {
  if (ts.isFunctionDeclaration(f)) return f.name?.text ?? 'default'
  if (ts.isMethodDeclaration(f) || ts.isGetAccessorDeclaration(f) || ts.isSetAccessorDeclaration(f))
    return `${nombreDelContenedor(f.parent)}.${textoDeNombre(f.name)}`
  if (ts.isConstructorDeclaration(f)) return `${nombreDelContenedor(f.parent)}.constructor`
  let p: ts.Node = f.parent
  while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) p = p.parent
  if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text
  if (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) return `${nombreDelContenedor(p.parent)}.${textoDeNombre(p.name)}`
  if (ts.isExportAssignment(p)) return 'default'
  if (ts.isFunctionExpression(f) && f.name) return f.name.text
  const fuera = funcionQueEncierra(f)
  return fuera ? nombreDe(fuera) : '(módulo)'
}

function nombreLlamado(c: ts.CallExpression): string | undefined {
  const e = c.expression
  if (ts.isIdentifier(e)) return e.text
  if (ts.isPropertyAccessExpression(e)) return e.name.text
  return undefined
}

function llamadasEn(raiz: ts.Node): ts.CallExpression[] {
  const out: ts.CallExpression[] = []
  const visitar = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) out.push(n)
    ts.forEachChild(n, visitar)
  }
  visitar(raiz)
  return out
}

function esCreacionDeDescuento(c: ts.CallExpression): boolean {
  const e = c.expression
  return (
    ts.isPropertyAccessExpression(e) &&
    CREAN.has(e.name.text) &&
    ts.isPropertyAccessExpression(e.expression) &&
    e.expression.name.text === 'orderDiscount'
  )
}

/** ¿Está dentro del `data` de una escritura de Prisma (y no en `include`, `select` o `where`)? */
function dentroDeData(n: ts.Node): boolean {
  for (let p = n.parent; p && !esFuncion(p); p = p.parent) {
    if (ts.isPropertyAssignment(p) && ['include', 'select', 'where', 'orderBy'].includes(textoDeNombre(p.name))) return false
    // Codex r9 #2: en un `upsert` la escritura va bajo `create` y `update`, no bajo `data`.
    if (ts.isPropertyAssignment(p) && ['data', 'create', 'update'].includes(textoDeNombre(p.name))) return true
  }
  return false
}

/**
 * `orderDiscounts: { create: … }` dentro de otra escritura de Prisma. Codex r8 #4: si el valor llega en una variable
 * (`orderDiscounts: d`, o el atajo `{ orderDiscounts }`) dentro de un `data`, no se puede saber qué trae: cuenta como creación.
 */
function esCreacionAnidada(n: ts.Node): boolean {
  if (ts.isShorthandPropertyAssignment(n)) return RELACIONES.has(n.name.text) && dentroDeData(n)
  if (!ts.isPropertyAssignment(n) || !RELACIONES.has(textoDeNombre(n.name))) return false
  if (!ts.isObjectLiteralExpression(n.initializer)) return dentroDeData(n)
  return n.initializer.properties.some(p => p.name !== undefined && CREAN_ANIDADO.has(textoDeNombre(p.name)))
}

/** `INSERT INTO "OrderDiscount"` en un texto o plantilla (`$executeRaw`, `$queryRawUnsafe`…). */
function esSqlQueCrea(n: ts.Node): boolean {
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return SQL_QUE_CREA.test(n.text)
  if (ts.isTemplateExpression(n)) return SQL_QUE_CREA.test(n.getText())
  return false
}

function analizar(rel: string, codigo: string): { crean: Set<string>; guardadas: Set<string> } {
  const sf = ts.createSourceFile(rel, codigo, ts.ScriptTarget.Latest, true)
  const crean = new Set<string>()
  const guardadas = new Set<string>()
  const sitioDe = (n: ts.Node) => {
    const duena = funcionQueEncierra(n)
    return `${rel}#${duena ? nombreDe(duena) : '(módulo)'}`
  }
  const visitar = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      if (esCreacionDeDescuento(n)) crean.add(sitioDe(n))
      const nombre = nombreLlamado(n)
      if (nombre && GUARDAS.has(nombre)) guardadas.add(sitioDe(n))
    }
    if (esCreacionAnidada(n) || esSqlQueCrea(n)) crean.add(sitioDe(n))
    ts.forEachChild(n, visitar)
  }
  visitar(sf)
  return { crean, guardadas }
}

function archivos(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return e.name === '__tests__' ? [] : archivos(p)
    return e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') ? [p] : []
  })
}

/** Los que crean descuentos sin preguntar, revisados uno por uno el 7-dic (Codex r6). La lista sólo encoge. */
const EXENTOS: Record<string, string> = {
  'services/dashboard/discountEngine.service.ts#applyEvaluatedDiscount':
    'AYUDANTE: escribe lo que ya decidieron sus llamadores, que preguntan antes (ver AYUDANTES abajo).',
  'services/shared/repartoDescuentoTx.ts#conservarDescuentoHistorico':
    'NO REBAJA: convierte en su renglón el descuento que la cabecera YA tenía (mismo importe); no baja la cuenta.',
  'services/dashboard/paymentLink.service.ts#completeCharge': 'CUENTA NUEVA: la venta de la liga nace en esta operación, antes del cobro.',
  'services/dashboard/paymentLink.service.ts#finalizeMercadoPagoCheckout':
    'CUENTA NUEVA: la venta de la liga nace en esta operación, antes del cobro.',
  'services/dashboard/paymentLink.service.ts#finalizePaymentLinkCheckout':
    'CUENTA NUEVA: la venta de la liga nace en esta operación, antes del cobro.',
  'services/exchanges/exchangeTx.ts#createExchangeSaleInTx': 'CUENTA NUEVA: la venta del «Cambio» nace en esta operación.',
  'services/mobile/order.mobile.service.ts#crearVentaDeMostradorEnTx': 'CUENTA NUEVA: la venta de mostrador nace en esta operación.',
  'services/mobile/order.mobile.service.ts#registrarCortesiasEnTx':
    'CUENTA NUEVA: sólo la llaman la venta de mostrador y la de vales, que nacen en esa misma operación.',
  'services/tpv/order.tpv.service.ts#runCreateOrderTransaction': 'CUENTA NUEVA: la cuenta nace en esta operación.',
  'services/reservation/createOrderFromReservation.ts#createOrderFromReservation':
    'CUENTA NUEVA: la cuenta de la cita nace en esta operación, y su rebaja se recorta hasta lo ya pagado (`ponerAutomaticos`, hz:2eb4740a:D15).',
  'services/online-ordering/beneficios.service.ts#aplicarCuponEnTx':
    'CUENTA NUEVA: el pedido en línea se arma antes de su cobro (Codex r6 lo verificó).',
  'services/mobile/areaTicket.mobile.service.ts#crearEspejosDelVale':
    'REPORTE DE VALES: espejo del descuento del vale al cobrarlo (marca deValeV7); no rebaja la cuenta.',
  'services/mobile/areaTicketV7.mobile.service.ts#crearEspejosDeLosSueltos':
    'REPORTE DE VALES: espejo del descuento del vale al cobrarlo (marca deValeV7); no rebaja la cuenta.',
  'services/mobile/areaTicketV7.mobile.service.ts#crearEspejosDeLosVales':
    'REPORTE DE VALES: espejo del descuento del vale al cobrarlo (marca deValeV7); no rebaja la cuenta.',
  'services/shared/descuentoTapado.ts#reponerLoTapadoEnTx':
    'NO REBAJA: al quitar una cortesía regresa el descuento que el producto ya tenía antes de ella; la cuenta sube, nunca baja (hz:2eb4740a:D16).',
  'services/workOrders/contenido.ts#reescribirCuentaEnTx':
    'ENCARGOS: «Saldo perdonado» es lo que se decide ya no cobrar, con abonos puestos a propósito; por debajo de lo ya recibido la rechaza (409).',
  'services/tpv/order.tpv.service.ts#compItemsInTx':
    'D3 (hz:bfdfe409:D3): la cortesía de renglones con abono es otra tarjeta, en espera de la decisión del founder. Al hacerla, sale de aquí.',
}

/** Ayudantes exentos: TODA llamada suya en `src/` debe estar en una función que pregunta por el abono. */
const AYUDANTES = ['applyEvaluatedDiscount']

/** Medidos el 7-dic: si una refactorización los saca del alcance, truena. */
const SITIOS_CON_GUARDA = [
  'services/dashboard/discountEngine.service.ts#applyManualDiscount',
  'services/mobile/loyalty.mobile.service.ts#redeemPointsToOrderInTransaction',
  'services/mobile/order.mobile.service.ts#applyOrderDiscountInTransaction',
  'services/tpv/discount.tpv.service.ts#applyCouponCode',
  'services/tpv/order.tpv.service.ts#applyDiscount',
  // Rumbo A del combo (hz:ca384958:D3): canjearPremioEnTx ya no crea la fila; su escritor y su guarda se revisan en POR_CADENA.
]

/**
 * Rumbo A del combo (hz:ca384958:D3): el canje se partió en `leerElCanjeEnTx` (pregunta: `rechazarPremioConAbonoOCobro`) →
 * `calcularElCanjeEnTx` → `escribirLaFilaDelPremioEnTx`, que crea la fila con lo que el cálculo devolvió (su parámetro es ese
 * resultado). No es un exento: la cadena entera se comprueba abajo (quién llama al escritor, que calcule antes y que el cálculo pase
 * por la función que pregunta).
 */
const POR_CADENA: Record<string, { llamadores: string[]; calcula: string; pregunta: string }> = {
  'services/wallet/redeemStampReward.service.ts#escribirLaFilaDelPremioEnTx': {
    llamadores: ['canjearPremioEnTx', 'simularCanjeEnTx'],
    calcula: 'calcularElCanjeEnTx',
    pregunta: 'leerElCanjeEnTx',
  },
}

/** El cuerpo de la función de primer nivel `nombre`, sin comentarios. */
function cuerpoDe(rel: string, nombre: string): string {
  const sf = ts.createSourceFile(rel, fs.readFileSync(path.join(SRC, rel), 'utf8'), ts.ScriptTarget.Latest, true)
  const f = sf.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === nombre)
  return f?.body ? ts.createPrinter({ removeComments: true }).printNode(ts.EmitHint.Unspecified, f.body, sf) : ''
}

function sitios(): { guardados: string[]; sinGuarda: string[] } {
  const guardados: string[] = []
  const sinGuarda: string[] = []
  for (const abs of archivos(SRC)) {
    const rel = path.relative(SRC, abs)
    const { crean, guardadas } = analizar(rel, fs.readFileSync(abs, 'utf8'))
    for (const s of crean) (guardadas.has(s) ? guardados : sinGuarda).push(s)
  }
  return { guardados: guardados.sort(), sinGuarda: sinGuarda.sort() }
}

function llamadasA(nombre: string): { sitio: string; guardado: boolean }[] {
  const out: { sitio: string; guardado: boolean }[] = []
  for (const abs of archivos(SRC)) {
    const rel = path.relative(SRC, abs)
    const codigo = fs.readFileSync(abs, 'utf8')
    if (!codigo.includes(nombre)) continue
    const sf = ts.createSourceFile(rel, codigo, ts.ScriptTarget.Latest, true)
    const { guardadas } = analizar(rel, codigo)
    for (const c of llamadasEn(sf)) {
      if (nombreLlamado(c) !== nombre) continue
      const duena = funcionQueEncierra(c)
      const sitio = `${rel}#${duena ? nombreDe(duena) : '(módulo)'}`
      out.push({ sitio, guardado: guardadas.has(sitio) })
    }
  }
  return out
}

describe('D1: todo escritor de descuentos de cuenta pregunta por el abono (hz:bfdfe409:D1)', () => {
  const { guardados, sinGuarda } = sitios()

  it('cada función que crea un descuento de cuenta pregunta por el abono o está exenta con su razón', () => {
    expect(sinGuarda.filter(s => !(s in EXENTOS) && !(s in POR_CADENA))).toEqual([])
  })

  it.each(Object.entries(POR_CADENA))('%s sólo escribe lo que calculó un llamador que pregunta por el abono', (sitio, c) => {
    const [rel, nombre] = sitio.split('#')
    expect(sinGuarda).toContain(sitio)
    expect([...new Set(llamadasA(nombre).map(l => l.sitio))].sort()).toEqual(c.llamadores.map(l => `${rel}#${l}`).sort())
    for (const llamador of c.llamadores) {
      const cuerpo = cuerpoDe(rel, llamador)
      const calcula = cuerpo.indexOf(`${c.calcula}(`)
      expect({ llamador, calculaAntes: calcula >= 0 && calcula < cuerpo.indexOf(`${nombre}(`) }).toEqual({ llamador, calculaAntes: true })
    }
    expect(cuerpoDe(rel, c.calcula)).toContain(`${c.pregunta}(`)
    expect(analizar(rel, fs.readFileSync(path.join(SRC, rel), 'utf8')).guardadas.has(`${rel}#${c.pregunta}`)).toBe(true)
  })

  it('cada exento sigue existiendo y sigue sin guarda (la lista sólo encoge)', () => {
    expect(Object.keys(EXENTOS).filter(s => !sinGuarda.includes(s))).toEqual([])
  })

  it('los escritores guardados medidos siguen apareciendo', () => {
    expect(SITIOS_CON_GUARDA.filter(s => !guardados.includes(s))).toEqual([])
  })

  it('detecta las tres formas de crear un descuento: llamada, escritura anidada y SQL crudo (Codex r7 #5)', () => {
    expect([...RELACIONES].sort()).toEqual(['orderDiscount', 'orderDiscounts', 'orderDiscountsApplied', 'orderDiscountsAuthorized'])
    const codigo = `
      async function directo(tx) { await tx.orderDiscount.create({ data: {} }) }
      async function anidado(tx) { await tx.order.update({ where: { id: 'o' }, data: { orderDiscounts: { create: { amount: 1 } } } }) }
      async function crudo(tx) { await tx.$executeRaw\`INSERT INTO "OrderDiscount" ("id") VALUES (\${'x'})\` }
      async function crudoTexto(tx) { await tx.$executeRawUnsafe('insert into OrderDiscount (id) values ($1)', 'x') }
      async function guardado(tx) { await rechazarSiTieneAbonoEnTx(tx, 'v', { id: 'o' }); await tx.orderDiscount.create({ data: {} }) }
      async function soloLee(tx) { await tx.order.findFirst({ include: { orderDiscounts: { where: { isActive: true } } } }) }
      async function anidadoVariable(tx, d) { await tx.order.update({ where: { id: 'o' }, data: { orderDiscounts: d } }) }
      async function anidadoAtajo(tx, orderDiscounts) { await tx.order.create({ data: { orderDiscounts } }) }
      async function anidadoUpsert(tx, d) { await tx.order.upsert({ where: { id: 'o' }, create: { x: 1 }, update: { orderDiscounts: d } }) }
      async function crudoPublic(tx) { await tx.$executeRaw\`INSERT INTO public."OrderDiscount" ("id") VALUES (\${'x'})\` }
      async function leeConVariable(tx, w) { await tx.order.findMany({ where: { orderDiscounts: w }, include: { orderDiscounts: w }, take: 1 }) }
    `
    const { crean, guardadas } = analizar('x.ts', codigo)
    expect([...crean].sort()).toEqual([
      'x.ts#anidado',
      'x.ts#anidadoAtajo',
      'x.ts#anidadoUpsert',
      'x.ts#anidadoVariable',
      'x.ts#crudo',
      'x.ts#crudoPublic',
      'x.ts#crudoTexto',
      'x.ts#directo',
      'x.ts#guardado',
    ])
    expect([...guardadas]).toEqual(['x.ts#guardado'])
  })

  it.each(AYUDANTES)('el ayudante %s sólo se llama desde funciones que preguntan por el abono', nombre => {
    const llamadas = llamadasA(nombre)
    expect(llamadas.length).toBeGreaterThan(0)
    expect(llamadas.filter(l => !l.guardado).map(l => l.sitio)).toEqual([])
  })
})
