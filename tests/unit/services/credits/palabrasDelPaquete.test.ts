import type { ProductType } from '@prisma/client'
import { palabrasDelPaquete, tiposDe } from '@/services/credits/palabrasDelPaquete'

const de = (...tipos: (string | undefined)[]) => palabrasDelPaquete(tipos as ProductType[])

describe('hz:05efe1a4:D2 · la palabra sale de lo que trae el paquete', () => {
  it('puras clases: lo mismo que siempre', () => {
    expect(de('CLASS')).toEqual({ reserva: 'clase', unidad: 'clases' })
    expect(de('CLASS', 'CLASS')).toEqual({ reserva: 'clase', unidad: 'clases' })
  })

  it('puros servicios de cita', () => {
    expect(de('APPOINTMENTS_SERVICE', 'APPOINTMENTS_SERVICE')).toEqual({ reserva: 'cita', unidad: 'créditos' })
  })

  it.each([
    ['clases y citas', ['CLASS', 'APPOINTMENTS_SERVICE']],
    ['sin productos', []],
    ['un tipo que no llegó', ['CLASS', undefined]],
    ['un evento, que no es clase ni cita', ['EVENT']],
    ['sólo algo que no se reserva', ['FOOD_AND_BEV']],
  ])('%s: las dos palabras', (_caso, tipos) => {
    expect(de(...tipos)).toEqual({ reserva: 'clase o cita', unidad: 'créditos' })
  })

  it('un shake no decide si empieza con clase o con cita, pero ya no son puras clases', () => {
    expect(de('CLASS', 'FOOD_AND_BEV')).toEqual({ reserva: 'clase', unidad: 'créditos' })
    expect(de('REGULAR', 'APPOINTMENTS_SERVICE')).toEqual({ reserva: 'cita', unidad: 'créditos' })
  })

  it('de un renglón para varios productos cuentan todos, como los lee la base o como salen en una respuesta', () => {
    const deLaBase = { product: { type: 'CLASS' }, alsoCovers: [{ product: { type: 'APPOINTMENTS_SERVICE' } }] } as const
    const deLaRespuesta = { product: { type: 'CLASS' }, covers: [{ type: 'APPOINTMENTS_SERVICE' }, { type: 'CLASS' }] } as const
    expect(tiposDe([deLaBase as any])).toEqual(['CLASS', 'APPOINTMENTS_SERVICE'])
    expect(tiposDe([deLaRespuesta as any, { product: { type: 'CLASS' } }])).toEqual(['APPOINTMENTS_SERVICE', 'CLASS'])
  })
})
