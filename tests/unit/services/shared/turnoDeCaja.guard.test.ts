import { readdirSync, readFileSync, statSync } from 'fs'
import { join } from 'path'

const raiz = join(__dirname, '../../../../src/services')
/**
 * Archivo → cuántas veces DEBE llamarse al helper. Es un mapa y no una lista porque
 * Los cobros que crean dinero usan desde Task 5f el helper de claim transaccional;
 * este mapa conserva los sitios que sólo necesitan resolver el turno para una orden.
 */
const esperado: Record<string, number> = {
  // Desde el 3-sep-2026 (task 5b). Estuvo EXCLUIDO a propósito y esa excepción documentada vaciaba
  // el guard de sentido: `initiateCryptoPayment` validaba el turno del cliente con un `findUnique`
  // sin `venueId` y lo persistía en el `Payment`, así que el venue A podía mandar un turno abierto
  // del venue B y su cobro salía del corte de A para sumarse al de B. Ahora resuelve una sola vez
  // por negocio y ese id va a la Order Y al Payment.
  // Task 5m añadió la atribución final al confirmar CO; la otra llamada conserva
  // la atribución provisional de la iniciación.
  // 5i (4-sep): la confirmación pasó a `claimShiftForCapturedPayment`; queda la iniciación.
  'b4bit/b4bit.service.ts': 1,
  'tpv/payment.tpv.service.ts': 0,
  'tpv/refund.tpv.service.ts': 0,
  // 3 desde el 3-sep-2026 (task 2b): `createOrderWithItems` ya lo llamaba; se suman `createOrder`
  // (orden de mostrador) y `sellSerializedItem`, que ahora estampan `Order.shiftId`.
  'tpv/order.tpv.service.ts': 3,
  // D7 (16-nov): la cuenta aparte de una ronda tardía nace en el turno abierto del negocio, como assignTable.
  'tpv/table.tpv.service.ts': 2,
  // 5i (4-sep): pasó al claim transaccional (`claimShiftForCapturedPayment`).
  'dashboard/manualPayment.service.ts': 0,
  'dashboard/refund.dashboard.service.ts': 0,
  // `payCashOrder` pasó al claim transaccional en Task 5f; éste es createOrderWithItems.
  'mobile/order.mobile.service.ts': 1,
  'mobile/refund.mobile.service.ts': 0,
  'mobile/areaTicket.mobile.service.ts': 1,
  'mobile/areaTicketV7.mobile.service.ts': 1,
  'mobile/estimate.mobile.service.ts': 1,
  'reservation/createOrderFromReservation.ts': 1,
  // Tarjetas de regalo (spec 2026-10-14): la cuenta de tarjetas nace en el turno de caja abierto del negocio.
  'giftCards/giftCardOrder.service.ts': 1,
  // 🔴 El chokepoint vive AQUÍ desde 5i. Entra a la tabla para que «ningún shift.findFirst
  // filtra por staffId» lo vigile también. No llama a `turnoAbiertoDeLaCaja`: hace su
  // propio lookup por venue, sin persona.
  'shared/paymentShiftClaim.ts': 0,
}

/**
 * Los tres rieles reparados no pueden volver a una lectura pre-transacción. Contar
 * por archivo evita que uno de los dos caminos TPV se esconda detrás del otro.
 */
const claimsDeCobroEsperados: Record<string, number> = {
  'tpv/payment.tpv.service.ts': 2,
  'mobile/order.mobile.service.ts': 1,
}

/**
 * Task 5j: los tres reembolsos comparten el claim que observa CLOSING y deja
 * conciliación, en vez de esconder esa ventana detrás de un lookup sólo OPEN.
 */
const claimsDeReembolsoEsperados: Record<string, number> = {
  'tpv/refund.tpv.service.ts': 1,
  'dashboard/refund.dashboard.service.ts': 1,
  'mobile/refund.mobile.service.ts': 1,
}

/**
 * 🔴 Quita comentarios ANTES de buscar: la aserción de abajo tiene que poder describir el
 * hueco del 3-sep («`refundData.shiftId` ganaba») sin dispararse a sí misma. Un comentario
 * NUNCA satisface el guard; sólo lo satisface código real.
 *
 * Bloques `/* … *\/` completos, y de cada línea lo que va después de `//` — respetando el
 * `//` de una URL (`https://…`), que es el único caso que aparece de verdad en estos archivos.
 */
