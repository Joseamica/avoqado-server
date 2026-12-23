/** hz:6ee38407:D1: cómo se pone el aparato del POS en las filas que se crean (la extensión de Prisma usa estas dos piezas). */
import { aparatoDeLaPeticion, conAparato } from '@/utils/aparatoDelPos'
import { runWithContext } from '@/observability/executionContext'

const ctx = (extra: Record<string, unknown>) => ({ correlationId: 'c1', source: 'http' as const, entrypoint: 'POST /prueba', ...extra })

describe('conAparato', () => {
  it('pone el aparato en una fila y en cada fila de un createMany', () => {
    expect(conAparato({ venueId: 'v1' }, 'pos-1')).toEqual({ venueId: 'v1', createdByDeviceUid: 'pos-1' })
    expect(conAparato([{ a: 1 }, { a: 2 }], 'pos-1')).toEqual([
      { a: 1, createdByDeviceUid: 'pos-1' },
      { a: 2, createdByDeviceUid: 'pos-1' },
    ])
  })

  it('un valor explícito gana, también null', () => {
    expect(conAparato({ createdByDeviceUid: 'otro' }, 'pos-1')).toEqual({ createdByDeviceUid: 'otro' })
    expect(conAparato({ createdByDeviceUid: null }, 'pos-1')).toEqual({ createdByDeviceUid: null })
  })
})

describe('aparatoDeLaPeticion', () => {
  it('el de la petición del POS; fuera de una petición, nada', () => {
    expect(runWithContext(ctx({ aparatoDelPos: 'pos-1' }), aparatoDeLaPeticion)).toBe('pos-1')
    expect(aparatoDeLaPeticion()).toBeUndefined()
  })

  it('nunca dentro del montaje /tpv', () => {
    expect(runWithContext(ctx({ aparatoDelPos: 'pos-1', rutaDeLaTpv: true }), aparatoDeLaPeticion)).toBeUndefined()
  })
})
