/**
 * hz:433063d4:D18: `packVersion` = la huella de lo que la clienta compra (precio, moneda, vigencia y renglones), y `packContents` = eso
 * mismo en lo que la tienda le enseña. El nombre y los datos fiscales no cambian lo que compra.
 */
import { contenidoDelPaquete, versionDelPaquete } from '@/services/online-ordering/paqueteDeLaTienda'
import { onlineOrderRequestHash } from '@/services/online-ordering/order.service'
import type { CreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'

const foto: CreditPackSnapshot = {
  v: 1,
  creditPackId: 'cpack00000000000000000001',
  name: '10 clases',
  price: '1000.00',
  currency: 'MXN',
  validityDays: 30,
  items: [
    { productId: 'cyoga00000000000000000001', quantity: 6, satProductKey: '86132000', satUnitKey: 'E48', ivaTratamiento: 'IVA_16' },
    { productId: 'cpila00000000000000000001', quantity: 4, satProductKey: '86132000', satUnitKey: 'E48', ivaTratamiento: 'IVA_16' },
  ],
}
const [yoga, pilates] = foto.items

describe('versionDelPaquete', () => {
  it('es corta, opaca y estable', () => {
    expect(versionDelPaquete(foto)).toMatch(/^[0-9a-f]{16}$/)
    expect(versionDelPaquete(JSON.parse(JSON.stringify(foto)))).toBe(versionDelPaquete(foto))
  })

  it.each<[string, Partial<CreditPackSnapshot>]>([
    ['el nombre', { name: 'Diez clases' }],
    ['el orden de los renglones', { items: [pilates, yoga] }],
    ['los datos fiscales', { items: [{ ...yoga, satProductKey: '86101700', ivaTratamiento: 'EXENTO' }, pilates] }],
    ['una foto sin datos fiscales', { items: foto.items.map(({ productId, quantity }) => ({ productId, quantity, unlimited: false })) }],
  ])('%s no la cambia', (_que, cambio) => expect(versionDelPaquete({ ...foto, ...cambio })).toBe(versionDelPaquete(foto)))

  it.each<[string, Partial<CreditPackSnapshot>]>([
    ['el precio', { price: '1000.01' }],
    ['la moneda', { currency: 'USD' }],
    ['la vigencia', { validityDays: 31 }],
    ['sin vigencia', { validityDays: null }],
    ['menos clases de una', { items: [{ ...yoga, quantity: 5 }, pilates] }],
    [
      'las mismas 10 repartidas de otra forma',
      {
        items: [
          { ...yoga, quantity: 4 },
          { ...pilates, quantity: 6 },
        ],
      },
    ],
    ['otro producto', { items: [{ ...yoga, productId: 'cbarr00000000000000000001' }, pilates] }],
    ['un renglón menos', { items: [yoga] }],
    ['un renglón Ilimitado', { items: [{ ...yoga, unlimited: true }, pilates] }],
  ])('%s la cambia', (_que, cambio) => expect(versionDelPaquete({ ...foto, ...cambio })).not.toBe(versionDelPaquete(foto)))
})

describe('contenidoDelPaquete', () => {
  it('suma las clases de los renglones que no son Ilimitados; todo Ilimitado, sin número', () => {
    expect(contenidoDelPaquete(foto)).toEqual({ sessions: 10, unlimited: false, validityDays: 30 })
    expect(contenidoDelPaquete({ ...foto, validityDays: null })).toEqual({ sessions: 10, unlimited: false, validityDays: null })
    expect(contenidoDelPaquete({ ...foto, items: [{ ...yoga, quantity: 99_999, unlimited: true }, pilates] })).toEqual({
      sessions: 4,
      unlimited: true,
      validityDays: 30,
    })
    expect(contenidoDelPaquete({ ...foto, items: [{ ...yoga, quantity: 99_999, unlimited: true }] })).toEqual({
      sessions: null,
      unlimited: true,
      validityDays: 30,
    })
  })
})

describe('la huella de idempotencia con paquete', () => {
  const huella = (packVersion?: string) =>
    onlineOrderRequestHash({
      venueId: 'cvenue0000000000000000001',
      customerId: 'ccust00000000000000000001',
      paymentMode: 'PAY_AT_PICKUP',
      expectedTotal: '1000.00',
      items: [{ creditPackId: foto.creditPackId, quantity: 1, packVersion }],
      customerName: 'Ana Pérez',
      customerPhone: '',
    })

  it('dice qué versión confirmó la clienta: con la misma llave, otra versión es otra solicitud', () => {
    expect(huella('v1')).toBe(huella('v1'))
    expect(huella('v1')).not.toBe(huella('v2'))
    expect(huella('v1')).not.toBe(huella())
  })
})

/** hz:79185340:D6: la versión de un paquete normal no cambia; «desde la primera clase» es otra cosa que se compra. */
describe('vigencia desde la primera clase (hz:79185340:D6)', () => {
  it('paquete normal → la versión de hoy, byte por byte', () => {
    expect(versionDelPaquete(foto)).toBe('6f72ae448a36eb36')
  })

  it('con el interruptor → otra versión, y packContents lo dice', () => {
    const desdeLaPrimera: CreditPackSnapshot = { ...foto, validityStartsOnFirstClass: true }
    expect(versionDelPaquete(desdeLaPrimera)).not.toBe(versionDelPaquete(foto))
    expect(contenidoDelPaquete(desdeLaPrimera)).toEqual({ sessions: 10, unlimited: false, validityDays: 30, startsOnFirstClass: true })
    expect(contenidoDelPaquete(foto)).not.toHaveProperty('startsOnFirstClass')
  })
})

/** hz:cf6cbc51:D5: las otras clases de un renglón son parte de lo que se compra; su orden no. La de un paquete normal, la de arriba. */
describe('renglón para varias clases (hz:cf6cbc51:D5)', () => {
  const con = (alsoProductIds: string[]): CreditPackSnapshot => ({ ...foto, items: [{ ...yoga, alsoProductIds }, pilates] })

  it('la huella cambia con una clase, no con su orden', () => {
    expect(versionDelPaquete(con(['y', 'a']))).toBe(versionDelPaquete(con(['a', 'y'])))
    expect(versionDelPaquete(con(['a']))).not.toBe(versionDelPaquete(con(['a', 'y'])))
    expect(versionDelPaquete(con(['a']))).not.toBe(versionDelPaquete(foto))
  })
})
