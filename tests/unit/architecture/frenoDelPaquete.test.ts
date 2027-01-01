/**
 * hz:a5bfc2b4:D1, regla 12: un pedido en línea con algo pagado con el paquete se cobra o se cancela completo. El freno vive dentro de
 * `assertCardOrderMoneyFrozenInTx`, que ya llaman todos los que cambian una cuenta; quien sólo rebaja o sube el total lo dice con
 * `soloRebaja`. Aquí está escrito a mano quién lo dice y por qué: una llamada nueva, o una que cambie de lado, se decide y se anota.
 * Y también quién cambia una cuenta SIN llamarla (`NO_LA_LLAMAN`): un escritor nuevo que la olvide no puede pasar callado. Quiénes son los
 * escritores lo dice `cuentaAnuladaNoSeEdita.reviewed.json`, y su propia guardia obliga a anotar ahí al nuevo.
 *
 * `soloRebaja` sólo si no toca renglones, cantidades ni a qué cuenta pertenecen. Una cortesía se queda frenada. En la duda, frenada.
 */
import fs from 'fs'
import path from 'path'
import ts from 'typescript'
import escritores from './cuentaAnuladaNoSeEdita.reviewed.json'

const SRC = path.join(__dirname, '../../../src')
const GUARDA = 'assertCardOrderMoneyFrozenInTx'

/** Con `soloRebaja`: función → por qué no mueve lo que cubrió el paquete. */
const SOLO_REBAJAN: Record<string, string> = {
  'services/dashboard/discountEngine.service.ts#lockDiscountOrder':
    'el motor de descuentos (poner, quitar, automáticos, a mano); si lo que se pide a mano es una cortesía, quien llama lo dice',
  'services/tpv/discount.tpv.service.ts#applyCouponCode':
    'un cupón rebaja la cuenta; el que regala pasa otra vez por la guarda, sin permiso',
  'services/tpv/order.tpv.service.ts#applyDiscount':
    'un % o pesos de la terminal, a la cuenta o a un renglón: baja su importe, no su cantidad',
  'services/tpv/table.tpv.service.ts#moveOrderToTableInTransaction': 'mover de mesa: la misma cuenta, con sus mismos renglones',
  'services/mobile/order.mobile.service.ts#updateOrderDetailsInTransaction':
    'comensales, nombre y notas: a lo más se recalcula el cobro por servicio',
  'services/mobile/order.mobile.service.ts#applyOrderDiscountInTransaction':
    'el descuento de la mesa; la cortesía del catálogo pasa otra vez por la guarda, sin permiso',
  'services/mobile/order.mobile.service.ts#removeOrderDiscountInTransaction': 'quitar un descuento: la cuenta regresa a lo que era',
  'services/mobile/service-charge.mobile.service.ts#requireOpenOrder': 'poner o quitar el cobro por servicio',
  'services/mobile/loyalty.mobile.service.ts#redeemPointsToOrderInTransaction':
    'canjear puntos es un descuento, y la tienda lo llama al crear el pedido, ya con el crédito gastado',
  'services/wallet/redeemStampReward.service.ts#leerElCanjeEnTx':
    'canjear el premio es un descuento, y la tienda lo llama al crear el pedido, ya con el crédito gastado',
  'services/wallet/redeemStampReward.service.ts#vistaPreviaDelCanjeEnTx': 'la vista previa de ese mismo canje: no escribe nada',
}