function sinComentarios(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map(linea => {
      const corte = linea.search(/(?<!:)\/\//)
      return corte === -1 ? linea : linea.slice(0, corte)
    })
    .join('\n')
}

/**
 * 🔴 Cómo se lee el turno del INPUT DEL CLIENTE. Dos formas, porque contar llamadas al
 * helper NO ve un override: el 3-sep-2026 `tpv/refund.tpv.service.ts` llamaba al helper
 * (esta prueba en verde, 1 de 1) y aun así el reembolso caía en el turno que mandaba la
 * TERMINAL — el código era `refundData.shiftId ?? helper`, y la PAX SIEMPRE lo mandaba
 * (`RefundRequest.kt` → `RefundRecorder.kt:265`; la ruta valida con un esquema que declara
 * sólo `params`, así que `validateRequest` deja el body crudo). La Fase 1 quedaba anulada
 * justo ahí, con el guard sin enterarse.
 *
 * `original.shiftId` / `payment.shiftId` NO entran: ésos son filas de la BASE (dato del
 * servidor), no del cuerpo de la petición. Lo que se prohíbe es que lo elija el cliente.
 *
 * 🔴 SUS DOS LÍMITES, verificados — esto es un TRIPWIRE, no una demostración. Caza el error
 * de copiar-pegar, que es como volvió a aparecer el hueco; no caza a quien lo esquive:
 *
 *   1. **Una variable intermedia lo evade.** `const cuerpo = refundData; … cuerpo.shiftId`
 *      no dispara ninguno de los tres patrones: el nombre `cuerpo` no está en la lista de
 *      fuentes, y seguirle el rastro pediría analizar el AST, no texto.
 *   2. **Un `//` dentro de un literal de cadena trunca el resto de esa línea** antes de
 *      comparar (`sinComentarios` sólo protege el `://` de una URL). Una lectura del cliente
 *      escrita después de una cadena con `//` en la MISMA línea pasaría inadvertida.
 *
 * Se dejan sin arreglar a propósito: cerrarlos pide un parser, y el costo no lo justifica
 * mientras la verdad de verdad la fijen las pruebas de comportamiento
 * (`tests/unit/services/tpv/refund.turnoDelNegocio.test.ts`). Están escritos para que nadie
 * lea un verde de este archivo como «ya no puede pasar».
 */
const FUENTES_DEL_CLIENTE = String.raw`refundData|paymentData|orderData|input|payload|body|params|dto|req\.body`
const LECTURAS_DEL_CLIENTE = [
  // `refundData.shiftId`, `input?.shiftId`, `req.body.shiftId`…
  new RegExp(String.raw`\b(${FUENTES_DEL_CLIENTE})\s*\??\.\s*shiftId\b`),
  // `const { shiftId } = refundData` / `= input` / `= req.body`
  new RegExp(String.raw`\{[^}]*\bshiftId\b[^}]*\}\s*=\s*(${FUENTES_DEL_CLIENTE})\b`),
  // La red ancha del brief: `shiftId` y una fuente del cliente en la MISMA sentencia.
  new RegExp(String.raw`\bshiftId\b[^;\n]*\b(${FUENTES_DEL_CLIENTE})\b`),
]

/**
 * Guarda la decisión «el turno es del negocio» (2-sep-2026): ningún cobro, reembolso ni
 * orden vuelve a buscar el turno abierto filtrando por `staffId`. Si alguien lo necesita
 * de verdad, que cambie esta prueba a conciencia — no por accidente.
 */
describe('nadie resuelve «el turno abierto» filtrando por persona', () => {
  for (const [rel, llamadas] of Object.entries(esperado)) {
    it(`${rel} (${llamadas} sitio${llamadas > 1 ? 's' : ''})`, () => {
      const src = readFileSync(join(raiz, rel), 'utf8')
      const lookups = src.match(/shift\.findFirst\(\{[\s\S]*?\}\)/g) ?? []
      for (const l of lookups) expect(l).not.toMatch(/staffId/)
      expect((src.match(/turnoAbiertoDeLaCaja\(/g) ?? []).length).toBe(llamadas)
    })
  }
})

describe('los cobros reclaman el turno dentro de su transacción', () => {
  for (const [rel, llamadas] of Object.entries(claimsDeCobroEsperados)) {
    it(`${rel} (${llamadas} claim${llamadas > 1 ? 's' : ''})`, () => {
      const src = sinComentarios(readFileSync(join(raiz, rel), 'utf8'))
      // `claimShiftForCompletedPayment` es el wrapper que usa la PAX (sólo COMPLETED reclama) y
      // delega en `claimShiftForCapturedPayment`: los dos son un claim dentro de la tx.
      expect((src.match(/claimShiftFor(?:Captured|Completed)Payment\(tx,/g) ?? []).length).toBe(llamadas)
    })
  }
})

describe('los reembolsos reclaman u observan CLOSING dentro de su transacción', () => {
  for (const [rel, llamadas] of Object.entries(claimsDeReembolsoEsperados)) {
    it(`${rel} (${llamadas} claim)`, () => {
      const src = sinComentarios(readFileSync(join(raiz, rel), 'utf8'))
      expect((src.match(/claimShiftForRefund\(tx,/g) ?? []).length).toBe(llamadas)
      expect(src).not.toMatch(/turnoAbiertoDeLaCaja\(/)
    })
  }
})

/**
 * Y la mitad que faltaba: llamar al helper no basta si además se le hace caso al cliente.
 * Contar llamadas mide que el helper ESTÉ; esto mide que sea el ÚNICO que decide.
 */
describe('nadie toma el turno del INPUT DEL CLIENTE (hueco del 3-sep-2026)', () => {
  for (const rel of Object.keys(esperado)) {
    it(`${rel}`, () => {
      const codigo = sinComentarios(readFileSync(join(raiz, rel), 'utf8'))
      for (const patron of LECTURAS_DEL_CLIENTE) {
        expect(codigo).not.toMatch(patron)
      }
    })
  }
})

/**
 * 🔴 «TURNO VIVO» SE DEFINE UNA SOLA VEZ (P1.2 de la auditoría del 4-sep-2026).
 *
 * El defecto nació de que la apertura y el claim del dinero tenían predicados DISTINTOS:
 * `abrirTurnoDeCaja` buscaba `{ venueId, endTime: null }` sin filtrar por estado, así que un turno
 * **CERRADO con `endTime` nulo** se reusaba como el turno abierto del negocio mientras
 * `turnoAbiertoDelNegocio` —que sí exigía `status`— seguía devolviendo `null`: cada cobro del día
 * nacía sin turno. Ahora los dos parten de `turnoVivoWhere` y el claim sólo lo ESTRECHA a OPEN.
 *
 * Esta prueba cuenta los sitios. Es deliberadamente tonta: no demuestra que el predicado sea
 * correcto (eso lo hacen las pruebas de comportamiento de `abrirTurnoDeCaja.turnoVivo.test.ts`),
 * sino que no vuelvan a existir DOS.
 */
describe('«turno vivo» se resuelve por un solo predicado', () => {
  const archivo = join(raiz, 'shared/turnoDeCaja.ts')
  const codigo = () => sinComentarios(readFileSync(archivo, 'utf8'))

  it('`turnoVivoWhere` tiene exactamente DOS consumidores: el claim y la apertura', () => {
    // Definición + 2 llamadas. Si aparece una tercera lectura del turno vivo, que pase por aquí.
    expect((codigo().match(/turnoVivoWhere\(/g) ?? []).length).toBe(3)
  })

  it('🔴 ningún `where` con `endTime: null` se queda SIN filtrar por estado', () => {
    // Es la forma exacta del defecto: `{ venueId, endTime: null }` a secas, que deja pasar un
    // CLOSED. Fuera de `turnoVivoWhere` sí puede haber `endTime: null` —los CAS del relevo y de la
    // sanación lo llevan—, pero SIEMPRE acompañado de un `status` explícito; si no, es un segundo
    // predicado de «vivo» naciendo. (El `endTime: null` del `data` de una creación no es un
    // `where` y por eso no lo mira este patrón.)
    const src = codigo()
    const dentroDelHelper = /export function turnoVivoWhere[\s\S]*?\n}/.exec(src)?.[0] ?? ''
    const fuera = src.replace(dentroDelHelper, '')
    const sinEstado = (fuera.match(/where:\s*\{[^}]*endTime:\s*null[^}]*\}/g) ?? []).filter(w => !/status:/.test(w))
    expect(sinEstado).toEqual([])
  })

  it('la sanación de anomalías es lo ÚNICO que mira un `CLOSED` sin `endTime`', () => {
    const src = codigo()
    expect((src.match(/status:\s*ShiftStatus\.CLOSED,\s*endTime:\s*null/g) ?? []).length).toBeGreaterThan(0)
    expect(src).toContain('sanarTurnosCerradosSinCierre')
  })
})

/**
 * Varias cajas (hz:de3ca3e4:D1): cada caja tiene su turno. El lector viejo «el turno abierto del negocio» se borró, y nadie puede
 * buscar el turno vivo sin decir de QUÉ caja: ni `turnoVivoWhere` ni `turnoAbiertoDeLaCaja` aceptan quedarse sin la caja.
 */
describe('varias cajas: nadie busca «el turno del negocio» sin decir la caja', () => {
  const todoSrc = join(__dirname, '../../../../src')
  const archivos = (dir: string): string[] =>
    readdirSync(dir).flatMap(n => {
      const ruta = join(dir, n)
      return statSync(ruta).isDirectory() ? archivos(ruta) : ruta.endsWith('.ts') ? [ruta] : []
    })
  const codigos = () => archivos(todoSrc).map(ruta => ({ ruta, codigo: sinComentarios(readFileSync(ruta, 'utf8')) }))

  it('ningún archivo de src/ llama a `turnoAbiertoDelNegocio` (se borró)', () => {
    const conElViejo = codigos()
      .filter(a => /turnoAbiertoDelNegocio\s*\(/.test(a.codigo))
      .map(a => a.ruta)
    expect(conElViejo).toEqual([])
  })

  it('todo `turnoVivoWhere(` y `turnoAbiertoDeLaCaja(` lleva la caja', () => {
    const sinCaja = codigos().flatMap(a => [
      ...(a.codigo.match(/turnoVivoWhere\(\s*[^,()]+\)/g) ?? []).map(m => `${a.ruta}: ${m}`),
      ...(a.codigo.match(/turnoAbiertoDeLaCaja\(\s*[^,()]+,\s*[^,()]+\)/g) ?? []).map(m => `${a.ruta}: ${m}`),
    ])
    expect(sinCaja).toEqual([])
    // Y el guardia no está vacío: hay lecturas reales con caja.
    expect(codigos().filter(a => /turnoVivoWhere\(\s*[^,()]+,/.test(a.codigo)).length).toBeGreaterThan(1)
  })
})
