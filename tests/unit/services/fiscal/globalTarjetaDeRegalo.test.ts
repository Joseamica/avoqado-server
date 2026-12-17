/**
 * Factura global y tarjetas de regalo (spec §7): la cuenta de VENTA de tarjetas sale entera con un motivo propio («se factura al
 * usarla») y la cuenta de mercancía pagada con saldo entra normal, con la forma 01 del tender de sistema.
 */
import { Prisma } from '@prisma/client'
import { ORDER_SELECT, ticketParaGlobal } from '@/services/fiscal/cfdiGlobal.service'
import {
  MOTIVOS_DE_CONFIGURACION,
  MOTIVOS_DE_IVA,
  TEXTO_EXCLUSION_GLOBAL,
  pertenenciaAlEmisor,
} from '@/services/fiscal/globalPorTratamiento'
import { SELECT_CLAVE_SAT } from '../../../../src/services/fiscal/formaDePagoGanadora'

const Dc = (n: number) => new Prisma.Decimal(n)
const renglonDeTarjeta = (id: string, total: number) => ({
  id,
  productId: null,
  giftCardId: `gc-${id}`,
  ivaTratamiento: 'NO_OBJETO',
  productName: 'Tarjeta de regalo',
  quantity: 1,
  unitPrice: Dc(total),
  discountAmount: Dc(0),
  taxAmount: Dc(0),
  total: Dc(total),
  weightQuantity: null,
  modifiers: [],
  orderPromotionId: null,
  isCortesia: false,
  product: null,
})
const renglonDe16 = (id: string, total: number) => ({
  id,
  productId: `p-${id}`,
  giftCardId: null,
  ivaTratamiento: null,
  productName: id,
  quantity: 1,
  unitPrice: Dc(total),
  discountAmount: Dc(0),
  taxAmount: Dc(0),
  total: Dc(total),
  weightQuantity: null,
  modifiers: [],
  orderPromotionId: null,
  isCortesia: false,
  product: { taxRate: Dc(0.16), objetoImp: '02', ivaTratamiento: 'IVA_16', satProductKey: '50000000', satUnitKey: 'H87' },
})
const ticket = (items: any[], payments: any[], importe = 500) => ({
  id: 'o1',
  orderNumber: 'ORD-1',
  subtotal: Dc(importe),
  taxAmount: Dc(0),
  total: Dc(importe),
  discountAmount: Dc(0),
  serviceChargeAmount: Dc(0),
  contratoDePrecio: 'IVA_INCLUIDO',
  orderDiscounts: [],
  payments,
  items,
})
const cobro = (amount: number, over: Record<string, unknown> = {}) => ({
  id: `pay-${amount}`,
  createdAt: new Date('2026-10-14T18:00:00Z'),
  method: 'CREDIT_CARD',
  tenderSatFormaPago: null,
  tenderTypeId: null,
  amount: Dc(amount),
  type: 'REGULAR',
  ...over,
})

