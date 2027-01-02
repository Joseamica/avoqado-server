/**
 * IVA por producto, Plan 3b (T7): final manifest of every function that writes what the documentary capture freezes.
 *
 * The capture (`emitirConEntrada` → `bloquearOrdenParaFacturar` + `loadOrderForCfdiFromDb` + `capturarEntrada`) reads
 * an Order's money, lines, modifiers, discounts, service charges, promotions and payments under `Order FOR UPDATE`.
 * Every function in src/ that writes those fiscal children, rewrites Order money or deletes Orders is a FISCAL writer
 * and is classified here exactly once:
 *   (a) LOCKED            takes the tenant Order lock, rereads and writes children + totals in one tx (proof named)
 *       CALLER_LOCKED     tx-only body: every call site belongs to a writer/holder that already holds the lock
 *   (b) PRIVATE_CREATION  creates the Order and its children in the same transaction
 *   (c) METADATA          opaque data map without money columns (checked: no money token in its code)
 *   (d) EXCLUDED          demo/cleanup/teardown, fiscal sealing — with the reason and any known residual
 * Every other function that writes an Order row is inventoried too (non-fiscal: metadata, nested creation, cancel
 * guard, contract confirmation), so a new Order writer anywhere fails this suite until someone classifies it.
 * The scan is an inventory net, not lock evidence: the named PostgreSQL tests are the evidence.
 */
import fs from 'fs'
import path from 'path'
import ts from 'typescript'

const ROOT = path.join(__dirname, '../../..')
const SRC = path.join(ROOT, 'src')

const CHILD_MODELS = new Set(['orderItem', 'orderItemModifier', 'orderDiscount', 'orderServiceCharge', 'orderPromotion'])
const WRITE_METHODS = new Set([
  'create',
  'createMany',
  'createManyAndReturn',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'upsert',
  'delete',
  'deleteMany',
])
const MONEY_COLUMNS = [
  'subtotal',
  'taxAmount',
  'total',
  'discountAmount',
  'serviceChargeAmount',
  'deliveryFeeAmount',
  'tipAmount',
  'paidAmount',
  'remainingBalance',
  'paymentStatus',
]
const NESTED_CHILDREN = new Set(['items', 'orderDiscounts', 'serviceCharges', 'promotions', 'payments'])
const RAW_WRITE =
  /\b(UPDATE|DELETE\s+FROM|INSERT\s+INTO)\s+"(Order|OrderItem|OrderItemModifier|OrderDiscount|OrderServiceCharge|OrderPromotion)"/

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const p = path.join(dir, entry.name)
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(p)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') ? [p] : []
  })
}

const unwrap = (e: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) ? unwrap(e.expression) : e

/** Outermost named unit that contains the node: top-level function or const, or `Class.method`. */
function ownerOf(node: ts.Node): string {
  let owner = '(module)'
  for (let n: ts.Node | undefined = node; n && !ts.isSourceFile(n); n = n.parent) {
    if (ts.isFunctionDeclaration(n) && n.name && ts.isSourceFile(n.parent)) owner = n.name.text
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && ts.isSourceFile(n.parent.parent.parent)) owner = n.name.text
    else if (ts.isMethodDeclaration(n) && ts.isClassDeclaration(n.parent) && n.parent.name)
      owner = `${n.parent.name.text}.${n.name.getText()}`
  }
  return owner
}

/** Property `name` of an object literal argument (shorthand included), or undefined. */
function property(arg: ts.Expression | undefined, name: string): ts.Expression | undefined {
  if (!arg) return undefined
  const object = unwrap(arg)
  if (!ts.isObjectLiteralExpression(object)) return undefined
  for (const p of object.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText() === name) return p.initializer
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return p.name
  }
  return undefined
}

/** The payload of a write argument: its `name` property, or the whole argument when it is not an object literal (opaque). */
const payloadOf = (arg: ts.Expression | undefined, name: string) =>
  arg && !ts.isObjectLiteralExpression(unwrap(arg)) ? arg : property(arg, name)

/** A write payload is fiscal if it names a money column or a nested child, or cannot be read statically (opaque). */
function fiscalPayload(expression: ts.Expression | undefined): boolean {
  if (!expression) return false
  const e = unwrap(expression)
  if (!ts.isObjectLiteralExpression(e)) return true
  return e.properties.some(p => {
    if (ts.isSpreadAssignment(p)) {
      const spread = unwrap(p.expression)
      if (ts.isObjectLiteralExpression(spread)) return fiscalPayload(spread)
      if (ts.isBinaryExpression(spread) && spread.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
        return fiscalPayload(spread.right)
      if (ts.isConditionalExpression(spread)) return fiscalPayload(spread.whenTrue) || fiscalPayload(spread.whenFalse)
      return true
    }
    const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null
    return name === null || MONEY_COLUMNS.includes(name) || NESTED_CHILDREN.has(name)
  })
}

type Call = { callee: string; owner: string; file: string; args: string[]; argNodes: ts.NodeArray<ts.Expression> }
/** A `$transaction(callback, options?)` site and the calls its callback makes (a named callback counts as one call). */
type Transaction = {
  owner: string
  line: number
  options: ts.Expression | undefined
  callees: Array<{ name: string; argc: number; argNodes?: ts.NodeArray<ts.Expression> }>
}

const calleeName = (n: ts.CallExpression) =>
  ts.isIdentifier(n.expression) ? n.expression.text : ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : ''

function calleesOf(node: ts.Node): Transaction['callees'] {
  if (ts.isIdentifier(node)) return [{ name: node.text, argc: 1 }]
  const found: Transaction['callees'] = []
  const walk = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) found.push({ name: calleeName(n), argc: n.arguments.length, argNodes: n.arguments })
    ts.forEachChild(n, walk)
  }
  walk(node)
  return found
}

/** Only an actual tx argument counts; (payload, undefined, options) opens inside the optional entry point. */
function hasCallerTransaction(arg: ts.Expression | undefined): boolean {
  if (!arg) return false
  const value = unwrap(arg)
  return !(ts.isIdentifier(value) && value.text === 'undefined') && !ts.isVoidExpression(value)
}

/** `{ etiqueta: 'x', ...OPCIONES }` de `withDeadlockRetry` vale lo que `OPCIONES`; con propiedades propias (timeout, maxWait) se deja el literal. */
function opcionesDelReintento(options: ts.Expression | undefined): ts.Expression | undefined {
  if (!options || !ts.isObjectLiteralExpression(options)) return options
  const spreads = options.properties.filter(ts.isSpreadAssignment)
  const otras = options.properties.filter(
    p => !ts.isSpreadAssignment(p) && !(ts.isPropertyAssignment(p) && p.name.getText() === 'etiqueta'),
  )
  return spreads.length === 1 && otras.length === 0 ? spreads[0].expression : options
}

/** Resolve a named callback in its nearest lexical block, never an unrelated top-level homonym. */
function transactionCallback(callback: ts.Expression, call: ts.CallExpression): ts.Node {
  if (!ts.isIdentifier(callback)) return callback
  for (let scope: ts.Node | undefined = call.parent; scope; scope = scope.parent) {
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue
    for (const statement of scope.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === callback.text) return statement
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === callback.text) {
            const init = declaration.initializer && unwrap(declaration.initializer)
            // A shadowing non-function is unresolved, not the homonymous function from an outer scope.
            return init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : callback
          }
        }
      }
    }
  }
  return callback
}

let cached: ReturnType<typeof scanSources> | undefined
const scan = () => (cached ??= scanSources())

function scanSources() {
  const printer = ts.createPrinter({ removeComments: true })
  const fiscal = new Set<string>()
  const orderWriters = new Set<string>()
  const code = new Map<string, string>()
  const calls: Call[] = []
  const transactions: Transaction[] = []
  const globalClients = new Map<string, Set<string>>()
  for (const file of sourceFiles(SRC)) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/')
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    const keyOf = (n: ts.Node) => `${rel}#${ownerOf(n)}`
    const clients = new Set<string>()
    for (const statement of sf.statements) {
      if (ts.isImportDeclaration(statement) && (statement.moduleSpecifier as ts.StringLiteral).text.endsWith('utils/prismaClient')) {
        const local = statement.importClause?.name?.text
        if (local) clients.add(local)
      }
      const units: Array<[string, ts.Node]> = []
      if (ts.isFunctionDeclaration(statement) && statement.name) units.push([statement.name.text, statement])
      if (ts.isVariableStatement(statement))
        for (const d of statement.declarationList.declarations) if (ts.isIdentifier(d.name)) units.push([d.name.text, statement])
      if (ts.isClassDeclaration(statement) && statement.name)
        for (const m of statement.members) if (ts.isMethodDeclaration(m)) units.push([`${statement.name.text}.${m.name.getText()}`, m])
      for (const [name, node] of units) code.set(`${rel}#${name}`, printer.printNode(ts.EmitHint.Unspecified, node, sf))
    }
    globalClients.set(rel, clients)
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const callee = calleeName(n)
        if (callee) calls.push({ callee, owner: keyOf(n), file: rel, args: n.arguments.map(a => a.getText(sf)), argNodes: n.arguments })
        const callback = n.arguments[0]
        // S5b (red por traba): `withDeadlockRetry(cuerpo, { etiqueta, ...opciones })` abre la misma transacción que `$transaction(cuerpo, opciones)`.
        if ((callee === '$transaction' || callee === 'withDeadlockRetry') && callback && !ts.isArrayLiteralExpression(callback))
          transactions.push({
            owner: keyOf(n),
            line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            options: callee === 'withDeadlockRetry' ? opcionesDelReintento(n.arguments[1]) : n.arguments[1],
            callees: calleesOf(transactionCallback(callback, n)),
          })
        if (ts.isPropertyAccessExpression(n.expression) && ts.isPropertyAccessExpression(n.expression.expression)) {
          const method = n.expression.name.text
          const model = n.expression.expression.name.text
          const arg = n.arguments[0]
          if (CHILD_MODELS.has(model) && WRITE_METHODS.has(method)) fiscal.add(keyOf(n))
          if (model === 'order' && WRITE_METHODS.has(method)) {
            orderWriters.add(keyOf(n))
            const orderFiscal =
              ((method === 'update' || method === 'updateMany' || method === 'updateManyAndReturn') &&
                fiscalPayload(payloadOf(arg, 'data'))) ||
              (method === 'upsert' && fiscalPayload(payloadOf(arg, 'update'))) ||
              method === 'delete' ||
              method === 'deleteMany'
            if (orderFiscal) fiscal.add(keyOf(n))
          }
        }
      }
      if (ts.isTaggedTemplateExpression(n) && RAW_WRITE.test(n.template.getText(sf))) fiscal.add(keyOf(n))
      ts.forEachChild(n, visit)
    }
    visit(sf)
  }
  return { fiscal, orderWriters, code, calls, transactions, globalClients }
}

type Proof = { file: string; title: string; mentions: string }
type Writer =
  | { class: 'LOCKED'; lock: string[]; proof: Proof[]; note?: string }
  | { class: 'CALLER_LOCKED'; callers: string[]; proof: Proof[] }
  | { class: 'PRIVATE_CREATION'; creates: string[]; note: string; residual?: string }
  | { class: 'METADATA'; reason: string }
  | { class: 'EXCLUDED'; reason: string; residual?: string }

const TPV = 'tests/integration/payments/tpvMoney.atomic.integration.test.ts'
const DISCOUNTS = 'tests/integration/payments/discountMoney.atomic.integration.test.ts'
const MOBILE_T1 = 'tests/integration/mobile/mobileMoney.atomic.integration.test.ts'
const MOBILE_T4 = 'tests/integration/mobile/mobileWriters.atomic.integration.test.ts'
const PRODUCTO = 'tests/integration/mobile/separarConDescuentoDeProducto.int.test.ts'
const EN_MESAS = 'tests/integration/mobile/automaticoEnMesas.integration.test.ts'
const GRUPO_EN_MESAS = 'tests/integration/mobile/grupoEnMesas.integration.test.ts'
const KDS = 'tests/integration/mobile/outOfStock.test.ts'
const POS = 'tests/integration/pos-sync/posSyncWriters.atomic.integration.test.ts'
const CAPTURE = 'tests/integration/fiscal/writerCapture.test.ts'
const RECONCILE = 'tests/integration/payments/reconcileFromPayments.atomic.integration.test.ts'
const CONTENIDO = 'tests/integration/workOrders/contenido.integration.test.ts'
const PAYMENT_GUARD = 'tests/unit/services/shared/paymentShiftClaim.callers.guard.test.ts'
const REPARTO = 'tests/integration/payments/repartoDescuento.integration.test.ts'
const QUITAR_CORTESIA = 'tests/integration/payments/quitarCortesiaRegresaDescuento.integration.test.ts'
const ONLINE = 'tests/integration/online-ordering/lifecycle.integration.test.ts'
const CARD = 'tests/integration/online-ordering/card.integration.test.ts'
const proof = (file: string, mentions: string, ...titles: string[]): Proof[] => titles.map(title => ({ file, title, mentions }))

function marcadorDeCandadoFiscal(body: string, marker: string): boolean {
  if (marker !== 'lockExistingOrderForPayment(') return body.includes(marker)
  const sf = ts.createSourceFile('writer.ts', body, ts.ScriptTarget.Latest, true)
  let fuerte = false
  function visit(n: ts.Node) {
    if (ts.isCallExpression(n)) {
      const name = calleeName(n)
      const modo = n.arguments[2] && unwrap(n.arguments[2])
      if (
        name === 'lockExistingOrderForPayment' ||
        (name === 'bloquearCuentaParaEditar' && (n.arguments.length === 2 || (modo && ts.isStringLiteral(modo) && modo.text === 'COBRO')))
      )
        fuerte = true
    }
    ts.forEachChild(n, visit)
  }
  visit(sf)
  return fuerte
}

const LOCK = ['lockExistingOrderForPayment(']
const VENUE_FENCE_THEN_LOCK = ['FOR KEY SHARE', 'lockExistingOrderForPayment(']
const T2 = (mentions: string) =>
  proof(TPV, mentions, 'waits for fiscal admission and rereads PAID', 'holds Order until the fiscal reader sees the complete operation')
const T3 = (mentions: string) =>
  proof(DISCOUNTS, mentions, 'waits for fiscal admission and rereads PAID', 'holds Order until fiscal reads the entire committed operation')
const T1 = (mentions: string) => proof(MOBILE_T1, mentions, 'waits for fiscal Order lock, then rereads PAID without a version bump')
const T4 = (mentions: string) =>
  proof(MOBILE_T4, mentions, 'waits for the fiscal Order lock, then rereads PAID', 'holds the Order until fiscal admission can read')
const PAYMENT_LANE = (mentions: string) =>
  proof(PAYMENT_GUARD, mentions, 'las rutas con Order existente bloquean Order antes de Payment/Shift')

