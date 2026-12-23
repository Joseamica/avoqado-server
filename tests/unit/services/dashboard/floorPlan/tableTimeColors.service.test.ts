/**
 * Colores de mesa por tiempo: el único escritor (servicio) de los tres valores + revisión.
 *   npx jest --selectProjects unit --testPathPattern "tableTimeColors.service" --ci
 */
import { Prisma } from '@prisma/client'
import { logAction } from '@/services/dashboard/activity-log.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { getTableTimeColors, setTableTimeColors, TABLE_TIME_COLORS_DEFAULT } from '@/services/dashboard/floorPlan/tableTimeColors.service'

const p2002 = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' })

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

beforeEach(() => {
  ;(logAction as jest.Mock).mockClear()
  prismaMock.venueSettings.findUnique.mockReset()
  prismaMock.venueSettings.create.mockReset()
  prismaMock.venueSettings.updateMany.mockReset()
})

describe('getTableTimeColors', () => {
  it('sin fila da los de fábrica y no escribe', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue(null)
    await expect(getTableTimeColors('v1')).resolves.toEqual({ enabled: true, orangeMinutes: 45, redMinutes: 90, revision: 0 })
    expect(TABLE_TIME_COLORS_DEFAULT).toEqual({ enabled: true, orangeMinutes: 45, redMinutes: 90, revision: 0 })
    expect(prismaMock.venueSettings.create).not.toHaveBeenCalled()
  })

  it('con fila devuelve sus valores y la revisión', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({
      tableTimeColorsEnabled: false,
      tableTimeOrangeMinutes: 30,
      tableTimeRedMinutes: 60,
      tableTimeColorsRevision: 4,
    } as any)
    await expect(getTableTimeColors('v1')).resolves.toEqual({ enabled: false, orangeMinutes: 30, redMinutes: 60, revision: 4 })
  })
})

describe('setTableTimeColors — validación (sin tocar Prisma)', () => {
  it.each([
    [{ enabled: true, orangeMinutes: 80, redMinutes: 60, revision: 1 }, 'El rojo debe ser mayor que el naranja'],
    [{ enabled: true, orangeMinutes: 60, redMinutes: 60, revision: 1 }, 'El rojo debe ser mayor que el naranja'],
    [{ enabled: true, orangeMinutes: 0, redMinutes: 60, revision: 1 }, 'El naranja debe ser'],
    [{ enabled: true, orangeMinutes: 721, redMinutes: 1000, revision: 1 }, 'El naranja debe ser'],
    [{ enabled: true, orangeMinutes: 30, redMinutes: 1441, revision: 1 }, 'El rojo debe ser'],
    [{ enabled: true, orangeMinutes: 30.5, redMinutes: 60, revision: 1 }, 'El naranja debe ser'],
  ])('%j se rechaza', async (input, mensaje) => {
    await expect(setTableTimeColors('v1', input)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining(mensaje) })
    expect(prismaMock.venueSettings.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.venueSettings.create).not.toHaveBeenCalled()
    expect(prismaMock.venueSettings.updateMany).not.toHaveBeenCalled()
  })

  it('acepta los extremos (1, 720 y 1440)', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ id: 's' } as any)
    prismaMock.venueSettings.updateMany.mockResolvedValue({ count: 1 })
    await expect(setTableTimeColors('v1', { enabled: true, orangeMinutes: 720, redMinutes: 1440, revision: 0 })).resolves.toBeDefined()
    await expect(setTableTimeColors('v1', { enabled: true, orangeMinutes: 1, redMinutes: 2, revision: 0 })).resolves.toBeDefined()
  })
})

