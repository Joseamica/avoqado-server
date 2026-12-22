/** hz:ffa5d034:D3 — lo que manda ANDROID (`ReporteDePendientes.kt`) cabe en el SERVIDOR, con sus topes exactos. */
import { kitchenPendingSchema } from '../../../src/schemas/mobile/print.mobile.schema'

const lista = (estaciones: number, comandas: number, renglones: number) => ({
  deviceId: 'tablet',
  rev: 1797979960811,
  stations: Array.from({ length: estaciones }, (_, e) => ({
    station: `E${e}`,
    total: comandas,
    cause: null,
    tickets: Array.from({ length: comandas }, () => ({
      orderNumber: '12',
      place: null,
      ageSeconds: -5,
      items: Array.from({ length: renglones }, () => ({ name: 'Taco', quantity: 0.5 })),
    })),
  })),
})
const leer = (body: object) => kitchenPendingSchema.safeParse({ params: { venueId: 'v1' }, body })

describe('kitchenPendingSchema', () => {
  it('acepta los topes de la app (20 estaciones × 20 comandas × 30 renglones) y la lista vacía', () => {
    expect(leer(lista(20, 20, 30)).success).toBe(true)
    expect(leer(lista(0, 0, 0)).success).toBe(true)
  })

  it('no acepta más que eso', () => {
    expect(leer(lista(21, 1, 1)).success).toBe(false)
    expect(leer(lista(1, 21, 1)).success).toBe(false)
    expect(leer(lista(1, 1, 31)).success).toBe(false)
    expect(leer({ ...lista(1, 1, 1), rev: 1e300 }).success).toBe(false) // no cabe en BigInt: era un 500
  })

  it('un campo de más de una app futura se ignora, no tira la lista', () => {
    const r = leer({ ...lista(1, 1, 1), nuevo: true })
    expect(r.success).toBe(true)
    expect(r.data!.body).not.toHaveProperty('nuevo')
  })
})
