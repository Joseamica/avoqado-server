/**
 * hz:e255fb63:D1: un aviso en vivo le llega igual a todo el cuarto (quien ve el contacto y quien no), así que nunca lleva el teléfono ni
 * el correo de un cliente. Ninguna app lee `customerName` del aviso: al recibirlo vuelven a pedir la cuenta por su ruta, que sí decide.
 */
import { BroadcastingService } from '@/communication/sockets/services/broadcasting.service'
import { SocketEventType } from '@/communication/sockets/types'

const TELEFONO = '5512345678'
const emitido = (carga: object) => {
  const socket = { emit: jest.fn() }
  const cuartos = { getVenueSockets: () => [socket], filterSocketsByOptions: (s: unknown) => s }
  new BroadcastingService({} as any, cuartos as any).broadcastToVenue('v1', SocketEventType.ORDER_UPDATED, carga)
  return socket.emit.mock.calls[0][1]
}
const aviso = {
  orderId: 'o1',
  customerName: TELEFONO,
  customerPhone: TELEFONO,
  customer: { id: 'c1', firstName: 'Ana', phone: TELEFONO, email: 'ana@correo.mx' },
}
afterEach(() => delete process.env.CONTACTO_SE_PUEDE_OCULTAR)

it('ningún aviso en vivo lleva el teléfono ni el correo del cliente, y conserva sus campos', () => {
  process.env.CONTACTO_SE_PUEDE_OCULTAR = '1'
  const carga = emitido(aviso)
  expect(JSON.stringify(carga)).not.toMatch(/5512345678|ana@correo/)
  expect(Object.keys(carga)).toEqual(expect.arrayContaining(Object.keys(aviso)))
  expect(carga).toMatchObject({ orderId: 'o1', customerName: 'Cliente', customer: { firstName: 'Ana' }, venueId: 'v1' })
})

it('apagado: el aviso sale como siempre', () => {
  expect(emitido(aviso)).toMatchObject(aviso)
})
