/**
 * hz:433063d4:D18 (diseño §3.2): dos lectores únicos, mirando sólo el texto de `src/`, y quién pasa `items` a la entrega.
 *  · Toda cuenta que queda pagada pasa por `alQuedarPagadaEnTx` (activa los sobres Y entrega los paquetes): nadie más llama
 *    `activarSobresDeCuentaPagadaEnTx(` directo. Un camino nuevo que lo llame suelto activaría las tarjetas y dejaría las clases sin
 *    entregar.
 *  · La titular de un renglón de paquete se lee en UN lugar (`titularDelRenglonEnTx`, en `creditPacksOnPaidOrder.ts`): la entrega, el
 *    retiro y el saldo a favor de la devolución deben contestar lo mismo. Crearla (al nacer el folio) no es leerla.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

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
/**
 * `archivo#función` de cada llamada a `alQuedarPagadaEnTx` que pasa `items` (por función, no por línea: las líneas se mueven). Un argumento
 * que no se puede leer aquí (no es un objeto escrito ahí mismo, o trae `...algo`) cuenta como que los pasa.
 */
function quienPasaItems(): string[] {
  return archivos('src').flatMap(archivo => {
    const texto = readFileSync(join(RAIZ, archivo), 'utf8')
    if (!texto.includes('alQuedarPagadaEnTx(')) return []
    const sf = ts.createSourceFile(archivo, texto, ts.ScriptTarget.Latest, true)
    const sitios: string[] = []
    const visitar = (n: ts.Node, funcion: string): void => {
      const conNombre =
        ts.isFunctionDeclaration(n) ||
        ts.isMethodDeclaration(n) ||
        (ts.isVariableDeclaration(n) && n.initializer && ts.isArrowFunction(n.initializer))
      const dentro = conNombre ? (n.name?.getText(sf) ?? funcion) : funcion
      if (ts.isCallExpression(n) && n.expression.getText(sf) === 'alQuedarPagadaEnTx') {
        const p = n.arguments[1]
        const sinItems = p && ts.isObjectLiteralExpression(p) && p.properties.every(x => x.name && x.name.getText(sf) !== 'items')
        if (!sinItems) sitios.push(`${archivo}#${dentro}`)
      }
      n.forEachChild(hijo => visitar(hijo, dentro))
    }
    visitar(sf, '(módulo)')
    return sitios
  })
}
const deArchivo = (sitio: string) => sitio.split(':')[0]

describe('alQuedarPagadaEnTx: la única puerta de «la cuenta quedó pagada»', () => {
  /**
   * Los que pasan los renglones que ya leyeron. Tiene que ser la lista COMPLETA de la cuenta (sin `take`, sin `where`, sin escoger): una
   * parcial cuyos renglones dicen todos `creditPackId: null` salta la entrega, y las clases no llegan hasta la pasada de la noche.
   */
  const COMPLETA = 'lee todos los renglones de la cuenta'
  const CON_TOPE = 'lee todos: si pasan del tope, lanza antes de llamar'
  const LISTA_REVISADA: Array<[sitio: string, porQue: string]> = [
    ['src/services/b4bit/b4bit.service.ts#settleOrderForConfirmedCryptoPayment', CON_TOPE],
    ['src/services/dashboard/customer.dashboard.service.ts#settleCustomerBalance', COMPLETA],
    ['src/services/dashboard/order.dashboard.service.ts#settleOrder', COMPLETA],
    ['src/services/dashboard/manualPayment.service.ts#createManualPayment', COMPLETA],
    ['src/services/dashboard/paymentLink.service.ts#completeCharge', COMPLETA],
    ['src/services/dashboard/paymentLink.service.ts#finalizeMercadoPagoCheckout', COMPLETA],
    ['src/services/dashboard/paymentLink.service.ts#finalizePaymentLinkCheckout', COMPLETA],
    [
      'src/services/delivery-channels/core/deliveryOrderIngestion.service.ts#ingestDeliveryOrder',
      'PARCIAL a propósito (sin el envío): un pedido de reparto nunca trae paquete',
    ],
    ['src/services/exchanges/exchangeSettle.ts#exchangeSalePostingInTx', CON_TOPE],
    ['src/services/mobile/order.mobile.service.ts#registrarAbonoEnTx', COMPLETA],
    [
      'src/services/mobile/order.mobile.service.ts#registrarAbonoEnTx',
      'dinero a una venta ya cerrada: PARCIAL a propósito, sólo el de tarjeta de regalo y sin `creditPackId`, así que se pregunta',
    ],
    ['src/services/online-ordering/card/capture.service.ts#finishCapture', COMPLETA],
    ['src/services/online-ordering/folios.service.ts#cerrarFolioEnCeroEnTx', COMPLETA],
    ['src/services/tpv/payment.tpv.service.ts#settleStandalonePaymentInTx', COMPLETA],
    ['src/services/tpv/payment.tpv.service.ts#updateOrderTotalsForStandalonePayment', COMPLETA],
  ]
  const PERMITIDOS = ['src/services/giftCards/giftCardLedger.ts', 'src/services/creditPacks/entregaDelFolio.ts']

  it('ningún flujo llama activarSobres… directo: va por alQuedarPagadaEnTx', () => {
    expect(apariciones(/activarSobresDeCuentaPagadaEnTx\(/).filter(f => !PERMITIDOS.includes(deArchivo(f)))).toEqual([])
  })

  it('los escritores que dejan la cuenta pagada sí llaman alQuedarPagadaEnTx (el inventario no está vacío)', () => {
    expect(new Set(apariciones(/alQuedarPagadaEnTx\(tx,/).map(deArchivo)).size).toBeGreaterThanOrEqual(12)
  })

  it('quien pasa `items` pasa la lista COMPLETA de la cuenta: uno nuevo se revisa antes de entrar aquí', () => {
    expect(quienPasaItems().sort()).toEqual(LISTA_REVISADA.map(([sitio]) => sitio).sort())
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
