import express from 'express'
import { api, startApiServer } from '../../__helpers__/apiServer'

jest.mock('../../../src/config/env', () => ({
  ...jest.requireActual('../../../src/config/env'),
  NODE_ENV: 'production',
}))

import { BadRequestError, ConflictError } from '../../../src/errors/AppError'
import { globalErrorHandler } from '../../../src/app'
import { AFILIACION_EN_VARIOS_SLOTS } from '../../../src/services/shared/slotsDeAfiliacion'
import { MENSAJE_PRODUCTO_CON_VENTAS, PRODUCTO_CON_VENTAS_NO_SE_BORRA } from '../../../src/services/dashboard/product.dashboard.service'
import { CHOQUE_DE_ESPECIALISTA, MENSAJE_CHOQUE_DE_ESPECIALISTA } from '../../../src/services/reservation/choqueDeEspecialista'

describe('AppError recoverable details', () => {
  const app = express()
  beforeAll(() => {
    app.get('/conflict', () => {
      throw new ConflictError('La duración cambió', 'APPOINTMENT_WINDOW_CHANGED', {
        expectedBaseDurationMin: 60,
        expectedBaseEndsAt: '2026-07-21T18:00:00.000Z',
      })
    })
    app.get('/slots', () => {
      throw new Error(
        'Invalid `prisma.venuePaymentConfig.update()` invocation:\n\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "23514", message: "new row for relation \\"VenuePaymentConfig\\" violates check constraint \\"VenuePaymentConfig_slots_distintos\\"", severity: "ERROR", detail: Some("Failing row contains (a, b, m, m, null, {}, AUTO, 2026-09-16 03:04:11.422, 2026-09-16 03:04:11.567)."), column: None, hint: None }), transient: false })',
      )
    })
    app.get('/otro-check', () => {
      throw new Error(
        'PostgresError { code: "23514", message: "new row for relation \\"Shift\\" violates check constraint \\"Shift_status_endTime\\"" }',
      )
    })
    app.get('/borrar', () => {
      throw new Error(
        'Invalid `prisma.product.delete()` invocation:\n\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "P0001", message: "PRODUCTO_CON_VENTAS_NO_SE_BORRA", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })',
      )
    })
    app.get('/categoria', () => {
      throw new BadRequestError(`Ya existe una categoría llamada ${PRODUCTO_CON_VENTAS_NO_SE_BORRA}`, 'CATEGORIA_DUPLICADA')
    })
    app.get('/otro', () => {
      throw new Error(`Unique constraint failed on the fields: (\`name\`) — ${PRODUCTO_CON_VENTAS_NO_SE_BORRA}`)
    })
    // hz:fa9494ad:D11: lo que Prisma lanza cuando el EXCLUDE de la cita (misma persona del equipo, horarios cruzados) frena un
    // reagendado o una edición que la revisión de disponibilidad dejó pasar (medido el 8-dic: salía 500).
    app.get('/choque-especialista', () => {
      throw new Error(
        'Invalid `tx.reservation.update()` invocation in\n/app/src/services/dashboard/reservation.dashboard.service.ts:1976:42\n\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "23P01", message: "conflicting key value violates exclusion constraint \\"reservation_staff_no_overlap\\"", severity: "ERROR", detail: Some("Key (...) conflicts with existing key (...)."), column: None, hint: None }), transient: false })',
      )
    })
    app.get('/otro-exclude', () => {
      throw new Error(
        'PostgresError { code: "23P01", message: "conflicting key value violates exclusion constraint \\"OtraTabla_sin_traslape\\"" }',
      )
    })
    app.get('/menciona-choque', () => {
      throw new BadRequestError('La regla reservation_staff_no_overlap se explica en la guía', 'OTRA_COSA')
    })
    app.use(globalErrorHandler)
  })
  startApiServer(() => app)

  it('keeps a stable 409 code and structured recovery details', () => {
    const error = new ConflictError('La duración cambió', 'APPOINTMENT_WINDOW_CHANGED', {
      expectedBaseDurationMin: 60,
      expectedBaseEndsAt: '2026-07-21T18:00:00.000Z',
    })

    expect(error).toMatchObject({ statusCode: 409, code: 'APPOINTMENT_WINDOW_CHANGED' })
    expect(error.details).toEqual({
      expectedBaseDurationMin: 60,
      expectedBaseEndsAt: '2026-07-21T18:00:00.000Z',
    })
  })

  it('serializes only the whitelisted production envelope through the global handler', async () => {
    const response = await api().get('/conflict')

    expect(response.status).toBe(409)
    expect(response.body).toEqual({
      message: 'La duración cambió',
      code: 'APPOINTMENT_WINDOW_CHANGED',
      details: {
        expectedBaseDurationMin: 60,
        expectedBaseEndsAt: '2026-07-21T18:00:00.000Z',
      },
    })
  })

  // Codex R12-2: el CHECK `*PaymentConfig_slots_distintos` es el respaldo de concurrencia de los escritores de slots. Cuando
  // dispara (o cuando un escritor no validó antes), Prisma lo envuelve en un error crudo que el handler traduce UNA sola vez, para
  // TODOS los escritores HTTP, al mismo 400 + código que devuelven los que sí validan — nunca un 500 anónimo (CI 16-sep-2026).
  it('translates the slots-distintos CHECK violation into the same 400 + code the writers use, with the production envelope', async () => {
    const traducida = await api().get('/slots')
    expect(traducida.status).toBe(400)
    expect(traducida.body).toEqual({
      message: 'Una afiliación no puede ocupar dos slots a la vez.',
      code: AFILIACION_EN_VARIOS_SLOTS,
    })

    // Cualquier otro CHECK sigue siendo un error inesperado: 500 con el sobre de producción, sin filtrar el texto de la base.
    const otra = await api().get('/otro-check')
    expect(otra.status).toBe(500)
    expect(otra.body).toEqual({ message: 'Ocurrió un error inesperado en el servidor.' })
  })

  // Plan 5 (D5): el trigger de "Product" rechaza borrar de verdad un producto con ventas. Hoy ninguna ruta llega; si una futura
  // llega, el handler lo traduce UNA vez a 409 con su mensaje, nunca un 500 anónimo.
  it('translates the product-with-sales delete barrier into a 409 with its Spanish message', async () => {
    const r = await api().get('/borrar')

    expect(r.status).toBe(409)
    expect(r.body).toEqual({ message: MENSAJE_PRODUCTO_CON_VENTAS, code: PRODUCTO_CON_VENTAS_NO_SE_BORRA })
  })

  // Codex código C5-3: el traductor exige la forma de un error de Postgres (P0001), no sólo el texto. Una categoría que se llama
  // como el código no puede volverse un 409 que dice que un producto tiene ventas.
  it('does NOT turn an AppError or a non-Postgres error that merely mentions the trigger code into the 409', async () => {
    const categoria = await api().get('/categoria')
    expect(categoria.status).toBe(400)
    expect(categoria.body).toEqual({
      message: `Ya existe una categoría llamada ${PRODUCTO_CON_VENTAS_NO_SE_BORRA}`,
      code: 'CATEGORIA_DUPLICADA',
    })

    const otro = await api().get('/otro')
    expect(otro.status).toBe(500)
    expect(otro.body).toEqual({ message: 'Ocurrió un error inesperado en el servidor.' })
  })

  // hz:fa9494ad:D11: el EXCLUDE de la cita (misma persona del equipo, horarios cruzados) es el respaldo de la revisión de
  // disponibilidad. Cuando dispara, el handler lo traduce UNA vez, para todos los escritores HTTP (panel, POS, página, MCP por
  // HTTP), a 409 con su texto: nunca un 500 anónimo que el POS tendría que tratar como «no sabemos si se guardó».
  it('translates the staff-overlap EXCLUDE violation into a 409 with its Spanish message', async () => {
    const r = await api().get('/choque-especialista')
    expect(r.status).toBe(409)
    expect(r.body).toEqual({ message: MENSAJE_CHOQUE_DE_ESPECIALISTA, code: CHOQUE_DE_ESPECIALISTA })

    // Otro EXCLUDE sigue siendo inesperado, y un AppError que sólo menciona el nombre no cambia.
    const otro = await api().get('/otro-exclude')
    expect(otro.status).toBe(500)
    const menciona = await api().get('/menciona-choque')
    expect(menciona.status).toBe(400)
    expect(menciona.body.code).toBe('OTRA_COSA')
  })
})
