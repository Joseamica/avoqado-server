import { spotLabel, spotLabelDelKiosco } from '@/services/reservation/coachClass.service'

/**
 * El lugar de la reserva en el mapa de la clase (`ClassLayoutConfigSchema`): la casilla se busca por `id` (puede ser «7» o
 * «r0c1», nunca se supone igual a su label) y sólo se omite la que dice `enabled: false` (un mapa viejo sin el campo sigue
 * dando su lugar, como antes: Codex apps viejas r4 #2). El kiosco le pone el sustantivo de ANDROID
 * (`LayoutConfig.spotLabelFor`) cuando el label es sólo dígitos.
 */
const layout = {
  iconType: 'bed',
  spots: [
    { id: 'r0c1', label: '4', enabled: true },
    { id: '7', label: '7', enabled: false },
    { id: 'x', label: 'Ventana', enabled: true },
  ],
}

describe('spotLabelDelKiosco', () => {
  it('por id y sólo encendidas; sustantivo si el label es sólo dígitos', () => {
    expect(spotLabelDelKiosco(['r0c1'], layout)).toBe('Cama 4')
    expect(spotLabelDelKiosco(['7'], layout)).toBeNull() // apagada
    expect(spotLabelDelKiosco(['x'], layout)).toBe('Ventana') // label con letras, tal cual
    expect(spotLabelDelKiosco(['4'], layout)).toBeNull() // el id no es el label
    expect(spotLabelDelKiosco(['r0c1', 'x'], layout)).toBe('Cama 4, Ventana')
  })

  it('los sustantivos de ANDROID; un tipo desconocido es «Lugar»', () => {
    const con = (iconType: string) => ({ iconType, spots: [{ id: 'a', label: '2', enabled: true }] })
    expect(spotLabelDelKiosco(['a'], con('mat'))).toBe('Tapete 2')
    expect(spotLabelDelKiosco(['a'], con('bike'))).toBe('Bici 2')
    expect(spotLabelDelKiosco(['a'], con('reformer'))).toBe('Reformer 2')
    expect(spotLabelDelKiosco(['a'], con('chair'))).toBe('Silla 2')
    expect(spotLabelDelKiosco(['a'], con('circle'))).toBe('Lugar 2')
  })

  it('sin lugares, sin mapa o con basura ⇒ null', () => {
    expect(spotLabelDelKiosco([], layout)).toBeNull()
    expect(spotLabelDelKiosco(['r0c1'], null)).toBeNull()
    expect(spotLabelDelKiosco('r0c1', layout)).toBeNull()
    expect(spotLabelDelKiosco(['r0c1'], { spots: 'nada' })).toBeNull()
  })
})

describe('spotLabel (panel del coach y confirmación del teléfono)', () => {
  it('ignora las casillas apagadas; una sin `enabled` (mapa viejo) sigue dando su lugar', () => {
    expect(spotLabel(['7'], layout)).toBeNull()
    expect(spotLabel(['r0c1', 'x'], layout)).toBe('4, Ventana')
    expect(spotLabel(['a'], { spots: [{ id: 'a', label: '2' }] })).toBe('2')
    expect(spotLabelDelKiosco(['a'], { iconType: 'bed', spots: [{ id: 'a', label: '2' }] })).toBe('Cama 2')
  })
})
