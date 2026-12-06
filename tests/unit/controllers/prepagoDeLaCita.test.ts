import { Prisma } from '@prisma/client'
import { cobroDeLaCita, prepagoDeLaCitaPorPersona } from '../../../src/controllers/public/reservation.public.controller'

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
  const servicio = (id: string, precio: number | null, upfrontPolicy = 'at_venue') => ({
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

  it('r2 #7 · dos obligatorios de $30,000 (más del máximo por cobro) → se reserva y se paga en el local, no se rechaza', () => {
    const c = cotizar({ servicios: [servicio('a', 30_000, 'required'), servicio('b', 30_000, 'required')] })
    expect(num(c)).toEqual({ hoy: 0, enLaCita: 60_000, total: 60_000, forma: 'EN_EL_LOCAL' })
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
})
