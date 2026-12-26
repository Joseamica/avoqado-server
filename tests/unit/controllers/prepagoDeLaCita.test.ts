import { Prisma } from '@prisma/client'
import { cobroDeLaCita, prepagoDeLaCitaPorPersona } from '../../../src/controllers/public/reservation.public.controller'
import { calculateDepositAmount } from '../../../src/services/dashboard/reservation.dashboard.service'
import { cobroAceptadoDe, enLaCitaAceptado } from '../../../src/services/reservation/saldoEnLaCita'

// hz:cf6cbc51:D1 (Codex r1 #1): una cita de varios servicios cobra al reservar la SUMA de lo que pide cada servicio, como los
// depósitos de Square («the total deposit charged is the sum of each service's deposit amount»). Antes decidía sólo el primero
// que tocó la clienta: corte ($250, en el local) + tratamiento ($400, obligatorio) no cobraba nada; en el otro orden cobraba $400.
describe('prepagoDeLaCitaPorPersona', () => {
  const ajustes = { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' }
  const corte = { id: 'corte', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(250), upfrontPolicy: 'at_venue' }
  const tratamiento = { id: 'trat', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(400), upfrontPolicy: 'required' }
  const hereda = { id: 'hereda', type: 'APPOINTMENTS_SERVICE', price: new Prisma.Decimal(99.9), upfrontPolicy: 'inherit' }

  it.each([
    ['corte primero', ['corte', 'trat']],
    ['tratamiento primero', ['trat', 'corte']],
  ])('%s → sólo el tratamiento, $400 (el orden no cambia el cobro)', (_caso, ids) => {
    expect(prepagoDeLaCitaPorPersona(ids, [corte, tratamiento], ajustes).toString()).toBe('400')
  })

  it('el que hereda sigue la regla del negocio: con «obligatorio» en Ajustes suma; con «en el local» no', () => {
    expect(prepagoDeLaCitaPorPersona(['trat', 'hereda'], [tratamiento, hereda], ajustes).toString()).toBe('400')
    expect(
      prepagoDeLaCitaPorPersona(['trat', 'hereda'], [tratamiento, hereda], {
        ...ajustes,
        appointmentUpfrontDefault: 'required',
      }).toString(),
    ).toBe('499.9')
  })

  it('el mismo servicio dos veces cuenta dos veces', () => {
    expect(prepagoDeLaCitaPorPersona(['trat', 'trat'], [tratamiento], ajustes).toString()).toBe('800')
  })

  it('sin servicios obligatorios, o con precio variable (sin precio), no se cobra nada al reservar', () => {
    expect(prepagoDeLaCitaPorPersona(['corte'], [corte], ajustes).toString()).toBe('0')
    expect(prepagoDeLaCitaPorPersona(['x'], [{ ...tratamiento, id: 'x', price: null }], ajustes).toString()).toBe('0')
  })

  // Regresión: la cita de UN servicio cobra lo mismo que antes (su precio si es obligatorio).
  it('un solo servicio obligatorio → su precio, igual que antes', () => {
    expect(prepagoDeLaCitaPorPersona(['trat'], [tratamiento], ajustes).toString()).toBe('400')
  })
})

// hz:cf6cbc51:D1, dirección A (founder, 6-dic): el SERVIDOR calcula UNA vez lo que la cita paga hoy y en la cita; la página sólo lo
// enseña y el alta cobra ese mismo número. Cada caso es un hallazgo de Codex r2 (la página y Stripe decían cosas distintas).
describe('cobroDeLaCita', () => {
  const D = (n: number) => new Prisma.Decimal(n)
  const sinDeposito = { enabled: false, mode: 'none', fixedAmount: null, percentageOfTotal: null, requiredForPartySizeGte: null }
  const payments = { appointmentUpfrontDefault: 'at_venue', classUpfrontDefault: 'required' }
  const limitesCentavos = { min: 1000, max: 5_000_000 }
  // Por omisión «hereda» (con el negocio en «en el local»): así el depósito general aplica, como antes de D5.
  const servicio = (id: string, precio: number | null, upfrontPolicy = 'inherit') => ({
    id,
    type: 'APPOINTMENTS_SERVICE',
    price: precio === null ? null : D(precio),
    upfrontPolicy,
  })
  const cotizar = (o: Partial<Parameters<typeof cobroDeLaCita>[0]> & { servicios: ReturnType<typeof servicio>[] }) =>
    cobroDeLaCita({
      ids: o.servicios.map(s => s.id),
      leadId: o.servicios[0].id,
      personas: 1,
      extras: D(0),
      ajustes: { payments, deposits: sinDeposito },
      cobroEnLinea: true,
      limitesCentavos,
      ...o,
    })
  const num = (c: ReturnType<typeof cobroDeLaCita>) => ({
    hoy: c.hoy.toNumber(),
    enLaCita: c.enLaCita.toNumber(),
    total: c.total.toNumber(),
    forma: c.forma,
  })

  it('r2 #1 · dos obligatorios ($250 y $400) y uno en el local ($100) → hoy $650 y en la cita $100', () => {
    const c = cotizar({ servicios: [servicio('a', 100), servicio('b', 250, 'required'), servicio('c', 400, 'required')] })
    expect(num(c)).toEqual({ hoy: 650, enLaCita: 100, total: 750, forma: 'EN_LINEA' })
    expect(c.depositos).toEqual(expect.objectContaining({ enabled: true, mode: 'prepaid', fixedAmount: 650 }))
  })

  it('r2 #2 · depósito general de $50 y un servicio obligatorio de $5 → no se cobra nada en línea y el depósito general no revive', () => {
    const c = cotizar({
      servicios: [servicio('a', 5, 'required')],
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 50 } },
    })
    expect(num(c)).toEqual({ hoy: 0, enLaCita: 5, total: 5, forma: 'EN_EL_LOCAL' })
    expect(c.depositos).toEqual(expect.objectContaining({ enabled: false, mode: 'none' }))
  })

  it('r2 #3 · un servicio obligatorio de $5 (menos del mínimo de Stripe) → hoy $0, todo en la cita', () => {
    expect(num(cotizar({ servicios: [servicio('a', 5, 'required')] }))).toEqual({ hoy: 0, enLaCita: 5, total: 5, forma: 'EN_EL_LOCAL' })
  })

  it('r2 #4 · 2 personas: corte $250 en el local + tratamiento $400 obligatorio → hoy $800, en la cita $500', () => {
    const c = cotizar({ servicios: [servicio('corte', 250), servicio('trat', 400, 'required')], personas: 2 })
    expect(num(c)).toEqual({ hoy: 800, enLaCita: 500, total: 1300, forma: 'EN_LINEA' })
  })

  it('r2 #5 · sin Stripe: corte $250 + tratamiento $400 obligatorio + extra $75 → hoy $0 y en la cita $725 (no sólo $400)', () => {
    const c = cotizar({ servicios: [servicio('corte', 250), servicio('trat', 400, 'required')], extras: D(75), cobroEnLinea: false })
    expect(num(c)).toEqual({ hoy: 0, enLaCita: 725, total: 725, forma: 'EN_EL_LOCAL' })
  })

  // hz:fa9494ad:D4 (opción A, 8-dic): con «Pago obligatorio al reservar», el cobro en línea es el total de ESE servicio con sus
  // extras (como Acuity: el pago completo es el costo total de la cita). Antes la página decía «hoy $880» y Stripe cobraba $800.
  it('D4 · masaje $800 obligatorio + aromaterapia $80 → hoy $880 y en la cita $0', () => {
    const c = cotizar({ servicios: [servicio('masaje', 800, 'required')], extras: D(80), extrasPorServicio: { masaje: D(80) } })
    expect(num(c)).toEqual({ hoy: 880, enLaCita: 0, total: 880, forma: 'EN_LINEA' })
    expect(c.depositos).toEqual(expect.objectContaining({ mode: 'prepaid', fixedAmount: 880 }))
  })

  it('D4 · sólo los extras del servicio obligatorio: tratamiento $400 (+$75) obligatorio y corte $250 (+$30) en el local → hoy $475', () => {
    const c = cotizar({
      servicios: [servicio('corte', 250, 'at_venue'), servicio('trat', 400, 'required')],
      extras: D(105),
      extrasPorServicio: { trat: D(75), corte: D(30) },
    })
    expect(num(c)).toEqual({ hoy: 475, enLaCita: 280, total: 755, forma: 'EN_LINEA' })
  })

  it('D4 · 2 personas: tratamiento $400 obligatorio + extra $75 → hoy $950 (todo por persona)', () => {
    const c = cotizar({ servicios: [servicio('trat', 400, 'required')], personas: 2, extras: D(75), extrasPorServicio: { trat: D(75) } })
    expect(num(c)).toEqual({ hoy: 950, enLaCita: 0, total: 950, forma: 'EN_LINEA' })
  })

  it('D4 · página vieja (prepago sólo del primero): masaje $800 obligatorio + aromaterapia $80 → hoy $880, lo que ya enseña', () => {
    const c = cotizar({
      servicios: [servicio('masaje', 800, 'required')],
      extras: D(80),
      extrasPorServicio: { masaje: D(80) },
      prepagoSoloDe: 'masaje',
    })
    expect(num(c)).toEqual({ hoy: 880, enLaCita: 0, total: 880, forma: 'EN_LINEA' })
  })

  it('D4 · el mismo servicio dos veces no cobra sus extras dos veces', () => {
    expect(
      prepagoDeLaCitaPorPersona(['masaje', 'masaje'], [servicio('masaje', 800, 'required')], payments, { masaje: D(80) }).toNumber(),
    ).toBe(1680)
  })

  it('D4 · regresión: sin extras, el obligatorio sigue cobrando su precio; sin anticipo ni extras, nada hoy', () => {
    expect(num(cotizar({ servicios: [servicio('masaje', 800, 'required')] }))).toEqual({
      hoy: 800,
      enLaCita: 0,
      total: 800,
      forma: 'EN_LINEA',
    })
    expect(num(cotizar({ servicios: [servicio('consulta', 500, 'at_venue')] }))).toEqual({
      hoy: 0,
      enLaCita: 500,
      total: 500,
      forma: 'SIN_COBRO',
    })
  })

  it('r2 #7 · dos obligatorios de $30,000 (más del máximo por cobro) → se reserva y se paga en el local, no se rechaza', () => {
    const c = cotizar({ servicios: [servicio('a', 30_000, 'required'), servicio('b', 30_000, 'required')] })
    expect(num(c)).toEqual({ hoy: 0, enLaCita: 60_000, total: 60_000, forma: 'EN_EL_LOCAL' })
  })

  // Revisión de compatibilidad r3 #1: la página publicada calcula «A pagar hoy» con el PRIMER servicio y no manda los importes
  // esperados. Para ella, el prepago sale sólo de ese servicio, como antes: nunca abre Stripe por más de lo que enseñó.
  it('página vieja · corte $250 en el local primero + tratamiento $400 obligatorio → hoy $0, como dice la página publicada', () => {
    const c = cotizar({ servicios: [servicio('corte', 250), servicio('trat', 400, 'required')], prepagoSoloDe: 'corte' })
    expect(num(c)).toEqual({ hoy: 0, enLaCita: 650, total: 650, forma: 'SIN_COBRO' })
  })

  it('página vieja · tratamiento $400 obligatorio primero + corte $250, 2 personas → hoy $800, como antes', () => {
    const c = cotizar({ servicios: [servicio('trat', 400, 'required'), servicio('corte', 250)], personas: 2, prepagoSoloDe: 'trat' })
    expect(num(c)).toEqual({ hoy: 800, enLaCita: 500, total: 1300, forma: 'EN_LINEA' })
  })

  it('un servicio de precio variable no suma y se avisa', () => {
    const c = cotizar({ servicios: [servicio('a', 400, 'required'), servicio('b', null)] })
    expect(num(c)).toEqual({ hoy: 400, enLaCita: 0, total: 400, forma: 'EN_LINEA' })
    expect(c.precioVariable).toBe(true)
  })

  // Regresiones: lo que ya funcionaba sigue igual.
  it('un solo servicio obligatorio de $250 con Stripe → hoy $250, como antes', () => {
    const c = cotizar({ servicios: [servicio('a', 250, 'required')] })
    expect(num(c)).toEqual({ hoy: 250, enLaCita: 0, total: 250, forma: 'EN_LINEA' })
  })

  it('sin reglas de cobro ni depósito → nada hoy, todo en la cita', () => {
    expect(num(cotizar({ servicios: [servicio('a', 250)] }))).toEqual({ hoy: 0, enLaCita: 250, total: 250, forma: 'SIN_COBRO' })
  })

  // hz:fa9494ad:D5: manda lo que el negocio eligió para ese servicio. «Pagar en el local» explícito no cobra el depósito general
  // (antes la página decía «hoy $0» y Stripe pedía $200); el depósito general sólo aplica al servicio que «hereda» (como Square:
  // el depósito es para todos los servicios o sólo los elegidos).
  it('D5 · servicio con «Pagar en el local» y depósito general de $200 → hoy $0, todo en la cita', () => {
    const c = cotizar({
      servicios: [servicio('a', 800, 'at_venue')],
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 200 } },
    })
    expect(num(c)).toEqual({ hoy: 0, enLaCita: 800, total: 800, forma: 'SIN_COBRO' })
    expect(c.depositos).toEqual(expect.objectContaining({ enabled: false }))
  })

  it.each([
    ['en el local primero', ['local', 'hereda']],
    ['el que hereda primero', ['hereda', 'local']],
  ])('D5 · Codex r1 #2: con uno «en el local» y otro que hereda, el depósito general se cobra en cualquier orden (%s)', (_c, orden) => {
    const porId = { local: servicio('local', 500, 'at_venue'), hereda: servicio('hereda', 300, 'inherit') }
    const servicios = orden.map(id => porId[id as keyof typeof porId])
    const c = cotizar({ servicios, ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 200 } } })
    expect(c.hoy.toNumber()).toBe(200)
  })

  it('D5 · el servicio que hereda sigue pagando el depósito general', () => {
    const c = cotizar({
      servicios: [servicio('a', 800, 'inherit')],
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 200 } },
    })
    expect(num(c)).toEqual({ hoy: 200, enLaCita: 600, total: 800, forma: 'EN_LINEA' })
  })

  it('depósito general del 50 % → sobre el primer servicio con sus extras, igual que lo guarda el alta', () => {
    const c = cotizar({
      servicios: [servicio('a', 400), servicio('b', 100)],
      extras: D(100),
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', percentageOfTotal: 50 } },
    })
    expect(num(c)).toEqual({ hoy: 250, enLaCita: 350, total: 600, forma: 'EN_LINEA' })
  })

  it('depósito general fijo menor al mínimo de Stripe → el mismo error de antes', () => {
    expect(() =>
      cotizar({
        servicios: [servicio('a', 250)],
        ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 5 } },
      }),
    ).toThrow('El deposito es menor al minimo permitido por Stripe')
  })

  it('depósito general sin Stripe → se paga en el local, todo lo de la cita', () => {
    const c = cotizar({
      servicios: [servicio('a', 250)],
      cobroEnLinea: false,
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 50 } },
    })
    expect(num(c)).toEqual({ hoy: 0, enLaCita: 250, total: 250, forma: 'EN_EL_LOCAL' })
    expect(c.depositos).toEqual(expect.objectContaining({ enabled: false }))
  })

  it('r3 #1 · depósito general en %: el alta recibe el monto FIJO ya calculado (no vuelve a sacar el % de un precio que cambió)', () => {
    const c = cotizar({
      servicios: [servicio('a', 100)],
      ajustes: {
        payments,
        deposits: { ...sinDeposito, enabled: true, mode: 'deposit', percentageOfTotal: 50, requiredForPartySizeGte: 1 },
      },
    })
    expect(c.depositos).toEqual(
      expect.objectContaining({ enabled: true, fixedAmount: 50, percentageOfTotal: null, requiredForPartySizeGte: null }),
    )
    // Lo que guarda el alta con esos depósitos, aunque el precio del servicio ya sea otro ($120): sigue siendo $50.
    expect(calculateDepositAmount(c.depositos, 1, 120).amount!.toString()).toBe('50')
  })

  it('r3 #3 · 50 % de $100.05 → hoy $50.03 y en la cita $50.02: las dos partes suman el total al centavo', () => {
    const c = cotizar({
      servicios: [servicio('a', 100.05)],
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', percentageOfTotal: 50 } },
    })
    expect(num(c)).toEqual({ hoy: 50.03, enLaCita: 50.02, total: 100.05, forma: 'EN_LINEA' })
    expect(c.hoy.plus(c.enLaCita).equals(c.total)).toBe(true)
  })
  it('r4 #6 · sin cobro con depósito general en %: el alta recibe los depósitos APAGADOS (no vuelve a sacar el % de un precio nuevo)', () => {
    const c = cotizar({
      servicios: [servicio('gratis', 0)],
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', percentageOfTotal: 50 } },
    })
    expect(num(c)).toEqual({ hoy: 0, enLaCita: 0, total: 0, forma: 'SIN_COBRO' })
    expect(c.depositos).toEqual(expect.objectContaining({ enabled: false, mode: 'none' }))
    // Aunque la dueña suba el servicio a $100 entre la cotización y la escritura, el alta ya no pide depósito.
    expect(calculateDepositAmount(c.depositos, 1, 100).required).toBe(false)
  })

  it('r4 #8 · depósito fijo de $300 sobre un servicio de $250 → hoy $250 y en la cita $0 (nunca más que el total)', () => {
    const c = cotizar({
      servicios: [servicio('a', 250)],
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 300 } },
    })
    expect(num(c)).toEqual({ hoy: 250, enLaCita: 0, total: 250, forma: 'EN_LINEA' })
    expect(c.depositos).toEqual(expect.objectContaining({ fixedAmount: 250 }))
  })

  it('r4 #8 · con precio variable no hay total que tope: el depósito fijo se cobra igual que antes', () => {
    const c = cotizar({
      servicios: [servicio('a', null)],
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 300 } },
    })
    expect(num(c)).toEqual({ hoy: 300, enLaCita: 0, total: 0, forma: 'EN_LINEA' })
  })

  it('r5 #7 · depósito fijo de $25 topado a un servicio de $5 (bajo el mínimo de Stripe) → se paga en el local, no truena', () => {
    const c = cotizar({
      servicios: [servicio('a', 5)],
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 25 } },
    })
    expect(num(c)).toEqual({ hoy: 0, enLaCita: 5, total: 5, forma: 'EN_EL_LOCAL' })
    expect(c.depositos).toEqual(expect.objectContaining({ enabled: false, mode: 'none' }))
  })

  it('regresión r5 #7 · un depósito de $5 configurado así (sin tope) sigue rechazándose como antes', () => {
    expect(() =>
      cotizar({
        servicios: [servicio('a', 250)],
        ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 5 } },
      }),
    ).toThrow('El deposito es menor al minimo permitido por Stripe')
  })

  it('regresión r4 #8 · depósito fijo de $50 sobre $250 no cambia: hoy $50, en la cita $200', () => {
    const c = cotizar({
      servicios: [servicio('a', 250)],
      ajustes: { payments, deposits: { ...sinDeposito, enabled: true, mode: 'deposit', fixedAmount: 50 } },
    })
    expect(num(c)).toEqual({ hoy: 50, enLaCita: 200, total: 250, forma: 'EN_LINEA' })
  })
})

