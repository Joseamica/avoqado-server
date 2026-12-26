/**
 * hz:0e225ce4:D3 — el MISMO envío llega dos veces: se perdió la respuesta y el panel lo repite solo. Antes la segunda contestaba
 * 409 aunque ya había quedado justo eso, y el panel tenía que adivinar releyendo el reporte. Los dos candados (la revisión y la
 * jornada que se vieron) siguen igual para todo lo que no sea exactamente lo mismo.
 */
import { approveOvertime } from '@/services/dashboard/overtimeApproval.service'
import { buildAttendanceGrid } from '@/services/dashboard/attendance.dashboard.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/dashboard/attendance.dashboard.service', () => ({ buildAttendanceGrid: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const tabla = prisma.overtimeApproval as unknown as Record<'findUnique' | 'create' | 'updateMany', jest.Mock>
/** La única fila de ese día, con su restricción única y su CAS, como Postgres. */
let fila: Record<string, any> | null

const autorizar = (extra: Record<string, unknown> = {}) =>
  approveOvertime({
    venueId: 'v1',
    staffVenueId: 'sv1',
    date: '2026-08-24',
    minutesApproved: 15,
    approvedById: 'gerente-a',
    expectedSourceFingerprint: 'h1',
    ...extra,
  })
const jornada = (huella: string) =>
  (buildAttendanceGrid as jest.Mock).mockResolvedValue({
    cells: [{ staffVenueId: 'sv1', date: '2026-08-24', overtimeMinutes: 40, overtimeFingerprint: huella, staffId: 's1' }],
  })

beforeEach(() => {
  jest.clearAllMocks()
  fila = null
  jornada('h1')
  ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue({ id: 'sv1', staffId: 's1' })
  tabla.findUnique.mockImplementation(async () => fila && { ...fila })
  tabla.create.mockImplementation(async ({ data }) => {
    if (fila) throw Object.assign(new Error('unique'), { code: 'P2002' })
    return (fila = { ...data })
  })
  tabla.updateMany.mockImplementation(async ({ where, data }) => {
    if (fila?.updatedAt.getTime() !== where.updatedAt.getTime()) return { count: 0 }
    fila = { ...fila, ...data }
    return { count: 1 }
  })
})

it('🔴 la primera autorización, repetida: contesta que quedó, con la misma revisión, y no escribe ni anota otra vez', async () => {
  const a = await autorizar()
  const b = await autorizar()
  expect(b).toEqual(a)
  expect(b).toMatchObject({ minutesApproved: 15, minutesMeasured: 40, updatedAt: fila!.updatedAt.toISOString() })
  expect(tabla.updateMany).not.toHaveBeenCalled()
  expect(logAction).toHaveBeenCalledTimes(1)
})

it('🔴 las dos a la vez: la que choca al crear también contesta que quedó', async () => {
  const [a, b] = await Promise.all([autorizar(), autorizar()])
  expect(a).toEqual(b)
  expect(logAction).toHaveBeenCalledTimes(1)
})

it('🔴 una corrección repetida, también a la vez, con la revisión de antes de corregir', async () => {
  const { updatedAt } = await autorizar({ minutesApproved: 40 })
  await new Promise(r => setTimeout(r, 5))
  const corregir = () => autorizar({ expectedUpdatedAt: updatedAt })
  const rs = [...(await Promise.all([corregir(), corregir()])), await corregir()]
  expect(new Set(rs.map(r => JSON.stringify(r))).size).toBe(1)
  expect(rs[0].updatedAt).not.toBe(updatedAt)
  expect(logAction).toHaveBeenCalledTimes(2)
  // Y con la revisión que contestó se puede volver a corregir sin releer.
  await expect(autorizar({ minutesApproved: 20, expectedUpdatedAt: rs[0].updatedAt })).resolves.toMatchObject({ minutesApproved: 20 })
})

it.each([
  ['otra persona autorizó lo mismo', { approvedById: 'gerente-b' }],
  ['son otros minutos', { minutesApproved: 20 }],
  ['es otra nota', { note: 'Se quedó por el inventario' }],
])('🔴 no es la misma y no se da por hecha: %s', async (_caso, otra) => {
  await autorizar()
  const como = { ...fila }
  await expect(autorizar(otra)).rejects.toMatchObject({ statusCode: 409 })
  await expect(autorizar({ ...otra, expectedUpdatedAt: '2026-08-01T00:00:00.000Z' })).rejects.toMatchObject({ statusCode: 409 })
  expect(fila).toEqual(como)
})

it('🔴 si la checada se corrigió después de autorizar, repetir no revive aquella firma', async () => {
  await autorizar()
  jornada('h2')
  await expect(autorizar()).rejects.toMatchObject({ statusCode: 409 })
  await expect(autorizar({ expectedSourceFingerprint: 'h2' })).rejects.toMatchObject({ statusCode: 409 })
})

it('🔴 confirmar lo que ya decía, con la revisión que se ve, sí la avanza: un envío anterior que llega tarde ya no la pisa', async () => {
  const { updatedAt } = await autorizar() // 15; luego manda 40, no hay respuesta, y vuelve a confirmar 15
  await new Promise(r => setTimeout(r, 5))
  await expect(autorizar({ expectedUpdatedAt: updatedAt })).resolves.toMatchObject({ minutesApproved: 15 })
  await expect(autorizar({ minutesApproved: 40, expectedUpdatedAt: updatedAt })).rejects.toMatchObject({ statusCode: 409 })
  expect(fila).toMatchObject({ minutesApproved: 15 })
})