/** Fiscal writers (detected by the scan). Keys are `file#owner`. */
const WRITERS: Record<string, Writer> = {
  'src/services/reservation/cuantosSon.ts#decirCuantosSonEnTx': {
    class: 'METADATA',
    reason:
      'hz:dfe25992:D22: only personasEnSuMesa (how many people sit with this meal) on its original check; no money column, no version bump',
  },
  'src/services/reservation/cuantosSon.ts#juntarCuantosSonEnTx': {
    class: 'METADATA',
    reason:
      'hz:dfe25992:D22: only personasEnSuMesa on the original check of the meal, compared and written in one UPDATE; no money column, no version bump',
  },
  'src/services/shared/pagadaPeroAbierta.ts#cerrarPedidoDePlataformaSoloDeEstado': {
    class: 'METADATA',
    reason: 'platform order closed by status and dates only; the raw UPDATE rechecks decision B without writing money columns',
  },
  'src/services/shared/versionDeLaCuenta.ts#subirVersionDeLaCuenta': {
    class: 'METADATA',
    reason: 'hz:e313e873:D1: only bumps Order.version (UPDATE … SET version = version + 1); its caller already holds the Order lock',
  },
  'src/services/shared/versionDeLaCuenta.ts#marcarLaCuenta': {
    class: 'METADATA',
    reason:
      'hz:39ee10e9:D9: marks the Order row (UPDATE … SET updatedAt = updatedAt, no value changes) under its own lock, so a payment holding an older snapshot conflicts and rereads who the sale belongs to',
  },
  // Encargos: las dos reciben la cuenta tomada por `conEncargo` («Encargos · quien cambia su cuenta», abajo).
  'src/services/workOrders/contenido.ts#reescribirCuentaEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/workOrders/cambioDePrecio.ts#ajustarCuentaEnTx',
      'src/services/workOrders/contenido.ts#dejarEnCeroEnTx',
      'src/services/workOrders/cotizacion.service.ts#cancelar',
      'src/services/workOrders/cuenta.ts#abrirAdicionalEnTx',
      'src/services/workOrders/entregar.service.ts#perdonar',
    ],
    proof: proof(CONTENIDO, 'reescribirCuentaEnTx', 'dos personas a la vez: una sola cuenta, con los dos'),
  },
  'src/services/workOrders/contenido.ts#dejarEnCeroEnTx': {
    class: 'CALLER_LOCKED',
    callers: ['src/services/workOrders/cambioDePrecio.ts#ajustarCuentaEnTx', 'src/services/workOrders/cotizacion.service.ts#cancelar'],
    proof: proof(CONTENIDO, 'dejarEnCeroEnTx', 'con dinero sin regresar: 409 y nada cambia'),
  },
  // ── TPV line and inline-discount writers (T2) ─────────────────────────────────────────────────
  'src/services/tpv/order.tpv.service.ts#addItemsToOrder': {
    class: 'LOCKED',
    lock: LOCK,
    proof: [...T2('addItemsToOrder'), ...proof(CAPTURE, 'addItemsToOrder', 'freezes the complete operation')],
  },
  'src/services/tpv/order.tpv.service.ts#removeOrderItem': { class: 'LOCKED', lock: LOCK, proof: T2('removeOrderItem') },
  'src/services/tpv/order.tpv.service.ts#compItemsInTx': {
    class: 'LOCKED',
    lock: LOCK,
    proof: [...T2('compItems'), ...proof(CAPTURE, 'compItems', 'freezes the complete operation')],
  },
  'src/services/tpv/order.tpv.service.ts#voidItems': { class: 'LOCKED', lock: LOCK, proof: T2('voidItems') },
  'src/services/tpv/order.tpv.service.ts#applyDiscount': { class: 'LOCKED', lock: LOCK, proof: T2('applyDiscount') },
  'src/services/tpv/order.tpv.service.ts#addSerializedItemToOrder': {
    class: 'LOCKED',
    lock: VENUE_FENCE_THEN_LOCK,
    proof: T2('addSerializedItemToOrder'),
    note: 'Venue FOR KEY SHARE before Order (T2 ruling: deleteVenue holds Venue FOR UPDATE, then touches Orders)',
  },
  'src/services/tpv/order.tpv.service.ts#createOrderWithItems': {
    class: 'PRIVATE_CREATION',
    creates: ['.order.create('],
    note: 'new Order, lines, discounts and FREE_CART payment in one transaction; replays return the committed order',
    residual:
      'R3: its discount.updateMany({ id: { in } }) is ONE statement whose row-lock order follows the plan, vs the automatic-discount batch locking ascending ids (T3-R2): theoretical 40P01 only, no partial writes (fix: sorted per-id updates).',
  },
  // ── Discount engine and coupons (T3) ────────────────────────────────────────────────────────
  'src/services/dashboard/discountEngine.service.ts#applyManualDiscount': {
    class: 'LOCKED',
    lock: ['lockDiscountOrder('],
    proof: [...T3('applyManualDiscount'), ...proof(CAPTURE, 'applyManualDiscount', 'freezes the complete operation')],
  },
  'src/services/dashboard/discountEngine.service.ts#removeDiscountFromOrder': {
    class: 'LOCKED',
    lock: ['lockDiscountOrder('],
    proof: T3('removeDiscount'),
  },
  'src/services/dashboard/discountEngine.service.ts#applyEvaluatedDiscount': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/dashboard/discountEngine.service.ts#applyDiscountToOrderInTx',
      // S10: el cuerpo de applyAutomaticDiscounts, extraído sin el candado (lo hereda: ver LOCK_HOLDERS y «S10 · la cadena»).
      'src/services/dashboard/discountEngine.service.ts#aplicarDescuentosDelMotorEnTx',
    ],
    proof: T3('applyPredefinedDiscount'),
  },
  'src/services/tpv/discount.tpv.service.ts#applyCouponCode': { class: 'LOCKED', lock: LOCK, proof: T3('applyCouponCode') },
  // Tienda híbrida S10 (P2-4): el cupón de la clienta sobre su cuenta NUEVA, dentro de la cadena de beneficios (que recibe el tx de
  // quien la acaba de crear: la cotización; el folio en S11).
  'src/services/online-ordering/beneficios.service.ts#aplicarCuponEnTx': {
    class: 'CALLER_LOCKED',
    callers: ['src/services/online-ordering/beneficios.service.ts#aplicarBeneficiosEnTx'],
    proof: proof(
      'tests/integration/online-ordering/cotizacion.integration.test.ts',
      'aplicarBeneficiosEnTx',
      'automático de grupo $10 + cupón 10 % + premio $1 sobre $100 ⇒ $79, igual que el estricto',
    ),
  },
  // D7 (hz:6d7988af, Codex compat r5 #1): al final de la cadena quita la rebaja del motor que el premio dejó en $0 (sin importe ni
  // reducción de impuesto: no mueve cabecera ni IVA), sobre la cuenta que su llamador acaba de crear en esa misma transacción.
  'src/services/online-ordering/beneficios.service.ts#aplicarBeneficiosEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/online-ordering/beneficios.service.ts#simularLaCadena',
      'src/services/online-ordering/order.service.ts#writeOnlineOrderInTx',
    ],
    proof: proof(
      'tests/integration/online-ordering/canjeEnElFolio.integration.test.ts',
      'createOnlineOrder',
      'la rebaja automática que el premio deja en $0 no se enseña, no se guarda ni gasta su último uso',
    ),
  },
  // IVA por producto B2: la ÚNICA escritura de repartos, con el tx de quien ya tiene el candado. Cada tarea suma sus llamadores.
  'src/services/shared/repartoDescuentoTx.ts#sincronizarRepartos': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/dashboard/discountEngine.service.ts#applyEvaluatedDiscount',
      'src/services/dashboard/discountEngine.service.ts#applyManualDiscount',
      'src/services/dashboard/discountEngine.service.ts#removeDiscountFromOrder',
      // Descuento en ligas de pago: la orden recién creada en la misma transacción (PRIVATE_CREATION).
      'src/services/dashboard/paymentLink.service.ts#completeCharge',
      'src/services/dashboard/paymentLink.service.ts#finalizeMercadoPagoCheckout',
      'src/services/dashboard/paymentLink.service.ts#finalizePaymentLinkCheckout',
      'src/services/mobile/areaTicket.mobile.service.ts#addAreaTicketItems',
      'src/services/mobile/comp-item.mobile.service.ts#recalculateOrderTotals',
      'src/services/exchanges/exchangeTx.ts#createExchangeSaleInTx',
      'src/services/mobile/order.mobile.service.ts#crearVentaDeMostradorEnTx',
      'src/services/mobile/order.mobile.service.ts#registrarCortesiasEnTx',
      'src/services/tpv/discount.tpv.service.ts#applyCouponCode',
      'src/services/online-ordering/beneficios.service.ts#aplicarCuponEnTx',
      'src/services/tpv/order.tpv.service.ts#addItemsToOrder',
      'src/services/tpv/order.tpv.service.ts#applyDiscount',
      'src/services/tpv/order.tpv.service.ts#compItemsInTx',
      'src/services/tpv/order.tpv.service.ts#createOrderWithItems',
      'src/services/tpv/order.tpv.service.ts#removeOrderItem',
      'src/services/tpv/order.tpv.service.ts#voidItems',
      'src/services/workOrders/contenido.ts#reescribirCuentaEnTx',
    ],
    proof: proof(
      REPARTO,
      'sincronizarRepartos',
      'agregar un artículo tras un % de cuenta re-deriva el importe como hoy y reescribe el reparto en la misma transacción',
    ),
  },
  // B2b T6b (R9, Codex r4 R4-1): los renglones que se borran o se anulan se llevan su IVA de la cabecera, con el tx y el candado
  // de quien los quita. La lista EXACTA de llamadores impide además que el evento del POS externo (`applyPosOrderItemEvent`)
  // la llame sin que alguien lo decida: ahí la cabecera la reescribe el POS (D8).
  'src/services/shared/repartoDescuentoTx.ts#retirarImpuestoDeRenglones': {
    class: 'CALLER_LOCKED',
    callers: ['src/services/tpv/order.tpv.service.ts#removeOrderItem', 'src/services/tpv/order.tpv.service.ts#voidItems'],
    proof: proof(REPARTO, 'retirarImpuestoDeRenglones', 'R9: borrar el ÚLTIMO artículo de una cuenta con IVA aparte deja el impuesto en 0'),
  },
  // Revisión final de B2 (Codex r1 P1): el descuento histórico de cabecera se congela en su fila antes de la primera fila nueva,
  // con el tx y el candado del escritor que la crea; desde B2c (R7-1) también antes de recortar o recalcular con los renglones
  // que cambian (borrar y anular, quitar promoción, las tres cortesías) y antes de quitar una fila desde el móvil. B2c F2: con
  // resto, además lee los renglones y crea los espejos de los descuentos de renglón viejos — por eso también necesita el candado.
  'src/services/shared/repartoDescuentoTx.ts#conservarDescuentoHistorico': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/shared/automaticosDelGrupoTx.ts#moverLoEnviadoAlClienteEnTx',
      'src/services/dashboard/discountEngine.service.ts#applyEvaluatedDiscount',
      'src/services/dashboard/discountEngine.service.ts#applyManualDiscount',
      // W7 A1, B (founder, 12-nov): quitar en la TPV recalcula como el móvil y conserva antes el resto histórico (R7-1).
      'src/services/dashboard/discountEngine.service.ts#removeDiscountFromOrder',
      'src/services/mobile/comp-item.mobile.service.ts#compOrderItemInTransaction',
      'src/services/mobile/comp-item.mobile.service.ts#compWholeOrderInTransaction',
      'src/services/mobile/loyalty.mobile.service.ts#redeemPointsToOrderInTransaction',
      'src/services/mobile/order.mobile.service.ts#applyOrderDiscountInTransaction',
      'src/services/mobile/order.mobile.service.ts#removeOrderDiscountInTransaction',
      // Permisos 4e-5 (hz:1c2e2347:D7): poner un cobro por servicio recalcula desde las filas; antes congela el resto histórico.
      'src/services/mobile/service-charge.mobile.service.ts#applyServiceChargeInTransaction',
      'src/services/promotions/promotion.service.ts#removePromotionFromOrder',
      'src/services/tpv/discount.tpv.service.ts#applyCouponCode',
      'src/services/online-ordering/beneficios.service.ts#aplicarCuponEnTx',
      // hz:3d4be3d8:D3: la primera fila de un descuento automático en la ronda.
      'src/services/tpv/order.tpv.service.ts#addItemsToOrder',
      'src/services/tpv/order.tpv.service.ts#applyDiscount',
      'src/services/tpv/order.tpv.service.ts#compItemsInTx',
      'src/services/tpv/order.tpv.service.ts#removeOrderItem',
      'src/services/tpv/order.tpv.service.ts#voidItems',
      // Rumbo A del combo (hz:ca384958:D3): la fila del premio salió de canjearPremioEnTx (ver «El canje del premio: la cadena»).
      'src/services/wallet/redeemStampReward.service.ts#escribirLaFilaDelPremioEnTx',
    ],
    proof: proof(
      REPARTO,
      'conservarDescuentoHistorico',
      '🔴 P1 antes/después: $20 HISTÓRICOS de cabecera sobreviven al applyDiscount heredado y a agregar un artículo ($30/$120; B2 $10/$140)',
    ),
  },
  // B2 T7 (R3-2): quitar una fila espejo limpia su renglón, con el tx y el candado de quien quita.
  'src/services/shared/repartoDescuentoTx.ts#revertirDescuentoDelRenglon': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/shared/automaticosDelGrupoTx.ts#moverLoEnviadoAlClienteEnTx',
      'src/services/mobile/order.mobile.service.ts#removeOrderDiscountInTransaction',
      'src/services/dashboard/discountEngine.service.ts#removeDiscountFromOrder',
    ],
    proof: proof(
      REPARTO,
      'revertirDescuentoDelRenglon',
      'quitar un descuento de artículo deja el renglón sin descuento y la cuenta cobra completo (móvil)',
    ),
  },
  // hz:2eb4740a:D14: al cambiar al cliente de una mesa, lo ya enviado cambia de descuento automático; vuelve a tomar la cuenta (COBRO) antes de
  // escribir, aunque quien la llama ya la tenga.
  'src/services/shared/automaticosDelGrupoTx.ts#moverLoEnviadoAlClienteEnTx': {
    class: 'LOCKED',
    lock: LOCK,
    proof: proof(
      GRUPO_EN_MESAS,
      'attachCustomerToOrder',
      'dos cambios de cliente en la misma cuenta: el segundo espera y decide con lo que dejó el primero',
    ),
  },
  // hz:2eb4740a:D16: al quitar una cortesía vuelve al renglón el descuento que ella tapó; lo usan los dos «Quitar» y dar otra cortesía, con
  // la cuenta tomada.
  'src/services/shared/descuentoTapado.ts#reponerLoTapadoEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/dashboard/discountEngine.service.ts#removeDiscountFromOrder',
      'src/services/mobile/order.mobile.service.ts#removeOrderDiscountInTransaction',
      'src/services/tpv/order.tpv.service.ts#compItemsInTx',
    ],
    proof: proof(QUITAR_CORTESIA, 'compItems', 'la promoción terminó y la apagaron: vuelve igual'),
  },
  // hz:2eb4740a:D16: los descuentos de la cuenta sin sus cortesías, dentro del reparto de una de ellas; no mueve importe ni IVA.
  'src/services/shared/repartoDescuentoTx.ts#guardarLaMesaEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/mobile/order.mobile.service.ts#quitarDescuentosDeOtraClientaEnTx',
      'src/services/shared/descuentoTapado.ts#reponerLoTapadoEnTx',
      'src/services/shared/repartoDescuentoTx.ts#recortarDescuentosDeRenglones',
      'src/services/shared/repartoDescuentoTx.ts#sincronizarRepartos',
      'src/services/tpv/order.tpv.service.ts#compItemsInTx',
    ],
    proof: proof(QUITAR_CORTESIA, 'compItems', 'la clienta se va y regresa: su descuento exclusivo se fue con ella'),
  },
  // B2c T1 (P4, P5): recorta o retira las filas dirigidas a los renglones que salen o se regalan, y devuelve su reducción de
  // impuesto a `Order.taxAmount`, con el tx y el candado de quien los toca. Llamadores: borrar y anular (T2), quitar promoción
  // (T3) y las tres cortesías (T4).
  'src/services/shared/repartoDescuentoTx.ts#recortarDescuentosDeRenglones': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/mobile/comp-item.mobile.service.ts#compOrderItemInTransaction',
      'src/services/mobile/comp-item.mobile.service.ts#compWholeOrderInTransaction',
      'src/services/promotions/promotion.service.ts#removePromotionFromOrder',
      'src/services/tpv/order.tpv.service.ts#compItemsInTx',
      'src/services/tpv/order.tpv.service.ts#removeOrderItem',
      'src/services/tpv/order.tpv.service.ts#voidItems',
    ],
    proof: proof(
      REPARTO,
      'recortarDescuentosDeRenglones',
      '🔴 P4: borrar un artículo con su propio descuento ya no deja ese descuento sobre los demás',
    ),
  },
  // B2c T5 (P5): las filas ESPEJO de los descuentos de artículo del vale, con la transacción de quien abre el vale (creación
  // privada) o le agrega renglones (bajo el candado de la orden).
  'src/services/mobile/areaTicket.mobile.service.ts#crearEspejosDelVale': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/mobile/areaTicket.mobile.service.ts#addAreaTicketItems',
      'src/services/mobile/areaTicket.mobile.service.ts#openAreaTicket',
    ],
    proof: proof(
      'tests/unit/services/mobile/areaTicket.mobile.service.test.ts',
      'orderDiscount.create',
      'abrir un vale con descuento de artículo crea su fila ESPEJO',
      'el renglón nuevo con descuento de artículo trae su fila ESPEJO',
    ),
  },
  // Tarjeta na24531d: las filas ESPEJO marcadas del cobro de vales V7 (renglones de vale y sueltos de la caja), con la transacción de
  // quien crea la venta (creación privada, sesión y vales bloqueados).
  'src/services/mobile/areaTicketV7.mobile.service.ts#crearEspejosDeLosVales': {
    class: 'CALLER_LOCKED',
    callers: ['src/services/mobile/areaTicketV7.mobile.service.ts#materializeAreaTicketCheckout'],
    proof: proof(
      'tests/unit/services/mobile/areaTicketV7.espejo-descuentos.test.ts',
      'orderDiscount.create',
      '🔴 un renglón del vale con 10 % ⇒ su fila espejo MARCADA, a nombre de quien emitió el vale',
      '🔴 Codex r3 #5: la llave es (descuento, área, emisor): dos áreas ⇒ dos filas; la misma área con dos emisores ⇒ dos filas',
    ),
  },
  'src/services/mobile/areaTicketV7.mobile.service.ts#crearEspejosDeLosSueltos': {
    class: 'CALLER_LOCKED',
    callers: ['src/services/mobile/areaTicketV7.mobile.service.ts#materializeAreaTicketCheckout'],
    proof: proof(
      'tests/unit/services/mobile/areaTicketV7.espejo-descuentos.test.ts',
      'orderDiscount.create',
      '🔴 el producto suelto de la caja con descuento y motivo ⇒ su fila espejo marcada con el motivo, a nombre de la caja',
      '🔴 Codex r3 #3: tres sueltos con el mismo descuento y sin motivo ⇒ UNA fila; motivos distintos ⇒ una fila por motivo',
    ),
  },
  // D19 (founder 10-nov «A»): el reembolso de un abono de una cuenta que todavía debía reescribe pagado/total/lo que falta. Lo
  // llaman sólo los dos núcleos que escriben un REFUND colgado de una cuenta, con la cuenta ya bloqueada.
  'src/services/shared/saldoReabiertoAlReembolsar.ts#fijarSaldoReabiertoEnTx': {
    class: 'CALLER_LOCKED',
    callers: ['src/services/dashboard/refund.dashboard.service.ts#writeRefundInTx', 'src/services/tpv/refund.tpv.service.ts#recordRefund'],
    proof: proof(
      'tests/integration/payments/abonoDevueltoVuelveADeberse.integration.test.ts',
      'issueRefund',
      '🔴 el panel devuelve el abono de $50: la cuenta vuelve a deber $100, guardado y calculado',
    ),
  },
  // hz:cf2c4372:D4 (Task 4): una parte de un cargo separado cobra la suma de sus renglones vivos; la escriben los dos recalculadores,
  // con el tx y el candado de quien los llama.
  'src/services/shared/cargoPorRenglones.ts#guardarCargoPorRenglonesEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/mobile/comp-item.mobile.service.ts#recalculateOrderTotals',
      'src/services/shared/serviceCharges.ts#recalcularCargosPorServicio',
    ],
    proof: proof(
      'tests/integration/mobile/separarCuentaDespues.int.test.ts',
      'voidItems',
      'anular el Pozole en «Mesa 4 - 2» queda $39.60 y su fila de servicio guarda amount 3.60',
    ),
  },
  // hz:cf2c4372:D4 (T-S): el camino de regreso de una cuenta separada; las dos corren dentro de mergeOrders, con las dos cuentas tomadas.
  'src/services/mobile/separarCuenta/unirPartes.ts#fundirPartesEnTx': {
    class: 'CALLER_LOCKED',
    callers: ['src/services/mobile/order.mobile.service.ts#mergeOrdersInTransaction'],
    proof: proof(
      'tests/integration/mobile/deshacerSeparacion.int.test.ts',
      'mergeOrders',
      'juntar con IVA aparte vuelve a 3.85 y 34.65',
      'juntar conserva el servicio: 10.80 + 11.70 = 22.50 en una fila con 3 renglones',
    ),
  },
  // hz:3d4be3d8:D3: el descuento de un producto cambia de cuenta con él; las tres ya tienen tomada la cuenta de la que sale.
  'src/services/mobile/separarCuenta/espejoDeUnRenglon.ts#mudarDeCuentaEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/mobile/order.mobile.service.ts#mergeOrdersInTransaction',
      'src/services/mobile/order.mobile.service.ts#splitOrderBySeatInTransaction',
      'src/services/mobile/order.mobile.service.ts#splitOrderItemsInTransaction',
    ],
    proof: [
      ...proof(PRODUCTO, 'splitOrderItems', 'con IVA aparte, cada cuenta se lleva el IVA y el descuento de sus productos'),
      ...proof(PRODUCTO, 'splitOrderBySeat', 'con IVA aparte, los puestos suman el total de antes'),
      ...proof(PRODUCTO, 'mergeOrders', 'con IVA aparte, el total es la suma de los dos'),
    ],
  },
  'src/services/mobile/separarCuenta/espejoDeUnRenglon.ts#noRebajarDosVecesEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/shared/automaticosDelGrupoTx.ts#moverLoEnviadoAlClienteEnTx',
      'src/services/mobile/order.mobile.service.ts#mergeOrdersInTransaction',
      'src/services/shared/descuentoTapado.ts#reponerLoTapadoEnTx',
      'src/services/tpv/order.tpv.service.ts#addItemsToOrder',
    ],
    proof: [
      ...proof(EN_MESAS, 'mergeOrders', 'al juntar una cuenta que ya traía el suyo, tampoco se rebaja dos veces'),
      ...proof(EN_MESAS, 'addItemsToOrder', 'la TERMINAL vuelve a mandar su carrito con otra cantidad: la de mano sigue sin cubrirlo'),
    ],
  },
  // hz:2eb4740a:D14: los dos «Quitar» anotan en el producto cuál le quitaron. No mueve dinero.
  'src/services/mobile/separarCuenta/espejoDeUnRenglon.ts#recordarQueSeQuitoEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/dashboard/discountEngine.service.ts#removeDiscountFromOrder',
      'src/services/mobile/order.mobile.service.ts#removeOrderDiscountInTransaction',
    ],
    proof: proof(EN_MESAS, 'removeOrderDiscount', 'cada producto recuerda el suyo, una sola vez, y se lo lleva a la cuenta separada'),
  },
  'src/services/mobile/separarCuenta/unirPartes.ts#reponerLoDeAntesEnTx': {
    class: 'CALLER_LOCKED',
    callers: ['src/services/mobile/order.mobile.service.ts#mergeOrdersInTransaction'],
    proof: proof(
      'tests/integration/mobile/deshacerSeparacion.int.test.ts',
      'mergeOrders',
      'con IVA aparte vuelve el IVA de antes, sin tocar un centavo',
      'deshacer tras agregar un producto o borrar el descuento en el catálogo contesta 409 y no borra nada',
    ),
  },
  'src/services/shared/serviceCharges.ts#recalcularCargosPorServicio': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/dashboard/discountEngine.service.ts#applyEvaluatedDiscount',
      'src/services/dashboard/discountEngine.service.ts#applyManualDiscount',
      'src/services/dashboard/discountEngine.service.ts#removeDiscountFromOrder',
      'src/services/tpv/discount.tpv.service.ts#applyCouponCode',
      'src/services/online-ordering/beneficios.service.ts#aplicarCuponEnTx',
      'src/services/tpv/order.tpv.service.ts#addItemsToOrder',
      'src/services/tpv/order.tpv.service.ts#applyDiscount',
      'src/services/tpv/order.tpv.service.ts#compItemsInTx',
      'src/services/tpv/order.tpv.service.ts#removeOrderItem',
      'src/services/tpv/order.tpv.service.ts#voidItems',
    ],
    proof: T3('applyCouponCode'),
  },
  // ── Mobile courtesies, charges and merge (T1) ───────────────────────────────────────────────
  'src/services/mobile/comp-item.mobile.service.ts#compOrderItemInTransaction': { class: 'LOCKED', lock: LOCK, proof: T1('compOrderItem') },
  'src/services/mobile/comp-item.mobile.service.ts#compWholeOrderInTransaction': {
    class: 'LOCKED',
    lock: LOCK,
    proof: T1('compWholeOrder'),
  },
  'src/services/mobile/service-charge.mobile.service.ts#applyServiceChargeInTransaction': {
    class: 'LOCKED',
    lock: ['requireOpenOrder('],
    proof: T1('applyServiceCharge'),
  },
  'src/services/mobile/service-charge.mobile.service.ts#removeServiceChargeInTransaction': {
    class: 'LOCKED',
    lock: ['requireOpenOrder('],
    proof: T1('removeServiceCharge'),
  },
  'src/services/mobile/service-charge.mobile.service.ts#syncAutomaticServiceChargesInTransaction': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/mobile/service-charge.mobile.service.ts#syncAutomaticServiceCharges',
      'src/services/mobile/order.mobile.service.ts#mergeOrdersInTransaction',
      'src/services/mobile/order.mobile.service.ts#updateOrderDetailsInTransaction',
      // D3 (Codex r8 #2, hz:bfdfe409:D3): la ronda del POS sincroniza el cargo automático dentro de su transacción, ya con el candado.
      'src/services/tpv/order.tpv.service.ts#addItemsToOrder',
    ],
    proof: T1('syncAutomaticServiceCharges'),
  },
  'src/services/mobile/order.mobile.service.ts#mergeOrdersInTransaction': {
    class: 'LOCKED',
    lock: ['lockTableOrderScope('],
    proof: proof(MOBILE_T1, 'mergeOrders', 'merge rereads source membership after waiting'),
  },
  'src/services/mobile/order.mobile.service.ts#updateOrderDetailsInTransaction': {
    class: 'METADATA',
    reason:
      'Opaque data map carries only customerName/specialRequests/covers/type/customerId. Only a covers change composes money, and it does so under lockExistingOrderForPayment through syncAutomaticServiceCharges with the same tx (T1).',
  },
  // ── Mobile discounts, splits, promotions and redemptions (T4) ───────────────────────────────
  'src/services/mobile/comp-item.mobile.service.ts#recalculateOrderTotals': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/shared/automaticosDelGrupoTx.ts#moverLoEnviadoAlClienteEnTx',
      'src/services/mobile/comp-item.mobile.service.ts#compOrderItemInTransaction',
      'src/services/mobile/comp-item.mobile.service.ts#compWholeOrderInTransaction',
      'src/services/mobile/loyalty.mobile.service.ts#redeemPointsToOrderInTransaction',
      'src/services/mobile/order.mobile.service.ts#applyOrderDiscountInTransaction',
      'src/services/mobile/order.mobile.service.ts#mergeOrdersInTransaction',
      'src/services/mobile/order.mobile.service.ts#removeOrderDiscountInTransaction',
      'src/services/mobile/order.mobile.service.ts#splitOrderBySeatInTransaction',
      'src/services/mobile/order.mobile.service.ts#splitOrderItemsInTransaction',
      'src/services/mobile/service-charge.mobile.service.ts#applyServiceChargeInTransaction',
      'src/services/mobile/service-charge.mobile.service.ts#removeServiceChargeInTransaction',
      'src/services/mobile/service-charge.mobile.service.ts#syncAutomaticServiceChargesInTransaction',
      'src/services/promotions/promotion.service.ts#applyPromotionInTransaction',
      'src/services/promotions/promotion.service.ts#removePromotionFromOrder',
      // Rumbo A del combo (hz:ca384958:D3): el recálculo del premio salió de canjearPremioEnTx (ver «El canje del premio: la cadena»).
      'src/services/wallet/redeemStampReward.service.ts#escribirLaFilaDelPremioEnTx',
    ],
    proof: T4('applyOrderDiscount'),
  },
  'src/services/mobile/order.mobile.service.ts#applyOrderDiscountInTransaction': {
    class: 'LOCKED',
    lock: LOCK,
    proof: T4('applyOrderDiscount'),
  },
  'src/services/mobile/order.mobile.service.ts#removeOrderDiscountInTransaction': {
    class: 'LOCKED',
    lock: LOCK,
    proof: T4('removeOrderDiscount'),
  },
  'src/services/mobile/order.mobile.service.ts#splitOrderItemsInTransaction': {
    class: 'LOCKED',
    lock: ['lockTableOrderScope('],
    proof: [...T4('splitOrderItems'), ...proof(MOBILE_T4, 'splitOrderItems', 'split writers take the Venue before the source Order')],
  },
  'src/services/mobile/order.mobile.service.ts#splitOrderBySeatInTransaction': {
    class: 'LOCKED',
    lock: ['lockTableOrderScope('],
    proof: [...T4('splitOrderBySeat'), ...proof(MOBILE_T4, 'splitOrderBySeat', 'split writers take the Venue before the source Order')],
  },
  'src/services/promotions/promotion.service.ts#applyPromotionInTransaction': {
    class: 'LOCKED',
    lock: LOCK,
    proof: [...T4('applyPromotionToOrder'), ...proof(CAPTURE, 'applyPromotionToOrder', 'freezes the complete operation')],
  },
  'src/services/promotions/promotion.service.ts#removePromotionFromOrder': {
    class: 'LOCKED',
    lock: LOCK,
    proof: T4('removePromotionFromOrder'),
  },
  'src/services/mobile/loyalty.mobile.service.ts#redeemPointsToOrderInTransaction': {
    class: 'LOCKED',
    lock: LOCK,
    proof: T4('redeemPointsToOrder'),
  },
  // Rumbo A del combo (hz:ca384958:D3): el canje se partió en leerElCanjeEnTx (candado fuerte de la cuenta y sus rechazos) →
  // calcularElCanjeEnTx → esta fila con su recálculo. Sus dos llamadores (el canje y su simulacro de la cotización) llaman ANTES a
  // calcularElCanjeEnTx en la misma transacción; su parámetro es ese resultado. La cadena la fija «El canje del premio: la cadena».
  'src/services/wallet/redeemStampReward.service.ts#escribirLaFilaDelPremioEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/wallet/redeemStampReward.service.ts#canjearPremioEnTx',
      'src/services/wallet/redeemStampReward.service.ts#simularCanjeEnTx',
    ],
    proof: T4('redeemStampReward'),
  },
  'src/services/exchanges/exchangeTx.ts#createExchangeSaleInTx': {
    class: 'PRIVATE_CREATION',
    creates: ['.order.create('],
    note: 'La orden, sus piezas y los espejos de rebaja nacen en la misma transacción del cambio.',
  },
  // Tarjetas 1b S2b: el cuerpo de la transacción de `createOrderWithItems` se extrajo SIN cambiarlo (lo abren `createOrderWithItems`
  // y `payGiftCardOnNewOrder`, éste con el cobro con saldo en la MISMA transacción, Q58).
  'src/services/mobile/order.mobile.service.ts#crearVentaDeMostradorEnTx': {
    class: 'PRIVATE_CREATION',
    creates: ['.order.create('],
    note: 'T4-R1: promotions and the reaffirmed money run inside the transaction that creates the order (no reader sees it without its combo)',
  },
  // hz:afea9bc6:D2: la fila «Cortesía» de una venta que nace en la misma transacción; la comparten «Cobrar» y la venta de vales.
  'src/services/mobile/order.mobile.service.ts#registrarCortesiasEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/mobile/areaTicketV7.mobile.service.ts#materializeAreaTicketCheckout',
      'src/services/mobile/order.mobile.service.ts#crearVentaDeMostradorEnTx',
    ],
    proof: proof(
      'tests/integration/area-tickets/area-ticket-v7-combo-en-la-venta.test.ts',
      'isCortesia',
      'cortesía de un producto suelto: no se cobra y deja su fila «Cortesía» fija y su bitácora',
    ),
  },
  // ── Area tickets and KDS line marks (T5) ────────────────────────────────────────────────────
  'src/services/mobile/areaTicket.mobile.service.ts#addAreaTicketItems': {
    class: 'LOCKED',
    lock: LOCK,
    proof: proof(
      MOBILE_T4,
      'addAreaTicketItems',
      'writer first: fiscal admission waits, then reads the new line, its modifier and the totals',
    ),
  },
  'src/services/delivery-channels/core/lineRemoval.service.ts#applyLineRemoval': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/delivery-channels/core/deliveryReconciliation.service.ts#reconcileDeliveryOrderFromProvider',
      'src/services/mobile/kdsOutOfStock.mobile.service.ts#enviarYAplicar',
    ],
    proof: proof(KDS, 'applyLineRemoval', 'the apply holds the Order until fiscal admission can read the complete removal'),
  },
  'src/services/delivery-channels/core/deliveryReconciliation.service.ts#reprecio': {
    class: 'CALLER_LOCKED',
    callers: ['src/services/delivery-channels/core/deliveryReconciliation.service.ts#reconcileDeliveryOrderFromProvider'],
    proof: proof(
      'tests/integration/delivery-channels/reconciliacionDinero.test.ts',
      'reconcileDeliveryOrderFromProvider',
      'la orden refleja al proveedor',
    ),
  },
  'src/services/delivery-channels/core/deliveryOrderIngestion.service.ts#ingestDeliveryOrder': {
    class: 'PRIVATE_CREATION',
    creates: ['.order.upsert(', 'if (esNueva)'],
    note: 'lines and modifiers only for a NEW order, in its creating transaction; the existing branch refreshes metadata only',
  },
  // ── Imported POS (T6) — serialized locally; upstream completeness is NOT resolved (Plan 6 activation blocker) ──
  'src/services/pos-sync/posSyncOrder.service.ts#processPosOrderEvent': {
    class: 'LOCKED',
    lock: LOCK,
    proof: proof(POS, 'processPosOrderEvent', 'fiscal capture arriving while a header event holds the Order sees the whole event'),
    note: 'imported header money is authoritative and never recomputed; see the §14 characterization in the same suite',
  },
  'src/services/pos-sync/posSyncOrderItem.service.ts#applyPosOrderItemEvent': {
    class: 'LOCKED',
    lock: LOCK,
    proof: [
      ...proof(POS, 'processPosOrderItemEvent', 'fiscal capture arriving while a line event holds the Order sees the finished line'),
      ...proof(CAPTURE, 'processPosOrderItemEvent', 'freezes the complete operation'),
    ],
  },
  // ── Payment lanes (pre-existing, unchanged by Plan 3b; lock order guarded by the payment inventory) ──
  // Tarea A7: la escritura de la Order se movió al núcleo `registrarAbonoEnTx`; `payCashOrder` sigue ABRIENDO la
  // transacción con el presupuesto único (ORDER_LOCK_TRANSACTIONS) y el núcleo toma el candado (helper de candado).
  'src/services/mobile/order.mobile.service.ts#registrarAbonoEnTx': {
    class: 'LOCKED',
    lock: LOCK,
    proof: PAYMENT_LANE('registrarAbonoEnTx'),
  },
  'src/services/dashboard/order.dashboard.service.ts#settleOrder': { class: 'LOCKED', lock: LOCK, proof: PAYMENT_LANE('settleOrder') },
  // D2 (24-oct): corregir el importe de una venta verificada mueve la cuenta. `editOrgSaleVerification` toma la cuenta con
  // `lockExistingOrderForPayment` ANTES que el cobro y llama a este escritor dentro de la misma transacción.
  'src/services/dashboard/sale-verification.org.dashboard.service.ts#moverCuentaAlImporte': {
    class: 'CALLER_LOCKED',
    callers: ['src/services/dashboard/sale-verification.org.dashboard.service.ts#editOrgSaleVerification'],
    proof: proof(
      'tests/integration/payments/ventaCorregidaMueveLaCuenta.integration.test.ts',
      'editOrgSaleVerification',
      'EDITOR PRIMERO · con la corrección en curso la cuenta está TOMADA',
      'OTRO PRIMERO · si otro escritor tiene la cuenta y le agrega un cobro, la corrección espera, relee y responde 409',
    ),
  },
  'src/services/dashboard/manualPayment.service.ts#createManualPayment': {
    class: 'LOCKED',
    lock: LOCK,
    proof: PAYMENT_LANE('createManualPayment'),
  },
  'src/services/dashboard/customer.dashboard.service.ts#settleCustomerBalance': {
    class: 'LOCKED',
    lock: ['lockOrdersForUpdate('],
    proof: proof(PAYMENT_GUARD, 'settleCustomerBalance', 'adquiere el conjunto estable completo de Orders antes de cualquier Shift'),
  },
  'src/services/b4bit/b4bit.service.ts#settleOrderForConfirmedCryptoPayment': {
    class: 'LOCKED',
    lock: ['completeAndAttributeB4BitPaymentInTx('],
    proof: PAYMENT_LANE('completeAndAttributeB4BitPaymentInTx'),
  },
  'src/services/mobile/areaTicketV7.mobile.service.ts#finalizeAreaTicketPaymentInTransaction': {
    class: 'LOCKED',
    lock: ['FROM "AreaTicketCheckoutSession"', 'FROM "Order" WHERE id = ${input.orderId} AND "venueId" = ${input.venueId} FOR UPDATE'],
    proof: proof(PAYMENT_GUARD, 'areaTicketPayment.lockAreaTicketCheckoutHierarchy', 'preservan session → tickets → Order → Shift'),
  },
  'src/services/tpv/payment.tpv.service.ts#settleStandalonePaymentInTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/tpv/payment.tpv.service.ts#recordOrderPayment',
      'src/services/exchanges/exchangeTx.ts#finishExchangeInTx',
      // hz:fa9494ad:D14: the arrival account, created by this same transaction (its own insert holds the row).
      'src/services/reservation/createOrderFromReservation.ts#createOrderFromReservation',
      'src/services/workOrders/contenido.ts#cerrarSinCobroEnTx',
    ],
    proof: [
      ...PAYMENT_LANE('recordOrderPayment'),
      ...proof(
        'tests/integration/exchanges/exchangeCardSettle.integration.test.ts',
        'settleStandalonePaymentInTx',
        'recovers the pending SALE posting of an already paid R=0 order without another charge or deduction',
      ),
    ],
  },
  'src/services/tpv/payment.tpv.service.ts#updateOrderTotalsForStandalonePayment': {
    class: 'LOCKED',
    lock: ['lockExistingOrderForPayment(', 'standaloneTotalsInputs('],
    proof: [
      // The lock, on real PostgreSQL: a writer blocked after the reread; the capture waits for it and it for the capture.
      ...proof(
        RECONCILE,
        'reconcileOrderFromPayments',
        'a line arriving while the repair pass holds the Order waits for it, then sees the committed PAID and is refused',
      ),
      ...proof(CAPTURE, 'reconcileOrderFromPayments', 'freezes the complete operation', 'capture first: a later writer waits'),
      // The reread, the one rerun and the skip.
      ...proof(
        RECONCILE,
        'reconcileOrderFromPayments',
        'a line added while the repair pass computes is not overwritten by its stale totals',
        'a second change during the rerun leaves the order as that writer committed it, and warns',
      ),
      ...proof(
        'tests/unit/services/tpv/payment.reconcileFromPayments.test.ts',
        'reconcileOrderFromPayments',
        'takes the Order lock on the transaction, rereads under it, and only then writes',
        'inputs changed again during the rerun: writes nothing and warns',
      ),
    ],
    note: 'Direct branch (paid-order sweep, recordOrderPayment without in-tx settlement): Order lock, reread of the inputs, one rerun on a change, then skip + warn (Ruling T7-R1).',
  },
  'src/services/mobile/areaTicketV7.mobile.service.ts#materializeAreaTicketCheckout': {
    class: 'PRIVATE_CREATION',
    creates: ['.order.create('],
    note: 'checkout session and tickets are locked first; the new Order and its lines are created in that transaction',
  },
  'src/services/reservation/createOrderFromReservation.ts#createOrderFromReservation': {
    class: 'PRIVATE_CREATION',
    creates: ['.order.create('],
    note: 'runs on the caller transaction; the Order, lines and modifiers are new',
  },
  'src/services/dashboard/manualSale.service.ts#createOneManualSale': {
    class: 'PRIVATE_CREATION',
    creates: ['.order.create('],
    note: 'retroactive manual sale: new Order and line in one transaction',
  },
  // Descuento en ligas de pago (spec 2026-10-24): la venta de la liga nace con su fila de descuento de cuenta en la misma transacción.
  'src/services/dashboard/paymentLink.service.ts#completeCharge': {
    class: 'PRIVATE_CREATION',
    creates: ['.order.create('],
    note: 'paid link: new Order, lines and its link-discount row (synced) in one transaction',
  },
  'src/services/dashboard/paymentLink.service.ts#finalizeMercadoPagoCheckout': {
    class: 'PRIVATE_CREATION',
    creates: ['.order.create('],
    note: 'paid link: new Order, lines and its link-discount row (synced) in one transaction',
  },
  'src/services/dashboard/paymentLink.service.ts#finalizePaymentLinkCheckout': {
    class: 'PRIVATE_CREATION',
    creates: ['.order.create('],
    note: 'paid link: new Order, lines and its link-discount row (synced) in one transaction',
  },
  // Tienda híbrida S9 (P2-5): al anular un folio, sus filas de beneficio quedan como cortesía del MISMO importe, IVA y reparto.
  'src/services/online-ordering/cortesiaDeFolio.ts#convertirBeneficiosEnCortesiaEnTx': {
    class: 'EXCLUDED',
    reason:
      'converts the benefit rows of an online-order account being cancelled into a same-amount courtesy (same amount, taxReduction and reparto; only type FIXED_AMOUNT, value = amount and the links change): no amount of the account moves, so the documentary capture reads the same totals',
    residual:
      'runs only inside devolverCanjesDeVentaAnuladaEnTx, under the Order lock of the cancelling writer (orderCancelWriters, PROTEGIDA)',
  },
  // hz:e82938e1:D24: la anulación sin cobro devuelve el uso que su descuento de cuenta sumó y le quita la marca a la fila.
  'src/services/shared/usoDelDescuento.ts#devolverUsosMarcadosEnTx': {
    class: 'EXCLUDED',
    reason:
      'only flips the bookkeeping flag usoContado of the account discount rows (and lowers Discount.currentUses): amount, taxReduction and reparto are untouched, so the documentary capture reads the same totals',
    residual:
      'with soltarMarca runs only inside devolverCanjesDeVentaAnuladaEnTx, under the Order lock of the cancelling writer (orderCancelWriters, PROTEGIDA); without it (the empty-order sweep) it writes no OrderDiscount row',
  },
  // hz:cf2c4372:D4 (T-S): la parte de una aplicación separada que sale pasa su marca a la hermana que sigue descontando, o la devuelve.
  'src/services/shared/usoDelDescuento.ts#salidaDeLaParteEnTx': {
    class: 'EXCLUDED',
    reason:
      'only flips the bookkeeping flags usoContado / usoDevueltoAlAnular of the parts of one split discount application: amount, taxReduction and reparto are untouched, so the documentary capture reads the same totals',
    residual:
      'runs with the Discount row already taken (tomarFilas), from the cancel/delete sweep of devolverUsosMarcadosEnTx and from removing one row (mobile and engine), all under the Order lock of their writer',
  },
  // hz:b0c28cec:D17: la fila del importe libre recibe el id de su descuento del catálogo después de contar su uso.
  'src/services/shared/usoDelDescuento.ts#etiquetarFilaDelImporteLibreEnTx': {
    class: 'EXCLUDED',
    reason:
      'only sets discountId and isManual=false on the account discount row of «Otro importe» (its name was already written at creation): amount, taxReduction and reparto are untouched, so the documentary capture reads the same totals',
    residual: 'runs only from terminarVentaDeMostrador right after the sale it just created, once its catalog use was counted',
  },
  // D24 (Codex r1 #4a, r2 #5): la cuenta que se anula suelta la marca de las filas cuyo descuento ya no está en el catálogo.
  'src/services/shared/usoDelDescuento.ts#soltarMarcaDeFilasSinDescuentoEnTx': {
    class: 'EXCLUDED',
    reason:
      'only flips the bookkeeping flag usoContado of account discount rows whose catalog discount was deleted: amount, taxReduction and reparto are untouched, so the documentary capture reads the same totals',
    residual:
      'runs only inside devolverCanjesDeVentaAnuladaEnTx, under the Order lock of the cancelling writer (orderCancelWriters, PROTEGIDA)',
  },
  // Tienda híbrida S11 (P2-4): el folio que un beneficio dejó en $0 se cierra pagado sin cobro, en la transacción de quien YA tiene la
  // cuenta: la que la acaba de crear (crearCuentaEnTx, el cuerpo de createOnlineOrder que F12 comparte con «Ya llegó») o la aceptación
  // de «Mi equipo» (casTransition, tras casTransitionInTx).
  'src/services/online-ordering/folios.service.ts#cerrarFolioEnCeroEnTx': {
    class: 'CALLER_LOCKED',
    callers: [
      'src/services/online-ordering/order.service.ts#crearCuentaEnTx',
      'src/services/online-ordering/transitions.service.ts#acceptWithoutCapture',
    ],
    proof: proof(
      'tests/integration/online-ordering/canjeEnElFolio.integration.test.ts',
      'cerrarFolioEnCeroEnTx',
      '«Nadie» en $0 por un premio ⇒ PAID sin Payment, «Por entregar», comanda marcada, vale, cupón canjeado y sin loyaltyEligibleAt',
    ),
  },
  // Pedidos en línea (plan 1a, R1/R22): la máquina de estados mueve `Order.status` bajo el candado de la orden, tras releerla.
  'src/services/online-ordering/transitions.service.ts#casTransitionInTx': {
    class: 'LOCKED',
    lock: LOCK,
    proof: proof(
      ONLINE,
      'casTransition',
      'el cobro real deja la orden cobrada y aceptar, listo y entregar no la reabren',
      'vencer o rechazar un pedido ya cobrado no cancela la venta, y aceptarlo sigue posible',
    ),
  },
  // Pedidos en línea fase 2 (T6): la captura de la tarjeta marca la cuenta PAID y la acepta bajo el candado de la orden, tras releerla.
  'src/services/online-ordering/card/capture.service.ts#finishCapture': {
    class: 'LOCKED',
    lock: LOCK,
    proof: proof(
      CARD,
      'acceptOnlineOrder',
      'aceptar captura una vez y deja la cuenta pagada y aceptada',
      'doble aceptar en paralelo captura una sola vez',
    ),
  },
  // r2 R1: la liberación que encuentra el cobro hecho a mano en Stripe registra el Payment y deja la cuenta PAID (sin reabrirla ni
  // aceptarla) bajo el candado de la orden; el CAS del cargo RELEASING → CAPTURED decide al único que escribe.
  'src/services/online-ordering/card/release.service.ts#recordCapturedOutsideOnRelease': {
    class: 'LOCKED',
    lock: LOCK,
    proof: proof(
      CARD,
      'rejectOnlineOrder',
      'r2 R1: rechazar un pedido cuya tarjeta ya se cobró a mano → registra el cobro (CAPTURED, un Payment), anomalía y alerta UNA vez',
      'r2 R1: dos liberaciones a la vez del mismo cargo cobrado a mano → un solo Payment, una anomalía, una alerta',
    ),
  },
  // ── Fiscal sealing: runs inside the capture/cancel transaction that already holds the Order ──
  'src/services/fiscal/sellosIva.ts#sellarRenglones': {
    class: 'EXCLUDED',
    reason:
      'fiscal sealing of OrderItem.ivaTratamiento for the captured lines, inside the reservation transaction that holds the Order lock',
  },
  'src/services/fiscal/sellosIva.ts#liberarSellosDe': {
    class: 'EXCLUDED',
    reason:
      'fiscal seal release of the document own lines (rejection/cancel/recapture), inside the fiscal transaction that holds the Order lock',
  },
  // ── Demo, cleanup and teardown ───────────────────────────────────────────────────────────────
  'src/services/dashboard/venue.dashboard.service.ts#deleteVenue': {
    class: 'EXCLUDED',
    reason: 'teardown of a LIVE_DEMO/TRIAL venue (real venues cannot be deleted: SAT retention); not an edit of a live sale',
    residual:
      'Venue FOR UPDATE, then OrderItems/modifiers BEFORE Orders: inverse to every Order→line writer (40P01 possible, PG aborts one tx, no corruption).',
  },
  'src/services/cleanup/liveDemoCleanup.service.ts#deleteVenueDataTx': {
    class: 'EXCLUDED',
    reason: 'teardown of a disposable LIVE_DEMO venue under Venue FOR UPDATE; refuses any non-LIVE_DEMO venue',
    residual: 'OrderItems deleted before Orders under the Venue lock: same inverse order as deleteVenue (40P01 possible, no corruption).',
  },
  'src/services/onboarding/demoCleanup.service.ts#cleanDemoData': {
    class: 'EXCLUDED',
    reason: 'wipes the transactional demo data of a venue converting from demo to real (KYC approval); never an edit of a live sale',
    residual: 'OrderItems deleted before Orders (inverse to Order→line writers; 40P01 possible against a writer in flight, no corruption).',
  },
  'src/services/onboarding/demoSeed.service.ts#seedOrders': {
    class: 'EXCLUDED',
    reason: 'synthetic onboarding orders created with their lines; never a live sale',
  },
  'src/services/demo/negociosDemo.service.ts#seedHistory': {
    class: 'EXCLUDED',
    reason: 'synthetic orders of the sales-demo venues, created with their lines; never a live sale',
  },
  // develop f97a82b1 (28-sep): the delete moved to runOnce and now rereads the rule under the canonical Order lock.
  'src/jobs/abandoned-orders-cleanup.job.ts#AbandonedOrdersCleanupJob.runOnce': {
    class: 'EXCLUDED',
    reason:
      'deletes old TAKEOUT orders that are PENDING with zero lines and no payments, rechecked one by one under lockExistingOrderForPayment; nothing invoiceable is ever deleted',
  },
  // KDS stage 3 (develop): stamps OrderItem.sentToKitchenAt and clears Order.kitchenPendingAt; no money, no line content.
  'src/services/kds/kitchenTicketAuthoring.service.ts#authorKitchenTickets': {
    class: 'METADATA',
    reason: 'kitchen ticket authoring: sentToKitchenAt stamp on lines and the kitchenPendingAt marker on the order',
  },
  // D1 (21-oct, tablero hz:11d84b54:D1): re-cobrar el vale de una venta CANCELADA. Bajo el candado de esa Order (sesión → vales →
  // Order), sólo en una cuenta CANCELLED/DELETED, mueve el vínculo único del vale a la procedencia; no toca dinero ni el contenido.
  'src/services/mobile/areaTicketV7.mobile.service.ts#soltarValesDeCuentasCanceladas': {
    class: 'METADATA',
    reason: 'vale provenance: areaTicketLineId → releasedAreaTicketLineId on a CANCELLED order line, under its Order lock; no money',
  },
}