/** Frenadas: función → cuántas veces llama a la guarda sin `soloRebaja`. */
const FRENADAS: Record<string, number> = {
  // Agregar, multiplicar, quitar y anular.
  'services/tpv/order.tpv.service.ts#addItemsToOrder': 1,
  'services/tpv/order.tpv.service.ts#addSerializedItemToOrder': 1,
  'services/tpv/order.tpv.service.ts#removeOrderItem': 1,
  'services/tpv/order.tpv.service.ts#voidItems': 1,
  'services/promotions/promotion.service.ts#applyPromotionInTransaction': 1,
  'services/promotions/promotion.service.ts#removePromotionFromOrder': 1,
  // Regalar.
  'services/tpv/order.tpv.service.ts#compItemsInTx': 1,
  'services/mobile/comp-item.mobile.service.ts#compOrderItemInTransaction': 1,
  'services/mobile/comp-item.mobile.service.ts#compWholeOrderInTransaction': 1,
  'services/mobile/cortesia-pendiente.mobile.service.ts#revisarCortesiaPendiente': 1,
  // Las cortesías que entran como descuento (del catálogo, por cupón, o un % o fijo que deja los productos en $0, hz:e0b12f00:D1): la
  // segunda vuelta por la guarda, cuando ya se sabe que regala.
  'services/dashboard/discountEngine.service.ts#applyDiscountToOrderInTx': 1,
  'services/dashboard/discountEngine.service.ts#applyManualDiscount': 1,
  'services/tpv/discount.tpv.service.ts#applyCouponCode': 1,
  'services/tpv/order.tpv.service.ts#applyDiscount': 1,
  'services/mobile/order.mobile.service.ts#applyOrderDiscountInTransaction': 2,
  // Separar y juntar (las dos cuentas).
  'services/mobile/order.mobile.service.ts#splitOrderItemsInTransaction': 1,
  'services/mobile/order.mobile.service.ts#splitOrderBySeatInTransaction': 1,
  'services/mobile/order.mobile.service.ts#mergeOrdersInTransaction': 2,
}

/** Cambian una cuenta y no llaman a la guarda: función → por qué no hace falta. Si toca renglones, no va aquí: llama a la guarda. */
const NO_LA_LLAMAN: Record<string, string> = {
  // La llama quien les toma la cuenta.
  'services/dashboard/discountEngine.service.ts#applyAutomaticDiscounts': 'pasa por `lockDiscountOrder`',
  'services/dashboard/discountEngine.service.ts#removeDiscountFromOrder': 'pasa por `lockDiscountOrder`',
  'services/mobile/service-charge.mobile.service.ts#applyServiceChargeInTransaction': 'pasa por `requireOpenOrder`',
  'services/mobile/service-charge.mobile.service.ts#removeServiceChargeInTransaction': 'pasa por `requireOpenOrder`',
  'services/wallet/redeemStampReward.service.ts#canjearPremioEnTx': 'pasa por `leerElCanjeEnTx`',
  'services/wallet/redeemStampReward.service.ts#calcularElCanjeEnTx': 'pasa por `leerElCanjeEnTx`',
  'services/wallet/redeemStampReward.service.ts#simularCanjeEnTx': 'pasa por `leerElCanjeEnTx`, y deshace lo que escribe',
  // Sólo el cliente o los datos de la cuenta.
  'services/mobile/order.mobile.service.ts#attachCustomerToOrder': 'liga un cliente; a lo más quita el descuento del anterior',
  'services/tpv/fastPaymentCustomer.ts#linkCustomerToExistingOrder': 'liga un cliente',
  'services/tpv/order.tpv.service.ts#leerVentaBajoCandado': 'sólo lee la venta, para ligar o quitar un cliente',
  'services/tpv/order.tpv.service.ts#addCustomerToOrder': 'liga un cliente; a lo más quita el descuento del anterior',
  'services/tpv/order.tpv.service.ts#createAndAddCustomerToOrder': 'liga un cliente; a lo más quita el descuento del anterior',
  'services/tpv/order.tpv.service.ts#removeCustomerFromOrder': 'quita un cliente y, a lo más, su descuento',
  'services/tpv/order.tpv.service.ts#updateGuestInfo': 'comensales, nombre y notas',
  'services/dashboard/order.dashboard.service.ts#updateOrder':
    'la ficha del panel: estado, cliente, mesero, fecha, folio y tipo; el dinero que le manden lo ignora',
  'services/fiscal/confirmarContratoDePrecio.service.ts#confirmarContratoIvaIncluido': 'dice que los precios ya traían el IVA',
  // Sólo el total, o ni eso.
  'services/mobile/service-charge.mobile.service.ts#syncAutomaticServiceCharges': 'el cobro por servicio que se pone solo',
  'services/dashboard/coupon.dashboard.service.ts#recordCouponRedemption': 'anota el uso de un cupón; no escribe la cuenta',
  // Nunca es la cuenta de un pedido en línea, o la regresa como está.
  'services/shared/automaticosDelGrupoTx.ts#moverLoEnviadoAlClienteEnTx':
    'lo enviado sigue al cliente de la mesa: su lectura no trae los pedidos en línea, y un renglón de paquete no se toca',
  'services/tpv/table.tpv.service.ts#assignTable': 'abre una cuenta nueva, o regresa la que ya está en la mesa sin tocarla',
  'services/mobile/areaTicket.mobile.service.ts#addAreaTicketItems':
    'un vale de área: se busca por su código, que un pedido en línea no tiene',
  'services/mobile/areaTicket.mobile.service.ts#claimAreaTicket':
    'un vale de área: se busca por su código, que un pedido en línea no tiene',
}

