/**
 * 🔴 Todo escritor de un cobro en EFECTIVO guarda su gaveta dentro de su transacción (hz:de3ca3e4:D1, v12.3 B1).
 *
 * Si alguien firma la caja entre el commit del pago y la anotación de su movimiento, el barrido de la firma sólo encuentra los pagos que
 * ya llevan su gaveta (marca `cajaDeLaVenta`, o `cajaAlGuardar` en un reembolso). Un escritor que no la guarda deja su venta debajo del
 * corte que debía incluirla. Por eso cada `payment.create(` de `src/` está en este inventario, con cuántos tiene el archivo:
 *  - `ayudante`: cuántas de sus creaciones pueden ser efectivo de gaveta (las demás, eximidas con su razón en el comentario); el archivo
 *    llama a `guardarLaCajaDelCobroEnTx` al menos esas veces (Codex v12 r3: se cuentan LLAMADAS en el árbol del código, no el nombre en el
 *    texto: un comentario o un import no cuentan);
 *  - `reembolso`: reembolsos; guardan `cajaAlGuardar` con `marcaDeLaCajaAlGuardar`;
 *  - una razón: nunca es efectivo de gaveta.
 * Un escritor nuevo (o uno más en un archivo) pone esto en rojo hasta que alguien lo clasifica.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'

const RAIZ = join(__dirname, '../../..')

type Clase = { creates: number } & ({ ayudante: number } | { reembolso: true } | { razon: string })

const ESCRITORES: Record<string, Clase> = {
  'src/services/mobile/order.mobile.service.ts': { creates: 1, ayudante: 1 }, // `/pay`, la cola, el abono COLLECT de «Cambio»
  'src/services/tpv/payment.tpv.service.ts': { creates: 4, ayudante: 2 }, // cobro de la TPV y `/fast`; los otros dos: evidencia de tarjeta
  'src/services/dashboard/manualPayment.service.ts': { creates: 1, ayudante: 1 },
  'src/services/dashboard/customer.dashboard.service.ts': { creates: 1, ayudante: 1 },
  'src/services/dashboard/order.dashboard.service.ts': { creates: 1, ayudante: 1 },
  'src/services/tpv/refund.tpv.service.ts': { creates: 1, reembolso: true },
  'src/services/dashboard/refund.dashboard.service.ts': { creates: 1, reembolso: true },
  'src/services/mobile/refund.mobile.service.ts': { creates: 1, reembolso: true },
  'src/services/delivery-channels/core/applyDeliveryRefund.service.ts': {
    creates: 1,
    razon: 'reembolso del marketplace: lo descuenta su depósito',
  },
  'src/services/delivery-channels/core/deliveryOrderIngestion.service.ts': { creates: 1, razon: 'pedido de plataforma (OTHER)' },
  'src/services/tpv/order.tpv.service.ts': { creates: 1, razon: 'carrito de cortesía en $0' },
  'src/services/b4bit/b4bit.service.ts': { creates: 1, razon: 'cripto' },
  'src/services/pos-sync/posSyncOrder.service.ts': { creates: 1, razon: 'POS ajeno (originSystem distinto de AVOQADO)' },
  'src/services/online-ordering/card/release.service.ts': { creates: 1, razon: 'tarjeta en línea' },
  'src/services/online-ordering/card/capture.service.ts': { creates: 1, razon: 'tarjeta en línea' },
  'src/services/dashboard/paymentLink.service.ts': { creates: 3, razon: 'liga de pago (en línea)' },
  'src/services/dashboard/venueCheckout.service.ts': { creates: 1, razon: 'Stripe (en línea)' },
  'src/services/dashboard/manualSale.service.ts': { creates: 1, razon: 'venta histórica cargada a mano con su fecha, fuera del cajón' },
  'src/services/reservation/createOrderFromReservation.ts': {
    creates: 1,
    razon: 'anticipo de la reserva pagado en línea (OTHER, sin turno ni gaveta)',
  },
  'src/services/demo/negociosDemo.service.ts': { creates: 1, razon: 'datos de demostración' },
  'src/services/onboarding/demoSeed.service.ts': { creates: 1, razon: 'datos de demostración' },
}

function archivos(dir: string): string[] {
  return readdirSync(join(RAIZ, dir), { withFileTypes: true }).flatMap(e => {
    const ruta = join(dir, e.name)
    if (e.isDirectory()) return e.name === 'node_modules' || e.name === 'generated' ? [] : archivos(ruta)
    return /\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name) ? [ruta] : []
  })
}

const CREAR = new Set(['create', 'createMany', 'createManyAndReturn', 'upsert'])

/** Las llamadas reales del archivo (árbol de TypeScript; comentarios y textos no cuentan): `*.payment.create(…)` y `guardarLaCajaDelCobroEnTx(…)`. */
function llamadas(archivo: string): { creaciones: number; ayudante: number } {
  const fuente = ts.createSourceFile(archivo, readFileSync(join(RAIZ, archivo), 'utf8'), ts.ScriptTarget.Latest, true)
  const n = { creaciones: 0, ayudante: 0 }
  const visitar = (nodo: ts.Node): void => {
    if (ts.isCallExpression(nodo)) {
      const f = nodo.expression
      if (ts.isIdentifier(f) && f.text === 'guardarLaCajaDelCobroEnTx') n.ayudante++
      if (ts.isPropertyAccessExpression(f) && CREAR.has(f.name.text)) {
        const dueno = f.expression
        if ((ts.isPropertyAccessExpression(dueno) && dueno.name.text === 'payment') || (ts.isIdentifier(dueno) && dueno.text === 'payment'))
          n.creaciones++
      }
    }
    ts.forEachChild(nodo, visitar)
  }
  visitar(fuente)
  return n
}

describe('cajaDelCobroEnTx.guard (v12.3 B1): cada escritor de un cobro guarda su gaveta en su transacción', () => {
  const encontrados: Record<string, number> = {}
  for (const archivo of archivos('src')) {
    const { creaciones } = llamadas(archivo)
    if (creaciones > 0) encontrados[archivo] = creaciones
  }

  it('el inventario de escritores está completo y al día (uno nuevo se clasifica aquí)', () => {
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(ESCRITORES).map(([a, c]) => [a, c.creates])))
  })

  it.each(Object.entries(ESCRITORES).filter(([, c]) => 'ayudante' in c))(
    '%s llama al ayudante al menos una vez por cada creación de efectivo no eximida',
    (archivo, clase) => {
      const { ayudante } = clase as { creates: number; ayudante: number }
      expect(ayudante).toBeGreaterThan(0)
      expect(ayudante).toBeLessThanOrEqual(clase.creates)
      expect(llamadas(archivo).ayudante).toBeGreaterThanOrEqual(ayudante)
    },
  )

  it.each(Object.entries(ESCRITORES).filter(([, c]) => 'reembolso' in c))('%s guarda la gaveta del reembolso', archivo => {
    expect(readFileSync(join(RAIZ, archivo), 'utf8')).toMatch(/\bmarcaDeLaCajaAlGuardar\s*\(/)
  })

  it('el ayudante guarda la marca que lee el barrido de la firma', () => {
    const texto = readFileSync(join(RAIZ, 'src/services/shared/paymentShiftClaim.ts'), 'utf8')
    const cuerpo = texto.slice(texto.indexOf('export async function guardarLaCajaDelCobroEnTx'))
    expect(cuerpo.slice(0, 3000)).toMatch(/marcaDeCajaDeLaVenta\(gaveta\.id\)/)
  })
})
