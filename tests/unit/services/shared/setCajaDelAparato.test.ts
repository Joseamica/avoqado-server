/**
 * Varias cajas (hz:de3ca3e4:D1, Task 11): el ÚNICO escritor de la caja que el dueño ELIGE para un aparato (DASHBOARD, tablet, MCP).
 *  - Candado de la fila (`lockTerminalRow`) y sucursal releída bajo él: si el aparato se mudó → TERMINAL_MOVED.
 *  - TPV nunca «Ninguna» (D-M13); una caja de otra sucursal se rechaza; una app vieja no pasa a otra caja (texto exacto), pero sí
 *    a «Ninguna» (se aplica cuando actualice).
 *  - ActivityLog con antes/después en la MISMA transacción; la caché de cajas abiertas se olvida tras el commit.
 *  - `efectivoHoyEnLaAnterior`: el efectivo de hoy que ESE aparato cobró en la caja que deja, si esa caja sigue abierta.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'

const mockOlvidar = jest.fn()
jest.mock('@/services/shared/cajasAbiertasEnMemoria', () => ({ olvidarCajasAbiertas: (...a: unknown[]) => mockOlvidar(...a) }))
let permisos: string[] = ['cash-registers:manage']
jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: jest.fn(async () => ({ role: 'MANAGER', corePermissions: permisos })),
}))

import { VERSION_MINIMA_VARIAS_CAJAS } from '@/services/shared/cajaDelAparato'
import { setCajaDelAparato } from '@/services/shared/setCajaDelAparato'
import { getUserAccess } from '@/services/access/access.service'
import { ForbiddenError } from '@/errors/AppError'

const V = 'cvenue000000000000000000001'
const T = 'cterm0000000000000000000001'
const BARRA = 'cbarra00000000000000000001'
const actor = { staffId: 'cstaff00000000000000000001', source: 'DASHBOARD' as const }

type Aparato = { type: string; cashRegisterId: string | null; sinCaja: boolean; versionCode?: number }
let aparato: Aparato
let sumaDeEfectivo: number | null

function base(a: Partial<Aparato> = {}, venueDeLaFila = V) {
  aparato = { type: 'POS_ANDROID', cashRegisterId: null, sinCaja: false, versionCode: 200, ...a }
  prismaMock.$queryRaw.mockImplementation((async (q: any) => {
    const sql = String(q?.strings?.join?.('?') ?? q?.join?.('?') ?? q)
    if (sql.includes('FOR UPDATE')) return [{ id: T, venueId: venueDeLaFila }]
    if (sql.includes('SUM(')) return [{ total: sumaDeEfectivo }]
    return []
  }) as any)
  prismaMock.terminal.findUnique.mockResolvedValue({
    id: T,
    name: 'Tablet 2',
    type: aparato.type,
    serialNumber: 'SER-1',
    deviceUid: 'uid-1',
    cashRegisterId: aparato.cashRegisterId,
    sinCaja: aparato.sinCaja,
    systemInfo: aparato.versionCode ? { versionCode: aparato.versionCode } : null,
  } as any)
  prismaMock.terminal.update.mockResolvedValue({} as any)
  prismaMock.activityLog.create.mockResolvedValue({} as any)
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
  prismaMock.cashRegister.findFirst.mockImplementation((async (args: any) =>
    args?.where?.id === BARRA && args?.where?.venueId === V ? { id: BARRA, name: 'Barra', archivedAt: null } : null) as any)
  prismaMock.cashDrawerSession.findFirst.mockResolvedValue({ id: 'csesion' } as any)
}

const original = { ...VERSION_MINIMA_VARIAS_CAJAS }
beforeEach(() => {
  jest.clearAllMocks()
  sumaDeEfectivo = null
  permisos = ['cash-registers:manage']
  Object.assign(VERSION_MINIMA_VARIAS_CAJAS, { POS_ANDROID: 100, TPV_ANDROID: 100 })
})
afterAll(() => Object.assign(VERSION_MINIMA_VARIAS_CAJAS, original))

describe('setCajaDelAparato', () => {
  it('pasa un POS nuevo de la principal a «Barra», con candado, ActivityLog antes/después y olvido de la caché', async () => {
    base()
    const r = await setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })

    expect(r.caja).toEqual({ tipo: 'EXTRA', id: BARRA })
    expect(r.cajaNombre).toBe('Barra')
    const sqls = prismaMock.$queryRaw.mock.calls.map(([q]: any) => String(q?.strings?.join?.('?') ?? q))
    expect(sqls[0]).toContain('FOR UPDATE') // lo primero es el candado de la fila
    expect(prismaMock.terminal.update).toHaveBeenCalledWith({
      where: { id: T, venueId: V },
      data: { cashRegisterId: BARRA, sinCaja: false },
    })
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'TERMINAL_CASH_REGISTER_CHANGED',
        entity: 'Terminal',
        entityId: T,
        venueId: V,
        staffId: actor.staffId,
        data: expect.objectContaining({
          antes: { cashRegisterId: null, sinCaja: false, nombre: 'Caja principal' },
          despues: { cashRegisterId: BARRA, sinCaja: false, nombre: 'Barra' },
          source: 'DASHBOARD',
        }),
      }),
    })
    expect(mockOlvidar).toHaveBeenCalledWith(V)
  })

  it('🔴 app vieja → otra caja se rechaza con el texto exacto y no escribe nada', async () => {
    base({ versionCode: 50 })
    await expect(setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })).rejects.toMatchObject({
      code: 'APP_VIEJA_PARA_OTRA_CAJA',
      message: 'Actualiza la app de Tablet 2 para pasarla a Barra',
    })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('app de versión desconocida = vieja', async () => {
    base({ versionCode: undefined })
    await expect(setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })).rejects.toMatchObject({
      code: 'APP_VIEJA_PARA_OTRA_CAJA',
    })
  })

  it('app vieja → «Ninguna» se acepta (se aplica cuando actualice): efectiva = false', async () => {
    base({ versionCode: 50 })
    const r = await setCajaDelAparato({ venueId: V, terminalId: T, destino: 'NINGUNA', actor })
    expect(r.caja).toEqual({ tipo: 'NINGUNA' })
    expect(r.efectiva).toBe(false)
    expect(prismaMock.terminal.update).toHaveBeenCalledWith({ where: { id: T, venueId: V }, data: { cashRegisterId: null, sinCaja: true } })
  })

  it('🔴 TPV → «Ninguna» se rechaza (D-M13)', async () => {
    base({ type: 'TPV_ANDROID' })
    await expect(setCajaDelAparato({ venueId: V, terminalId: T, destino: 'NINGUNA', actor })).rejects.toMatchObject({
      code: 'CAJA_NINGUNA_NO_EN_TPV',
      statusCode: 400,
    })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  it('🔴 una caja de otra sucursal se rechaza', async () => {
    base()
    await expect(
      setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: 'cotra0000000000000000000001' }, actor }),
    ).rejects.toMatchObject({ code: 'CAJA_DE_OTRA_SUCURSAL', statusCode: 400 })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  it('🔴 el aparato se mudó de sucursal mientras tanto → TERMINAL_MOVED', async () => {
    base({}, 'cotravenue00000000000000001')
    await expect(setCajaDelAparato({ venueId: V, terminalId: T, destino: 'PRINCIPAL', actor })).rejects.toMatchObject({
      code: 'TERMINAL_MOVED',
      statusCode: 409,
    })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  it('🔴 sin cash-registers:manage (releído dentro de la transacción) → 403 y no escribe', async () => {
    base()
    permisos = ['shifts:update']
    await expect(setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })).rejects.toMatchObject({ statusCode: 403 })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  it('🔴 sin acceso a la sucursal (el `Error` de getUserAccess) → 403; un fallo de la base sube tal cual, nunca como «No tienes permiso» (M2)', async () => {
    base()
    jest.mocked(getUserAccess).mockRejectedValueOnce(new Error(`User x has no access to venue ${V}`))
    await expect(setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })).rejects.toMatchObject({ statusCode: 403 })
    // hz:e2ddd08c:D2: getUserAccess ya lanza ForbiddenError; el mensaje sigue siendo el de la caja, no el técnico.
    jest.mocked(getUserAccess).mockRejectedValueOnce(new ForbiddenError(`User x has no access to venue ${V}`))
    await expect(setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })).rejects.toMatchObject({
      statusCode: 403,
      code: 'CASH_REGISTERS_MANAGE_REQUIRED',
    })

    const caida = new Prisma.PrismaClientKnownRequestError("Can't reach database server", { code: 'P1001', clientVersion: 'x' })
    jest.mocked(getUserAccess).mockRejectedValueOnce(caida)
    await expect(setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })).rejects.toBe(caida)
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  it.each(['PRINTER_RECEIPT', 'PRINTER_KITCHEN', 'KDS'])('🔴 %s no cobra: APARATO_SIN_CAJA a cualquier destino (M4)', async tipo => {
    for (const destino of ['PRINCIPAL', 'NINGUNA', { id: BARRA }] as const) {
      base({ type: tipo })
      await expect(setCajaDelAparato({ venueId: V, terminalId: T, destino, actor })).rejects.toMatchObject({
        code: 'APARATO_SIN_CAJA',
        message: 'Este aparato no cobra: no tiene caja.',
      })
    }
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  it('una caja archivada se rechaza', async () => {
    base()
    prismaMock.cashRegister.findFirst.mockResolvedValue({ id: BARRA, name: 'Barra', archivedAt: new Date() } as any)
    await expect(setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })).rejects.toMatchObject({
      code: 'CAJA_ARCHIVADA',
    })
  })

  it('la misma caja que ya tiene: no escribe ni deja bitácora', async () => {
    base({ cashRegisterId: BARRA })
    const r = await setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })
    expect(r.cambio).toBe(false)
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
    expect(r.efectivoHoyEnLaAnterior).toBeNull()
  })

  it('efectivoHoyEnLaAnterior: lo que ESE aparato cobró hoy en efectivo en la caja que deja, si sigue abierta', async () => {
    base()
    sumaDeEfectivo = 450
    const r = await setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })
    expect(r.efectivoHoyEnLaAnterior).toEqual({ cents: 45000, cajaNombre: 'Caja principal' })
    const llamada: any = prismaMock.$queryRaw.mock.calls.find(([q]: any) => String(q?.join?.('?')).includes('SUM('))
    expect(Prisma.sql(llamada[0], ...llamada.slice(1)).values).toEqual(expect.arrayContaining([V, T, 'uid-1'])) // por aparato: su terminal o su deviceUid
  })

  it('efectivoHoyEnLaAnterior es null sin efectivo hoy, con la anterior cerrada o si venía de «Ninguna»', async () => {
    base()
    sumaDeEfectivo = 0
    expect((await setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })).efectivoHoyEnLaAnterior).toBeNull()

    base()
    sumaDeEfectivo = 450
    prismaMock.cashDrawerSession.findFirst.mockResolvedValue(null)
    expect((await setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })).efectivoHoyEnLaAnterior).toBeNull()

    base({ sinCaja: true })
    sumaDeEfectivo = 450
    expect((await setCajaDelAparato({ venueId: V, terminalId: T, destino: 'PRINCIPAL', actor })).efectivoHoyEnLaAnterior).toBeNull()
  })

  it('si medir el efectivo falla, el cambio ya quedó y el aviso viaja vacío (null)', async () => {
    base()
    prismaMock.venue.findUnique.mockRejectedValue(new Error('base caída'))
    const r = await setCajaDelAparato({ venueId: V, terminalId: T, destino: { id: BARRA }, actor })
    expect(r.cambio).toBe(true)
    expect(r.efectivoHoyEnLaAnterior).toBeNull()
  })
})
