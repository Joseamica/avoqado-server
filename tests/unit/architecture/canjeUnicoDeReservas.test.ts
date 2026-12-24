/**
 * D679 · un solo canje de reservas. Bajar el saldo de un paquete de créditos (`remainingQuantity: { decrement`) sólo lo hacen:
 *   · `creditRedemption.service.ts` — el canje de una reserva (clase del widget, cita del widget y clase de la app de clientes);
 *   · `creditPack.dashboard.service.ts` — el canje a mano del DASHBOARD;
 *   · `undoNoShow.service.ts` — «Sí llegó», que vuelve a cobrar lo que devolvió el «No asistió»;
 *   · `paqueteDelPedido.ts` — el pedido de la tienda en línea (hz:a5bfc2b4:D1). No pasa por `redeemCreditsForReservation` porque no hay
 *     reserva ni clase que revisar, y el saldo lo elige el SERVIDOR, no la clienta.
 *
 * Antes había tres copias del canje de una reserva y cada regla nueva (el Ilimitado es personal, un lugar, sólo clases vigentes)
 * había que ponerla tres veces. Un canje nuevo pasa por `redeemCreditsForReservation`, o se agrega aquí A PROPÓSITO, con su razón.
 */
import * as fs from 'fs'
import * as path from 'path'

const SRC = path.resolve(__dirname, '../../../src')
const PERMITIDOS = new Set([
  'services/reservation/creditRedemption.service.ts',
  'services/dashboard/creditPack.dashboard.service.ts',
  'services/reservation/undoNoShow.service.ts',
  'services/credits/paqueteDelPedido.ts',
])

function archivos(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivos(p) : p.endsWith('.ts') ? [p] : []
  })
}