describe('ticketParaGlobal · tarjetas de regalo', () => {
  it('🔴 la cuenta de VENTA de tarjetas sale con TARJETA_DE_REGALO aunque se cobró con IVA incluido (si no, entraría como MIXTA)', () => {
    expect(ticketParaGlobal(ticket([renglonDeTarjeta('a', 500)], [cobro(500)]) as any)).toEqual({
      ok: false,
      motivo: 'TARJETA_DE_REGALO',
      detalle: TEXTO_EXCLUSION_GLOBAL.TARJETA_DE_REGALO,
    })
  })

  it('el motivo gana a todos los demás, también a SIN_PAGAR', () => {
    expect(ticketParaGlobal(ticket([renglonDeTarjeta('a', 500), renglonDeTarjeta('b', 300)], [], 800) as any)).toMatchObject({
      ok: false,
      motivo: 'TARJETA_DE_REGALO',
    })
  })

  it('🔴 regresión: la mercancía pagada con saldo (OTHER, tender de sistema, forma 01) ENTRA, con forma 01', () => {
    const t = ticketParaGlobal(
      ticket(
        [renglonDe16('playera', 116)],
        [cobro(116, { method: 'OTHER', tenderSatFormaPago: '01', tenderTypeId: 'tender-gc' })],
        116,
      ) as any,
    )
    expect(t).toMatchObject({ ok: true, orden: { formaPago: '01', porTratamiento: { IVA_16: 11600 } } })
  })

  it('el texto existe, habla de usarla, y el motivo no es de IVA ni de configuración', () => {
    expect(TEXTO_EXCLUSION_GLOBAL.TARJETA_DE_REGALO).toMatch(/se factura cuando el cliente usa el saldo/i)
    expect(MOTIVOS_DE_IVA).not.toContain('TARJETA_DE_REGALO')
    expect(MOTIVOS_DE_CONFIGURACION as readonly string[]).not.toContain('TARJETA_DE_REGALO')
  })

  it('🔴 r1 fix 3 · cuenta MEZCLADA (tarjeta + mercancía; A5 no la deja nacer): sale con TARJETA_DE_REGALO, no entra el renglón de tarjeta como objeto 01', () => {
    expect(ticketParaGlobal(ticket([renglonDeTarjeta('a', 500), renglonDe16('playera', 116)], [cobro(616)], 616) as any)).toEqual({
      ok: false,
      motivo: 'TARJETA_DE_REGALO',
      detalle: TEXTO_EXCLUSION_GLOBAL.TARJETA_DE_REGALO,
    })
  })

  it('la captura lee la marca de cada renglón', () => {
    expect(ORDER_SELECT.items.select.giftCardId).toBe(true)
  })
})

/**
 * B3 r1 (fix 2, opción A del coordinador): el canje sólo con SALDO no tiene comercio, así que caía en `SIN_TERMINAL` con el interruptor de
 * fábrica y ese ingreso nunca se facturaba (la venta de la tarjeta tampoco). Ahora el cobro con saldo cuenta como de terminal, pero SÓLO si la
 * global de Avoqado está encendida para ese RFC (algún comercio suyo en la global, `comercioEnLaGlobal`). Apagada, la emite el contador y
 * Avoqado nunca timbra un segundo CFDI del mismo ingreso. Toda venta SIN saldo conserva su clase exacta.
 */
