import { Prisma } from '@prisma/client'
import { buildCreditPackSnapshot, CreditPackSnapshotSchema } from '@/services/shared/creditPacksOnPaidOrder'

/**
 * La foto del paquete trae su factura (tienda en línea, hz:433063d4:D18): clave SAT, unidad e IVA de cada producto, opcionales.
 * Una foto vieja `v: 1` sin ellos sigue valiendo, y la de la caja del POS (que no los manda) sale idéntica a hoy.
 */
describe('Foto del paquete: campos fiscales opcionales', () => {
  const pack = {
    id: 'pack-1',
    name: '10 clases',
    price: new Prisma.Decimal(1500),
    currency: 'MXN',
    validityDays: 30,
    items: [{ productId: 'p', quantity: 10 }],
  }
  const fotoVieja = {
    v: 1,
    creditPackId: 'pack-1',
    name: '10 clases',
    price: '1500.00',
    currency: 'MXN',
    validityDays: 30,
    items: [{ productId: 'p', quantity: 10 }],
  }

  it('acepta la foto v1 vieja sin los campos nuevos', () => expect(CreditPackSnapshotSchema.safeParse(fotoVieja).success).toBe(true))

  it('acepta y conserva clave SAT, unidad e IVA', () => {
    const f = buildCreditPackSnapshot({
      ...pack,
      items: [{ productId: 'p', quantity: 10, satProductKey: '91101504', satUnitKey: 'E48', ivaTratamiento: 'IVA_16' }],
    })
    expect(CreditPackSnapshotSchema.parse(f)).toMatchObject({
      items: [{ satProductKey: '91101504', satUnitKey: 'E48', ivaTratamiento: 'IVA_16' }],
    })
  })

  it('la foto de la caja del POS (sin campos fiscales) sale idéntica a hoy', () => {
    expect(buildCreditPackSnapshot(pack)).toStrictEqual(fotoVieja)
  })

  it('rechaza un IVA que no existe', () => {
    expect(
      CreditPackSnapshotSchema.safeParse({ ...fotoVieja, items: [{ productId: 'p', quantity: 10, ivaTratamiento: 'IVA_99' }] }).success,
    ).toBe(false)
  })
})
