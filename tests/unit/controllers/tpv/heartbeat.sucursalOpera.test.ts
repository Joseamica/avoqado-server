/**
 * hz:77a30fe8:D2 · el latido le dice a la terminal si su sucursal opera. Es un aviso de ESTADO: si no se sabe, el campo no va y la terminal
 * se queda como estaba. El endpoint no pide sesión: sólo sale el id de la sucursal (ya se podía leer) y «opera, sí o no»; nunca el motivo.
 */
import { VenueStatus } from '@prisma/client'
import { processHeartbeat } from '@/controllers/tpv/heartbeat.tpv.controller'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { appUpdate: { findFirst: jest.fn(), findUnique: jest.fn() }, terminal: { findFirst: jest.fn(), findUnique: jest.fn() } },
}))
jest.mock('@/services/tpv/tpv-health.service', () => ({
  tpvHealthService: {
    processHeartbeat: jest.fn(),
    getPendingCommands: jest.fn().mockResolvedValue([]),
    getTerminalHealth: jest.fn().mockResolvedValue({ status: 'ACTIVE' }),
  },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({ terminalRegistry: { register: jest.fn() } }))

const terminales = prisma.terminal.findFirst as jest.Mock

/** Lo que contesta el latido de una terminal Nexgo (así no se consulta la actualización obligatoria). */
async function latir(terminal: unknown) {
  terminales.mockReset()
  if (terminal instanceof Error) terminales.mockRejectedValueOnce(terminal).mockResolvedValue(null)
  else terminales.mockResolvedValueOnce(terminal).mockResolvedValue(null)
  const res: any = { status: jest.fn(), json: jest.fn() }
  res.status.mockReturnValue(res)
  const next = jest.fn()
  const body = { terminalId: 'N860W000001', timestamp: new Date().toISOString(), status: 'ACTIVE', version: '2.30.0' }
  await processHeartbeat({ body, headers: { 'x-tpv-processor': 'NEXGO' }, socket: {} } as any, res, next)
  expect(next).not.toHaveBeenCalled()
  expect(res.status).toHaveBeenCalledWith(200)
  return res.json.mock.calls[0][0]
}
const terminalDe = (status: VenueStatus) => ({ id: 't1', venueId: 'v1', name: 'Caja', brand: 'NEXGO', venue: { status } })

it.each([VenueStatus.ACTIVE, VenueStatus.TRIAL, VenueStatus.LIVE_DEMO, VenueStatus.ONBOARDING, VenueStatus.PENDING_ACTIVATION])(
  '%s: la sucursal opera',
  async status => {
    expect((await latir(terminalDe(status))).venue).toEqual({ id: 'v1', operational: true })
  },
)

it.each([VenueStatus.SUSPENDED, VenueStatus.ADMIN_SUSPENDED, VenueStatus.CLOSED])('🔴 %s: no opera, y no se dice por qué', async status => {
  expect((await latir(terminalDe(status))).venue).toEqual({ id: 'v1', operational: false })
})

it('sin otra consulta: el estado sale de la búsqueda de la terminal que ya se hacía', async () => {
  await latir(terminalDe(VenueStatus.ACTIVE))
  expect(terminales.mock.calls[0][0].select).toMatchObject({ venueId: true, venue: { select: { status: true } } })
})

it.each([
  ['la terminal no aparece', null],
  ['la búsqueda falla', new Error('base caída')],
])('si %s, el latido contesta igual y SIN el campo (nunca se apagan los cobros por una falla)', async (_caso, terminal) => {
  const cuerpo = await latir(terminal)
  expect(cuerpo.success).toBe(true)
  expect(cuerpo.venue).toBeUndefined()
})