// hz:cf6cbc51:D1 r3 #3: el % en Decimal y a centavos (con `Number` daba 50.02499… y sumaba un centavo distinto).
describe('calculateDepositAmount · % a centavos', () => {
  const base = { enabled: true, mode: 'deposit', fixedAmount: null, percentageOfTotal: 50, requiredForPartySizeGte: null } as any
  it('50 % de $100.05 → $50.03 (mitad hacia arriba, como la columna)', () => {
    expect(calculateDepositAmount(base, 1, 100.05).amount!.toString()).toBe('50.03')
  })
  it('regresión: 50 % de $400 → $200 y el fijo no cambia', () => {
    expect(calculateDepositAmount(base, 1, 400).amount!.toString()).toBe('200')
    expect(calculateDepositAmount({ ...base, fixedAmount: 75 }, 1, 400).amount!.toString()).toBe('75')
  })
})

// hz:cf6cbc51:D1 («Guardar lo aceptado», founder 6-dic): el correo tras pagar y «Tu Reservación» leen lo que la clienta aceptó al
// reservar, sin recalcular con precios que cambiaron después (Codex r4 #1).
describe('cobroAceptadoDe / enLaCitaAceptado', () => {
  const D = (n: number | string) => new Prisma.Decimal(n)
  const aceptado = cobroAceptadoDe({ total: D(650), hoy: D(400), enLaCita: D(250), precioVariable: false })

  it('guarda los tres importes como texto exacto, a centavos', () => {
    expect(aceptado).toEqual({ v: 1, total: '650.00', hoy: '400.00', enLaCita: '250.00', precioVariable: false })
    expect(cobroAceptadoDe({ total: D('100.05'), hoy: D('50.03'), enLaCita: D('50.02'), precioVariable: true }).enLaCita).toBe('50.02')
  })

  it('r4 #1 · lee lo guardado aunque el precio del servicio haya cambiado después: $250, no $300', () => {
    expect(enLaCitaAceptado(aceptado, 'PENDING', null)).toBe(250)
    expect(enLaCitaAceptado(aceptado, 'CONFIRMED', null)).toBe(250)
  })

  it('r4 #4 · una cita cancelada (o ya atendida) no dice «Pagas $250 en la cita»', () => {
    for (const status of ['CANCELLED', 'NO_SHOW', 'COMPLETED', 'CHECKED_IN']) expect(enLaCitaAceptado(aceptado, status, null)).toBeNull()
  })

  it('sin nada guardado, sin saldo o con un valor raro → null (la página no enseña nada)', () => {
    expect(enLaCitaAceptado(null, 'PENDING', null)).toBeNull()
    expect(enLaCitaAceptado({ ...aceptado, enLaCita: '0.00' }, 'PENDING', null)).toBeNull()
    expect(enLaCitaAceptado({ enLaCita: 250 }, 'PENDING', null)).toBeNull()
    expect(enLaCitaAceptado({ enLaCita: 'abc' }, 'PENDING', null)).toBeNull()
  })

  // hz:0e9fdf20:D1 (R10)
  describe('con el anticipo que pidió el personal', () => {
    const anticipo = (extra: Record<string, unknown>) => ({
      depositRequestedAt: new Date(),
      depositStatus: 'PAID' as const,
      depositPaidAt: new Date(),
      depositAmount: D(100),
      refundStatus: null,
      ...extra,
    })
    it.each([
      ['sin anticipo', { depositRequestedAt: null, depositStatus: null, depositPaidAt: null, depositAmount: null }, 250],
      [
        '🔴 hz:0e9fdf20:D6: el que pagó al reservar, ya devuelto: debe todo',
        { depositRequestedAt: null, depositStatus: 'REFUNDED', depositAmount: D(400) },
        650,
      ],
      ['pendiente', { depositStatus: 'PENDING', depositPaidAt: null }, 250],
      ['pagado', {}, 150],
      ['pagado, a centavos', { depositAmount: D('100.05') }, 149.95],
      ['pagado y cubre todo', { depositAmount: D(250) }, null],
      ['pagado de más (el personal bajó la cita)', { depositAmount: D(300) }, null],
      ['devuelto', { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }, 250],
      ['devolución en camino', { refundStatus: 'PENDING' }, 250],
      ['pagado al reservar en línea: ya venía descontado', { depositRequestedAt: null }, 250],
    ])('%s', (_caso, extra, esperado) => {
      expect(enLaCitaAceptado(aceptado, 'CONFIRMED', anticipo(extra))).toBe(esperado)
    })
  })
})