/** Functions that are not fiscal writers themselves but hold the Order lock for a CALLER_LOCKED helper. */
const LOCK_HOLDERS: Record<string, string[]> = {
  // D19: el núcleo del reembolso bloquea la cuenta en `bloquearCobroParaReembolso` (Order FOR UPDATE, luego el cobro), o recibe ese
  // mismo bloqueo ya tomado por quien llama (`bloqueado`).
  'src/services/dashboard/refund.dashboard.service.ts#writeRefundInTx': ['bloquearCobroParaReembolso('],
  'src/services/tpv/refund.tpv.service.ts#recordRefund': LOCK,
  'src/services/dashboard/sale-verification.org.dashboard.service.ts#editOrgSaleVerification': LOCK,
  'src/services/mobile/order.mobile.service.ts#updateOrderDetailsInTransaction': LOCK,
  'src/services/dashboard/discountEngine.service.ts#applyDiscountToOrderInTx': ['lockDiscountOrder('],
  'src/services/dashboard/discountEngine.service.ts#applyAutomaticDiscounts': ['lockDiscountOrder('],
  // S10 (P2-4): reciben el tx de quien YA tiene la cuenta: la bloqueó (applyAutomaticDiscounts, `lockDiscountOrder(`) o la acaba de
  // crear en esa misma transacción (cotizarConBeneficios, `crearCuentaDelPedidoEnTx(`). Sin candado propio: la cadena de llamadores
  // la fija «S10 · quien hereda la cuenta» (abajo).
  'src/services/dashboard/discountEngine.service.ts#aplicarDescuentosDelMotorEnTx': [],
  'src/services/online-ordering/beneficios.service.ts#aplicarBeneficiosEnTx': [],
  // hz:2eb4740a:D16: recibe la cuenta tomada de quien le cambia la clienta (también en «S10 · quien hereda la cuenta»).
  'src/services/mobile/order.mobile.service.ts#quitarDescuentosDeOtraClientaEnTx': [],
  // Rumbo A del combo (hz:ca384958:D3): el canje y su simulacro toman el candado al llamar a calcularElCanjeEnTx, que llama a
  // leerElCanjeEnTx (bloquearCuentaParaEditar en modo COBRO). «El canje del premio: la cadena» (abajo) fija los dos saltos.
  'src/services/wallet/redeemStampReward.service.ts#canjearPremioEnTx': ['calcularElCanjeEnTx('],
  'src/services/wallet/redeemStampReward.service.ts#simularCanjeEnTx': ['calcularElCanjeEnTx('],
  // D7: los dos que le pasan la cuenta a la cadena la acaban de crear en su misma transacción (nadie más la ve); «S10 · quien hereda
  // la cuenta» fija además que la crean ANTES de llamarla.
  'src/services/online-ordering/beneficios.service.ts#simularLaCadena': ['crearCuentaDelPedidoEnTx('],
  'src/services/online-ordering/order.service.ts#writeOnlineOrderInTx': ['crearCuentaDelPedidoEnTx('],
  // S11: el folio nace y se cierra en $0 en la MISMA transacción (la cuenta es nueva: nadie más la ve). F12: ese cuerpo es
  // crearCuentaEnTx, en la transacción de quien llama (createOnlineOrder y «Ya llegó», yaLlego.service.ts).
  'src/services/online-ordering/order.service.ts#crearCuentaEnTx': ['writeOnlineOrderInTx(', 'cerrarFolioEnCeroEnTx('],
  // S11 (R6): la aceptación de «Mi equipo» cierra el $0 en su afterCas, después de casTransitionInTx (candado de la orden).
  'src/services/online-ordering/transitions.service.ts#acceptWithoutCapture': ['casTransition(', 'cerrarFolioEnCeroEnTx('],
  'src/services/mobile/service-charge.mobile.service.ts#syncAutomaticServiceCharges': LOCK,
  'src/services/delivery-channels/core/deliveryReconciliation.service.ts#reconcileDeliveryOrderFromProvider': [
    'withDeliveryOrderLockConReintento(',
    ...LOCK,
  ],
  'src/services/mobile/kdsOutOfStock.mobile.service.ts#enviarYAplicar': ['withDeliveryOrderLock(', ...LOCK],
  'src/services/tpv/payment.tpv.service.ts#recordOrderPayment': LOCK,
  // C06/C09: prepared by the single exchange opener below; inherits its complete Order union before Payment/Shift.
  'src/services/exchanges/exchangeTx.ts#finishExchangeInTx': ['const p = prepared', 'if (cardOnly)', 'p.existingCharge!'],
  // Encargos: reciben la cuenta tomada por `conEncargo` («Encargos · quien cambia su cuenta», abajo).
  'src/services/workOrders/cambioDePrecio.ts#ajustarCuentaEnTx': [],
  'src/services/workOrders/contenido.ts#cerrarSinCobroEnTx': [],
  'src/services/workOrders/cotizacion.service.ts#cancelar': ['conEncargo(', 'conCuenta: true'],
  'src/services/workOrders/cuenta.ts#abrirAdicionalEnTx': [],
  'src/services/workOrders/entregar.service.ts#perdonar': ['conEncargo(', 'conCuenta: true'],
  // B2c T5: abrir el vale crea la orden en la MISMA transacción (creación privada, nadie más la ve) y ahí le escribe sus espejos.
  'src/services/mobile/areaTicket.mobile.service.ts#openAreaTicket': ['.order.create('],
}

