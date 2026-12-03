/**
 * hz:4e87da3e:D2 (dirección F) · la sesión de quien sale se cierra cuando quien entra usa su llave por primera vez.
 *
 * El caso real, en una tablet de mostrador:
 *   CAJERA B teclea su PIN en «Cambiar usuario» → el SERVIDOR prepara la sesión de B (pendiente) y A sigue abierta
 *   → ⚠️ la respuesta se pierde (WiFi que se cae un segundo): la tablet sigue con A, que sigue viva → nadie sale a «Iniciar sesión»
 *   → si la respuesta SÍ llegó, la tablet usa la llave de B → en ESE momento se cierra A (y las otras B sin usar del mismo relevo).
 *
 * Servicio y caché REALES; sólo la base es de mentira (el mock global de Prisma).
 */
jest.mock('@/communication/sockets/managers/socketManager', () => ({ __esModule: true, default: { disconnectBySession: jest.fn() } }))

import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets/managers/socketManager'
import { logAction } from '@/services/dashboard/activity-log.service'
import { activarSiPendiente, estadoDeSesion, MOTIVO_RELEVO, MOTIVO_RELEVO_NO_USADO } from '@/services/auth/session.service'
import { estadoDeSesionCached, isSessionAliveCached, _limpiarCacheDeSesiones } from '@/services/auth/sessionCache'

const db = prisma as any
const A = 'ses_ana'
const B = 'ses_beto'
const APARATO = 'tablet-caja-1'

/** La fila de B como la ve la primera lectura (fuera de la transacción). */
const filaB = (over: Record<string, unknown> = {}) => ({
  deviceId: APARATO,
  pendienteDeUso: true,
  revokedAt: null,
  revokedReason: null,
  ...over,
})
/** La fila de B como la relee la transacción, ya con el candado. */
const filaBBajoCandado = (over: Record<string, unknown> = {}) => ({
  staffId: 'staff_beto',
  venueId: 'venue_1',
  deviceId: APARATO,
  parentSessionId: A,
  pendienteDeUso: true,
  revokedAt: null,
  revokedReason: null,
  ...over,
})

beforeEach(() => {
  _limpiarCacheDeSesiones()
  db.session.findUnique.mockReset()
  db.session.update.mockReset().mockResolvedValue({})
  db.session.updateMany.mockReset().mockResolvedValue({ count: 1 })
  db.session.updateManyAndReturn.mockReset()
  db.$queryRaw = jest.fn().mockResolvedValue([])
  db.$transaction = jest.fn(async (fn: any) => fn(db))
})