const DESCUENTA = /remainingQuantity:\s*\{\s*decrement\b/

describe('D679 · sólo cuatro lugares bajan el saldo de un paquete', () => {
  it('el detector ve el descuento escrito de las dos formas', () => {
    expect(DESCUENTA.test('data: { remainingQuantity: { decrement: 1 } }')).toBe(true)
    expect(DESCUENTA.test('remainingQuantity: {\n  decrement: n,\n}')).toBe(true)
    expect(DESCUENTA.test('remainingQuantity: { increment: 1 }')).toBe(false)
  })

  it('ningún otro archivo de src/ descuenta saldo', () => {
    const fuera = archivos(SRC)
      .filter(f => DESCUENTA.test(fs.readFileSync(f, 'utf8')))
      .map(f => path.relative(SRC, f).split(path.sep).join('/'))
      .filter(f => !PERMITIDOS.has(f))
    expect(fuera).toEqual([])
  })

  it('la lista es real: los cuatro permitidos existen y descuentan', () => {
    for (const f of PERMITIDOS) {
      expect(DESCUENTA.test(fs.readFileSync(path.join(SRC, f), 'utf8'))).toBe(true)
    }
  })
})

/**
 * hz:79185340:D6 · vigencia desde la primera clase: la fecha de un paquete así sigue a sus usos, y la escribe SÓLO `recalcularVigencia`
 * (`src/services/credits/vigenciaDesdePrimeraClase.ts`). Por eso cada archivo que escribe un movimiento `REDEEM` o `REFUND` de crédito la
 * llama en la misma transacción, después de escribirlo, y cuántos escribe cada uno queda fijo: uno nuevo pone esto en rojo.
 */
const ESCRITORES: Record<string, number> = {
  'services/reservation/creditRedemption.service.ts': 1, // el canje de una reserva
  'services/reservation/undoNoShow.service.ts': 1, // «Sí llegó» vuelve a cobrar
  'services/dashboard/creditPack.dashboard.service.ts': 2, // el canje a mano + el reembolso de la compra entera
  'services/dashboard/creditPack.public.service.ts': 2, // la devolución de una reserva (y la marca de 0 de un Ilimitado)
  'services/creditPacks/puertaDelPaquete.ts': 1, // el retiro del paquete de un folio: la compra entera
  'services/credits/paqueteDelPedido.ts': 2, // lo que gasta un pedido en línea y lo que regresa si muere sin pagarse
}
/** Sólo devuelven la compra ENTERA, que queda `REFUNDED`: `recalcularVigencia` la salta, así que no hay fecha que mover. */
const DEVUELVEN_LA_COMPRA_ENTERA = new Set(['services/creditPacks/puertaDelPaquete.ts'])

const ESCRIBE =
  /\bcreditTransaction\s*\.\s*(?:create|createMany|createManyAndReturn|upsert)\s*\(|\bcreditTransactions\s*:\s*\{\s*(?:create|createMany|connectOrCreate|upsert)\b|INSERT\s+INTO\s+"?CreditTransaction\b/gi
const NO_MUEVEN_LA_FECHA = new Set(['PURCHASE', 'ADJUST', 'EXPIRE'])
const LLAMA = /\brecalcularVigencia(?:DeReservas)?\s*\(/

/** El texto entre el paréntesis o la llave que abre en `desde` y el que lo cierra. */
function bloque(texto: string, desde: number): string {
  const abre = texto[desde]
  const cierra = abre === '(' ? ')' : '}'
  let nivel = 0
  for (let i = desde; i < texto.length; i++) {
    if (texto[i] === abre) nivel++
    else if (texto[i] === cierra && --nivel === 0) return texto.slice(desde, i + 1)
  }
  return texto.slice(desde)
}

/** Cuántos movimientos de crédito que pueden mover la fecha escribe un archivo (un `type` que no se lee como literal, cuenta). */
function escritores(texto: string): number {
  let total = 0
  for (const m of texto.matchAll(ESCRIBE)) {
    if (/^INSERT/i.test(m[0])) {
      total++
      continue
    }
    // El argumento de la llamada, o el `{ create… }` de una escritura anidada.
    const abre = m.index! + (m[0].endsWith('(') ? m[0].length - 1 : m[0].indexOf('{'))
    const tipo = /\btype\s*:\s*(?:'(\w+)'|CreditTransactionType\.(\w+))/.exec(bloque(texto, abre))
    if (!NO_MUEVEN_LA_FECHA.has(tipo?.[1] ?? tipo?.[2] ?? '')) total++
  }
  return total
}

describe('hz:79185340:D6 · quien escribe un REDEEM o un REFUND de crédito recalcula la vigencia', () => {
  it('el detector cuenta REDEEM, REFUND y un tipo que no se lee; no PURCHASE ni ADJUST', () => {
    expect(escritores(`await tx.creditTransaction.create({ data: { type: 'REDEEM', quantity: -1 } })`)).toBe(1)
    expect(escritores(`await conexion.creditTransaction.createMany({ data: xs.map(x => ({ type: 'REFUND' as const })) })`)).toBe(1)
    expect(escritores(`tx.creditTransaction.create({ data: { type: tipo, reason: 'x (y)' } })`)).toBe(1)
    expect(escritores(`tx.creditTransaction.create({ data: { type: CreditTransactionType.REFUND } })`)).toBe(1)
    expect(escritores(`customer.update({ data: { creditTransactions: { create: { type: 'REDEEM' } } } })`)).toBe(1)
    expect(escritores('tx.$executeRaw`INSERT INTO "CreditTransaction" (id) VALUES (1)`')).toBe(1)
    expect(escritores(`tx.creditTransaction.create({ data: { type: 'PURCHASE', quantity: 5 } })`)).toBe(0)
    expect(escritores(`tx.creditTransaction.create({ data: { type: CreditTransactionType.ADJUST } })`)).toBe(0)
    expect(escritores(`tx.creditTransaction.findMany({ where: { type: 'REDEEM' } })`)).toBe(0)
    expect(escritores(`include: { creditTransactions: { where: { type: 'REDEEM' }, take: 1 } }`)).toBe(0)
  })

  it('los archivos de src/ que los escriben, y cuántos, son exactamente los de la lista', () => {
    const encontrados: Record<string, number> = {}
    for (const f of archivos(SRC)) {
      const n = escritores(fs.readFileSync(f, 'utf8'))
      if (n > 0) encontrados[path.relative(SRC, f).split(path.sep).join('/')] = n
    }
    const problemas = [...new Set([...Object.keys(encontrados), ...Object.keys(ESCRITORES)])]
      .filter(f => encontrados[f] !== ESCRITORES[f])
      .map(
        f =>
          `${f}: escribe ${encontrados[f] ?? 0} REDEEM/REFUND de crédito y la lista dice ${ESCRITORES[f] ?? 0}. Si es un escritor nuevo, ` +
          'llama a recalcularVigencia (src/services/credits/vigenciaDesdePrimeraClase.ts) en la misma transacción, después de escribirlo, ' +
          'con las compras que tocó, y actualiza ESCRITORES.',
      )
    expect(problemas).toEqual([])
  })

  it('cada uno llama a recalcularVigencia (salvo el que sólo devuelve la compra entera)', () => {
    const sinLlamar = Object.keys(ESCRITORES)
      .filter(f => !DEVUELVEN_LA_COMPRA_ENTERA.has(f))
      .filter(f => !LLAMA.test(fs.readFileSync(path.join(SRC, f), 'utf8')))
      .map(f => `${f}: escribe REDEEM/REFUND de crédito y no llama a recalcularVigencia en la misma transacción.`)
    expect(sinLlamar).toEqual([])
  })

  it('la excepción es real: el retiro del folio deja la compra REFUNDED', () => {
    for (const f of DEVUELVEN_LA_COMPRA_ENTERA) {
      expect(fs.readFileSync(path.join(SRC, f), 'utf8')).toMatch(/creditPackPurchase\.update\(\{[^}]*\}, data: \{ status: 'REFUNDED'/)
    }
  })
})

/**
 * hz:cf6cbc51:D5 · un saldo puede servir para varias clases, y quien lo crea a mano se olvida de las demás. Los que nacen de una venta los
 * crea `crearSaldos`; el del renglón retirado, que nace en 0 y sin movimiento, va con los mismos `datosDelSaldo` dentro de su compra.
 */
const CREA_SALDO = /\bcreditItemBalance\s*\.\s*(?:create|createMany|createManyAndReturn|upsert)\s*\(/
const CREA_SALDO_EN_SU_COMPRA = /\bitemBalances\s*:\s*\{\s*(?:create|createMany|connectOrCreate|upsert)\b/

describe('hz:cf6cbc51:D5 · un solo lugar crea los saldos de lo que se vende', () => {
  const losQue = (crea: RegExp) =>
    archivos(SRC)
      .filter(f => crea.test(fs.readFileSync(f, 'utf8')))
      .map(f => path.relative(SRC, f).split(path.sep).join('/'))
      .sort()

  it('los detectores ven las formas de crearlo, y no leerlo ni bajarlo', () => {
    for (const x of ['tx.creditItemBalance.create({', 'conexion.creditItemBalance\n  .createMany({', 'prisma.creditItemBalance.upsert('])
      expect(CREA_SALDO.test(x)).toBe(true)
    for (const x of ['tx.creditItemBalance.findMany({', 'tx.creditItemBalance.updateMany({', 'tx.creditItemBalanceProduct.create({'])
      expect(CREA_SALDO.test(x)).toBe(false)
    expect(CREA_SALDO_EN_SU_COMPRA.test('itemBalances: {\n  create: vendidas')).toBe(true)
    expect(CREA_SALDO_EN_SU_COMPRA.test('itemBalances: { select: { id: true } }')).toBe(false)
  })

  it('sólo `crearSaldos`', () => expect(losQue(CREA_SALDO)).toEqual(['services/credits/saldosDeLaCompra.ts']))

  it('dentro de su compra, sólo el retiro del folio, con `datosDelSaldo`', () => {
    expect(losQue(CREA_SALDO_EN_SU_COMPRA)).toEqual(['services/creditPacks/puertaDelPaquete.ts'])
    expect(losQue(/\bdatosDelSaldo\(/)).toContain('services/creditPacks/puertaDelPaquete.ts')
  })
})
