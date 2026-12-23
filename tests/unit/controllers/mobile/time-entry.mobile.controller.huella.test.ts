/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 3: el checador no gana Zod. Su controlador lee `paraStaffVenueId` y
 * `huellaRevision` del cuerpo a mano (cuid, `null` o ausente; otro tipo ⇒ 400) y no toca la foto ni lo demás. Un rechazo de
 * huella con el PIN CORRECTO marca `res.locals.pinAcerto` para que el limitador devuelva el intento.
 */
jest.mock('@/services/mobile/time-entry.mobile.service')

import type { Request, Response } from 'express'
import * as service from '@/services/mobile/time-entry.mobile.service'
import { RechazoDeHuellaError } from '@/services/mobile/dactilar/pinDeLaHuella'
import { clockIn, clockOut, endBreak, identifyByPin, startBreak } from '@/controllers/mobile/time-entry.mobile.controller'

const svc = service as jest.Mocked<typeof service>
const SERVICE_FNS = ['identifyByPin', 'clockIn', 'clockOut', 'startBreak', 'endBreak'] as const
const HANDLERS = { identifyByPin, clockIn, clockOut, startBreak, endBreak }

const ANA_SV = 'csvana0000000000000000000'
const REV = 'crevision000000000000000a'

async function call(handler: (req: Request, res: Response, next: any) => unknown, body: unknown) {
  const req = { params: { venueId: 'venue-1' }, body } as unknown as Request
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis(), locals: {} }
  const next = jest.fn()
  await handler(req, res, next)
  return { res, next }
}

/** El `huella` con que el controlador llamó al servicio, esté donde esté en sus argumentos. */
function huellaPasada(fn: (typeof SERVICE_FNS)[number]) {
  const args = (svc[fn] as jest.Mock).mock.calls[0]
  return fn === 'clockIn' || fn === 'clockOut' ? args[0].huella : args[fn === 'startBreak' ? 3 : 2]
}

beforeEach(() => {
  jest.clearAllMocks()
  for (const fn of SERVICE_FNS) (svc[fn] as jest.Mock).mockResolvedValue({})
})

describe.each(Object.entries(HANDLERS))('%s', (nombre, handler) => {
  const fn = nombre as (typeof SERVICE_FNS)[number]

  it.each([
    ['ausente', { pin: '1234' }],
    ['null', { pin: '1234', paraStaffVenueId: null }],
    ['null con revisión suelta', { pin: '1234', paraStaffVenueId: null, huellaRevision: REV }],
  ])('🔴 sin `paraStaffVenueId` (%s): el servicio recibe lo de hoy (sin huella)', async (_caso, body) => {
    const { res } = await call(handler as any, body)
    expect(res.status).not.toHaveBeenCalledWith(400)
    expect(huellaPasada(fn) ?? null).toBeNull()
  })

  it('con `paraStaffVenueId` y `huellaRevision` el servicio recibe la huella', async () => {
    await call(handler as any, { pin: '1234', paraStaffVenueId: ANA_SV, huellaRevision: REV })
    expect(huellaPasada(fn)).toEqual({ paraStaffVenueId: ANA_SV, huellaRevision: REV })
  })

  it.each([
    ['un número', { paraStaffVenueId: 123, huellaRevision: REV }],
    ['un objeto (filtro de Prisma)', { paraStaffVenueId: { not: null }, huellaRevision: REV }],
    ['un arreglo', { paraStaffVenueId: [ANA_SV], huellaRevision: REV }],
    ['texto que no es cuid', { paraStaffVenueId: 'hola', huellaRevision: REV }],
    ['sin la revisión', { paraStaffVenueId: ANA_SV }],
    ['una revisión que no es cuid', { paraStaffVenueId: ANA_SV, huellaRevision: 7 }],
  ])('🔴 %s ⇒ 400 y nunca llega al servicio', async (_caso, extra) => {
    const { next } = await call(handler as any, { pin: '1234', ...extra })
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }))
    for (const f of SERVICE_FNS) expect(svc[f]).not.toHaveBeenCalled()
  })

  it('el PIN inválido se contesta ANTES de mirar la huella (el 400 de hoy)', async () => {
    const { res } = await call(handler as any, { pin: { not: null }, paraStaffVenueId: ANA_SV, huellaRevision: REV })
    expect(res.status).toHaveBeenCalledWith(400)
    for (const f of SERVICE_FNS) expect(svc[f]).not.toHaveBeenCalled()
  })

  it('🔴 un rechazo con el PIN CORRECTO marca `pinAcerto` (el limitador devuelve el intento); con un PIN ajeno, no', async () => {
    ;(svc[fn] as jest.Mock).mockRejectedValueOnce(new RechazoDeHuellaError(true))
    const acerto = await call(handler as any, { pin: '1234', paraStaffVenueId: ANA_SV, huellaRevision: REV })
    expect(acerto.res.locals.pinAcerto).toBe(true)
    expect(acerto.next).toHaveBeenCalledWith(expect.objectContaining({ code: 'HUELLA_PIN_VIEJO', statusCode: 422 }))
    ;(svc[fn] as jest.Mock).mockRejectedValueOnce(new RechazoDeHuellaError(false))
    const ajeno = await call(handler as any, { pin: '9999', paraStaffVenueId: ANA_SV, huellaRevision: REV })
    expect(ajeno.res.locals.pinAcerto).toBeUndefined()
    expect(ajeno.next).toHaveBeenCalledWith(expect.objectContaining({ code: 'HUELLA_PIN_VIEJO' }))
  })
})

describe('🔴 Codex windows-arreglos r1 #2: «Salida» puede traer el `timeEntryId` del turno que muestra la caja', () => {
  const TURNO = 'cturno0000000000000000000'
  it('un cuid llega al servicio; ausente o null, el servicio no lo recibe (apps viejas)', async () => {
    await call(clockOut as any, { pin: '1234', timeEntryId: TURNO })
    expect(svc.clockOut).toHaveBeenCalledWith(expect.objectContaining({ timeEntryId: TURNO }))
    for (const body of [{ pin: '1234' }, { pin: '1234', timeEntryId: null }]) {
      svc.clockOut.mockClear()
      await call(clockOut as any, body)
      expect(svc.clockOut.mock.calls[0][0].timeEntryId).toBeUndefined()
    }
  })

  it('🔴 Codex windows-arreglos r2 #2: el 409 TURNO_YA_CERRADO lleva `clockOutTime` arriba (y en `details`), con su código', async () => {
    const { ConflictError } = jest.requireActual('@/errors/AppError')
    svc.clockOut.mockRejectedValueOnce(
      new ConflictError('Ese turno ya se cerró.', 'TURNO_YA_CERRADO', { clockOutTime: '2026-12-09T20:00:00.000Z' }),
    )
    const { res, next } = await call(clockOut as any, { pin: '1234', timeEntryId: TURNO })
    expect(next).not.toHaveBeenCalled()
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({
      message: 'Ese turno ya se cerró.',
      code: 'TURNO_YA_CERRADO',
      clockOutTime: '2026-12-09T20:00:00.000Z',
      details: { clockOutTime: '2026-12-09T20:00:00.000Z' },
    })
  })

  it.each([
    ['un número', 7],
    ['un objeto (filtro de Prisma)', { not: null }],
    ['texto que no es cuid', 'hola'],
  ])('🔴 %s ⇒ 400 y nunca llega al servicio', async (_caso, timeEntryId) => {
    const { next } = await call(clockOut as any, { pin: '1234', timeEntryId })
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }))
    expect(svc.clockOut).not.toHaveBeenCalled()
  })
})
