/**
 * D5: `POST /venues/:venueId/plan/toque-cerrado`. La ruta real pide token y «Ver Suscripciones»; el cuerpo lo revisa el esquema real
 * (en español) y el controlador responde 204 sin cuerpo. El servicio se simula (su prueba es `toques.service.test.ts`).
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

const registrarMock = jest.fn()
jest.mock('@/services/planesLibres/toques.service', () => ({ registrarToqueCerrado: (...a: unknown[]) => registrarMock(...a) }))

import dashboardRouter from '@/routes/dashboard.routes'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { validateRequest } from '@/middlewares/validation'
import { BadRequestError } from '@/errors/AppError'
import * as controller from '@/controllers/dashboard/planesLibres.controller'
import { toqueCerradoSchema } from '@/schemas/dashboard/venue.schema'

describe('la ruta montada', () => {
  it('pide el token y billing:subscriptions:read', () => {
    const capas: any[] = (dashboardRouter as any).stack.find(
      (l: any) => l.route?.path === '/venues/:venueId/plan/toque-cerrado' && l.route.stack.some((c: any) => c.method === 'post'),
    )?.route.stack
    expect(capas).toBeDefined()
    expect(capas.some(c => c.handle === authenticateTokenMiddleware)).toBe(true)
    expect(capas.map(c => c.handle?.requiredPermission).filter(Boolean)).toEqual(['billing:subscriptions:read'])
  })
})

/** La misma cadena de la ruta (esquema + controlador), sin la autenticación: el contexto llega por un encabezado de prueba. */
function app() {
  const a = express()
  a.use(express.json())
  a.post(
    '/venues/:venueId/plan/toque-cerrado',
    (req: Request, _res: Response, next: NextFunction) => {
      ;(req as any).authContext = { userId: 'cstaff', orgId: 'corg', venueId: req.params.venueId, role: 'MANAGER' }
      next()
    },
    validateRequest(toqueCerradoSchema) as any,
    controller.toqueCerrado,
  )
  a.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error.statusCode ?? 500).json({ message: error.message, code: error.code })
  })
  return a
}
const URL = '/venues/cvenue1/plan/toque-cerrado'

beforeEach(() => {
  jest.clearAllMocks()
  registrarMock.mockResolvedValue(undefined)
})

describe('POST /venues/:venueId/plan/toque-cerrado', () => {
  it('204 sin cuerpo; la sucursal es la de la URL y la persona la del token', async () => {
    const res = await request(app()).post(URL).send({ featureCode: 'INVENTORY_TRACKING' })
    expect(res.status).toBe(204)
    expect(res.text).toBe('')
    expect(registrarMock).toHaveBeenCalledWith('cvenue1', 'cstaff', 'INVENTORY_TRACKING')
  })

  it('recorta los espacios del código', async () => {
    await request(app()).post(URL).send({ featureCode: '  CFDI  ' })
    expect(registrarMock).toHaveBeenCalledWith('cvenue1', 'cstaff', 'CFDI')
  })

  it.each([
    ['sin cuerpo', undefined],
    ['sin featureCode', {}],
    ['vacío', { featureCode: '   ' }],
    ['de 65 caracteres', { featureCode: 'A'.repeat(65) }],
    ['que no es texto', { featureCode: 42 }],
  ])('400 si el featureCode viene %s, sin tocar el servicio', async (_caso, cuerpo) => {
    const res = await request(app()).post(URL).send(cuerpo)
    expect(res.status).toBe(400)
    expect(res.body.message).toMatch(/función|Error de validación/)
    expect(registrarMock).not.toHaveBeenCalled()
  })

  it('acepta 64 caracteres justos', async () => {
    const res = await request(app())
      .post(URL)
      .send({ featureCode: 'A'.repeat(64) })
    expect(res.status).toBe(204)
  })

  it('una función que no existe: el 400 FUNCION_DESCONOCIDA del servicio llega tal cual', async () => {
    registrarMock.mockRejectedValue(new BadRequestError('Esa función no existe.', 'FUNCION_DESCONOCIDA'))
    const res = await request(app()).post(URL).send({ featureCode: 'NO_EXISTE' })
    expect(res.status).toBe(400)
    expect(res.body).toEqual({ message: 'Esa función no existe.', code: 'FUNCION_DESCONOCIDA' })
  })
})
