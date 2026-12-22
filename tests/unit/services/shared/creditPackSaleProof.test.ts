import { Prisma } from '@prisma/client'
import { firmarFotoDelPaquete, leerFotoDelPaquete } from '@/services/shared/creditPacksOnPaidOrder'

/**
 * La foto de lo vendido viaja por la app, firmada por el servidor: la app la guarda sin red y la devuelve al entregar. El
 * servidor sólo cree lo que él mismo firmó: «el monto lo pone el SERVIDOR, nunca quien llama».
 */
describe('Foto firmada del paquete vendido', () => {
  const pack = {
    id: 'pack-1',
    name: '10 clases',
    price: new Prisma.Decimal(1500),
    currency: 'MXN',
    validityDays: 30,
    items: [{ productId: 'prod-1', quantity: 10 }],
  }

  it('lee lo que firmó', () => {
    const foto = leerFotoDelPaquete(firmarFotoDelPaquete(pack))
    expect(foto).toMatchObject({
      creditPackId: 'pack-1',
      price: '1500.00',
      validityDays: 30,
      items: [{ productId: 'prod-1', quantity: 10 }],
    })
  })

  it('🔴 una foto alterada no vale', () => {
    const firmada = firmarFotoDelPaquete(pack)!
    const [cuerpo, firma] = firmada.split('.')
    const leida = JSON.parse(Buffer.from(cuerpo, 'base64url').toString())
    leida.foto.price = '1.00'
    leida.foto.items[0].quantity = 1000
    const alterada = `${Buffer.from(JSON.stringify(leida)).toString('base64url')}.${firma}`

    expect(leerFotoDelPaquete(alterada)).toBeNull()
  })

  it('🔴 una foto vencida no vale: a los 7 días se entrega el vigente', () => {
    const firmada = firmarFotoDelPaquete(pack)!
    const ocho = Date.now() + 8 * 24 * 60 * 60 * 1000
    const reloj = jest.spyOn(Date, 'now').mockReturnValue(ocho)
    try {
      expect(leerFotoDelPaquete(firmada)).toBeNull()
    } finally {
      reloj.mockRestore()
    }
  })

  it('🔴 el token de otro propósito con la misma forma no vale', async () => {
    const { signPlatformUnsubscribeToken } = await import('@/utils/platformUnsubscribeToken')
    expect(leerFotoDelPaquete(signPlatformUnsubscribeToken('a@b.com'))).toBeNull()
  })

  it.each([[undefined], [null], [''], ['basura'], ['a.b'], [123], [{}]])('basura (%p) no vale ni truena', valor => {
    expect(leerFotoDelPaquete(valor)).toBeNull()
  })

  it('un paquete que no se podría entregar no lleva foto, y no rompe la lista', () => {
    expect(firmarFotoDelPaquete({ ...pack, items: [] })).toBeNull()
  })
})

/** hz:79185340:D6: la firma de un paquete normal no cambia (la firma incluye su vencimiento: se congela el reloj). */
describe('Foto firmada: vigencia desde la primera clase (hz:79185340:D6)', () => {
  const pack = {
    id: 'pack-1',
    name: '10 clases',
    price: new Prisma.Decimal(1500),
    currency: 'MXN',
    validityDays: 30,
    items: [{ productId: 'prod-1', quantity: 10 }],
  }
  // `{"p":"credit-pack-sale","exp":<10-ene-2027 15:00 UTC + 7 días>,"foto":{…la foto de hoy…}}` en base64url.
  const CUERPO_DE_HOY =
    'eyJwIjoiY3JlZGl0LXBhY2stc2FsZSIsImV4cCI6MTgwMDE5ODAwMDAwMCwiZm90byI6eyJ2IjoxLCJjcmVkaXRQYWNrSWQiOiJwYWNrLTEiLCJuYW1lIjoiMTAgY2xhc2VzIiwicHJpY2UiOiIxNTAwLjAwIiwiY3VycmVuY3kiOiJNWE4iLCJ2YWxpZGl0eURheXMiOjMwLCJpdGVtcyI6W3sicHJvZHVjdElkIjoicHJvZC0xIiwicXVhbnRpdHkiOjEwfV19fQ'
  let reloj: jest.SpyInstance
  beforeEach(() => {
    reloj = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-10T15:00:00Z'))
  })
  afterEach(() => reloj.mockRestore())

  it('paquete normal → el cuerpo firmado es byte por byte el de hoy', () => {
    expect(firmarFotoDelPaquete(pack)!.split('.')[0]).toBe(CUERPO_DE_HOY)
    expect(firmarFotoDelPaquete({ ...pack, validityStartsOnFirstClass: false })).toBe(firmarFotoDelPaquete(pack))
  })

  it('con el interruptor → otra firma, y al leerla trae el campo', () => {
    const firmada = firmarFotoDelPaquete({ ...pack, validityStartsOnFirstClass: true })!
    expect(firmada).not.toBe(firmarFotoDelPaquete(pack))
    expect(leerFotoDelPaquete(firmada)).toMatchObject({ validityDays: 30, validityStartsOnFirstClass: true })
  })
})