describe('pertenenciaAlEmisor · canje con saldo (B3 r1, fix 2)', () => {
  const e = { id: 'e1', invoiceCashSales: true, includeOffTerminalSalesInGlobal: false }
  const encendida = { ...e, comercioEnLaGlobal: true }
  const apagada = { ...e, comercioEnLaGlobal: false }
  const ok = { fiscalEmisorId: 'e1', facturacionEnabled: true, includeInGlobal: true }
  const saldo = { method: 'OTHER', conComercio: false, config: null, saldoDeRegalo: true }
  const efectivo = { method: 'CASH', conComercio: false, config: null }
  const transferencia = { method: 'BANK_TRANSFER', conComercio: false, config: null }
  const vale = { method: 'OTHER', conComercio: false, config: null }
  const tarjeta = (config: any) => ({ method: 'CREDIT_CARD', conComercio: true, config })

  it.each([
    ['🔴 (a) global ENCENDIDA + canje sólo con saldo ⇒ CANDIDATA', [saldo], encendida, true, 'CANDIDATA'],
    ['🔴 (b) global APAGADA (Testarudo) + canje sólo con saldo ⇒ SIN_TERMINAL', [saldo], apagada, true, 'SIN_TERMINAL'],
    ['(b) sin el dato de la global (quien no lo manda) ⇒ SIN_TERMINAL, como antes', [saldo], e, true, 'SIN_TERMINAL'],
    ['🔴 encendida + saldo y efectivo, «facturar efectivo» encendido ⇒ CANDIDATA entera', [saldo, efectivo], encendida, true, 'CANDIDATA'],
    [
      '🔴 encendida + saldo y efectivo, «facturar efectivo» APAGADO ⇒ EFECTIVO (igual que tarjeta + efectivo)',
      [saldo, efectivo],
      { ...encendida, invoiceCashSales: false },
      true,
      'EFECTIVO',
    ],
    ['encendida + canje con VARIOS RFC ⇒ SIN_EMISOR (sin comercio nadie sabe de quién es)', [saldo], encendida, false, 'SIN_EMISOR'],
    [
      'interruptor encendido + canje ⇒ CANDIDATA aunque la global esté «apagada» (regla de antes)',
      [saldo],
      { ...apagada, includeOffTerminalSalesInGlobal: true },
      true,
      'CANDIDATA',
    ],
    ['saldo + tarjeta nuestra ⇒ manda el comercio (regla de antes)', [saldo, tarjeta(ok)], apagada, true, 'CANDIDATA'],
  ])('%s', (_n, pagos, emisor, unSolo, esperado) => {
    expect(pertenenciaAlEmisor(pagos as any, emisor as any, unSolo as boolean)).toBe(esperado)
  })

  it('🔴 (c) venta fuera de la terminal SIN saldo, con el interruptor apagado ⇒ SIN_TERMINAL con la global encendida y apagada', () => {
    for (const pagos of [[efectivo], [transferencia], [vale], [efectivo, transferencia]])
      for (const emisor of [encendida, apagada, e]) expect(pertenenciaAlEmisor(pagos as any, emisor as any, true)).toBe('SIN_TERMINAL')
  })

  it('🔴 toda venta SIN saldo conserva su clase: con la global encendida, apagada o sin el dato, da lo mismo', () => {
    const configs = [ok, null, { ...ok, fiscalEmisorId: 'e2' }, { ...ok, facturacionEnabled: false }, { ...ok, includeInGlobal: false }]
    const cobros = [efectivo, transferencia, vale, ...configs.map(tarjeta)]
    const juegos: any[][] = [[]]
    for (const a of cobros) {
      juegos.push([a])
      for (const b of cobros) juegos.push([a, b])
    }
    let comparados = 0
    for (const pagos of juegos)
      for (const invoiceCashSales of [true, false])
        for (const includeOffTerminalSalesInGlobal of [true, false])
          for (const unSolo of [true, false]) {
            const base = { id: 'e1', invoiceCashSales, includeOffTerminalSalesInGlobal }
            const sinDato = pertenenciaAlEmisor(pagos, base, unSolo)
            expect([
              pertenenciaAlEmisor(pagos, { ...base, comercioEnLaGlobal: true } as any, unSolo),
              pertenenciaAlEmisor(pagos, { ...base, comercioEnLaGlobal: false } as any, unSolo),
            ]).toEqual([sinDato, sinDato])
            comparados++
          }
    expect(comparados).toBe((1 + 8 + 64) * 8)
  })
})

// hz:fa9494ad:D14 (hallazgo #11): «Pagado en línea» todavía no tiene tratamiento fiscal. Sin el veto, la cuenta mixta (tarjeta mayor que el
// anticipo) entraba a la global con TODO lo cobrado, anticipo incluido, con la forma de la tarjeta.
describe('ticketParaGlobal · «Pagado en línea» (anticipo de una reserva)', () => {
  const anticipo = (amount: number) =>
    cobro(amount, { id: 'pay-anticipo', method: 'OTHER', tenderTypeId: 'tender-rp', tenderType: { systemKind: 'RESERVATION_PREPAYMENT' } })

  it('🔴 cuenta mixta (tarjeta + anticipo) ⇒ fuera, con el detalle que lo dice', () => {
    const t = ticketParaGlobal(ticket([renglonDe16('corte', 116)], [cobro(66), anticipo(50)], 116) as any)
    expect(t).toMatchObject({ ok: false, motivo: 'OTRO' })
    expect((t as { detalle: string }).detalle).toContain('Pagado en línea')
  })

  it('sólo el anticipo ⇒ el mismo detalle, no «asígnala en Tipos de pago»', () => {
    const t = ticketParaGlobal(ticket([renglonDe16('corte', 116)], [anticipo(116)], 116) as any)
    expect(t).toMatchObject({ ok: false, motivo: 'OTRO' })
    expect((t as { detalle: string }).detalle).toContain('Pagado en línea')
  })

  it('regresión: la cuenta sólo con tarjeta sigue entrando', () => {
    expect(ticketParaGlobal(ticket([renglonDe16('corte', 116)], [cobro(116)], 116) as any)).toMatchObject({ ok: true })
  })

  it('la captura lee el medio de sistema de cada cobro', () => {
    expect(ORDER_SELECT.payments.select.tenderType).toEqual({ select: { systemKind: true, ...SELECT_CLAVE_SAT } })
  })
})
