/**
 * Audit-log export.
 *
 * The matrix answers "exportable" for the audit trail and it was not — the generic export
 * helper existed and was wired to exactly three listings (payments, orders, sales summary).
 *
 * Two of these tests are about a file leaving the building, which is a different risk from
 * a screen rendering: the dashboard redacts sensitive keys at render time, and only on ONE
 * of its two audit screens (the organization one prints the raw JSON). A download passes
 * through neither, so the redaction has to live on the server.
 */

// La descarga corre con el servicio de verdad (el arranque común lo simula sólo con `logAction`).
jest.unmock('@/services/dashboard/activity-log.service')

import { exportActivityLog } from '@/controllers/dashboard/activityLog.dashboard.controller'
import { redactSensitive, summarizeLogData } from '@/services/dashboard/activityLog.format'
import { prismaMock } from '../../../__helpers__/setup'

describe('redactSensitive', () => {
  it.each([
    ['password', { password: 'hunter2' }],
    ['token', { token: 'abc.def' }],
    ['apiKey', { apiKey: 'sk-live-1' }],
    ['authorization', { authorization: 'Bearer x' }],
    ['cardNumber', { cardNumber: '4111111111111111' }],
    ['clabe', { clabe: '012180001234567895' }],
    ['cvv', { cvv: '123' }],
  ])('🔴 redacts %s', (_label, payload) => {
    const out = redactSensitive(payload) as Record<string, unknown>
    expect(Object.values(out)[0]).toBe('••• redacted')
  })

  it('reaches nested objects and arrays, not just the top level', () => {
    // A payload is rarely flat. Redacting only the first level is the same as not redacting.
    const out = redactSensitive({ meta: { secret: 's' }, items: [{ token: 't' }] }) as any
    expect(out.meta.secret).toBe('••• redacted')
    expect(out.items[0].token).toBe('••• redacted')
  })

  it('leaves ordinary fields alone — the row still has to be readable', () => {
    const out = redactSensitive({ reason: 'empaque dañado', quantity: 12 }) as any
    expect(out).toEqual({ reason: 'empaque dañado', quantity: 12 })
  })

  it('is case-insensitive and matches the usual spellings', () => {
    const out = redactSensitive({ API_KEY: 'x', 'private-key': 'y', Password: 'z' }) as any
    expect(Object.values(out)).toEqual(['••• redacted', '••• redacted', '••• redacted'])
  })

  // Permisos 4e-3 (hz:1c2e2347:D7): el dueño tiene que poder leer qué gerente autorizó.
  it('quién autorizó no es un dato sensible: authorizedByStaffVenueId, authorizedByName, overrideAuthorizedBy, authorizerRole y autorizadoPor salen; authorization, authorizationCode, authToken y oauth se siguen tapando', () => {
    const quien = {
      authorizedByStaffVenueId: 'sv-1',
      authorizedByName: 'Gerente Prueba',
      overrideAuthorizedBy: 'sv-1',
      authorizerRole: 'MANAGER',
      autorizadoPor: 'sv-1',
    }
    const secretos = { authorization: 'x', authorizationCode: 'x', authorizationNumber: 'x', authToken: 'x', oauth: 'x' }

    expect(redactSensitive({ ...quien, ...secretos })).toEqual({
      ...quien,
      authorization: '••• redacted',
      authorizationCode: '••• redacted',
      authorizationNumber: '••• redacted',
      authToken: '••• redacted',
      oauth: '••• redacted',
    })
  })
})

describe('summarizeLogData', () => {
  it('el cliente sale con su nombre (hz:2d85d6fc:D16)', () => {
    const ROSA = `c${'r'.repeat(24)}`
    expect(summarizeLogData({ customerId: ROSA, puntos: 5 }, undefined, { [ROSA]: 'Rosa Lirio' })).toBe(
      'customerId: Rosa Lirio · puntos: 5',
    )
  })

  it('flattens the jsonb into something readable in a cell', () => {
    // Raw JSON in a spreadsheet cell makes the file unreadable, and an audit trail nobody
    // reads is not an audit trail.
    expect(summarizeLogData({ reason: 'muy caro', orderNumber: 'OC-001' })).toBe('reason: muy caro · orderNumber: OC-001')
  })

  it('🔴 redacts before summarizing — the summary column is a leak too', () => {
    expect(summarizeLogData({ token: 'abc' })).toBe('token: ••• redacted')
  })

  it('collapses nested structures instead of drowning the reader', () => {
    expect(summarizeLogData({ items: [1, 2, 3], meta: { a: 1 } })).toBe('items: (3) · meta: {…}')
  })

  it('truncates long payloads with an ellipsis', () => {
    const largo = summarizeLogData({ nota: 'x'.repeat(500) })
    expect(largo.length).toBeLessThanOrEqual(300)
    expect(largo.endsWith('…')).toBe(true)
  })

  it('empty payloads produce an empty cell, not "null"', () => {
    expect(summarizeLogData(null)).toBe('')
    expect(summarizeLogData(undefined)).toBe('')
  })
})