function archivosTs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) return e.name === '__tests__' ? [] : archivosTs(p)
    return e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') ? [p] : []
  })
}

/** Cada llamada a la guarda: en qué función de primer nivel está y qué trae de tercer argumento. */
function llamadas(archivo: string, texto: string): Array<{ donde: string; opciones: string }> {
  const sf = ts.createSourceFile(archivo, texto, ts.ScriptTarget.Latest, true)
  const salen: Array<{ donde: string; opciones: string }> = []
  const visita = (n: ts.Node, funcion: string) => {
    const dentro = ts.isFunctionDeclaration(n) && n.name && ts.isSourceFile(n.parent) ? n.name.text : funcion
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === GUARDA)
      salen.push({ donde: `${archivo}#${dentro}`, opciones: n.arguments[2]?.getText(sf) ?? '' })
    ts.forEachChild(n, hijo => visita(hijo, dentro))
  }
  visita(sf, '(módulo)')
  return salen
}

const todas = archivosTs(SRC).flatMap(p => {
  const texto = fs.readFileSync(p, 'utf8')
  return texto.includes(GUARDA) ? llamadas(path.relative(SRC, p), texto) : []
})
const cuenta = (quienes: string[]) => quienes.reduce<Record<string, number>>((a, q) => ({ ...a, [q]: (a[q] ?? 0) + 1 }), {})

describe('Guardia: quién mueve una cuenta con algo pagado con paquete', () => {
  it('🔴 con `soloRebaja`, sólo las de la lista, y una sola vez cada una', () => {
    const rebajan = cuenta(todas.filter(l => l.opciones.includes('soloRebaja: true')).map(l => l.donde))
    expect(rebajan).toEqual(Object.fromEntries(Object.keys(SOLO_REBAJAN).map(k => [k, 1])))
  })

  it('🔴 todas las demás se quedan frenadas', () => {
    expect(cuenta(todas.filter(l => !l.opciones.includes('soloRebaja: true')).map(l => l.donde))).toEqual(FRENADAS)
  })

  it('🔴 quien cambia una cuenta la llama, o está anotado por qué no', () => {
    const editores = Object.entries(escritores)
      .filter(([, { clase }]) => clase === 'EDITOR' || clase === 'EDITOR_TOPOLOGICO')
      .map(([quien]) => quien)
    expect(editores.filter(quien => !SOLO_REBAJAN[quien] && !FRENADAS[quien]).sort()).toEqual(Object.keys(NO_LA_LLAMAN).sort())
  })

  it('el lector distingue las dos formas y dice en qué función están', () => {
    const texto = `
      export async function a(tx) { await ${GUARDA}(tx, { venueId, orderId }, { soloRebaja: true }) }
      async function b(tx) { return f(async () => { await ${GUARDA}(tx, { venueId, orderId }) }) }`
    expect(llamadas('x.ts', texto)).toEqual([
      { donde: 'x.ts#a', opciones: '{ soloRebaja: true }' },
      { donde: 'x.ts#b', opciones: '' },
    ])
  })
})
