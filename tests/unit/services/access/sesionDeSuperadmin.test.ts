/**
 * hz:4c6cc82a:D1 · la entrada de una persona SUPERADMIN vale sólo con su propia sesión guardada (`Session`), viva.
 * Va por PERSONA y no por el puesto escrito en la entrada; a los demás puestos no se les pide nada nuevo.
 */
const mockSendOpsAlert = jest.fn()
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: (...a: unknown[]) => mockSendOpsAlert(...a) }))

import prisma from '@/utils/prismaClient'
import { runWithContext } from '@/observability/executionContext'
import { _olvidarSuperadmins, avisarEntradaRechazada, esPersonaSuperadmin, superadminSinSesion } from '@/services/access/sesionDeSuperadmin'

const personas = prisma.staff.findMany as jest.Mock
const sesion = prisma.session.findFirst as jest.Mock
const peticion = {
  method: 'GET',
  originalUrl: '/api/v1/superadmin/venues?token=secreto',
  ip: '10.0.0.1',
  headers: { 'cf-connecting-ip': '203.0.113.9', 'user-agent': 'curl/8' },
} as never

beforeEach(() => {
  jest.clearAllMocks()
  jest.useRealTimers()
  _olvidarSuperadmins()
  mockSendOpsAlert.mockResolvedValue(true)
  personas.mockResolvedValue([{ id: 'sa1' }])
  sesion.mockImplementation(async ({ where }: any) => (where.id === 's-sa1' && where.staffId === 'sa1' ? { revokedAt: null } : null))
  delete process.env.TOTP_MASTER_SECRET
})