describe('exportActivityLog', () => {
  it('🔴 «Fecha y hora» va en la hora del negocio, no en la universal (hz:fe08a09c:D4)', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ name: 'Sucursal Centro', timezone: 'America/Tijuana' })
    prismaMock.activityLog.count.mockResolvedValue(1)
    prismaMock.activityLog.findMany.mockResolvedValue([
      { id: 'a1', action: 'VENUE_UPDATED', data: null, createdAt: new Date('2026-12-25T02:30:00.000Z'), staff: null, venueId: 'v1' },
    ])
    prismaMock.staffVenue.findMany.mockResolvedValue([])
    const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() }

    await exportActivityLog({ params: { venueId: 'v1' }, query: { format: 'csv', columns: 'createdAt' } } as any, res as any, jest.fn())

    expect(res.send.mock.calls[0][0].toString('utf8').split('\r\n')[1]).toBe('2026-12-24 18:30:00')
  })

  // Permisos 4e-3 (hz:1c2e2347:D7): en el archivo, «Detalle» dice QUIÉN autorizó; «Datos (JSON)» conserva lo que se guardó.
  it('la descarga dice el nombre en «Detalle»', async () => {
    const GERENTE = `c${'g'.repeat(24)}`
    const SIN_NOMBRE = `c${'x'.repeat(24)}`
    const CAJERA = `c${'k'.repeat(24)}`
    const renglon = (id: string, authorizedByStaffVenueId: string) => ({
      id,
      action: 'PERMISSION_OVERRIDE_USED',
      entity: 'permission',
      entityId: 'orders:comp',
      data: { permission: 'orders:comp', authorizedByStaffVenueId },
      ipAddress: null,
      createdAt: new Date('2026-12-21T18:00:00Z'),
      staff: null,
      venueId: 'v1',
    })
    prismaMock.venue.findUnique.mockResolvedValue({ name: 'Sucursal Centro', timezone: 'America/Mexico_City' })
    const descuento = { ...renglon('a3', ''), action: 'DISCOUNT_APPLIED', data: { aplicadoPor: CAJERA, autorizadoPor: GERENTE } }
    prismaMock.activityLog.count.mockResolvedValue(3)
    prismaMock.activityLog.findMany.mockResolvedValue([renglon('a1', GERENTE), renglon('a2', SIN_NOMBRE), descuento])
    prismaMock.staffVenue.findMany.mockResolvedValue([
      { id: GERENTE, staff: { firstName: 'Gerente', lastName: 'Prueba' } },
      { id: CAJERA, staff: { firstName: 'Cajera', lastName: 'Prueba' } },
    ])
    const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), send: jest.fn() }
    const next = jest.fn()

    await exportActivityLog({ params: { venueId: 'v1' }, query: { format: 'csv', columns: 'summary,dataJson' } } as any, res as any, next)

    expect(next).not.toHaveBeenCalled()
    const json = (id: string) => `"{""permission"":""orders:comp"",""authorizedByStaffVenueId"":""${id}""}"`
    expect(res.send.mock.calls[0][0].toString('utf8').split('\r\n').slice(1)).toEqual([
      `permission: orders:comp · authorizedByStaffVenueId: Gerente Prueba,${json(GERENTE)}`,
      // Sin nombre que poner (membresía borrada): se queda el id, como hoy.
      `permission: orders:comp · authorizedByStaffVenueId: ${SIN_NOMBRE},${json(SIN_NOMBRE)}`,
      // Quien puso el descuento y quien lo autorizó van en el mismo renglón: los dos con su nombre.
      `aplicadoPor: Cajera Prueba · autorizadoPor: Gerente Prueba,"{""aplicadoPor"":""${CAJERA}"",""autorizadoPor"":""${GERENTE}""}"`,
    ])
    expect(prismaMock.staffVenue.findMany.mock.calls[0][0].where).toEqual({ id: { in: [GERENTE, SIN_NOMBRE, CAJERA] }, venueId: 'v1' })
  })
})
