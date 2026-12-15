import { firmaDeLaRecepcion } from '@/services/shared/llaveDeLaRecepcion'

describe('firmaDeLaRecepcion (hz:8c61d087:D1, Codex r2 #5)', () => {
  const pesada = { empaques: 2, bruto: 5, empaqueVacio: 1 }

  it('REGRESIÓN: sin pesadas es idéntica a la de siempre (un SERVIDOR anterior reconoce el mismo cuerpo)', () => {
    expect(
      firmaDeLaRecepcion([
        { itemId: 'b', receivedQuantity: 2 },
        { itemId: 'a', receivedQuantity: 1.5 },
        { itemId: 'c', receivedQuantity: 0 },
      ]),
    ).toBe('[["a",1.5],["b",2]]')
  })

  it('🔴 con pesadas, otra nota con el mismo neto aceptado es OTRO envío', () => {
    const una = firmaDeLaRecepcion([{ itemId: 'a', receivedQuantity: 4, pesadas: [{ ...pesada, nota: 4 }] }])
    const otra = firmaDeLaRecepcion([{ itemId: 'a', receivedQuantity: 4, pesadas: [{ ...pesada, nota: 4.5 }] }])
    expect(una).not.toBe(otra)
    expect(una).not.toBe(firmaDeLaRecepcion([{ itemId: 'a', receivedQuantity: 4 }]))
  })

  it('🔴 la misma pesada con las llaves en otro orden da la misma firma', () => {
    expect(firmaDeLaRecepcion([{ itemId: 'a', receivedQuantity: 4, pesadas: [{ ...pesada, nota: null }] }])).toBe(
      firmaDeLaRecepcion([{ itemId: 'a', receivedQuantity: 4, pesadas: [{ nota: undefined, empaqueVacio: 1, bruto: 5, empaques: 2 }] }]),
    )
  })
})
