/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 3: el checador del POS. «Identificar» y sus cuatro acciones (entrada, salida,
 * iniciar descanso, terminar descanso) aceptan `huella: { paraStaffVenueId, huellaRevision }`: el PIN guardado de la persona que
 * la caja reconoció sólo vale como ESA persona y con su huella vigente. Sin `huella` (apps viejas, o `null`) la búsqueda, el
 * estado y el texto son exactamente los de hoy.
 */
jest.mock('@/services/shared/salidaOlvidada', () => ({
  cerrarOlvidadasAntesDeChecar: jest.fn().mockResolvedValue([]),
  cerrarSalidasOlvidadasDe: jest.fn().mockResolvedValue([]),
  anotarCierres: jest.fn(),
  anotarSalidaQueNoSeUso: jest.fn().mockResolvedValue(null),
}))

// Recoge los descansos que subieron antes que la entrada: se prueba contra Postgres (`checadorSinRed.integration.test.ts`).
jest.mock('@/services/shared/toquesDeDescanso', () => ({
  ...jest.requireActual('@/services/shared/toquesDeDescanso'),
  alEntrar: jest.fn(),
}))

import { prismaMock } from '@tests/__helpers__/setup'
import { clockIn, clockOut, endBreak, identifyByPin, startBreak } from '@/services/mobile/time-entry.mobile.service'

const VENUE = 'venue-1'
const ANA_SV = 'csvana0000000000000000000'
const REV = 'crevision000000000000000a'
const huella = { paraStaffVenueId: ANA_SV, huellaRevision: REV }
const DE_HOY = { venueId: VENUE, pin: '1234', active: true, staff: { active: true } }

/** Las cinco rutas del checador, con la misma firma de prueba: `(huella?) => Promise`. */
const OPERACIONES: Array<[string, (h?: typeof huella | null) => Promise<unknown>]> = [
  ['identify', h => identifyByPin(VENUE, '1234', h)],
  ['clock-in', h => clockIn({ venueId: VENUE, pin: '1234', huella: h })],
  ['clock-out', h => clockOut({ venueId: VENUE, pin: '1234', huella: h })],
  ['break/start', h => startBreak(VENUE, '1234', undefined, h)],
  ['break/end', h => endBreak(VENUE, '1234', h)],
]

const rechazo = async (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: any) => e,
  )

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venueSettings.findUnique.mockResolvedValue({ attendanceEnabled: true, requireClockInPhoto: false } as any)
  prismaMock.staffVenue.findFirst.mockResolvedValue({
    id: ANA_SV,
    staffId: 'staff-1',
    role: 'WAITER',
    staff: { id: 'staff-1', firstName: 'Ana', lastName: 'López', email: 'a@x.mx', photoUrl: null },
  } as any)
  prismaMock.plantillaDactilar.findUnique.mockResolvedValue({ venueId: VENUE, revision: REV, quitadaAt: null } as any)
  // Sin checada abierta: «entrar» y «identificar» siguen de largo; las demás acciones paran con su 400 de siempre, DESPUÉS del PIN.
  prismaMock.timeEntry.findFirst.mockResolvedValue(null)
  prismaMock.timeEntry.findMany.mockResolvedValue([])
  prismaMock.timeEntry.create.mockImplementation((async (args: any) => ({ id: 'te-1', ...args.data, staff: {} })) as any)
  ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValue([{ leidoEn: 1 }]) // cuándo se leyó su turno (`turnoAbierto`)
})

describe.each(OPERACIONES)('checador · %s', (_nombre, operar) => {
  it('🔴 sin `huella` (ausente o null) la consulta es la de hoy: el `where` no gana llaves y la huella ni se consulta', async () => {
    await rechazo(operar())
    await rechazo(operar(null))

    const donde = prismaMock.staffVenue.findFirst.mock.calls.map((c: any[]) => c[0].where)
    expect(donde).toEqual([DE_HOY, DE_HOY])
    expect(prismaMock.plantillaDactilar.findUnique).not.toHaveBeenCalled()
  })

  it('🔴 sin `huella`, un PIN que no existe es el 401 «PIN inválido» de siempre', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    expect(await rechazo(operar())).toMatchObject({ statusCode: 401, message: 'PIN inválido' })
  })

  it('con `huella` de la dueña: la búsqueda agrega SU id y se revisa su huella vigente antes de seguir', async () => {
    const e: any = await rechazo(operar(huella))

    expect((prismaMock.staffVenue.findFirst.mock.calls[0][0] as any).where).toEqual({ ...DE_HOY, id: ANA_SV })
    expect(prismaMock.plantillaDactilar.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { staffVenueId: ANA_SV } }))
    // Pasó la puerta del PIN: lo que haya salido después (p. ej. «no tienes entrada») no es un rechazo de huella.
    expect(e?.code).not.toBe('HUELLA_PIN_VIEJO')
  })

  it('🔴 PIN de otra persona o inexistente ⇒ 422 HUELLA_PIN_VIEJO (no el 401), y no escribe nada', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    const e: any = await rechazo(operar(huella))

    expect(e).toMatchObject({
      statusCode: 422,
      code: 'HUELLA_PIN_VIEJO',
      message: 'No pude usar tu huella: escribe tu PIN',
      pinAcerto: false,
    })
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
  })

  it.each([
    ['quitada', { venueId: VENUE, revision: REV, quitadaAt: new Date() }],
    ['con otra revisión', { venueId: VENUE, revision: 'crevision000000000000000b', quitadaAt: null }],
    ['inexistente', null],
  ])('🔴 PIN correcto con la huella %s ⇒ la MISMA respuesta, devuelve el intento y no escribe nada', async (_caso, fila) => {
    prismaMock.plantillaDactilar.findUnique.mockResolvedValue(fila as any)
    const e: any = await rechazo(operar(huella))

    expect(e).toMatchObject({
      statusCode: 422,
      code: 'HUELLA_PIN_VIEJO',
      message: 'No pude usar tu huella: escribe tu PIN',
      pinAcerto: true,
    })
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.updateMany).not.toHaveBeenCalled()
  })
})

describe('checador · con huella vigente, la operación sigue como hoy', () => {
  it('identify devuelve a la persona', async () => {
    await expect(identifyByPin(VENUE, '1234', huella)).resolves.toMatchObject({ staff: { id: 'staff-1', firstName: 'Ana' } })
  })

  it('clock-in crea la entrada de ESA persona', async () => {
    await clockIn({ venueId: VENUE, pin: '1234', huella })
    expect((prismaMock.timeEntry.create.mock.calls[0][0] as any).data).toMatchObject({ staffId: 'staff-1', venueId: VENUE })
  })

  it('🔴 clock-in: los cortes que van ANTES del PIN (asistencia apagada) siguen con su respuesta de hoy', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ attendanceEnabled: false } as any)
    const e: any = await rechazo(clockIn({ venueId: VENUE, pin: '1234', huella }))
    expect(e.code).not.toBe('HUELLA_PIN_VIEJO')
    expect(prismaMock.staffVenue.findFirst).not.toHaveBeenCalled()
    expect(prismaMock.plantillaDactilar.findUnique).not.toHaveBeenCalled()
  })
})
