import { llegaAlHorario, veredictoDelSaldo } from '@/services/credits/veredictoDelSaldo'

// hz:58b8415a:D2: el SERVIDOR le dice a la página de reservas si un saldo paga ESTE horario y por qué no, con el mismo orden de
// reglas que el canje (`redeemCreditsForReservation` + `revisarPase`): Ilimitado = 1 persona, luego vence antes; normal = cantidad,
// luego vence antes.
const VENCE = new Date('2027-01-03T06:00:00Z')
const ANTES = new Date('2027-01-02T15:00:00Z')
const DESPUES = new Date('2027-01-04T15:00:00Z')

describe('veredictoDelSaldo', () => {
  const normal = { remainingQuantity: 3, unlimited: false, expiresAt: VENCE }
  const ilimitado = { remainingQuantity: 99999, unlimited: true, expiresAt: VENCE }

  it('un normal con saldo y vigente al horario sirve', () => {
    expect(veredictoDelSaldo(normal, 2, ANTES)).toEqual({ sirve: true })
  })

  it('un normal que vence antes del horario (o justo a esa hora) no sirve: VENCE_ANTES', () => {
    expect(veredictoDelSaldo(normal, 1, DESPUES)).toEqual({ sirve: false, motivo: 'VENCE_ANTES' })
    expect(veredictoDelSaldo(normal, 1, VENCE)).toEqual({ sirve: false, motivo: 'VENCE_ANTES' })
  })

  it('un normal al que no le alcanza dice cuántos faltan, aunque además venza antes (el canje revisa la cantidad primero)', () => {
    expect(veredictoDelSaldo({ ...normal, remainingQuantity: 1 }, 3, ANTES)).toEqual({ sirve: false, motivo: 'FALTAN', faltan: 2 })
    expect(veredictoDelSaldo({ ...normal, remainingQuantity: 1 }, 3, DESPUES)).toEqual({ sirve: false, motivo: 'FALTAN', faltan: 2 })
  })

  it('un Ilimitado paga 1 lugar si el horario empieza antes de que venza', () => {
    expect(veredictoDelSaldo(ilimitado, 1, ANTES)).toEqual({ sirve: true })
  })

  it('un Ilimitado con 2+ lugares es PERSONAL, aunque además venza antes (revisarPase mira las personas primero)', () => {
    expect(veredictoDelSaldo(ilimitado, 2, ANTES)).toEqual({ sirve: false, motivo: 'PERSONAL' })
    expect(veredictoDelSaldo(ilimitado, 2, DESPUES)).toEqual({ sirve: false, motivo: 'PERSONAL' })
  })

  it('un Ilimitado que vence antes del horario no sirve: VENCE_ANTES', () => {
    expect(veredictoDelSaldo(ilimitado, 1, DESPUES)).toEqual({ sirve: false, motivo: 'VENCE_ANTES' })
  })

  it('un Ilimitado con la clienta ya en esa clase con un pase: YA_EN_LA_CLASE (después de personas y vencimiento, como revisarPase)', () => {
    expect(veredictoDelSaldo(ilimitado, 1, ANTES, true)).toEqual({ sirve: false, motivo: 'YA_EN_LA_CLASE' })
    expect(veredictoDelSaldo(ilimitado, 1, DESPUES, true)).toEqual({ sirve: false, motivo: 'VENCE_ANTES' })
    expect(veredictoDelSaldo(normal, 1, ANTES, true)).toEqual({ sirve: true }) // la regla es sólo del pase
  })

  it('sin vencimiento no hay VENCE_ANTES', () => {
    expect(veredictoDelSaldo({ ...normal, expiresAt: null }, 1, DESPUES)).toEqual({ sirve: true })
  })

  // hz:79185340:D6: la compra es un Ilimitado que cuenta desde la primera clase; antes de `noAntesDe` dejaría fuera otra clase.
  describe('DEJA_FUERA', () => {
    const NO_ANTES = new Date('2027-01-02T06:00:00Z') // 2 de enero, 00:00 en la Ciudad de México
    const TEMPRANO = new Date('2027-01-01T15:00:00Z')
    it('un horario antes de noAntesDe no sirve, en el Ilimitado y en el otro producto de la misma compra', () => {
      expect(veredictoDelSaldo({ ...ilimitado, noAntesDe: NO_ANTES }, 1, TEMPRANO)).toEqual({ sirve: false, motivo: 'DEJA_FUERA' })
      expect(veredictoDelSaldo({ ...normal, noAntesDe: NO_ANTES }, 1, TEMPRANO)).toEqual({ sirve: false, motivo: 'DEJA_FUERA' })
    })
    it('justo en noAntesDe o después sirve; sin noAntesDe (null o ausente), como siempre', () => {
      expect(veredictoDelSaldo({ ...ilimitado, noAntesDe: NO_ANTES }, 1, NO_ANTES)).toEqual({ sirve: true })
      expect(veredictoDelSaldo({ ...ilimitado, noAntesDe: NO_ANTES }, 1, ANTES)).toEqual({ sirve: true })
      expect(veredictoDelSaldo({ ...ilimitado, noAntesDe: null }, 1, TEMPRANO)).toEqual({ sirve: true })
    })
    it('se revisa después de los motivos de hoy', () => {
      expect(veredictoDelSaldo({ ...ilimitado, noAntesDe: NO_ANTES }, 2, TEMPRANO)).toEqual({ sirve: false, motivo: 'PERSONAL' })
      expect(veredictoDelSaldo({ ...ilimitado, noAntesDe: NO_ANTES }, 1, TEMPRANO, true)).toEqual({
        sirve: false,
        motivo: 'YA_EN_LA_CLASE',
      })
      expect(veredictoDelSaldo({ ...normal, remainingQuantity: 1, noAntesDe: NO_ANTES }, 2, TEMPRANO)).toEqual({
        sirve: false,
        motivo: 'FALTAN',
        faltan: 1,
      })
    })
  })
})

describe('llegaAlHorario (paquete en venta)', () => {
  const ahora = new Date('2027-01-01T12:00:00Z').getTime()
  it('comprado ahora, su vigencia (entrega + días × 24 h) tiene que pasar del inicio del horario', () => {
    expect(llegaAlHorario({ validityDays: 1 }, new Date('2027-01-02T11:59:59Z'), ahora)).toBe(true)
    expect(llegaAlHorario({ validityDays: 1 }, new Date('2027-01-02T12:00:00Z'), ahora)).toBe(false)
  })
  it('sin vigencia siempre llega', () => {
    expect(llegaAlHorario({ validityDays: null }, new Date('2030-01-01T00:00:00Z'), ahora)).toBe(true)
  })

  it('hz:79185340:D6: desde la primera clase → siempre llega (la clase para la que compra la estrena)', () => {
    const en40Dias = new Date(ahora + 40 * 24 * 60 * 60 * 1000)
    expect(llegaAlHorario({ validityDays: 3, validityStartsOnFirstClass: true }, en40Dias, ahora)).toBe(true)
    expect(llegaAlHorario({ validityDays: 3, validityStartsOnFirstClass: false }, en40Dias, ahora)).toBe(false)
  })
})