describe('setTableTimeColors — escritura', () => {
  it('sin fila y revisión 0 crea con los tres valores y revisión 1', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue(null)
    prismaMock.venueSettings.create.mockResolvedValue({} as any)
    await expect(setTableTimeColors('v1', { enabled: false, orangeMinutes: 30, redMinutes: 60, revision: 0 })).resolves.toEqual({
      enabled: false,
      orangeMinutes: 30,
      redMinutes: 60,
      revision: 1,
    })
    expect(prismaMock.venueSettings.create).toHaveBeenCalledWith({
      data: {
        venueId: 'v1',
        tableTimeColorsEnabled: false,
        tableTimeOrangeMinutes: 30,
        tableTimeRedMinutes: 60,
        tableTimeColorsRevision: 1,
      },
    })
  })

  it('sin fila y revisión distinta de 0 es 409 y no crea', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue(null)
    await expect(setTableTimeColors('v1', { enabled: true, orangeMinutes: 30, redMinutes: 60, revision: 2 })).rejects.toMatchObject({
      statusCode: 409,
      message: 'Alguien más cambió los colores. Recarga la página.',
    })
    expect(prismaMock.venueSettings.create).not.toHaveBeenCalled()
  })

  it('con fila actualiza SÓLO si la revisión coincide y la sube', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ id: 's' } as any)
    prismaMock.venueSettings.updateMany.mockResolvedValue({ count: 1 })
    await expect(setTableTimeColors('v1', { enabled: true, orangeMinutes: 40, redMinutes: 80, revision: 3 })).resolves.toEqual({
      enabled: true,
      orangeMinutes: 40,
      redMinutes: 80,
      revision: 4,
    })
    expect(prismaMock.venueSettings.updateMany).toHaveBeenCalledWith({
      where: { venueId: 'v1', tableTimeColorsRevision: 3 },
      data: {
        tableTimeColorsEnabled: true,
        tableTimeOrangeMinutes: 40,
        tableTimeRedMinutes: 80,
        tableTimeColorsRevision: { increment: 1 },
      },
    })
  })

  it('fila en revisión 3 y revision 2 ⇒ 409 y no cambia nada', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue({ id: 's' } as any)
    prismaMock.venueSettings.updateMany.mockResolvedValue({ count: 0 })
    await expect(setTableTimeColors('v1', { enabled: true, orangeMinutes: 40, redMinutes: 80, revision: 2 })).rejects.toMatchObject({
      statusCode: 409,
    })
    expect(prismaMock.venueSettings.create).not.toHaveBeenCalled()
  })

  it('dos primeros guardados en paralelo con revisión 0: uno 200 y otro 409, nunca 500', async () => {
    // Los dos ven «sin fila»; el primero crea, el segundo choca con la restricción única y su reintento ve la revisión ya en 1.
    let creada = false
    prismaMock.venueSettings.findUnique.mockResolvedValue(null)
    prismaMock.venueSettings.create.mockImplementation((async () => {
      if (creada) throw p2002()
      creada = true
      return {}
    }) as any)
    prismaMock.venueSettings.updateMany.mockResolvedValue({ count: 0 })
    const entrada = { enabled: true, orangeMinutes: 40, redMinutes: 80, revision: 0 }
    const r = await Promise.allSettled([setTableTimeColors('v1', entrada), setTableTimeColors('v1', entrada)])
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1)
    const rechazado = r.find(x => x.status === 'rejected') as PromiseRejectedResult
    expect(rechazado.reason).toMatchObject({ statusCode: 409 })
  })

  it('la fila la creó otra lectura (revisión 0) justo antes: reintenta por actualizar y da 200, no 409', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue(null)
    prismaMock.venueSettings.create.mockRejectedValue(p2002())
    prismaMock.venueSettings.updateMany.mockResolvedValue({ count: 1 })
    await expect(setTableTimeColors('v1', { enabled: false, orangeMinutes: 30, redMinutes: 60, revision: 0 })).resolves.toMatchObject({
      revision: 1,
    })
    expect(prismaMock.venueSettings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: 'v1', tableTimeColorsRevision: 0 } }),
    )
    expect(prismaMock.venueSettings.updateMany).toHaveBeenCalledTimes(1)
  })

  it('un error que no es de la restricción única se propaga', async () => {
    prismaMock.venueSettings.findUnique.mockResolvedValue(null)
    prismaMock.venueSettings.create.mockRejectedValue(new Error('base caída'))
    await expect(setTableTimeColors('v1', { enabled: true, orangeMinutes: 30, redMinutes: 60, revision: 0 })).rejects.toThrow('base caída')
  })
})

describe('setTableTimeColors — ActivityLog', () => {
  it('registra TABLE_TIME_COLORS_UPDATED al crear, al actualizar y en el reintento P2002; no en 400 ni 409', async () => {
    const entrada = { enabled: false, orangeMinutes: 30, redMinutes: 60, revision: 0 }
    // crear
    prismaMock.venueSettings.findUnique.mockResolvedValue(null)
    prismaMock.venueSettings.create.mockResolvedValue({} as any)
    await setTableTimeColors('v1', entrada, 'staff1')
    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenLastCalledWith(
      expect.objectContaining({
        staffId: 'staff1',
        venueId: 'v1',
        action: 'TABLE_TIME_COLORS_UPDATED',
        entity: 'VenueSettings',
        data: { enabled: false, orangeMinutes: 30, redMinutes: 60, revision: 1 },
      }),
    )
    // reintento por P2002
    prismaMock.venueSettings.create.mockRejectedValue(p2002())
    prismaMock.venueSettings.updateMany.mockResolvedValue({ count: 1 })
    await setTableTimeColors('v1', entrada, 'staff1')
    expect(logAction).toHaveBeenCalledTimes(2)
    // actualizar
    prismaMock.venueSettings.findUnique.mockResolvedValue({ id: 's' } as any)
    await setTableTimeColors('v1', { ...entrada, revision: 3 })
    expect(logAction).toHaveBeenCalledTimes(3)
    expect(logAction).toHaveBeenLastCalledWith(expect.objectContaining({ staffId: null }))
    // 409
    prismaMock.venueSettings.updateMany.mockResolvedValue({ count: 0 })
    await expect(setTableTimeColors('v1', { ...entrada, revision: 2 }, 'staff1')).rejects.toMatchObject({ statusCode: 409 })
    // 400
    await expect(setTableTimeColors('v1', { ...entrada, orangeMinutes: 90 }, 'staff1')).rejects.toMatchObject({ statusCode: 400 })
    expect(logAction).toHaveBeenCalledTimes(3)
  })
})