/** Optional-tx entry points: a call that passes the tx must come from a writer that already holds the Order lock. */
const OPTIONAL_TX: Array<{ callee: string; txIndex: number; lockedCallers: string[] }> = [
  {
    callee: 'syncAutomaticServiceCharges',
    txIndex: 2,
    lockedCallers: [],
  },
  {
    callee: 'applyPromotionToOrder',
    txIndex: 1,
    lockedCallers: [
      'src/services/mobile/areaTicketV7.mobile.service.ts#materializeAreaTicketCheckout',
      'src/services/mobile/order.mobile.service.ts#crearVentaDeMostradorEnTx',
      'src/services/tpv/order.tpv.service.ts#addItemsToOrder',
    ],
  },
]

type OrderWriter = { class: 'METADATA' | 'PRIVATE_CREATION' | 'CANCEL_GUARD' | 'EXCLUDED'; why: string; markers?: string[] }
const NEW_ORDER = ['.order.create(']
const CANCEL = (marker: string) => ({
  class: 'CANCEL_GUARD' as const,
  why: 'cancels under the order lock (orderCancelWriters)',
  markers: [marker],
})

/** Every other function that writes an Order row: none touches money columns or fiscal children. */
const NON_FISCAL_ORDER_WRITERS: Record<string, OrderWriter> = {
  'src/services/exchanges/exchangeTx.ts#finishExchangeInTx': {
    class: 'METADATA',
    why: 'aligns shiftId with the last EC or existing card charge (R=0); the fiscal write delegates to the caller-locked settlement',
    markers: ['const lastPayment = settled.at(-1)?.newPayment ?? p.existingCharge!', 'shiftId: lastPayment.shiftId ?? null'],
  },
  'src/services/tpv/order.tpv.service.ts#updateGuestInfo': {
    class: 'METADATA',
    why: 'covers/name/phone/requests/customerId (on a paid sale only with payments:create, under the link lock — R3-4)',
  },
  'src/services/dashboard/order.dashboard.service.ts#updateOrder': {
    class: 'METADATA',
    why: 'status/customer (on a paid sale only with payments:create, under the link lock — R4-2)/table/staff/createdAt/number/type; money inputs ignored; CANCELLED/DELETED go through the cancel guard',
  },
  'src/services/mobile/order.mobile.service.ts#attachCustomerToOrder': {
    class: 'METADATA',
    why: 'links a customer: the fiscal receptor comes from explicit request parameters, never from the order customer',
  },
  'src/services/tpv/fastPaymentCustomer.ts#linkCustomerToExistingOrder': { class: 'METADATA', why: 'customer link only' },
  'src/services/tpv/table.tpv.service.ts#moveOrderToTableInTransaction': {
    class: 'METADATA',
    why: 'tableId only (residual: Table FOR UPDATE → Order vs split Order → child insert KEY SHARE Table)',
  },
  // hz:ea4f509b:D2: al cambiar de clase, la cuenta de la reserva vieja pasa a la nueva; sólo se mueve el vínculo.
  'src/services/dashboard/reservation.dashboard.service.ts#rescheduleClassReservation': {
    class: 'METADATA',
    why: 'reservationId only: the class change carries the old reservation account to the new one',
    markers: ['tx.order.updateMany({ where: { reservationId, venueId }, data: { reservationId: creada.id } })'],
  },
  'src/services/tpv/table.tpv.service.ts#assignOrderWaiterInTransaction': { class: 'METADATA', why: 'servedById only' },
  'src/services/tpv/table.tpv.service.ts#assignTable': {
    class: 'PRIVATE_CREATION',
    why: 'new empty order; detaching zombie orders only clears tableId',
    markers: NEW_ORDER,
  },
  'src/services/tpv/table.tpv.service.ts#cuentaAparteParaRondaTardia': {
    class: 'PRIVATE_CREATION',
    why: 'D7: new empty late-round order (its round enters through addItemsToOrder); only points the table to it',
    markers: NEW_ORDER,
  },
  // D93 (hz:8024bc1c:D93): la cuenta que assignTable ACABA de crear en la misma transacción guarda la hora del aparato (sólo reportes).
  'src/services/mobile/sync.mobile.service.ts#applyOpenTable': {
    class: 'METADATA',
    why: 'D93: clientCreatedAt (device time, reports only) of the order assignTable just created in the same tx (isNewOrder)',
    markers: ['admitida.isNewOrder && horaRealDeLaMesa', 'data: { clientCreatedAt: horaRealDeLaMesa }'],
  },
  'src/services/kds/kitchenTicketAuthoring.service.ts#limpiarMarca': { class: 'METADATA', why: 'clears the kitchenPendingAt marker' },
  // hz:433063d4:D18: un folio que no se prepara todavía (o nunca) pierde la marca de cocina que le puso el cobro.
  'src/services/online-ordering/folios.service.ts#prepararFolioPagadoEnTx': {
    class: 'METADATA',
    why: 'clears the kitchenPendingAt marker of a folio with nothing to prepare yet, under the order lock taken by casTransitionInTx',
    markers: ['data: { kitchenPendingAt: null }'],
  },
  // Regla C (founder, 10-nov): el folio cobrado en la caja antes de cerrarse se marca para la cocina al revivir.
  'src/services/shared/cuentaCancelada.ts#revivirFolioSaldadoEnTx': {
    class: 'METADATA',
    why: 'sets the kitchenPendingAt marker of a folio paid before it closed, under the order lock its caller (syncPaidClosedFolios) took',
    markers: ['data: { kitchenPendingAt: a.ahora }'],
  },
  // D661 (Task 5): la devolución a la tarjeta de un pedido de «Nadie» sólo toca la marca de cocina de su cuenta (nunca dinero ni
  // renglones): al retirar la reserva de un intento fallido la vuelve a poner (la cocina retoma) y al cerrar «Devuelto» la limpia.
  // Las dos, bajo el candado de la orden que toman en su misma transacción.
  'src/services/online-ordering/card/refund.service.ts#retirarReservaEnTx': {
    class: 'METADATA',
    why: 'sets the kitchenPendingAt marker again when a failed refund releases its reservation, under the order lock of terminarSinDevolver',
    markers: ['data: { kitchenPendingAt: i.now }'],
  },
  'src/services/online-ordering/card/devuelto.ts#cerrarComoDevueltoEnTx': {
    class: 'METADATA',
    why: 'clears the kitchenPendingAt marker of an order closed as «Devuelto», under the order lock it takes in the same transaction',
    markers: ['data: { kitchenPendingAt: null }'],
  },
  'src/services/mobile/areaTicket.mobile.service.ts#claimAreaTicket': { class: 'METADATA', why: 'claim fields under a CAS' },
  'src/services/tpv/payment.tpv.service.ts#recordOrderPayment': {
    class: 'METADATA',
    why: 'splitType/loyalty marks; its money write is settleStandalonePaymentInTx under its Order lock',
  },
  'src/services/shared/cuentaCancelada.ts#reabrirSiRecibeDinero': {
    class: 'METADATA',
    why: 'status PENDING al recibir dinero ya capturado; lo llaman payCashOrder, settleStandalonePaymentInTx y updateOrderTotalsForStandalonePayment bajo su candado',
    markers: ['ORDER_REOPENED_BY_CAPTURED_PAYMENT'],
  },
  // H1 (15-oct): awardLoyaltyForPaidOrder and otorgarLealtadRespetandoReembolsos close/mark ONLY through these two.
  'src/services/shared/cierreDeLealtad.ts#cerrarLealtadDeLaVenta': {
    class: 'METADATA',
    why: 'closes the loyalty marks; the B1 guard (no PRIMARY customer + no REABIERTA marker) for a run that read no customer (F1: a companion linked without payments:create is not a beneficiary)',
    markers: ['orderCustomers: { none: { isPrimary: true } }', 'MARCA_LEALTAD_REABIERTA'],
  },
  'src/services/shared/cierreDeLealtad.ts#registrarErrorDeLealtad': {
    class: 'METADATA',
    why: 'loyalty error mark; never overwrites the REABIERTA marker of a late customer link (H2)',
    markers: ['MARCA_LEALTAD_REABIERTA'],
  },
  'src/services/shared/loyaltyOnLateCustomer.ts#reabrirLealtadSiAplica': {
    class: 'METADATA',
    why: 'reopens the loyalty marks (processedAt/processingAt/lastError, eligibleAt if null) inside the customer-link tx',
  },
  'src/services/shared/paymentShiftClaim.ts#ventaDeEncargoEnSuTurnoTx': {
    class: 'METADATA',
    why: 'the shift of a custom-order sale, once, in the transaction of the payment that settles it',
    markers: ["paymentStatus: 'PAID', shiftId: null"],
  },
  'src/jobs/kitchen-tickets-reconciliation.job.ts#KitchenTicketsReconciliationJob.runNow': {
    class: 'METADATA',
    why: 'KDS stage 3 sweep: only the kitchenPendingAt marker',
  },
  'src/jobs/loyalty-reconciliation.job.ts#LoyaltyReconciliationJob.runNow': {
    class: 'METADATA',
    why: 'loyalty claim marks; its failure write keeps the REABIERTA marker (H2)',
    markers: ['MARCA_LEALTAD_REABIERTA'],
  },
  'src/jobs/playtelecomEventSimReassignment.job.ts#reassignEventSimSalesForRule': {
    class: 'METADATA',
    why: 'moves a sale between venues of one organization (PlayTelecom); capture rechecks the expected venue',
  },
  'src/jobs/delivery-line-action-reconciler.job.ts#DeliveryLineActionReconcilerJob.limpiarReservas': {
    class: 'METADATA',
    why: 'expired delivery reservation tokens',
  },
  'src/services/delivery-channels/core/deliveryOrderLock.ts#tomarReserva': { class: 'METADATA', why: 'delivery reservation token' },
  'src/services/delivery-channels/core/deliveryOrderLock.ts#soltarReserva': { class: 'METADATA', why: 'delivery reservation token' },
  'src/services/delivery-channels/core/deliveryReconciliation.service.ts#bloquear': { class: 'METADATA', why: 'reconcile-blocked flag' },
  'src/services/delivery-channels/core/deliveryReconciliation.service.ts#reconcileDeliveryOrderFromProvider': {
    class: 'METADATA',
    why: 'providerAcceptedAt; its money writes are applyLineRemoval/reprecio under advisory → Order lock (Plan 4 domain)',
  },
  'src/services/delivery-channels/core/respondToDeliveryOrder.service.ts#acceptDeliveryOrder': {
    class: 'METADATA',
    why: 'acceptance marks',
  },
  'src/services/delivery-channels/core/respondToDeliveryOrder.service.ts#markDeliveryOrderReady': { class: 'METADATA', why: 'ready marks' },
  'src/services/delivery-channels/core/respondToDeliveryOrder.service.ts#recuperarAceptacionDesdeProveedor': {
    class: 'METADATA',
    why: 'acceptance recovered from the provider',
  },
  'src/services/delivery-channels/providers/uber-eats/uber.eventProcessor.ts#processUberEvent': {
    class: 'METADATA',
    why: 'provider status marks',
  },
  'src/services/mobile/order.mobile.service.ts#cancelOrderInTransaction': CANCEL('assertOrderCancellableUnderLock'),
  // S5 (hz:ca384958:D3): guarda la petición del combo (`stampRewardRequest`) en la transacción que crea la venta; sin columnas de dinero.
  'src/services/mobile/order.mobile.service.ts#guardarPeticionDelComboEnTx': {
    class: 'METADATA',
    why: 'stamp-reward combo request and outcome (stampRewardRequest), written in the creating transaction',
  },
  // Tarjetas de regalo (A8): cancela bajo el candado de topología después de regresar el saldo; sin columnas de dinero.
  'src/services/mobile/order.mobile.service.ts#returnGiftBalanceAndCancelOrder': CANCEL('assertNoLiveTerminalCharge'),
  // hz:fa9494ad:D14: «Deshacer llegada» anula el anticipo «Pagado en línea» y cancela la cuenta bajo su candado (molde de arriba).
  'src/services/reservation/checkIn.service.ts#anularAnticipoDeLaLlegadaEnTx': CANCEL('assertNoLiveTerminalCharge'),
  // hz:nube0000:na59c6c6: sólo la etiqueta de las cuentas ya canceladas de la llegada que se deshace (la cancela `cancelOrderInTransaction` o
  // la de arriba; o una persona, antes).
  'src/services/reservation/checkIn.service.ts#undoCheckIn': {
    class: 'METADATA',
    why: 'tags the already cancelled checks of the undone arrival (Order.tags), in the same transaction; no money columns',
  },
  // Tarjetas de regalo (B1 r1, clasificada en B2): el reembolso que deja en $0 una venta de tarjetas SIN pagar la cancela dentro de
  // la tx del reembolso, que ya tiene la Order (issueRefund / recordRefund → lockExistingOrderForPayment); con un cobro de terminal
  // vivo no cancela. Sólo `status` + `version` (CAS); ninguna columna de dinero.
  'src/services/giftCards/giftCardCancel.service.ts#cerrarVentaSinPagarSiYaNoQuedaDinero': CANCEL('findLiveTerminalCharge('),
  'src/services/dashboard/order.dashboard.service.ts#deleteOrder': CANCEL('assertOrderCancellableUnderLock'),
  'src/services/mobile/areaTicketV7.mobile.service.ts#cancelAreaTicketCheckout': CANCEL('assertOrderCancellableUnderLock'),
  // R11-8 (sellos tardíos): otro canal cerró la venta de vales; la sesión cierra con ella. Sólo suelta el reclamo de la terminal
  // (`claimedByTerminalId`/`claimedAt`), con la sesión, los vales y la venta ya bloqueados por la jerarquía del cierre.
  'src/services/mobile/areaTicketV7.mobile.service.ts#cerrarSesionDeValesAlCerrarLaVenta': {
    class: 'METADATA',
    why: 'releases the terminal claim on the sale (claimedByTerminalId/claimedAt) under the closer session → tickets → Order hierarchy',
    markers: ['claimedByTerminalId: null'],
  },
  'src/services/delivery-channels/core/cancelDeliveryOrder.service.ts#cancelDeliveryOrder': CANCEL('lockExistingOrderForPayment('),
  'src/services/pos-sync/posSyncOrder.service.ts#processPosOrderDeleteEvent': CANCEL('lockExistingOrderForPayment('),
  'src/services/fiscal/confirmarContratoDePrecio.service.ts#confirmarContratoIvaIncluido': {
    class: 'EXCLUDED',
    why: 'contract confirmation: one CAS UPDATE of contratoDePrecio (orderContratoDePrecioWriters), no money or lines',
  },
  'src/services/tpv/order.tpv.service.ts#createOrder': { class: 'PRIVATE_CREATION', why: 'new empty order', markers: NEW_ORDER },
  'src/services/shared/ventaDeCobrar.ts#dejarComoPagarDespues': {
    class: 'METADATA',
    why: 'D36, hz:ec8ddb18:D3: an open, unpaid order recovered by its key is marked «Pagar después» (payLater only, conditional updateMany)',
    markers: ['data: { payLater: true }'],
  },
  'src/services/shared/ventaDeCobrar.ts#corregirElTipoDeCobrar': {
    class: 'METADATA',
    why: 'hz:0dc01bdd:D3: an open, unpaid TPV order recovered by its key takes the newest order type (type only, conditional updateMany)',
    markers: ['data: { type }'],
  },
  'src/services/online-ordering/order.service.ts#crearCuentaDelPedidoEnTx': {
    class: 'PRIVATE_CREATION',
    why: 'online order (S10: split out of writeOnlineOrderInTx): new Order, lines and modifiers in the admission transaction or the quote simulation',
    markers: NEW_ORDER,
  },
  'src/services/giftCards/giftCardOrder.service.ts#createGiftCardOrder': {
    class: 'PRIVATE_CREATION',
    why: 'new gift-card order (spec 2026-10-14 § 5.1): PENDING gift cards and one nested line per card in one transaction; replays return the committed order by externalId',
    markers: NEW_ORDER,
  },
  'src/services/tpv/order.tpv.service.ts#sellSerializedItem': {
    class: 'PRIVATE_CREATION',
    why: 'new order with its nested serialized line; registration shares the transaction (T2)',
    markers: NEW_ORDER,
  },
  'src/services/tpv/payment.tpv.service.ts#recordFastPayment': { class: 'PRIVATE_CREATION', why: 'fast-payment order', markers: NEW_ORDER },
  'src/services/mobile/areaTicket.mobile.service.ts#openAreaTicket': {
    class: 'PRIVATE_CREATION',
    why: 'new ticket order with nested lines',
    markers: NEW_ORDER,
  },
  'src/services/mobile/estimate.mobile.service.ts#convertToOrder': {
    class: 'PRIVATE_CREATION',
    why: 'one nested create of order and lines',
    markers: NEW_ORDER,
  },
  'src/services/mobile/refund.mobile.service.ts#createRefund': {
    class: 'PRIVATE_CREATION',
    why: 'new refund shadow order',
    markers: NEW_ORDER,
  },
  'src/services/dashboard/venueCheckout.service.ts#finalizeVenueCheckout': {
    class: 'PRIVATE_CREATION',
    why: 'new checkout shadow order',
    markers: NEW_ORDER,
  },
  'src/services/b4bit/b4bit.service.ts#initiateCryptoPayment': { class: 'PRIVATE_CREATION', why: 'new crypto order', markers: NEW_ORDER },
  'src/services/workOrders/cuenta.ts#crearCuenta': {
    class: 'PRIVATE_CREATION',
    why: 'the account of a work order, the main one or an addition: one nested create of order, lines and customer',
    markers: NEW_ORDER,
  },
  'src/services/workOrders/contenido.ts#cerrarSinCobroEnTx': {
    class: 'METADATA',
    why: 'the tag of a work-order account closed without a payment at that moment; its caller holds the account',
    markers: ['data: { tags: { push: CERRADA_SIN_COBRO } }'],
  },
  'src/services/workOrders/devolver.service.ts#fiar': {
    class: 'METADATA',
    why: 'payLater only: a work order delivered with a balance, or whose refund is owed again; its caller holds the account',
    markers: ['data: { payLater: true }'],
  },
  'src/services/workOrders/abonar.service.ts#mandarALaTerminal': {
    class: 'METADATA',
    why: 'terminalRequestedAt only, under the account lock (conEncargo): the terminal lists it; nothing about the sale changes',
    markers: ['data: { terminalRequestedAt: new Date() }'],
  },
  'src/services/workOrders/abonar.service.ts#quitarDeLaTerminal': {
    class: 'METADATA',
    why: 'clears terminalRequestedAt only, under the account lock (conEncargo)',
    markers: ['data: { terminalRequestedAt: null }'],
  },
  'src/services/workOrders/facturaPorFuera.ts#marcarFacturadaPorFuera': {
    class: 'METADATA',
    why: '«Ya la facturó tu contador»: only the mark, under the Order lock that the invoice admission and the global also wait for',
    markers: ['lockExistingOrderForPayment(tx, { venueId, orderId })', 'data: { invoicedOutsideAt: outside ? new Date() : null }'],
  },
  'src/services/workOrders/entregar.service.ts#deshacerEntrega': {
    class: 'METADATA',
    why: 'payLater only, with the account held by conEncargo: undoing a delivery stops it from being a receivable',
    markers: ['data: { payLater: false }'],
  },
}

