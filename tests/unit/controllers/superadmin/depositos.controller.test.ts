/**
 * Planes libres C2: el borde HTTP del registro de abonos SPEI en el SUPERADMIN. Los routers hijos se montan solos (el guardia de
 * SUPERADMIN es del padre, `superadmin.routes.ts`); los servicios se simulan. Lo que se prueba aquí:
 *  - el SPEI entra por `normalizarDeposito` y su código viaja (`BANCO_POR_CONFIRMAR`), sin llamar al servicio;
 *  - en multipart (`/devuelto`) el monto y la confirmación llegan como texto y se convierten;
 *  - quién actúa sale del token, nunca del cuerpo.
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

const mockAprobar = jest.fn()
const mockQuien = jest.fn()
jest.mock('@/services/dashboard/terminalOrder/terminalOrder.service', () => ({
  aprobarSpeiConDeposito: (...a: unknown[]) => mockAprobar(...a),
  quienAprueba: (...a: unknown[]) => mockQuien(...a),
}))
const mockSalida = jest.fn()
const mockDevolver = jest.fn()
jest.mock('@/services/depositos/depositos.service', () => ({
  ...jest.requireActual('@/services/depositos/depositos.service'),
  registrarSalida: (...a: unknown[]) => mockSalida(...a),
  devolverDeposito: (...a: unknown[]) => mockDevolver(...a),
}))

import depositosRoutes from '@/routes/superadmin/depositos.routes'
import terminalOrderRoutes from '@/routes/superadmin/terminalOrder.routes'

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as any).authContext = { userId: 'staff-super', orgId: 'org', venueId: 'venue', role: 'SUPERADMIN' }
    next()
  })
  app.use('/depositos', depositosRoutes)
  app.use('/tpv-orders', terminalOrderRoutes)
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error.statusCode ?? 500).json({ code: error.code, message: error.message })
  })
  return app
}

const SPEI = { bancoEmisor: '40012', fechaOperacion: '2026-12-14', clave: ' ab 12 ', montoCents: 116000 }

beforeEach(() => {
  jest.clearAllMocks()
  mockQuien.mockResolvedValue({ id: 'staff-super', email: 'super@avoqado.test' })
  mockAprobar.mockResolvedValue({ pedido: { id: 'ord-1', orderNumber: 'AVO-1' }, yaEstaba: false })
})

describe('POST /tpv-orders/:id/aprobar-spei', () => {
  it('normaliza el SPEI y aprueba a nombre de quien trae el token', async () => {
    const res = await request(makeApp())
      .post('/tpv-orders/ord-1/aprobar-spei')
      .send({ ...SPEI, comprobanteSubidoEn: '2026-12-15T18:00:00.000Z' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ success: true, data: { orderId: 'ord-1', orderNumber: 'AVO-1', yaEstaba: false } })
    expect(mockQuien).toHaveBeenCalledWith('staff-super')
    expect(mockAprobar).toHaveBeenCalledWith(
      'ord-1',
      { id: 'staff-super', email: 'super@avoqado.test' },
      {
        comprobanteSubidoEn: new Date('2026-12-15T18:00:00.000Z'),
        deposito: expect.objectContaining({ bancoEmisor: '40012', clave: 'AB12', montoCents: 116000 }),
      },
    )
  })

  it('un banco de 5 dígitos fuera de la lista sin confirmar: 400 BANCO_POR_CONFIRMAR y no se aprueba nada', async () => {
    const res = await request(makeApp())
      .post('/tpv-orders/ord-1/aprobar-spei')
      .send({ ...SPEI, bancoEmisor: '99991', comprobanteSubidoEn: '2026-12-15T18:00:00.000Z' })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe('BANCO_POR_CONFIRMAR')
    expect(mockAprobar).not.toHaveBeenCalled()
  })

  it('sin la hora del comprobante o con un campo desconocido: 400 DEPOSITO_INVALIDO', async () => {
    for (const cuerpo of [SPEI, { ...SPEI, comprobanteSubidoEn: '2026-12-15T18:00:00.000Z', staffId: 'otro' }]) {
      const res = await request(makeApp()).post('/tpv-orders/ord-1/aprobar-spei').send(cuerpo)
      expect(res.status).toBe(400)
      expect(res.body.code).toBe('DEPOSITO_INVALIDO')
    }
    expect(mockAprobar).not.toHaveBeenCalled()
  })
})

describe('POST /depositos/:id/devuelto (multipart)', () => {
  it('convierte el monto y la confirmación que llegan como texto, pasa la evidencia y arma los avisos', async () => {
    mockSalida.mockResolvedValue({
      deposito: { id: 'dep-1' },
      salida: { id: 'sal-1', montoCents: 6000, devueltoCents: 5000 },
      yaEstaba: false,
      deMasCents: 1000,
      tomadaPor: null,
      enRevision: true,
    })
    const res = await request(makeApp())
      .post('/depositos/dep-1/devuelto')
      .field('bancoEmisor', '99992')
      .field('fechaOperacion', '2026-12-15')
      .field('clave', 'SAL1')
      .field('montoCents', '6000')
      .field('bancoNuevoConfirmado', 'true')
      .attach('evidencia', Buffer.from('%PDF-1.4 salida'), { filename: 'salida.pdf', contentType: 'application/pdf' })
    expect(res.status).toBe(201)
    expect(mockSalida).toHaveBeenCalledWith('dep-1', 'staff-super', {
      deposito: { bancoEmisor: '99992', fechaOperacion: '2026-12-15', clave: 'SAL1', montoCents: 6000, bancoNuevoConfirmado: true },
      archivo: { buffer: expect.any(Buffer), mimeType: 'application/pdf' },
    })
    expect(res.body.data.avisos).toEqual([
      'Esta transferencia fue de $60.00 y se debían $50.00: guardamos $10.00 como salida de más y abrimos su caso',
      'Guardamos la salida; el banco emisor no es la cuenta de Avoqado configurada: queda en revisión',
    ])
  })
})

describe('POST /depositos/devolucion', () => {
  it('reserva con el negocio y el motivo del cuerpo, a nombre del token', async () => {
    mockDevolver.mockResolvedValue({ id: 'dep-2', destino: 'DEVOLUCION' })
    const res = await request(makeApp())
      .post('/depositos/devolucion')
      .send({ ...SPEI, venueId: 'venue-a', motivo: 'Faltaba para el total' })
    expect(res.status).toBe(201)
    expect(mockDevolver).toHaveBeenCalledWith(
      {
        deposito: expect.objectContaining({ clave: 'AB12' }),
        venueId: 'venue-a',
        motivo: 'Faltaba para el total',
        pedidoDeLaDevolucionId: undefined,
      },
      'staff-super',
    )
  })
})
