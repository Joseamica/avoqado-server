/** `soloCompletadasAlCorte` llega del query al servicio como booleano, y sólo con «true» (hz:3f3a16d1:D6). */
import express from 'express'
import request from 'supertest'
import { getShiftsSummary } from '@/controllers/tpv/shift.tpv.controller'
import { validateRequest } from '@/middlewares/validation'
import { shiftsSummaryQuerySchema } from '@/schemas/tpv.schema'
import * as servicio from '@/services/tpv/shift.tpv.service'

const app = express()
app.get('/venues/:venueId/shifts-summary', validateRequest(shiftsSummaryQuerySchema), getShiftsSummary)
app.use((e: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(e.statusCode ?? 500).end()
})

const pedir = (query: string) => request(app).get(`/venues/cme1qzg6o02jxi32bkm2ta66g/shifts-summary${query}`)

describe('GET shifts-summary?soloCompletadasAlCorte', () => {
  let resumen: jest.SpyInstance
  beforeEach(() => (resumen = jest.spyOn(servicio, 'getShiftsSummary').mockResolvedValue({} as any)))
  afterEach(() => resumen.mockRestore())

  it.each([
    ['?soloCompletadasAlCorte=true', true],
    ['?soloCompletadasAlCorte=false', false],
    ['', false], // las terminales de hoy
  ])('«%s» → %s', async (query, esperado) => {
    expect((await pedir(query)).status).toBe(200)
    expect(resumen.mock.calls[0][1]).toMatchObject({ soloCompletadasAlCorte: esperado })
  })

  it('otro valor se rechaza en vez de contestar un número que no es el que se pidió', async () => {
    expect((await pedir('?soloCompletadasAlCorte=1')).status).toBe(400)
    expect(resumen).not.toHaveBeenCalled()
  })
})
