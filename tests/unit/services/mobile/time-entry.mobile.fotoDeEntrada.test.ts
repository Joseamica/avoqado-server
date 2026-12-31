// Foto de entrada en el checador del POS (encargo b0c1a1, 15-nov). El identify dice si el negocio la pide, y la
// entrada guarda la selfie en la caja fuerte privada DESPUÉS de validar el PIN.
jest.mock('@/services/privateStorage.service', () => ({
  PRIVATE_PREFIX: 'private',
  savePrivateFile: jest.fn(),
  signPrivateFileUrl: jest.fn(),
  deletePrivateFile: jest.fn().mockResolvedValue(undefined),
}))

const mockLogAction = jest.fn()
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: (...a: unknown[]) => mockLogAction(...(a as [])) }))

const mockNombreDelPuesto = jest.fn().mockResolvedValue('Mesero')
jest.mock('@/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayName: (...a: unknown[]) => mockNombreDelPuesto(...(a as [])),
}))

// Recoge los descansos que subieron antes que la entrada: se prueba contra Postgres (`checadorSinRed.integration.test.ts`).
jest.mock('@/services/shared/toquesDeDescanso', () => ({
  ...jest.requireActual('@/services/shared/toquesDeDescanso'),
  alEntrar: jest.fn(),
}))

import { prismaMock } from '@tests/__helpers__/setup'
import { deletePrivateFile, savePrivateFile } from '@/services/privateStorage.service'
import { clockIn, identifyByPin } from '@/services/mobile/time-entry.mobile.service'

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)])
const RUTA = 'private/dev/attendance/venue-1/staff-1/1_entrada.jpg'

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venueSettings.findUnique.mockResolvedValue({ attendanceEnabled: true, requireClockInPhoto: false } as any)
  prismaMock.staffVenue.findFirst.mockResolvedValue({
    staffId: 'staff-1',
    role: 'WAITER',
    staff: { id: 'staff-1', firstName: 'Ana', lastName: 'López', email: 'a@x.mx', photoUrl: null },
  } as any)
  prismaMock.timeEntry.findFirst.mockResolvedValue(null)
  // «Salida olvidada» (D3): sin turnos de días anteriores abiertos.
  prismaMock.timeEntry.findMany.mockResolvedValue([])
  prismaMock.timeEntry.create.mockImplementation((async (args: any) => ({ id: 'te-1', ...args.data, staff: {} })) as any)
  ;(savePrivateFile as jest.Mock).mockResolvedValue({ path: RUTA })
  ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValue([{ leidoEn: 1 }]) // cuándo se leyó su turno (`turnoAbierto`)
})

describe('identifyByPin — dice si el negocio pide foto de entrada', () => {
  it('requireClockInPhoto: true cuando el negocio la prendió', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ requireClockInPhoto: true } as any)
    await expect(identifyByPin('venue-1', '1234')).resolves.toMatchObject({ requireClockInPhoto: true })
  })

  it('requireClockInPhoto: false si está apagada o el negocio no tiene ajustes', async () => {
    await expect(identifyByPin('venue-1', '1234')).resolves.toMatchObject({ requireClockInPhoto: false })
    prismaMock.venueSettings.findUnique.mockResolvedValue(null)
    await expect(identifyByPin('venue-1', '1234')).resolves.toMatchObject({ requireClockInPhoto: false })
  })

  it('regresión: sigue devolviendo la persona y su checada abierta', async () => {
    const r = await identifyByPin('venue-1', '1234')
    expect(r.staff).toMatchObject({ id: 'staff-1', firstName: 'Ana', role: 'WAITER' })
    expect(r.currentEntry).toBeNull()
  })
})

describe('identifyByPin — el puesto como lo llama el negocio (hz:2d212ea6:D3)', () => {
  it('manda el nombre que le puso el negocio, junto a la clave', async () => {
    mockNombreDelPuesto.mockResolvedValue('Anfitriona')
    const r = await identifyByPin('venue-1', '1234')
    expect(r.staff).toMatchObject({ role: 'WAITER', roleDisplayName: 'Anfitriona' })
    expect(mockNombreDelPuesto).toHaveBeenCalledWith('venue-1', 'WAITER')
  })

  it('si no se pudo leer el nombre, la persona checa igual y el campo no va', async () => {
    mockNombreDelPuesto.mockRejectedValue(new Error('base ocupada'))
    const r = await identifyByPin('venue-1', '1234')
    expect(r.staff).toMatchObject({ id: 'staff-1', role: 'WAITER' })
    expect(r.staff.roleDisplayName).toBeUndefined()
  })
})