describe('activarSiPendiente', () => {
  it('🔴 primer uso de B: cierra A con «switch_user» bajo el candado del aparato, deja viva a B y cierra las hermanas sin usar', async () => {
    db.session.findUnique.mockResolvedValueOnce(filaB()).mockResolvedValueOnce(filaBBajoCandado())
    db.session.updateManyAndReturn
      .mockResolvedValueOnce([{ id: A, staffId: 'staff_ana' }]) // A: el CAS lo ganó esta activación
      .mockResolvedValueOnce([{ id: 'ses_beto_2' }]) // la otra B del mismo relevo, nunca usada

    await expect(activarSiPendiente(B)).resolves.toEqual({ viva: true, motivo: null })

    // El candado (el mismo de «Sacar aparato» y del relevo) va antes de cerrar a A.
    expect(db.$queryRaw).toHaveBeenCalledTimes(1)
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(db.session.updateManyAndReturn.mock.invocationCallOrder[0])
    expect(db.session.updateManyAndReturn).toHaveBeenNthCalledWith(1, {
      where: { id: A, revokedAt: null },
      data: { revokedAt: expect.any(Date), revokedReason: MOTIVO_RELEVO },
      select: { id: true, staffId: true },
    })
    // Codex código r1 #3: B se TOMA con CAS (viva y pendiente), y ANTES de cerrar a A: si «cerrar todas mis sesiones» la cerró
    // primero, A no se toca.
    expect(db.session.updateMany).toHaveBeenCalledWith({
      where: { id: B, revokedAt: null, pendienteDeUso: true },
      data: { pendienteDeUso: false },
    })
    expect(db.session.updateMany.mock.invocationCallOrder[0]).toBeLessThan(db.session.updateManyAndReturn.mock.invocationCallOrder[0])
    // Hermanas: del MISMO aparato y del MISMO relevo, vivas y pendientes, menos B (N3: usa el índice [deviceId, revokedAt]).
    expect(db.session.updateManyAndReturn).toHaveBeenNthCalledWith(2, {
      where: { deviceId: APARATO, revokedAt: null, pendienteDeUso: true, parentSessionId: A, id: { not: B } },
      data: { revokedAt: expect.any(Date), revokedReason: MOTIVO_RELEVO_NO_USADO },
      select: { id: true },
    })
  })

  it('🔴 después del commit hace lo que hoy hace el relevo: lápida de A «switch_user», corta su socket y deja la bitácora (N6)', async () => {
    db.session.findUnique.mockResolvedValueOnce(filaB()).mockResolvedValueOnce(filaBBajoCandado())
    db.session.updateManyAndReturn.mockResolvedValueOnce([{ id: A, staffId: 'staff_ana' }]).mockResolvedValueOnce([])

    await activarSiPendiente(B)

    // Las consultas tardías de A oyen «fue un relevo» sin preguntar a la base (la app 2.25.24+ no sale a «Iniciar sesión»).
    db.session.findUnique.mockClear()
    await expect(estadoDeSesionCached(A)).resolves.toEqual({ viva: false, motivo: MOTIVO_RELEVO })
    expect(db.session.findUnique).not.toHaveBeenCalled()
    expect(socketManager.disconnectBySession).toHaveBeenCalledWith(A)
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'POS_USER_SWITCHED',
        entity: 'Session',
        entityId: B,
        staffId: 'staff_beto',
        venueId: 'venue_1',
        data: { sesionSaliente: A, staffSaliente: 'staff_ana', method: 'pin' },
      }),
    )
  })

  it('🔴 A ya estaba cerrada (salir, contraseña, «Sacar aparato»): B muere al usarse y nunca da acceso', async () => {
    db.session.findUnique.mockResolvedValueOnce(filaB()).mockResolvedValueOnce(filaBBajoCandado())
    db.session.updateManyAndReturn.mockResolvedValueOnce([]) // el CAS sobre A no alcanzó nada

    await expect(activarSiPendiente(B)).resolves.toEqual({ viva: false, motivo: MOTIVO_RELEVO_NO_USADO })

    // Vuelve a «pendiente» al cerrarse: nunca se usó (la caja no la toma como prueba de que BETO operó, Codex código r1 #6).
    expect(db.session.updateMany).toHaveBeenLastCalledWith({
      where: { id: B, revokedAt: null },
      data: { revokedAt: expect.any(Date), revokedReason: MOTIVO_RELEVO_NO_USADO, pendienteDeUso: true },
    })
    expect(socketManager.disconnectBySession).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('dos primeros usos de B a la vez: el segundo, ya con el candado, la ve activa y no cierra nada', async () => {
    db.session.findUnique.mockResolvedValueOnce(filaB()).mockResolvedValueOnce(filaBBajoCandado({ pendienteDeUso: false }))

    await expect(activarSiPendiente(B)).resolves.toEqual({ viva: true, motivo: null })

    expect(db.session.updateManyAndReturn).not.toHaveBeenCalled()
    expect(db.session.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('cerrada mientras esperaba el candado («Sacar aparato» justo antes): muerta, con su motivo, sin tocar a A', async () => {
    db.session.findUnique
      .mockResolvedValueOnce(filaB())
      .mockResolvedValueOnce(filaBBajoCandado({ revokedAt: new Date(), revokedReason: 'device_removed_from_dashboard' }))

    await expect(activarSiPendiente(B)).resolves.toEqual({ viva: false, motivo: 'device_removed_from_dashboard' })
    expect(db.session.updateManyAndReturn).not.toHaveBeenCalled()
  })

  it('una sesión que no está pendiente (todas las de hoy) no abre transacción ni toma candado', async () => {
    db.session.findUnique.mockResolvedValueOnce(filaB({ pendienteDeUso: false }))

    await expect(activarSiPendiente(B)).resolves.toEqual({ viva: true, motivo: null })
    expect(db.$transaction).not.toHaveBeenCalled()
    expect(db.$queryRaw).not.toHaveBeenCalled()
  })

  it('una sesión revocada o inexistente: muerta, sin transacción', async () => {
    db.session.findUnique.mockResolvedValueOnce(filaB({ revokedAt: new Date(), revokedReason: 'logout' }))
    await expect(activarSiPendiente(B)).resolves.toEqual({ viva: false, motivo: 'logout' })
    db.session.findUnique.mockResolvedValueOnce(null)
    await expect(activarSiPendiente('nope')).resolves.toEqual({ viva: false, motivo: null })
    expect(db.$transaction).not.toHaveBeenCalled()
  })

  it('🔴 C3 · un error de la base se propaga (nunca «viva» por defecto)', async () => {
    db.session.findUnique.mockResolvedValueOnce(filaB()).mockResolvedValueOnce(filaBBajoCandado())
    db.session.updateManyAndReturn.mockRejectedValueOnce(new Error('base caída'))

    await expect(activarSiPendiente(B)).rejects.toThrow('base caída')
  })
})

describe('activarSiPendiente · Codex código r1', () => {
  it('🔴 #3 · B cerrada por «cerrar todas mis sesiones» justo antes de tomarla: A NO se cierra y B queda muerta con su motivo', async () => {
    db.session.findUnique
      .mockResolvedValueOnce(filaB())
      .mockResolvedValueOnce(filaBBajoCandado()) // la lectura bajo el candado aún la vio viva
      .mockResolvedValueOnce({ revokedAt: new Date(), revokedReason: 'logout_all_devices' }) // la relectura tras perder el CAS
    db.session.updateMany.mockResolvedValueOnce({ count: 0 }) // el CAS de B no alcanzó nada: otro la cerró

    await expect(activarSiPendiente(B)).resolves.toEqual({ viva: false, motivo: 'logout_all_devices' })

    expect(db.session.updateManyAndReturn).not.toHaveBeenCalled() // ni A ni hermanas
    expect(socketManager.disconnectBySession).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('🔴 #2 · una segunda petición de B que llega a media activación espera a que A quede cerrada también en la caché', async () => {
    // BETO manda dos peticiones a la vez. La primera activa (commit) y todavía no publica la lápida de A. La segunda ya lee a B
    // como no pendiente en la base: no puede pasar antes de que A deje de servir.
    let soltarCommit!: () => void
    const commit = new Promise<void>(r => (soltarCommit = r))
    db.$transaction = jest.fn(async (fn: any) => {
      const r = await fn(db)
      await commit // la base ya cambió; quien activó todavía no regresa
      return r
    })
    db.session.findUnique
      .mockResolvedValueOnce(filaB())
      .mockResolvedValueOnce(filaBBajoCandado())
      .mockResolvedValueOnce({ revokedAt: null, revokedReason: null, pendienteDeUso: false }) // la segunda ya ve el cambio
    db.session.updateManyAndReturn.mockResolvedValueOnce([{ id: A, staffId: 'staff_ana' }]).mockResolvedValueOnce([])

    const primera = activarSiPendiente(B)
    await new Promise(r => setImmediate(r))
    let segundaLista = false
    const segunda = estadoDeSesion(B).then(v => ((segundaLista = true), v))
    await new Promise(r => setImmediate(r))
    expect(segundaLista).toBe(false)

    soltarCommit()
    await expect(segunda).resolves.toEqual({ viva: true, motivo: null })
    await primera
    // Para cuando la segunda pasó, A ya no sirve (lápida publicada).
    db.session.findUnique.mockClear()
    await expect(estadoDeSesionCached(A)).resolves.toEqual({ viva: false, motivo: MOTIVO_RELEVO })
    expect(db.$transaction).toHaveBeenCalledTimes(1)
  })

  it('el socket pregunta con la misma función: su primera conexión con la llave de B también la activa', async () => {
    db.session.findUnique
      .mockResolvedValueOnce({ revokedAt: null, revokedReason: null, pendienteDeUso: true })
      .mockResolvedValueOnce(filaB())
      .mockResolvedValueOnce(filaBBajoCandado())
    db.session.updateManyAndReturn.mockResolvedValueOnce([{ id: A, staffId: 'staff_ana' }]).mockResolvedValueOnce([])

    await expect(isSessionAliveCached(B)).resolves.toBe(true)
    expect(db.$transaction).toHaveBeenCalledTimes(1)
  })
})

describe('estadoDeSesion con sesiones pendientes', () => {
  it('🔴 una B pendiente se activa en la primera petición que la usa (HTTP, socket, panel o sesión de campo)', async () => {
    db.session.findUnique
      .mockResolvedValueOnce({ revokedAt: null, revokedReason: null, pendienteDeUso: true }) // estadoDeSesion
      .mockResolvedValueOnce(filaB()) // activarSiPendiente, fuera de la transacción
      .mockResolvedValueOnce(filaBBajoCandado())
    db.session.updateManyAndReturn.mockResolvedValueOnce([{ id: A, staffId: 'staff_ana' }]).mockResolvedValueOnce([])

    await expect(estadoDeSesion(B)).resolves.toEqual({ viva: true, motivo: null })
    expect(db.session.updateMany).toHaveBeenCalledWith({
      where: { id: B, revokedAt: null, pendienteDeUso: true },
      data: { pendienteDeUso: false },
    })
  })

  it('una sesión viva y no pendiente: una sola consulta, como hoy', async () => {
    db.session.findUnique.mockResolvedValueOnce({ revokedAt: null, revokedReason: null, pendienteDeUso: false })

    await expect(estadoDeSesion(A)).resolves.toEqual({ viva: true, motivo: null })
    expect(db.session.findUnique).toHaveBeenCalledTimes(1)
    expect(db.$transaction).not.toHaveBeenCalled()
  })

  it('la caché sólo guarda «viva» de B DESPUÉS de activarla: la segunda petición ya no pregunta', async () => {
    db.session.findUnique
      .mockResolvedValueOnce({ revokedAt: null, revokedReason: null, pendienteDeUso: true })
      .mockResolvedValueOnce(filaB())
      .mockResolvedValueOnce(filaBBajoCandado())
    db.session.updateManyAndReturn.mockResolvedValueOnce([{ id: A, staffId: 'staff_ana' }]).mockResolvedValueOnce([])

    await expect(estadoDeSesionCached(B)).resolves.toEqual({ viva: true, motivo: null })
    db.session.findUnique.mockClear()
    await expect(estadoDeSesionCached(B)).resolves.toEqual({ viva: true, motivo: null })
    expect(db.session.findUnique).not.toHaveBeenCalled()
  })

  it('una B que perdió (A ya cerrada): la caché la guarda muerta con «relevo_no_usado»', async () => {
    db.session.findUnique
      .mockResolvedValueOnce({ revokedAt: null, revokedReason: null, pendienteDeUso: true })
      .mockResolvedValueOnce(filaB())
      .mockResolvedValueOnce(filaBBajoCandado())
    db.session.updateManyAndReturn.mockResolvedValueOnce([])

    await expect(estadoDeSesionCached(B)).resolves.toEqual({ viva: false, motivo: MOTIVO_RELEVO_NO_USADO })
  })
})
