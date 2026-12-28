import { Prisma } from '@prisma/client'
import {
  buildCreditPackSnapshot,
  CreditPackSnapshotSchema,
  firmarFotoDelPaquete,
  leerFotoDelPaquete,
} from '@/services/shared/creditPacksOnPaidOrder'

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

/**
 * hz:79185340:D6: la foto lleva «desde la primera clase» SÓLO si el paquete lo tiene prendido (y con días). La de un paquete normal sale
 * byte por byte igual que antes: su firma, la versión de la tienda y la metadata de Stripe no cambian.
 */
describe('Foto del paquete: vigencia desde la primera clase (hz:79185340:D6)', () => {
  const pack = {
    id: 'pack-1',
    name: '10 clases',
    price: new Prisma.Decimal(1500),
    currency: 'MXN',
    validityDays: 30,
    items: [{ productId: 'p', quantity: 10 }],
  }
  const HOY =
    '{"v":1,"creditPackId":"pack-1","name":"10 clases","price":"1500.00","currency":"MXN","validityDays":30,"items":[{"productId":"p","quantity":10}]}'

  it('paquete normal (apagado o sin el campo) → byte por byte lo de hoy', () => {
    expect(JSON.stringify(buildCreditPackSnapshot(pack))).toBe(HOY)
    expect(JSON.stringify(buildCreditPackSnapshot({ ...pack, validityStartsOnFirstClass: false }))).toBe(HOY)
  })

  it('con el interruptor → lleva el campo, y la foto se lee de vuelta', () => {
    const foto = buildCreditPackSnapshot({ ...pack, validityStartsOnFirstClass: true })
    expect(foto.validityStartsOnFirstClass).toBe(true)
    expect(CreditPackSnapshotSchema.parse(JSON.parse(JSON.stringify(foto)))).toEqual(foto)
  })

  it('con el interruptor pero sin días → no lo lleva (se vende normal)', () => {
    expect(buildCreditPackSnapshot({ ...pack, validityDays: null, validityStartsOnFirstClass: true })).not.toHaveProperty(
      'validityStartsOnFirstClass',
    )
  })

  it('una foto que dice «desde la primera clase» sin días no vale', () => {
    expect(CreditPackSnapshotSchema.safeParse({ ...JSON.parse(HOY), validityDays: null, validityStartsOnFirstClass: true }).success).toBe(
      false,
    )
  })

  /** hz:cf6cbc51:D5: un renglón puede servir para varias clases; las que no son la primera van en `alsoProductIds`. */
  describe('renglón para varias clases', () => {
    const compartido = { ...pack, items: [{ productId: 'h', quantity: 8, alsoProductIds: ['y', 'a'] }] }

    it('las otras clases van al final del renglón, ordenadas, sin tocar el arreglo recibido', () => {
      expect(JSON.stringify(buildCreditPackSnapshot(compartido).items)).toBe('[{"productId":"h","quantity":8,"alsoProductIds":["a","y"]}]')
      expect(compartido.items[0].alsoProductIds).toEqual(['y', 'a'])
    })

    it('con la lista vacía sale byte por byte como hoy', () => {
      expect(JSON.stringify(buildCreditPackSnapshot({ ...pack, items: [{ productId: 'p', quantity: 10, alsoProductIds: [] }] }))).toBe(HOY)
    })

    it('una clase en dos renglones no es una foto válida', () => {
      const items = [
        { productId: 'h', quantity: 8, alsoProductIds: ['y'] },
        { productId: 'y', quantity: 1 },
      ]
      expect(CreditPackSnapshotSchema.safeParse({ ...JSON.parse(HOY), items }).success).toBe(false)
    })

    it('la firma va y vuelve con la lista', () => {
      expect(leerFotoDelPaquete(firmarFotoDelPaquete(compartido))!.items[0].alsoProductIds).toEqual(['a', 'y'])
    })
  })
})