describe('clockIn — la selfie del POS', () => {
  it('guarda la foto en la carpeta privada de la persona y la checada apunta a esa ruta', async () => {
    await clockIn({ venueId: 'venue-1', pin: '1234', checkInPhoto: JPEG.toString('base64') })

    expect(savePrivateFile).toHaveBeenCalledWith(expect.objectContaining({ scope: 'attendance/venue-1/staff-1', buffer: JPEG }))
    expect((prismaMock.timeEntry.create.mock.calls[0][0] as any).data.checkInPhotoUrl).toBe(RUTA)
  })

  it('con PIN equivocado no sube nada', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    await expect(clockIn({ venueId: 'venue-1', pin: '9999', checkInPhoto: JPEG.toString('base64') })).rejects.toThrow(/PIN/)
    expect(savePrivateFile).not.toHaveBeenCalled()
  })

  it('si ya tenía entrada (p. ej. un reintento), contesta lo de siempre SIN subir otra foto (Codex r4 #1)', async () => {
    prismaMock.timeEntry.findFirst.mockResolvedValue({ id: 'te-0', status: 'CLOCKED_IN' } as any)
    await expect(clockIn({ venueId: 'venue-1', pin: '1234', checkInPhoto: JPEG.toString('base64') })).rejects.toThrow(/Ya tienes entrada/)
    expect(savePrivateFile).not.toHaveBeenCalled()
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
  })

  it('si la entrada aparece entre la subida y el candado, la foto recién subida se borra', async () => {
    prismaMock.timeEntry.findFirst
      .mockResolvedValueOnce(null) // el atajo de antes de subir
      .mockResolvedValue({ id: 'te-0', status: 'CLOCKED_IN' } as any) // ya dentro del candado
    await expect(clockIn({ venueId: 'venue-1', pin: '1234', checkInPhoto: JPEG.toString('base64') })).rejects.toThrow(/Ya tienes entrada/)
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
    expect(deletePrivateFile).toHaveBeenCalledWith(RUTA)
  })

  it('si el borrado falla, la ruta queda en la bitácora (CLOCK_IN_PHOTO_ORPHANED)', async () => {
    ;(deletePrivateFile as jest.Mock).mockRejectedValueOnce(new Error('Storage caído'))
    prismaMock.timeEntry.create.mockRejectedValue(new Error('base caída'))
    await expect(clockIn({ venueId: 'venue-1', pin: '1234', checkInPhoto: JPEG.toString('base64') })).rejects.toThrow('base caída')
    await new Promise(r => setImmediate(r))
    expect(mockLogAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'CLOCK_IN_PHOTO_ORPHANED', venueId: 'venue-1', data: expect.objectContaining({ path: RUTA }) }),
    )
  })

  it('si el almacén falla, la entrada se registra sin foto', async () => {
    ;(savePrivateFile as jest.Mock).mockRejectedValue(new Error('Storage caído'))
    await clockIn({ venueId: 'venue-1', pin: '1234', checkInPhoto: JPEG.toString('base64') })
    expect((prismaMock.timeEntry.create.mock.calls[0][0] as any).data.checkInPhotoUrl ?? null).toBeNull()
  })

  it('una foto que no es JPEG se rechaza con 400 y no crea la checada', async () => {
    await expect(clockIn({ venueId: 'venue-1', pin: '1234', checkInPhoto: Buffer.from('hola').toString('base64') })).rejects.toThrow(
      /foto/i,
    )
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
  })

  it('rechaza una ruta privada mandada como checkInPhotoUrl (antes de mirar el PIN)', async () => {
    await expect(
      clockIn({ venueId: 'venue-1', pin: '1234', checkInPhotoUrl: 'private/dev/staff/venue-1/staff-2/ine.jpg' }),
    ).rejects.toThrow(/foto/i)
    expect(prismaMock.timeEntry.create).not.toHaveBeenCalled()
  })

  it('regresión: sin foto (app vieja, iOS o negocio sin el interruptor) registra la entrada como hoy', async () => {
    await clockIn({ venueId: 'venue-1', pin: '1234', note: 'llegué' })
    expect(savePrivateFile).not.toHaveBeenCalled()
    expect((prismaMock.timeEntry.create.mock.calls[0][0] as any).data).toMatchObject({ staffId: 'staff-1', notes: 'llegué' })
  })

  it('regresión: una URL https pública sigue guardándose tal cual', async () => {
    await clockIn({ venueId: 'venue-1', pin: '1234', checkInPhotoUrl: 'https://firebasestorage.googleapis.com/a.jpg' })
    expect((prismaMock.timeEntry.create.mock.calls[0][0] as any).data.checkInPhotoUrl).toBe('https://firebasestorage.googleapis.com/a.jpg')
  })
})

describe('clockIn — un solo «¿ya tiene entrada? → crearla» a la vez por persona (Codex r1 #4)', () => {
  it('toma el candado de la persona ANTES de revisar y crear, dentro de la misma transacción', async () => {
    const orden: string[] = []
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(async () => (orden.push('candado'), [{}]))
    prismaMock.timeEntry.findFirst.mockImplementation((async () => (orden.push('revisa'), null)) as any)
    prismaMock.timeEntry.create.mockImplementation((async (a: any) => (orden.push('crea'), { id: 'te-1', ...a.data })) as any)

    await clockIn({ venueId: 'venue-1', pin: '1234' })

    expect(orden).toEqual(['candado', 'candado', 'candado', 'revisa', 'crea'])
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    const calls = (prismaMock.$queryRaw as jest.Mock).mock.calls
    expect(calls[0][0].join('?')).toContain('pg_advisory_xact_lock')
    // Primero la de la checada con llave (la fila que el POS guardó sin internet, hz:45c542ef:D4). La de la persona (la que espera la corrección de una salida olvidada) y, después, la de antes con la sucursal, que
    // todavía toma la versión anterior mientras conviven en un despliegue (Codex 26-nov sobre #659, r4).
    expect(calls.map((c: unknown[]) => c[1])).toEqual([
      'checada:staff-1',
      'time-entry-clock-in:staff-1',
      'time-entry-clock-in:venue-1:staff-1',
    ])
  })
})

describe('clockIn — la foto no se queda huérfana si la entrada falla (Codex r3 #3)', () => {
  it('si falla la base después de subir la foto, la foto se borra y el error sigue', async () => {
    prismaMock.timeEntry.create.mockRejectedValue(new Error('base caída'))
    await expect(clockIn({ venueId: 'venue-1', pin: '1234', checkInPhoto: JPEG.toString('base64') })).rejects.toThrow('base caída')
    expect(deletePrivateFile).toHaveBeenCalledWith(RUTA)
  })

  it('regresión: si la entrada se registra, la foto NO se borra', async () => {
    await clockIn({ venueId: 'venue-1', pin: '1234', checkInPhoto: JPEG.toString('base64') })
    expect(deletePrivateFile).not.toHaveBeenCalled()
  })
})
