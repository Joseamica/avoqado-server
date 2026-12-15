import { pinQueConserva } from '@/services/organization-dashboard/pinQueConserva'

const ficha = (venueId: string, pin: string | null, active = true) => ({ venueId, pin, active })

// hz:c2c36bfb:D1 — al dar acceso sin escribir un PIN, la persona conserva el suyo; si no hay duda de cuál es.
describe('pinQueConserva', () => {
  it('con PIN en el destino: se queda el que ya tiene, sin tocar la ficha', () => {
    expect(pinQueConserva([ficha('dest', '1111'), ficha('src', '2222')], 'dest', 'src')).toEqual({ keepsPin: 'YES' })
  })

  it('viene de mover una terminal: el de la sucursal de origen, aunque en otras use otro', () => {
    expect(pinQueConserva([ficha('src', '2222'), ficha('otra', '3333'), ficha('otra2', '3333')], 'dest', 'src')).toEqual({
      keepsPin: 'YES',
      pin: '2222',
    })
  })

  it('usa el mismo en todas: ése', () => {
    expect(pinQueConserva([ficha('a', '2222'), ficha('b', '2222')], 'dest')).toEqual({ keepsPin: 'YES', pin: '2222' })
  })

  it('🔴 usa uno distinto en cada una y no se sabe cuál: no adivina', () => {
    expect(pinQueConserva([ficha('a', '2222'), ficha('b', '3333')], 'dest')).toEqual({ keepsPin: 'SEVERAL' })
  })

  it('el origen no tiene PIN: cuenta el único que usa en las demás', () => {
    expect(pinQueConserva([ficha('src', null), ficha('b', '3333')], 'dest', 'src')).toEqual({ keepsPin: 'YES', pin: '3333' })
  })

  it('sin PIN en ningún lado', () => {
    expect(pinQueConserva([ficha('a', null)], 'dest')).toEqual({ keepsPin: 'NO', pin: '' })
    expect(pinQueConserva([], 'dest')).toEqual({ keepsPin: 'NO', pin: '' })
  })

  it('🔴 una ficha apagada no cuenta, y la del destino no revive su PIN viejo', () => {
    expect(pinQueConserva([ficha('dest', '9999', false)], 'dest')).toEqual({ keepsPin: 'NO', pin: '' })
    expect(pinQueConserva([ficha('dest', '9999', false), ficha('a', '2222')], 'dest')).toEqual({ keepsPin: 'YES', pin: '2222' })
  })

  // El tope del plan apaga la ficha y le guarda su PIN a propósito, para cuando regrese.
  describe('suspendida por el tope del plan', () => {
    const suspendida = (venueId: string, pin: string) => ({ venueId, pin, active: false, suspendida: true })

    it('en el destino: vuelve con el que tenía ahí (Codex r1 #3)', () => {
      expect(pinQueConserva([suspendida('dest', '4444'), ficha('a', '2222')], 'dest')).toEqual({ keepsPin: 'YES' })
    })

    it('🔴 en otra sucursal no le gana al que usa hoy, ni siquiera si de ahí viene la terminal (Codex r2 #2)', () => {
      expect(pinQueConserva([suspendida('a', '4444'), ficha('b', '2222')], 'dest')).toEqual({ keepsPin: 'YES', pin: '2222' })
      expect(pinQueConserva([suspendida('src', '4444'), ficha('b', '2222')], 'dest', 'src')).toEqual({ keepsPin: 'YES', pin: '2222' })
    })

    it('si no usa ninguno hoy, el guardado sirve', () => {
      expect(pinQueConserva([suspendida('a', '4444')], 'dest')).toEqual({ keepsPin: 'YES', pin: '4444' })
    })
  })

  it('🔴 uno de 8 (hoy reservado al acceso de soporte) no se copia', () => {
    expect(pinQueConserva([ficha('a', '12345678')], 'dest')).toEqual({ keepsPin: 'NO', pin: '' })
  })
})