describe('superadminSinSesion', () => {
  it('con su propia sesión viva pasa, y pregunta por ESA sesión, de ESA persona', async () => {
    expect(await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN', sid: 's-sa1' }, peticion)).toBe(false)
    expect(sesion).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 's-sa1', staffId: 'sa1' } }))
    expect(mockSendOpsAlert).not.toHaveBeenCalled()
  })

  it('🔴 con su sesión ya cerrada tampoco, pero sin aviso: es la suya, llegó tarde (salió con una renovación en camino)', async () => {
    sesion.mockResolvedValue({ revokedAt: new Date() })
    expect(await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN', sid: 's-sa1' }, peticion)).toBe(true)
    expect(mockSendOpsAlert).not.toHaveBeenCalled()
  })

  it('🔴 sin sesión no pasa', async () => {
    expect(await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN' }, peticion)).toBe(true)
  })

  it('🔴 su cuenta con OTRO puesto escrito (OWNER) tampoco: manda la persona, no lo que dice la entrada', async () => {
    expect(await superadminSinSesion({ sub: 'sa1', role: 'OWNER' }, peticion)).toBe(true)
  })

  it('🔴 con la sesión de otra persona tampoco', async () => {
    expect(await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN', sid: 's-de-otra' }, peticion)).toBe(true)
  })

  it('«Ver como»: la sesión es la de quien actúa (`act.sub`)', async () => {
    const act = { sub: 'sa1' }
    expect(await superadminSinSesion({ sub: 'cajera', role: 'CASHIER', sid: 's-sa1', act }, peticion)).toBe(false)
    expect(await superadminSinSesion({ sub: 'cajera', role: 'CASHIER', act }, peticion)).toBe(true)
  })

  it('🔴 «Ver como» con la cuenta de un SUPERADMIN como persona vista también la pide', async () => {
    expect(await superadminSinSesion({ sub: 'sa1', role: 'CASHIER', act: { sub: 'cajera' } }, peticion)).toBe(true)
  })

  it('la entrada dice SUPERADMIN y la persona todavía no está en la lista guardada: también la pide', async () => {
    expect(await superadminSinSesion({ sub: 'recien-ascendida', role: 'SUPERADMIN' }, peticion)).toBe(true)
  })

  it('los demás puestos pasan sin sesión, y no se consulta nada por cada petición', async () => {
    for (let i = 0; i < 5; i++) expect(await superadminSinSesion({ sub: `mesero${i}`, role: 'WAITER' }, peticion)).toBe(false)
    expect(sesion).not.toHaveBeenCalled()
    expect(personas).toHaveBeenCalledTimes(1)
  })

  it('el código de emergencia (MASTER_ADMIN) vale sólo si su secreto está configurado', async () => {
    expect(await superadminSinSesion({ sub: 'MASTER_ADMIN', role: 'SUPERADMIN' }, peticion)).toBe(true)
    process.env.TOTP_MASTER_SECRET = 'configurado'
    expect(await superadminSinSesion({ sub: 'MASTER_ADMIN', role: 'SUPERADMIN' }, peticion)).toBe(false)
  })
})

describe('quién es SUPERADMIN (lista guardada 60 s)', () => {
  it('muchas peticiones a la vez hacen UNA lectura', async () => {
    await Promise.all(Array.from({ length: 20 }, () => esPersonaSuperadmin('x')))
    expect(personas).toHaveBeenCalledTimes(1)
  })

  it('a los 60 s la vuelve a leer', async () => {
    jest.useFakeTimers({ now: 1_000_000 })
    await esPersonaSuperadmin('sa2')
    personas.mockResolvedValue([{ id: 'sa1' }, { id: 'sa2' }])
    jest.setSystemTime(1_000_000 + 59_000)
    expect(await esPersonaSuperadmin('sa2')).toBe(false)
    jest.setSystemTime(1_000_000 + 60_001)
    expect(await esPersonaSuperadmin('sa2')).toBe(true)
  })

  it('si la base falla usa la última lista: ni abre ni cierra de más', async () => {
    jest.useFakeTimers({ now: 1_000_000 })
    await esPersonaSuperadmin('sa1')
    personas.mockRejectedValue(new Error('db down'))
    jest.setSystemTime(1_000_000 + 61_000)
    expect(await esPersonaSuperadmin('sa1')).toBe(true)
    expect(await esPersonaSuperadmin('mesero')).toBe(false)
  })

  it('si la recarga falla, no la repite en cada petición: espera 5 s', async () => {
    jest.useFakeTimers({ now: 1_000_000 })
    await esPersonaSuperadmin('sa1')
    personas.mockRejectedValue(new Error('db down'))
    jest.setSystemTime(1_000_000 + 61_000)
    for (let i = 0; i < 5; i++) await esPersonaSuperadmin('sa1')
    expect(personas).toHaveBeenCalledTimes(2)
    personas.mockResolvedValue([])
    jest.setSystemTime(1_000_000 + 66_001)
    expect(await esPersonaSuperadmin('sa1')).toBe(false)
  })

  it('🔴 si nunca la ha podido leer, lanza: quien llama contesta «intenta de nuevo», no adivina', async () => {
    personas.mockRejectedValue(new Error('db down'))
    await expect(superadminSinSesion({ sub: 'sa1', role: 'OWNER' }, peticion)).rejects.toThrow('db down')
    personas.mockResolvedValue([{ id: 'sa1' }])
    expect(await esPersonaSuperadmin('sa1')).toBe(true) // y se recupera sola en la siguiente
  })
})

describe('el aviso', () => {
  it('sale una vez por persona y hora, con la dirección real y sin la query', async () => {
    jest.useFakeTimers({ now: 1_000_000 })
    for (let i = 0; i < 50; i++) await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN' }, peticion)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(1)
    const texto = JSON.stringify(mockSendOpsAlert.mock.calls[0][0])
    expect(texto).toContain('203.0.113.9')
    expect(texto).toContain('/api/v1/superadmin/venues')
    expect(texto).not.toContain('secreto')
    jest.setSystemTime(1_000_000 + 3_600_001)
    await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN' }, peticion)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(2)
  })

  it('🔴 si el correo no salió, lo vuelve a mandar solo cada 5 minutos, sin esperar a otro intento', async () => {
    jest.useFakeTimers()
    mockSendOpsAlert.mockResolvedValueOnce(false).mockResolvedValueOnce(false)
    for (let i = 0; i < 5; i++) await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN' }, peticion)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(1)
    await jest.advanceTimersByTimeAsync(5 * 60_000)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(2)
    await jest.advanceTimersByTimeAsync(5 * 60_000)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(3)
    // la misma llave: si el primero sí salió y sólo tardó en contestar, el proveedor no manda otro
    expect(mockSendOpsAlert.mock.calls[0][0].idempotencyKey).toBeTruthy()
    expect(mockSendOpsAlert.mock.calls[2]).toEqual(mockSendOpsAlert.mock.calls[0])
    await jest.advanceTimersByTimeAsync(60 * 60_000)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(3)
  })

  it('🔴 la hora cuenta desde que el correo SÍ salió: uno que tardó 55 minutos no va seguido de otro a los 60', async () => {
    jest.useFakeTimers()
    for (let i = 0; i < 11; i++) mockSendOpsAlert.mockResolvedValueOnce(false)
    await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN' }, peticion)
    await jest.advanceTimersByTimeAsync(55 * 60_000) // el 12.º intento sí sale
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(12)
    await jest.advanceTimersByTimeAsync(6 * 60_000)
    await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN' }, peticion)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(12)
    await jest.advanceTimersByTimeAsync(55 * 60_000)
    await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN' }, peticion)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(13)
  })

  it('y si no sale en toda la hora, deja de insistir', async () => {
    jest.useFakeTimers()
    mockSendOpsAlert.mockResolvedValue(false)
    await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN' }, peticion)
    await jest.advanceTimersByTimeAsync(3 * 60 * 60_000)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(12)
  })

  it('🔴 sin la petición a la mano (asistente, renovar en la terminal), la dirección y el programa salen de su contexto', () => {
    const contexto = { correlationId: 'c', source: 'http' as const, entrypoint: 'POST /mcp', ip: '203.0.113.7', userAgent: 'claude' }
    runWithContext(contexto, () => avisarEntradaRechazada('sa1', undefined, 'usar el asistente'))
    expect(JSON.stringify(mockSendOpsAlert.mock.calls[0][0])).toContain('Desde: 203.0.113.7 · Programa: claude · Pidió: usar el asistente')
  })

  it('que el correo falle o se cuelgue no detiene la petición', async () => {
    mockSendOpsAlert.mockReturnValue(new Promise(() => undefined))
    expect(await superadminSinSesion({ sub: 'sa1', role: 'SUPERADMIN' })).toBe(true)
  })
})