const LOCKING = new Set(['LOCKED', 'CALLER_LOCKED', 'PRIVATE_CREATION'])
const moneyToken = new RegExp(`\\b(${MONEY_COLUMNS.join('|')})\\b`)

describe('Plan 3b final manifest of the writers the documentary capture depends on', () => {
  const { fiscal, orderWriters, code, calls } = scan()
  const codeOf = (key: string) => code.get(key) ?? ''

  it('finds the writers (a collapse to zero means the scanner broke, not the code)', () => {
    expect(fiscal.size).toBeGreaterThanOrEqual(50)
    expect(orderWriters.size).toBeGreaterThanOrEqual(70)
  })

  it('every fiscal writer is classified exactly once — no new writer without review, no stale entry', () => {
    expect([...fiscal].sort()).toEqual(Object.keys(WRITERS).sort())
  })

  it('every other Order writer is inventoried as non-fiscal — a new Order writer anywhere must be classified', () => {
    const nonFiscal = [...orderWriters].filter(key => !fiscal.has(key))
    expect(nonFiscal.sort()).toEqual(Object.keys(NON_FISCAL_ORDER_WRITERS).sort())
  })

  it.each([
    ['lockExistingOrderForPayment(tx, input)', true],
    ['bloquearCuentaParaEditar(tx, input)', true],
    ["bloquearCuentaParaEditar(tx, input, 'COBRO')", true],
    ["bloquearCuentaParaEditar(tx, input, 'ATRIBUCION')", false],
    ['bloquearCuentaParaEditar(tx, input, modo)', false],
    ['rechazarSiCuentaAnuladaEnTx(tx, input)', false],
    ['bloquearVentaParaLiga(tx, input)', false],
    ['/* lockExistingOrderForPayment(tx, input) */', false],
  ])('el bloqueo fiscal conserva la fuerza COBRO: %s', (call, expected) => {
    expect(marcadorDeCandadoFiscal(`async function editor(tx) { ${call} }`, 'lockExistingOrderForPayment(')).toBe(expected)
  })

  it('el modo omitido del wrapper sigue siendo COBRO y delega al candado financiero íntegro', () => {
    const body = fs.readFileSync(path.join(SRC, 'services/shared/cuentaCancelada.ts'), 'utf8')
    expect(body).toMatch(/modo[^=]*= 'COBRO'/)
    expect(body).toContain('existe = await lockExistingOrderForPayment(tx, input)')
  })

  it.each(Object.entries(WRITERS))('%s satisfies its class', (key, writer) => {
    const body = codeOf(key)
    expect(body.length).toBeGreaterThan(0)
    if (writer.class === 'LOCKED')
      for (const marker of writer.lock)
        expect({ key, marker, present: marcadorDeCandadoFiscal(body, marker) }).toMatchObject({ present: true })
    if (writer.class === 'PRIVATE_CREATION')
      for (const marker of writer.creates) expect({ key, marker, present: body.includes(marker) }).toMatchObject({ present: true })
    if (writer.class === 'METADATA') expect({ key, moneyToken: body.match(moneyToken)?.[0] ?? null }).toEqual({ key, moneyToken: null })
    if (writer.class === 'EXCLUDED') expect(writer.reason.length).toBeGreaterThan(40)
  })

  it.each(Object.entries(WRITERS).filter(([, w]) => w.class === 'CALLER_LOCKED'))(
    '%s is only called from writers that already hold the Order lock',
    (key, writer) => {
      const callers = (writer as Extract<Writer, { class: 'CALLER_LOCKED' }>).callers
      const name = key.split('#')[1]
      const actual = [...new Set(calls.filter(c => c.callee === name && c.owner !== key).map(c => c.owner))].sort()
      expect(actual).toEqual([...callers].sort())
      for (const caller of callers) {
        const holder = LOCK_HOLDERS[caller]
        const cls = WRITERS[caller]?.class
        expect({
          caller,
          holdsLock: (!!cls && LOCKING.has(cls)) || (!!holder && holder.every(m => marcadorDeCandadoFiscal(codeOf(caller), m))),
        }).toEqual({
          caller,
          holdsLock: true,
        })
      }
    },
  )

  it.each(OPTIONAL_TX)(
    '$callee receives a caller transaction only from writers that hold the Order',
    ({ callee, txIndex, lockedCallers }) => {
      const withTx = [
        ...new Set(calls.filter(c => c.callee === callee && hasCallerTransaction(c.argNodes[txIndex])).map(c => c.owner)),
      ].sort()
      expect(withTx).toEqual([...lockedCallers].sort())
      for (const caller of lockedCallers) {
        const holdsLock =
          LOCKING.has(WRITERS[caller]?.class ?? '') || marcadorDeCandadoFiscal(codeOf(caller), 'lockExistingOrderForPayment(')
        expect({ caller, holdsLock }).toEqual({ caller, holdsLock: true })
      }
    },
  )

  it.each(Object.entries(NON_FISCAL_ORDER_WRITERS))('%s (non-fiscal Order writer) keeps its markers', (key, writer) => {
    expect(codeOf(key).length).toBeGreaterThan(0)
    for (const marker of writer.markers ?? [])
      expect({ key, marker, present: codeOf(key).includes(marker) }).toMatchObject({ present: true })
  })

  it.each(Object.entries(WRITERS).flatMap(([key, w]) => ('proof' in w ? w.proof.map(p => [key, p] as const) : [])))(
    '%s names an existing proof',
    (_key, p) => {
      const file = path.join(ROOT, p.file)
      expect({ file: p.file, exists: fs.existsSync(file) }).toEqual({ file: p.file, exists: true })
      const text = fs.readFileSync(file, 'utf8')
      expect({ file: p.file, title: p.title, found: text.includes(p.title) }).toMatchObject({ found: true })
      expect({ file: p.file, mentions: p.mentions, found: text.includes(p.mentions) }).toMatchObject({ found: true })
    },
  )

  it('S10 · quien hereda la cuenta: sus llamadores son exactamente éstos, y cada uno la bloquea o la acaba de crear', () => {
    // aplicarDescuentosDelMotorEnTx y aplicarBeneficiosEnTx no toman el candado: lo traen de su llamador (LOCK_HOLDERS sin marcas).
    const HEREDAN: Record<string, Record<string, string[]>> = {
      'src/services/dashboard/discountEngine.service.ts#aplicarDescuentosDelMotorEnTx': {
        'src/services/dashboard/discountEngine.service.ts#applyAutomaticDiscounts': ['lockDiscountOrder('],
        'src/services/online-ordering/beneficios.service.ts#aplicarBeneficiosEnTx': [],
      },
      'src/services/online-ordering/beneficios.service.ts#aplicarBeneficiosEnTx': {
        // S11: la simulación (cotizar y el borrador de tarjeta) y el folio de verdad; los dos crean la cuenta antes.
        'src/services/online-ordering/beneficios.service.ts#simularLaCadena': ['crearCuentaDelPedidoEnTx(', 'aplicarBeneficiosEnTx('],
        'src/services/online-ordering/order.service.ts#writeOnlineOrderInTx': ['crearCuentaDelPedidoEnTx(', 'aplicarBeneficiosEnTx('],
      },
    }
    for (const [hereda, llamadores] of Object.entries(HEREDAN)) {
      expect(LOCK_HOLDERS[hereda]).toEqual([])
      const name = hereda.split('#')[1]
      const actual = [...new Set(calls.filter(c => c.callee === name && c.owner !== hereda).map(c => c.owner))].sort()
      expect({ hereda, actual }).toEqual({ hereda, actual: Object.keys(llamadores).sort() })
      for (const [llamador, marcas] of Object.entries(llamadores)) {
        const cuerpo = codeOf(llamador)
        for (const m of marcas) expect({ llamador, m, present: cuerpo.includes(m) }).toMatchObject({ present: true })
        // La cuenta se crea ANTES de aplicarle los beneficios, en la misma transacción.
        if (marcas.length === 2) expect(cuerpo.indexOf(marcas[0])).toBeLessThan(cuerpo.indexOf(marcas[1]))
      }
    }
  })

  it('Encargos · quien cambia su cuenta la trae de `conEncargo`, que la toma antes que el encargo', () => {
    const W = 'src/services/workOrders'
    // La reciben y se la pasan entre ellas. Una intermedia nueva va aquí; las demás la piden con `conCuenta`.
    const HEREDAN = [
      ...['reescribirCuentaEnTx', 'dejarEnCeroEnTx', 'cerrarSinCobroEnTx'].map(f => `${W}/contenido.ts#${f}`),
      ...['abrirCuentaEnTx', 'abrirAdicionalEnTx'].map(f => `${W}/cuenta.ts#${f}`),
      `${W}/devolver.service.ts#debidaEnOtra`,
      `${W}/cambioDePrecio.ts#ajustarCuentaEnTx`,
      `${W}/cotizacion.service.ts#aprobarEnTx`,
    ]
    // Una devolución ya trae su transacción: las toma con la misma función que usa `conEncargo`.
    const LA_TOMA = /conEncargo\([^)]*conCuenta: true|tomarCuentaYEncargo\(tx/
    for (const key of HEREDAN) expect({ key, existe: code.has(key) }).toEqual({ key, existe: true })
    const nombres = new Set(HEREDAN.map(key => key.split('#')[1]))
    for (const { callee, owner } of calls.filter(c => nombres.has(c.callee) && !HEREDAN.includes(c.owner)))
      expect({ callee, owner, tomada: LA_TOMA.test(codeOf(owner)) }).toEqual({ callee, owner, tomada: true })
  })

  it('El canje del premio: la cadena (rumbo A, hz:ca384958:D3): la fila sólo se escribe después del candado y los rechazos', () => {
    const W = 'src/services/wallet/redeemStampReward.service.ts'
    const llamadores = [`${W}#canjearPremioEnTx`, `${W}#simularCanjeEnTx`]
    // 1. Sólo el canje y su simulacro escriben la fila, y cada uno calcula ANTES (misma transacción) lo que escribe.
    expect([...new Set(calls.filter(c => c.callee === 'escribirLaFilaDelPremioEnTx').map(c => c.owner))].sort()).toEqual(llamadores)
    for (const llamador of llamadores) {
      const cuerpo = codeOf(llamador)
      const calcula = cuerpo.indexOf('calcularElCanjeEnTx(')
      expect({ llamador, calculaAntes: calcula >= 0 && calcula < cuerpo.indexOf('escribirLaFilaDelPremioEnTx(') }).toEqual({
        llamador,
        calculaAntes: true,
      })
    }
    // 2. El cálculo empieza leyendo con leerElCanjeEnTx. 3. Ésa toma el candado COBRO de la cuenta y luego rechaza.
    expect(codeOf(`${W}#calcularElCanjeEnTx`)).toContain('leerElCanjeEnTx(')
    const leer = codeOf(`${W}#leerElCanjeEnTx`)
    expect(marcadorDeCandadoFiscal(leer, 'lockExistingOrderForPayment(')).toBe(true)
    for (const rechazo of [
      'rechazarSiCuentaCancelada(',
      'rechazarSiEsImportada(',
      'rechazarSiEsCuentaDeTarjetas(',
      'rechazarPremioConAbonoOCobro(',
    ])
      expect({ rechazo, despuesDelCandado: leer.indexOf(rechazo) > leer.indexOf('bloquearCuentaParaEditar(') }).toEqual({
        rechazo,
        despuesDelCandado: true,
      })
  })

  it('C06/C09/C13 exchange recovery delegates to one budgeted opener and inherits its Order union', () => {
    const opener = 'src/services/mobile/order.mobile.service.ts#executeExchangeInTransaction'
    const finish = 'src/services/exchanges/exchangeTx.ts#finishExchangeInTx'
    expect([...new Set(calls.filter(c => c.callee === 'finishExchangeInTx').map(c => c.owner))]).toEqual([opener])
    const body = codeOf(opener)
    expect(body.indexOf('await prepareExchangeInTx(tx, input)')).toBeLessThan(body.indexOf('await registrarAbonoEnTx('))
    expect(body.indexOf('await registrarAbonoEnTx(')).toBeLessThan(body.indexOf('finishExchangeInTx(tx, prepared, settled)'))
    expect(body).toContain('ORDER_LOCK_WAIT_BUDGET')
    expect(codeOf('src/services/exchanges/exchangeTx.ts#prepareExchangeInTx')).toMatch(
      /if \('mode' in input\)\s+return prepareCardSettlementInTx\(tx, input\)/,
    )
    const prepare = codeOf('src/services/exchanges/exchangeSettle.ts#prepareCardSettlementInTx')
    expect(prepare.indexOf('pg_advisory_xact_lock')).toBeLessThan(prepare.indexOf('lockExistingOrderForPayment('))
    expect(prepare).toContain('additionalOrderIds: [initial.originalOrderId]')
    expect(prepare.indexOf('lockExistingOrderForPayment(')).toBeLessThan(prepare.indexOf('exchangeChargeEvidence('))
    expect(prepare).toContain('ORDER BY id ASC FOR UPDATE')
    expect(codeOf(finish)).toContain('settleStandalonePaymentInTx(tx, venueId, p.newOrder.id, p.existingCharge!')
    const sweep = codeOf('src/jobs/exchange-card-settlement.job.ts#ExchangeCardSettlementJob.run')
    // The sweep owns no transaction: each candidate waits on the settle/cancel opener's ORDER_LOCK_WAIT_BUDGET.
    expect(sweep).not.toContain('$transaction(')
    // Negocios demo (candado, capa 3): la llamada va dentro del negocio de la fila.
    expect(sweep).toMatch(/await conNegocio\(candidate\.venueId, \(\) =>\s*settleExchangeCharge\(/)
    expect(sweep).toMatch(/await conNegocio\(candidate\.venueId, \(\) =>\s*cancelExchange\(/)
    expect(codeOf('src/services/exchanges/exchange.service.ts#settleExchangeCharge')).toContain('await executeExchangeInTransaction(')
  })

  it('C05 reads the late-charge policy after Order, without taking an exchange advisory behind it', () => {
    const body = codeOf('src/services/tpv/payment.tpv.service.ts#recordOrderPayment')
    expect(body.indexOf('lockExistingOrderForPayment(')).toBeLessThan(body.indexOf('SAVEPOINT exchange_sale_policy'))
    expect(body.indexOf('SAVEPOINT exchange_sale_policy')).toBeLessThan(body.indexOf('tx.exchange.findUnique('))
    expect(body).not.toContain('pg_advisory_xact_lock')
    expect(body).toContain('ROLLBACK TO SAVEPOINT exchange_sale_policy')
    expect(body).toContain('suppressExchangeSaleEffects = true')
  })
})

describe('documentary capture dependencies (what the frozen entry reads, and what protects it)', () => {
  const { code } = scan()
  const loader = code.get('src/services/fiscal/cfdi.service.ts#loadOrderForCfdiFromDb') ?? ''
  const admission = code.get('src/services/fiscal/admisionIva.ts#bloquearOrdenParaFacturar') ?? ''

  it('the capture never reads the order customer: the receptor comes only from explicit request parameters', () => {
    expect(loader.length).toBeGreaterThan(0)
    expect(loader).not.toMatch(/\bcustomer(Id)?\b|orderCustomer|OrderCustomer/)
    expect(code.get('src/services/fiscal/entradaDocumental.ts#capturarEntrada')).toContain('receptor,')
  })

  it('admission locks the Order and its Products only: the SAT fallbacks of MenuCategory and Venue.type are read unlocked', () => {
    expect(admission).toContain('FOR UPDATE OF o')
    expect(admission).toContain('FOR SHARE OF p')
    expect(admission).not.toMatch(/"MenuCategory"/)
    // Each fallback is read ONCE per capture (one committed value, frozen in the entry): see writerCapture.test.ts.
    expect(loader).toContain('defaultSatProductKey')
    expect(loader).toMatch(/venue:\s*\{\s*select:\s*\{\s*slug: true,\s*type: true/)
  })
})

describe('locked-transaction helpers never receive the global client', () => {
  const { calls, globalClients } = scan()
  const GUARDED: Array<{ callee: string; txIndex: number; minimum: number }> = [
    { callee: 'recalculateOrderTotals', txIndex: 3, minimum: 16 },
    { callee: 'applyPromotionToOrder', txIndex: 1, minimum: 1 },
    // B2: 11 sitios medidos al cerrar B2 (T2 3, T3 2, T4 2, T5 2, T6 1 —cupón—, T7 1); B2c T2 +1 (`voidItems`), T4 +1 (`compItems`),
    // T5 +1 (`addAreaTicketItems`).
    { callee: 'sincronizarRepartos', txIndex: 0, minimum: 14 },
    // Codex r1 P1: los siete escritores que crean una fila sobre una orden existente; B2c T2 (R7-1) +2 (borrar y anular);
    // B2c T3 (R7-1) +2 (quitar promoción, quitar una fila desde el móvil); B2c T4 (R7-1) +3 (las tres cortesías).
    { callee: 'conservarDescuentoHistorico', txIndex: 0, minimum: 14 },
    // B2b T6b (R9): borrar y anular renglones.
    { callee: 'retirarImpuestoDeRenglones', txIndex: 0, minimum: 2 },
    // B2c: borrar y anular (T2), quitar promoción (T3), las tres cortesías (T4).
    { callee: 'recortarDescuentosDeRenglones', txIndex: 0, minimum: 6 },
    // B2c T5 (P5): abrir el vale y agregarle renglones.
    { callee: 'crearEspejosDelVale', txIndex: 0, minimum: 2 },
  ]

  it.each(GUARDED)('$callee gets a transaction client, never the autocommit prisma import', ({ callee, txIndex, minimum }) => {
    const sites = calls.filter(c => c.callee === callee && hasCallerTransaction(c.argNodes[txIndex]))
    expect(sites.length).toBeGreaterThanOrEqual(minimum)
    // ponytail: identifiers bound to the default `utils/prismaClient` import only; an alias (`const db = prisma`) would need symbol resolution.
    const global = sites
      .filter(c => {
        const arg = unwrap(c.argNodes[txIndex])
        return ts.isIdentifier(arg) && (globalClients.get(c.file)?.has(arg.text) ?? false)
      })
      .map(c => `${c.owner}(${c.args[txIndex]})`)
    expect(global).toEqual([])
  })
})

/**
 * Ruling T8-R2 (final review, Important 2): ONE lock-wait budget. A lock wait counts against the interactive-transaction
 * timeout, so a transaction on Prisma's default (5 s / 2 s) dies with P2028 behind a holder that is allowed 15 s (the
 * capture, the TPV writers): a 500 online, a RETRY in the sync reducer, a permanent DLQ for a POS header. Every
 * transaction whose callback takes the canonical Order lock — directly, through a helper that receives the tx, or through
 * an optional-tx entry point given the tx — opens with { timeout: 15_000, maxWait: 5_000 } (`ORDER_LOCK_WAIT_BUDGET`, or
 * the same literal values). Only the function that OPENS the transaction takes the options.
 */
const ORDER_LOCK_TRANSACTIONS: Record<string, number> = {
  'src/services/tpv/paymentEffects.service.ts#runClaimedPaymentEffect': 1,
  'src/services/tpv/order.tpv.service.ts#createOrder': 1,
  'src/services/tpv/order.tpv.service.ts#createOrderWithItems': 1,
  // Mesas topology-lock and controller entry points, with the same budget contract.
  'src/controllers/tpv/order-table.tpv.controller.ts#mergeOrders': 1,
  'src/controllers/tpv/order-table.tpv.controller.ts#cancelOrder': 1,
  'src/services/tpv/table.tpv.service.ts#assignTable': 1,
  'src/services/tpv/table.tpv.service.ts#cuentaAparteParaRondaTardia': 1,
  'src/services/tpv/table.tpv.service.ts#clearTable': 1,
  // naf9f31c (encargo 64000e): el CLEAR_TABLE sin red que nombra su cuenta comprueba la pertenencia bajo el candado.
  'src/services/tpv/table.tpv.service.ts#clearTableDeLaCuenta': 1,
  'src/services/tpv/table.tpv.service.ts#releaseTableIfSettled': 1,
  'src/services/tpv/table.tpv.service.ts#moveOrderToTable': 1,
  'src/services/tpv/table.tpv.service.ts#reconcileTableAfterOrderRemoved': 1,
  'src/services/tpv/table.tpv.service.ts#assignOrderWaiter': 1,
  'src/services/tpv/table.tpv.service.ts#deleteTable': 1,
  'src/mcp/tools/tables.ts#registerTableTools': 1,
  // Plan 3b writers (the final review's list)
  'src/services/dashboard/discountEngine.service.ts#applyDiscountToOrder': 1,
  'src/services/dashboard/discountEngine.service.ts#removeDiscountFromOrder': 1,
  'src/services/dashboard/discountEngine.service.ts#applyAutomaticDiscounts': 1,
  'src/services/dashboard/discountEngine.service.ts#applyManualDiscount': 1,
  'src/services/terminal-payment.service.ts#TerminalPaymentService.abrirDevolucionEnTerminal': 1,
  'src/services/tpv/discount.tpv.service.ts#applyCouponCode': 1,
  'src/services/mobile/comp-item.mobile.service.ts#compOrderItem': 1,
  'src/services/mobile/comp-item.mobile.service.ts#compWholeOrder': 1,
  'src/services/mobile/cortesia-pendiente.mobile.service.ts#revisarCortesiaPendiente': 1,
  'src/services/mobile/service-charge.mobile.service.ts#applyServiceCharge': 1,
  'src/services/mobile/service-charge.mobile.service.ts#removeServiceCharge': 1,
  'src/services/mobile/service-charge.mobile.service.ts#syncAutomaticServiceCharges': 1,
  'src/services/mobile/order.mobile.service.ts#createOrderWithItems': 1,
  'src/services/mobile/order.mobile.service.ts#executeExchangeInTransaction': 1,
  // C06: exchange advisory → kitchen/topology → new Order; charged evidence rolls back before the separate settle opener.
  'src/services/exchanges/exchange.service.ts#cancelExchange': 1,
  'src/services/mobile/order.mobile.service.ts#updateOrderDetails': 1,
  'src/services/mobile/order.mobile.service.ts#applyOrderDiscount': 1,
  'src/services/mobile/order.mobile.service.ts#removeOrderDiscount': 1,
  'src/services/mobile/order.mobile.service.ts#respuestaGuardadaDelCombo': 1,
  'src/services/mobile/order.mobile.service.ts#splitOrderItems': 1,
  'src/services/mobile/order.mobile.service.ts#splitOrderBySeat': 1,
  'src/services/promotions/promotion.service.ts#applyPromotionToOrder': 1,
  'src/services/promotions/promotion.service.ts#removePromotionFromOrder': 1,
  // hz:0e9fdf20:D1: «Devolver anticipo» anula la cuenta que sólo trae ese pago con `anularAnticipoDeLaLlegadaEnTx`, el de «Deshacer llegada».
  'src/services/reservation/anticipoDelPersonal.service.ts#devolverYDecir': 1,
  'src/services/mobile/loyalty.mobile.service.ts#redeemPointsToOrder': 1,
  'src/services/wallet/redeemStampReward.service.ts#redeemStampReward': 1,
  // D1 (dirección A): la vista previa del MCP corre el MISMO canje en una transacción que siempre se deshace (ORDER_LOCK_WAIT_BUDGET).
  'src/services/wallet/redeemStampReward.service.ts#vistaPreviaDelCanje': 1,
  // D36: «Cobrar» de la TPV retira la venta que se dejó antes de cobrar (cancelOrderInTransaction, ORDER_LOCK_WAIT_BUDGET).
  'src/services/tpv/ventaDeCobrarSinCobro.tpv.service.ts#anularVentaDeCobrarSinCobro': 1,
  // D36 «A con ensayo»: la limpieza que anula ventas de Cobrar abandonadas por TPV viejas (cancelOrderInTransaction, mismo presupuesto).
  'src/jobs/ventas-cobrar-abandonadas.job.ts#anularVentaDeCobrarAbandonada': 1,
  'src/services/mobile/areaTicket.mobile.service.ts#addAreaTicketItems': 1,
  'src/services/pos-sync/posSyncOrder.service.ts#processPosOrderEvent': 1,
  'src/services/tpv/payment.tpv.service.ts#updateOrderTotalsForStandalonePayment': 1,
  // KDS stage 3 × plan 3b (Codex, merge 30-sep): the author takes kitchen lock → Order lock → lines, like every writer
  'src/services/kds/kitchenTicketAuthoring.service.ts#authorKitchenTickets': 1,
  // develop f97a82b1: the abandoned-order cleanup rereads each order under the lock
  'src/jobs/abandoned-orders-cleanup.job.ts#AbandonedOrdersCleanupJob.runOnce': 1,
  // Sellos tardíos, ronda 1 post-QA (F1): «agregar cliente» de la TPV decide primario/acompañante bajo el candado de la venta
  'src/services/tpv/order.tpv.service.ts#addCustomerToOrder': 1,
  'src/services/tpv/order.tpv.service.ts#createAndAddCustomerToOrder': 1,
  // … y «quitar cliente» (ronda 2): promover en una venta cobrada exige payments:create, decidido bajo el MISMO candado
  'src/services/tpv/order.tpv.service.ts#removeCustomerFromOrder': 1,
  // … y el «Agregar cliente» del POS toma el MISMO candado primero (mismo orden que la TPV: sin bloqueos mutuos)
  'src/services/mobile/order.mobile.service.ts#attachCustomerToOrder': 1,
  // Ronda 3: editar los datos del invitado (R3-4: Order.customerId en una venta cobrada exige payments:create, decidido bajo
  // el candado) y el relleno de cliente de /fast (R3-2: venta → vínculo, como el POS; antes vínculo → venta, cruce A)
  'src/services/tpv/order.tpv.service.ts#updateGuestInfo': 1,
  'src/services/tpv/fastPaymentCustomer.ts#linkCustomerToExistingOrder': 1,
  // Already on the budget before the final wave
  'src/services/mobile/areaTicket.mobile.service.ts#claimAreaTicket': 1,
  'src/services/fiscal/confirmarContratoDePrecio.service.ts#confirmarContratoIvaIncluido': 1,
  'src/services/tpv/order.tpv.service.ts#addItemsToOrder': 1,
  'src/services/tpv/order.tpv.service.ts#removeOrderItem': 1,
  'src/services/tpv/order.tpv.service.ts#compItems': 1,
  'src/services/tpv/order.tpv.service.ts#voidItems': 1,
  'src/services/tpv/order.tpv.service.ts#applyDiscount': 1,
  'src/services/tpv/order.tpv.service.ts#addSerializedItemToOrder': 1,
  'src/services/mobile/order.mobile.service.ts#mergeOrders': 1,
  'src/services/mobile/order.mobile.service.ts#cancelOrder': 1,
  'src/services/dashboard/order.dashboard.service.ts#updateOrder': 1,
  'src/services/dashboard/sale-verification.org.dashboard.service.ts#editOrgSaleVerification': 1,
  'src/services/dashboard/order.dashboard.service.ts#deleteOrder': 1,
  // «Cancelar orden» del panel (30-oct): abre la transacción y le pasa el tx a `cancelOrderInTransaction` (el núcleo del POS).
  'src/services/dashboard/order.dashboard.service.ts#cancelarCuentaSinCobrar': 1,
  'src/services/mobile/areaTicketV7.mobile.service.ts#cancelAreaTicketCheckout': 1,
  'src/services/pos-sync/posSyncOrder.service.ts#processPosOrderDeleteEvent': 1,
  'src/services/pos-sync/posSyncOrderItem.service.ts#applyPosOrderItemEvent': 1,
  // Payment, refund and delivery lanes that take the same lock (outside the review's list; same rule)
  'src/services/mobile/order.mobile.service.ts#payCashOrder': 1,
  // Tarjetas de regalo (A8): el cobro con saldo abre su tx y el núcleo toma la Order; regresar el saldo toma la topología.
  'src/services/mobile/order.mobile.service.ts#payGiftCardBalanceOnOrder': 1,
  // Tarjetas 1b S2b (Q58): crear la cuenta de mostrador y cobrarla con saldo abren UNA transacción (llave → cuenta → premio → cobro).
  'src/services/mobile/order.mobile.service.ts#payGiftCardOnNewOrder': 1,
  // Máquina de efectivo (R4-1): la venta que la máquina ya cobró nace, se paga y se cierra en UNA transacción (cuenta → cobro → cierre).
  'src/services/mobile/order.mobile.service.ts#venderLoQueCobroLaMaquina': 1,
  'src/services/mobile/order.mobile.service.ts#returnGiftBalanceAndCancelOrder': 1,
  'src/services/dashboard/order.dashboard.service.ts#settleOrder': 1,
  'src/services/dashboard/manualPayment.service.ts#createManualPayment': 1,
  'src/services/dashboard/customer.dashboard.service.ts#settleCustomerBalance': 1,
  'src/services/dashboard/coupon.dashboard.service.ts#recordCouponRedemption': 1,
  'src/services/b4bit/b4bit.service.ts#settleOrderForConfirmedCryptoPayment': 2,
  'src/services/dashboard/refund.dashboard.service.ts#issueRefund': 1,
  'src/services/dashboard/reembolsoEnVariosCobros.service.ts#previewRefund': 1,
  'src/services/dashboard/reembolsoEnVariosCobros.service.ts#refundPayment': 1,
  'src/services/tpv/refund.tpv.service.ts#recordRefund': 1,
  'src/services/delivery-channels/core/cancelDeliveryOrder.service.ts#cancelDeliveryOrder': 1,
  'src/services/delivery-channels/core/applyDeliveryRefund.service.ts#applyDeliveryRefund': 1,
  // Pedidos en línea (plan 1a): cada transición toma el candado de la orden y la relee bajo él.
  'src/services/online-ordering/transitions.service.ts#casTransition': 1,
  // Tienda híbrida T9: pagado ⇒ «Por entregar» (una transacción por folio), el revivir de un folio cerrado ya saldado y la
  // relectura de la cuenta cancelada (R12), cada una con la Order de UN folio.
  'src/services/online-ordering/folios.service.ts#prepararFolioPagado': 1,
  'src/services/online-ordering/folios.service.ts#syncPaidClosedFolios': 1,
  'src/services/online-ordering/cancelledOrderSync.ts#cerrarCanceladasReleyendo': 1,
  // hz:be9ff982:D1: el pagado que venció sin llegada: una transacción por pedido, sólo marca su OnlineOrder.
  'src/services/online-ordering/alLlegar/sinLlegada.ts#marcarSinLlegada': 1,
  // S11: crear el folio (y el pedido de tarjeta) canjea en la misma transacción: el premio bloquea la cuenta NUEVA
  // (bloquearCuentaParaEditar) y el $0 de «Nadie» pasa a «Por entregar» (casTransitionInTx), con el presupuesto único.
  'src/services/online-ordering/order.service.ts#createOnlineOrder': 1,
  // F12 4b: «Ya llegó» crea el folio del pedido guardado con ese MISMO cuerpo (crearCuentaEnTx), en su propia transacción. Permisos 4d-2:
  // el cuerpo se llama `convertir`; `yaLlego` sólo le agrega, afuera, el reconocimiento del reenvío del mismo PIN (sin transacción).
  'src/services/online-ordering/alLlegar/yaLlego.service.ts#convertir': 1,
  // F12 4c1: la prueba de CAMBIO_DE_TOTAL corre ese mismo cuerpo en su propia transacción (a lo más 4 vueltas) y la deshace siempre.
  'src/services/online-ordering/alLlegar/yaLlego.service.ts#cambioDeTotal': 1,
  // hz:be9ff982:D1: «Ya llegó» de uno ya pagado con tarjeta: el CAS de siempre (`casTransitionInTx`), el vale y la marca de cocina.
  'src/services/online-ordering/alLlegar/yaLlegoPagado.service.ts#yaLlegoPagado': 1,
  // hz:be9ff982:D1: «Ya se entregó» del panel, de ese mismo pedido ya vencido: el mismo CAS y el vale, sin marca de cocina.
  'src/services/online-ordering/alLlegar/entregadoSinLlegada.ts#entregadoSinLlegada': 1,
  'src/services/online-ordering/card/confirm.service.ts#confirmCardAuthorization': 1,
  // D661 (3C): decide con el reloj real, bajo el candado de la cuenta, si un cobro en duda de «Nadie» se vuelve a mandar.
  'src/services/online-ordering/card/reconcile.service.ts#captureRetryStep': 1,
  // Fase 2 (T6): la transacción corta que pasa el cargo a CAPTURING y la que registra el cobro y acepta, cada una con la Order.
  'src/services/online-ordering/card/capture.service.ts#acceptCardOnlineOrder': 1,
  'src/services/online-ordering/card/capture.service.ts#finishCapture': 1,
  // r2 R1: registrar el cobro hecho a mano que encontró la liberación, con la Order.
  'src/services/online-ordering/card/release.service.ts#recordCapturedOutsideOnRelease': 1,
  // Fase 2 (T10): decidir la devolución a la tarjeta, la reversa de un fallo tardío y «Devolver por otro medio», cada una con la Order.
  'src/services/online-ordering/card/refund.service.ts#refundCardOnlineOrder': 1,
  'src/services/online-ordering/card/refund.service.ts#reverseRecordedRefund': 1,
  'src/services/online-ordering/card/refund.service.ts#resolveReversedCardRefund': 1,
  // D661 (Task 5): el desenlace sin devolución con el retiro de su reserva, y el cierre «Devuelto», cada uno con la Order.
  'src/services/online-ordering/card/refund.service.ts#terminarSinDevolver': 1,
  'src/services/online-ordering/card/refund.service.ts#cerrarComoDevuelto': 1,
  // D661 (Task 6): la devolución a saldo a favor — «primer-sobre», la decisión compartida con la Order y, en la misma transacción,
  // el renglón con su abono y el cierre «Devuelto» (que reentra la misma Order) —, con el presupuesto único (withDeadlockRetry).
  'src/services/online-ordering/card/refund.service.ts#devolverASaldoAFavor': 1,
  // D661 (ola final, C1): la vista previa del MCP lee lo que queda por devolver con el MISMO cálculo de la devolución
  // (`bloquearCobroParaReembolso`: la Order y su Payment), en una transacción corta que no escribe, con el presupuesto único.
  'src/services/online-ordering/card/refund.service.ts#porDevolverDeUnPedido': 1,
  // hz:866db0a4:D5: guardar el reembolso a la tarjeta de una liga, con su Order y su Payment (`bloquearCobroParaReembolso`).
  'src/services/online-ordering/card/refundDeLiga.service.ts#reembolsarLigaALaTarjeta': 1,
  // Tarjetas de regalo (B2): iniciar y liberar la cancelación de una venta toman la Order (abrirVentaDeTarjetasEnTx →
  // lockExistingOrderForPayment) y después sus sobres, con el presupuesto único.
  'src/services/giftCards/giftCardCancel.service.ts#iniciarCancelacionDeVenta': 1,
  'src/services/giftCards/giftCardCancel.service.ts#liberarCancelacionDeVenta': 1,
  // Tarjetas de regalo (B7): la revisión nocturna activa una cuenta pagada bajo el mismo candado que el cobro (Order → sobres).
  'src/jobs/giftCardReconciliation.job.ts#activarCuentaEnDb': 1,
  // hz:433063d4:D18: la pasada de paquetes de la misma revisión entrega un folio pagado bajo el candado de la cuenta, como el cobro.
  'src/jobs/giftCardReconciliation.job.ts#entregarPaquetesDeFolioEnDb': 1,
  // hz:433063d4:D18: «Ya se devolvió por fuera»: la cuenta → su cobro → los saldos de clases → las compras → el turno.
  'src/services/creditPacks/devolucionPorFuera.ts#registrarDevolucionPorFuera': 1,
  // hz:433063d4:D18: la revisión nocturna y el vigilante recalculan «Paquete sin respaldo» con la cuenta antes que el caso, como la TPV.
  'src/jobs/giftCardReconciliation.job.ts#recalcularCasoDelPaqueteEnDb': 1,
  'src/services/moneyCases/casosDelVigilante.ts#revisarCasosVencidosDelPaquete': 1,
  // hz:433063d4:D18: «Retirar el paquete» y «El negocio absorbe»: la cuenta → los saldos de clases → la compra que se retira → la entrega
  // (renglones de paquete, sus casos retenidos y su CreditPack) → el caso. Sin dinero.
  'src/services/creditPacks/puertaDelPaquete.ts#decidirEnElFolio': 1,
  // hz:57ef22f9: con `conCuenta`, la cuenta sin cerrar de un encargo antes que el encargo. El mismo presupuesto para quien no la pide: esa
  // transacción también espera a quien ya tiene el encargo.
  'src/services/workOrders/candado.ts#conEncargo': 1,
  'src/services/workOrders/facturaPorFuera.ts#marcarFacturadaPorFuera': 1,
}

/** Lock-taking transactions whose wait is governed by their own protocol, pinned verbatim so a change is re-reviewed. */
const OWN_BUDGET: Record<string, { options: string; reason: string }> = {
  'src/services/reservation/checkIn.service.ts#deshacerLlegada': {
    options: 'PRESUPUESTO_DEL_SELLO',
    reason:
      'hz:nube0000:na59c6c6 (antes hz:fa9494ad:D14): «Deshacer llegada» del panel, el POS y el MCP toma el candado de la cuenta para cancelarla (o anular su anticipo pagado en línea); abre con el presupuesto del sello (maxWait 10 s, timeout 15 s) porque antes espera el candado del cliente y el núcleo de reversa del sello (hz:ca384958:D4)',
  },
  'src/services/online-ordering/beneficios.service.ts#simularLaCadena': {
    options: 'SIMULACION.transaccion',
    reason:
      "S10 (R5''): the quote simulation only locks its own NEW Order (created in the same transaction) and the customer's own rows; it yields instead of waiting: { maxWait: 300, timeout: 800 } plus SET LOCAL lock_timeout 200ms / statement_timeout 500ms, and degrades to calculados:false",
  },
  'src/services/dashboard/paymentLink.service.ts#finalizePaymentLinkCheckout': {
    options: 'OPCIONES_DE_TRANSACCION_DEL_INTENTO',
    reason:
      'hz:433063d4:D18: the Order lock reached through `alQuedarPagadaEnTx` (the pack delivery of a folio) only runs for an account with a pack line on a folio; a link closes its OWN new sale (never a folio, never a pack line), so `entregarPaquetesSiProcedeEnTx` returns before locking. The transaction keeps the attempt-lock protocol of `recordOrderPayment`',
  },
  'src/services/dashboard/paymentLink.service.ts#completeCharge': {
    options: 'OPCIONES_DE_TRANSACCION_DEL_INTENTO',
    reason:
      'hz:433063d4:D18: the Order lock reached through `alQuedarPagadaEnTx` (the pack delivery of a folio) only runs for an account with a pack line on a folio; a link closes its OWN new sale (never a folio, never a pack line), so `entregarPaquetesSiProcedeEnTx` returns before locking. The transaction keeps the attempt-lock protocol of `recordOrderPayment`',
  },
  'src/services/dashboard/paymentLink.service.ts#finalizeMercadoPagoCheckout': {
    options: 'OPCIONES_DE_TRANSACCION_DEL_INTENTO',
    reason:
      'hz:433063d4:D18: the Order lock reached through `alQuedarPagadaEnTx` (the pack delivery of a folio) only runs for an account with a pack line on a folio; a link closes its OWN new sale (never a folio, never a pack line), so `entregarPaquetesSiProcedeEnTx` returns before locking. The transaction keeps the attempt-lock protocol of `recordOrderPayment`',
  },
  'src/services/delivery-channels/core/deliveryOrderIngestion.service.ts#ingestDeliveryOrder': {
    options: "{ etiqueta: 'ingestDeliveryOrder', timeout: 20_000, maxWait: 10_000 }",
    reason:
      'hz:433063d4:D18: the Order lock reached through `alQuedarPagadaEnTx` only runs for a folio with a pack line; a delivery order is created in this same transaction from the platform payload (never a folio, never a pack line), so the pack delivery returns before locking. Its own budget (a real Uber order under load) is unchanged',
  },
  'src/jobs/abandoned-orders-cleanup.job.ts#liberarComboNoCobrado': {
    options: "{ etiqueta: 'liberarComboNoCobrado', timeout: 5_000, maxWait: 5_000 }",
    reason:
      'S3 (hz:ca384958:D3): the combo-release sweep cancels ONE candidate per transaction with its own 5 s cap (plus SET LOCAL statement_timeout 5s); it never waits on the money locks (SKIP LOCKED / pg_try) and a candidate that runs out of time rolls back, warns and the cursor moves on, so it yields instead of holding the Order lock for the 15 s budget',
  },
  'src/services/billing/cobroDeSucursalSuspendida.ts#conciliarCobroDeLaSucursal': {
    options: '{ maxWait: 15_000, timeout: 120_000 }',
    reason:
      'hz:627e2d60:D8: takes NO Order lock; it is matched by name (`stripe.subscriptions.cancel` vs the `cancel` handler of online orders). Its only lock is its own advisory one per venue, held while Stripe answers (15 s per call)',
  },
  'src/services/tpv/payment.tpv.service.ts#recordOrderPayment': {
    options: 'OPCIONES_DE_TRANSACCION_DEL_INTENTO',
    reason:
      'attempt-lock protocol (Codex R6-2/R14-1): explicit READ COMMITTED and 10 s, with SET LOCAL lock_timeout (8 s) bounding every lock wait of the transaction, the Order included; owned by the cobro-remoto protocol',
  },
}

/** Functions that take the canonical Order lock on the transaction they RECEIVE; one that opens its own is an opener. */

/** The new helper is a seed only while its executable SQL still claims ordered Order rows FOR UPDATE. */
function hasOrderedOrderClaim(body: string): boolean {
  const sf = ts.createSourceFile('scope.ts', body, ts.ScriptTarget.Latest, true)
  let found = false
  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node) && ts.isPropertyAccessExpression(node.tag) && node.tag.name.text === '$queryRaw') {
      found ||= /FROM\s+"Order"[\s\S]*?ORDER BY "createdAt" DESC, id DESC FOR UPDATE/.test(node.template.getText(sf))
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

/** Scope delegation retains the old unconditional awaited Venue fence before each ordered Order claim. */
function hasVenueFenceBeforeOrderedOrderClaim(body: string): boolean {
  const sf = ts.createSourceFile('scope.ts', body, ts.ScriptTarget.Latest, true)
  const scope = sf.statements.find(ts.isFunctionDeclaration)
  if (!scope?.body || scope.name?.text !== 'lockTableOrderScope') return false
  const client = scope.parameters[0]?.name
  if (!client || !ts.isIdentifier(client)) return false
  const fences: number[] = []
  const claims: number[] = []
  const visit = (node: ts.Node): void => {
    if (node !== scope && (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node))) return
    if (
      ts.isCallExpression(node) &&
      calleeName(node) === 'lockOrdersForUpdate' &&
      ts.isAwaitExpression(node.parent) &&
      node.arguments[0]?.getText(sf) === client.text
    )
      claims.push(node.getStart(sf))
    if (
      ts.isTaggedTemplateExpression(node) &&
      ts.isPropertyAccessExpression(node.tag) &&
      node.tag.name.text === '$queryRaw' &&
      ts.isIdentifier(node.tag.expression) &&
      node.tag.expression.text === client.text &&
      ts.isAwaitExpression(node.parent)
    ) {
      const sql = node.template.getText(sf)
      if (/FROM\s+"Order"[\s\S]*?ORDER BY "createdAt" DESC, id DESC FOR UPDATE/.test(sql)) claims.push(node.getStart(sf))
      if (/FROM\s+"Venue"[\s\S]*?FOR KEY SHARE/.test(sql)) {
        const declaration = node.parent.parent
        // A nested/conditional/foreign-client fence does not prove the unconditional claim ordering.
        if (
          ts.isVariableDeclaration(declaration) &&
          ts.isVariableDeclarationList(declaration.parent) &&
          ts.isVariableStatement(declaration.parent.parent) &&
          declaration.parent.parent.parent === scope.body
        )
          fences.push(node.getStart(sf))
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(scope)
  return fences.length === 1 && claims.length > 0 && claims.every(position => fences[0] < position)
}

/**
 * hz:0f02ba7c:D5: an HTTP handler, never called with a transaction, that only shares its name with the service `createReservation`.
 * It reads how the link of a repeated booking is doing (`estadoDeLaLiga`, which records a payment in its OWN transaction); matched by
 * name it would turn every caller of the service into a lock holder. The service itself is still classified by its own code.
 */
const HANDLER_HOMONYMS = new Set(['src/controllers/public/reservation.public.controller.ts#createReservation'])

function orderLockHelpers(code: Map<string, string>, calls: Call[]): Set<string> {
  const calleesByOwner = new Map<string, Set<string>>()
  for (const c of calls) calleesByOwner.set(c.owner, (calleesByOwner.get(c.owner) ?? new Set()).add(c.callee))
  // `bloquearVentaParaLiga` (sellos tardíos, ronda 3): el candado de la venta de las LIGAS de cliente — la MISMA fila, en modo
  // `FOR NO KEY UPDATE` (serializa contra el cobro y las demás ligas sin chocar con las llaves foráneas de las métricas).
  const helpers = new Set(['lockExistingOrderForPayment', 'bloquearVentaParaLiga'])
  if (hasOrderedOrderClaim(code.get('src/services/shared/tableOrderLock.ts#lockOrdersForUpdate') ?? '')) helpers.add('lockOrdersForUpdate')
  if (hasOrderedOrderClaim(code.get('src/services/shared/tableOrderLock.ts#lockTableOrderScope') ?? '')) helpers.add('lockTableOrderScope')
  for (let grew = true; grew; ) {
    grew = false
    for (const [key, body] of code) {
      const name = key.split('#')[1]
      // Quien abre su propia transacción no toma la cuenta en la de quien lo llama.
      if (helpers.has(name) || HANDLER_HOMONYMS.has(key) || /\$transaction\(|withDeadlockRetry\(|withDeliveryOrderLock\(/.test(body))
        continue
      if ([...(calleesByOwner.get(key) ?? [])].some(callee => helpers.has(callee))) {
        helpers.add(name)
        grew = true
      }
    }
  }
  return helpers
}

const ONE_BUDGET = { timeout: '15000', maxWait: '5000' }

/**
 * `timeout` / `maxWait` of a `$transaction` options literal: a number's value (`15_000` ⇒ '15000') or the expression text.
 * The shared `ORDER_LOCK_WAIT_BUDGET` stands for its value, which its own test pins.
 */
function budgetOf(options: ts.Expression | undefined): { timeout?: string; maxWait?: string } {
  if (options?.getText() === 'ORDER_LOCK_WAIT_BUDGET') return ONE_BUDGET
  const value = (name: string) => {
    const e = property(options, name)
    return e && (ts.isNumericLiteral(e) ? e.text : e.getText())
  }
  return { timeout: value('timeout'), maxWait: value('maxWait') }
}

function transactionTakesOrderLock(t: Transaction, helpers: Set<string>): boolean {
  return t.callees.some(
    c => helpers.has(c.name) || OPTIONAL_TX.some(o => o.callee === c.name && hasCallerTransaction(c.argNodes?.[o.txIndex])),
  )
}

describe('every transaction that takes the canonical Order lock waits on ONE budget (Ruling T8-R2)', () => {
  const { code, calls, transactions } = scan()
  const helpers = orderLockHelpers(code, calls)
  // Named transaction callbacks resolve their nearest lexical binding; callbacks handed to a
  // wrapper that opens the transaction (withDeliveryOrderLock) are covered by its own pin below. Raw
  // `SELECT … FROM "Order" … FOR UPDATE` outside the canonical helper is outside this rule (listed in the final-wave report).
  const locking = transactions.filter(t => transactionTakesOrderLock(t, helpers))

  it('scope delegation preserves the Venue KEY SHARE fence before ordered Order FOR UPDATE', () => {
    expect(hasVenueFenceBeforeOrderedOrderClaim(code.get('src/services/shared/tableOrderLock.ts#lockTableOrderScope') ?? '')).toBe(true)
  })

  it('finds the lock-taking transactions (a collapse means the scanner broke, not the code)', () => {
    for (const helper of ['lockDiscountOrder', 'requireOpenOrder', 'applyPromotionInTransaction', 'assertOrderCancellableUnderLock'])
      expect({ helper, found: helpers.has(helper) }).toEqual({ helper, found: true })
    expect(locking.length).toBeGreaterThanOrEqual(45)
  })

  it('every lock-taking transaction is pinned: a new one is classified here before it ships', () => {
    const found = locking.reduce<Record<string, number>>((acc, t) => ({ ...acc, [t.owner]: (acc[t.owner] ?? 0) + 1 }), {})
    const pinned = { ...ORDER_LOCK_TRANSACTIONS, ...Object.fromEntries(Object.keys(OWN_BUDGET).map(owner => [owner, 1])) }
    expect(found).toEqual(pinned)
  })

  it.each(locking.map(t => [`${t.owner}:${t.line}`, t] as const))('%s opens with the one budget (or its pinned OWN_BUDGET)', (site, t) => {
    const own = OWN_BUDGET[t.owner]
    if (own) expect({ site, options: t.options?.getText() }).toEqual({ site, options: own.options })
    else expect({ site, ...budgetOf(t.options) }).toEqual({ site, ...ONE_BUDGET })
  })

  it('ORDER_LOCK_WAIT_BUDGET, next to the canonical lock helper, is { timeout: 15_000, maxWait: 5_000 }', () => {
    // The printer drops numeric separators: `15_000` is printed `15000`.
    expect(code.get('src/services/shared/paymentShiftClaim.ts#ORDER_LOCK_WAIT_BUDGET')).toMatch(
      /ORDER_LOCK_WAIT_BUDGET = \{ timeout: 15_?000, maxWait: 5_?000 \} as const/,
    )
  })

  it('withDeliveryOrderLock (delivery advisory → Order) opens its transaction on the same budget', () => {
    const [opener] = transactions.filter(t => t.owner === 'src/services/delivery-channels/core/deliveryOrderLock.ts#withDeliveryOrderLock')
    expect(budgetOf(opener?.options)).toEqual({ timeout: 'CANDADO_TX_TIMEOUT_MS', maxWait: '5000' })
    expect(code.get('src/services/delivery-channels/core/deliveryOrderLock.ts#CANDADO_TX_TIMEOUT_MS')).toMatch(
      /CANDADO_TX_TIMEOUT_MS = 15_?000\b/,
    )
  })
})

describe('R11 (Codex r5): quien rearma el dinero de una orden desde sus renglones rechaza las importadas', () => {
  const { calls, code } = scan()
  // La última (hz:14c40593:D4): la regla de separar salió a su función, que rechaza la importada (comprobado abajo).
  const MARCAS = ['rechazarSiEsImportada(', 'esOrdenImportada(', 'exigirQueSePuedaSeparar(']
  // Nacen en Avoqado en la misma transacción (nunca son importadas), o son el ayudante mismo, cuyos llamadores ya pasan la red.
  const EXENTOS = new Set([
    'src/services/exchanges/exchangeTx.ts#createExchangeSaleInTx',
    'src/services/tpv/order.tpv.service.ts#createOrderWithItems',
    'src/services/mobile/order.mobile.service.ts#crearVentaDeMostradorEnTx',
    // hz:afea9bc6:D2: la cortesía de una venta que nace en la misma transacción (Cobrar y vales).
    'src/services/mobile/order.mobile.service.ts#registrarCortesiasEnTx',
    'src/services/mobile/comp-item.mobile.service.ts#recalculateOrderTotals',
    // B2c T5: el vale nace en Avoqado (`openAreaTicket`): nunca es importado.
    'src/services/mobile/areaTicket.mobile.service.ts#addAreaTicketItems',
    // Descuento en ligas de pago: la venta de la liga nace en la misma transacción (nunca es importada).
    'src/services/dashboard/paymentLink.service.ts#completeCharge',
    'src/services/dashboard/paymentLink.service.ts#finalizeMercadoPagoCheckout',
    'src/services/dashboard/paymentLink.service.ts#finalizePaymentLinkCheckout',
    // S10: el cupón de la tienda va sobre la cuenta que la cotización (o el folio) acaba de crear en la misma transacción.
    'src/services/online-ordering/beneficios.service.ts#aplicarCuponEnTx',
    // Rumbo A del combo (hz:ca384958:D3): el ayudante del canje; sus llamadores rechazan la importada en leerElCanjeEnTx antes
    // («El canje del premio: la cadena», en el manifiesto de arriba).
    'src/services/wallet/redeemStampReward.service.ts#escribirLaFilaDelPremioEnTx',
    // La cuenta de un encargo nace en Avoqado, y ésta sólo acepta una con `workOrderId` (`leer`).
    'src/services/workOrders/contenido.ts#reescribirCuentaEnTx',
  ])
  // hz:2eb4740a:D14: es automático y no rechaza: su lectura ni siquiera trae las que no nacieron en Avoqado.
  const LAS_SALTA_AL_LEER: Record<string, string> = {
    'src/services/shared/automaticosDelGrupoTx.ts#moverLoEnviadoAlClienteEnTx': "originSystem: 'AVOQADO'",
  }
  const rearman = [
    ...new Set(calls.filter(c => c.callee === 'sincronizarRepartos' || c.callee === 'recalculateOrderTotals').map(c => c.owner)),
  ].filter(o => !EXENTOS.has(o))
  // Recontados el 14-dic (rumbo A, hz:ca384958:D3): 22, porque el ayudante del canje (escribirLaFilaDelPremioEnTx) pasó a EXENTOS
  // con su cadena comprobada; ningún escritor desapareció.
  it('la red encuentra a los escritores (contados el 14-dic: 22; si colapsa, se rompió el escáner)', () => {
    expect(rearman.length).toBeGreaterThanOrEqual(22)
  })
  it.each([...rearman].sort())('%s rechaza (o, si es automático, salta) las órdenes importadas', key => {
    const cuerpo = code.get(key) ?? ''
    const marcas = LAS_SALTA_AL_LEER[key] ? [LAS_SALTA_AL_LEER[key]] : MARCAS
    expect({ key, guarda: marcas.some(m => cuerpo.includes(m)) }).toEqual({ key, guarda: true })
  })
  it('la regla de separar (`exigirQueSePuedaSeparar`) rechaza las importadas', () => {
    expect(code.get('src/services/mobile/separarCuenta/noSePuedeSeparar.ts#exigirQueSePuedaSeparar')).toContain('rechazarSiEsImportada(')
  })
})

describe('Mesas lock/budget scanner regressions', () => {
  const source = (text: string) => ts.createSourceFile('fixture.ts', text, ts.ScriptTarget.Latest, true)
  const opener = (text: string): Transaction => {
    const sf = source(text)
    let result: Transaction | undefined
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && (calleeName(node) === '$transaction' || calleeName(node) === 'withDeadlockRetry')) {
        result = {
          owner: ownerOf(node),
          line: 1,
          options: calleeName(node) === 'withDeadlockRetry' ? opcionesDelReintento(node.arguments[1]) : node.arguments[1],
          callees: calleesOf(transactionCallback(node.arguments[0], node)),
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
    if (!result) throw new Error('fixture has no transaction')
    return result
  }

  it('seeds only the real ordered Order SQL and propagates through a tx-only helper', () => {
    const body =
      'async function lockTableOrderScope(tx) { await tx.$queryRaw`SELECT id FROM "Order" ORDER BY "createdAt" DESC, id DESC FOR UPDATE`; }'
    const key = 'src/services/shared/tableOrderLock.ts#lockTableOrderScope'
    const call: Call = {
      callee: 'lockTableOrderScope',
      owner: 'fixture.ts#mergeOrdersInTransaction',
      file: 'fixture.ts',
      args: ['tx'],
      argNodes: ts.factory.createNodeArray([ts.factory.createIdentifier('tx')]),
    }
    const code = new Map([
      [key, body],
      ['fixture.ts#mergeOrdersInTransaction', 'async function mergeOrdersInTransaction(tx) { await lockTableOrderScope(tx); }'],
    ])
    expect(orderLockHelpers(code, [call]).has('mergeOrdersInTransaction')).toBe(true)
    expect(orderLockHelpers(new Map([[key, body.replace('FOR UPDATE', 'FOR SHARE')]]), [call]).has('lockTableOrderScope')).toBe(false)
    expect(hasOrderedOrderClaim(body.replace('"Order"', '"Table"'))).toBe(false)
    expect(hasOrderedOrderClaim(body.replace('ORDER BY "createdAt" DESC, id DESC', 'ORDER BY id'))).toBe(false)
  })

  it.each([
    ['con el tx de quien lo llama, sí', 'cuerpo(tx)', true],
    ['si abre la suya con withDeadlockRetry, no', "withDeadlockRetry(cuerpo, { etiqueta: 'conX', ...ORDER_LOCK_WAIT_BUDGET })", false],
  ])('quien toma la cuenta hace que quien lo llama también la tome: %s', (_caso, corre, laToma) => {
    const conX = `async function conX(tx) { const cuerpo = tx => lockExistingOrderForPayment(tx); return ${corre} }`
    const code = new Map([
      ['fixture.ts#conX', conX],
      ['fixture.ts#llamador', 'async function llamador(tx) { await conX(tx) }'],
    ])
    const llama = (owner: string, callee: string): Call => ({
      callee,
      owner: `fixture.ts#${owner}`,
      file: 'fixture.ts',
      args: ['tx'],
      argNodes: ts.factory.createNodeArray([ts.factory.createIdentifier('tx')]),
    })
    const helpers = orderLockHelpers(code, [llama('conX', 'lockExistingOrderForPayment'), llama('llamador', 'conX')])
    expect([helpers.has('conX'), helpers.has('llamador')]).toEqual([laToma, laToma])
  })

  it('rejects a removed, reordered, conditional or foreign-client Venue fence', () => {
    const venue = 'const venues = await tx.$queryRaw`SELECT id FROM "Venue" FOR KEY SHARE`;'
    const order = 'const orders = await tx.$queryRaw`SELECT id FROM "Order" ORDER BY "createdAt" DESC, id DESC FOR UPDATE`;'
    const scope = (parts: string) => `async function lockTableOrderScope(tx) { ${parts} }`
    expect(hasVenueFenceBeforeOrderedOrderClaim(scope(venue + order))).toBe(true)
    expect(hasVenueFenceBeforeOrderedOrderClaim(scope(order))).toBe(false)
    expect(hasVenueFenceBeforeOrderedOrderClaim(scope(order + venue))).toBe(false)
    expect(hasVenueFenceBeforeOrderedOrderClaim(scope(venue.replace('FOR KEY SHARE', 'FOR SHARE') + order))).toBe(false)
    expect(hasVenueFenceBeforeOrderedOrderClaim(scope(`if (condition) { ${venue} } ${order}`))).toBe(false)
    expect(hasVenueFenceBeforeOrderedOrderClaim(scope(venue.replace('tx.$queryRaw', 'foreign.$queryRaw') + order))).toBe(false)
    expect(hasVenueFenceBeforeOrderedOrderClaim(scope(`// ${venue}\n${order}`))).toBe(false)
  })

  it('finds a lexical local callback and rejects its missing/wrong budget', () => {
    const local =
      'async function updateOrder() { const update = async tx => lockTableOrderScope(tx); return prisma.$transaction(update, OPTIONS); }'
    const noBudget = opener(local.replace(', OPTIONS', ''))
    expect(noBudget.callees.some(c => c.name === 'lockTableOrderScope')).toBe(true)
    expect(budgetOf(noBudget.options)).not.toEqual(ONE_BUDGET)
    expect(budgetOf(opener(local.replace('OPTIONS', '{ timeout: 5000, maxWait: 2000 }')).options)).not.toEqual(ONE_BUDGET)
    expect(budgetOf(opener(local.replace('OPTIONS', 'ORDER_LOCK_WAIT_BUDGET')).options)).toEqual(ONE_BUDGET)
  })

  it('withDeadlockRetry: `{ etiqueta, ...ORDER_LOCK_WAIT_BUDGET }` vale el presupuesto; sin presupuesto o con otro, se señala', () => {
    const local = 'async function f() { return withDeadlockRetry(async tx => lockTableOrderScope(tx), OPTIONS) }'
    const con = opener(local.replace('OPTIONS', "{ etiqueta: 'f', ...ORDER_LOCK_WAIT_BUDGET }"))
    expect(con.callees.some(c => c.name === 'lockTableOrderScope')).toBe(true)
    expect(budgetOf(con.options)).toEqual(ONE_BUDGET)
    expect(budgetOf(opener(local.replace('OPTIONS', "{ etiqueta: 'f' }")).options)).not.toEqual(ONE_BUDGET)
    expect(budgetOf(opener(local.replace(', OPTIONS', '')).options)).not.toEqual(ONE_BUDGET)
    expect(budgetOf(opener(local.replace('OPTIONS', "{ etiqueta: 'f', timeout: 5000, maxWait: 2000 }")).options)).not.toEqual(ONE_BUDGET)
    expect(budgetOf(opener(local.replace('OPTIONS', "{ etiqueta: 'f', timeout: 15_000, maxWait: 5_000 }")).options)).toEqual(ONE_BUDGET)
  })

  it('does not use a homonymous callback from another lexical scope', () => {
    const t = opener(
      'async function update(tx) { await lockTableOrderScope(tx); } async function other() { const update = async tx => writeMetadata(tx); return prisma.$transaction(update); }',
    )
    expect(t.callees.some(c => c.name === 'lockTableOrderScope')).toBe(false)
    expect(t.callees.some(c => c.name === 'writeMetadata')).toBe(true)
  })

  it('distinguishes undefined plus options from tx plus options, while global/import aliases remain caller arguments', () => {
    const call = (text: string) => {
      const st = source(text).statements[0]
      if (!ts.isExpressionStatement(st) || !ts.isCallExpression(st.expression)) throw new Error('invalid call fixture')
      return st.expression
    }
    const ownOptional = opener('prisma.$transaction(tx => applyPromotionToOrder(payload, undefined, options), ORDER_LOCK_WAIT_BUDGET)')
    const callerOptional = opener('prisma.$transaction(tx => applyPromotionToOrder(payload, tx, options), ORDER_LOCK_WAIT_BUDGET)')
    expect(transactionTakesOrderLock(ownOptional, new Set())).toBe(false)
    expect(transactionTakesOrderLock(callerOptional, new Set())).toBe(true)
    expect(hasCallerTransaction(call('applyPromotionToOrder(payload, undefined, options)').arguments[1])).toBe(false)
    expect(hasCallerTransaction(call('applyPromotionToOrder(payload, tx, options)').arguments[1])).toBe(true)
    for (const importedName of ['prisma', 'tenantPrisma']) {
      const arg = call(`applyPromotionToOrder(payload, ${importedName}, options)`).arguments[1]
      expect(hasCallerTransaction(arg)).toBe(true)
      expect(ts.isIdentifier(arg) && new Set([importedName]).has(arg.text)).toBe(true)
    }
  })
})
