/**
 * Permisos 4d-2 (hz:a3cf9914:D28): el PIN del gerente de un pedido en línea se gasta DENTRO de la transacción que cambia el pedido.
 * Sólo sirve en su llave (folio + acción), a quien lo pidió, vigente, con el interruptor prendido y con un gerente activo que tiene HOY
 * todos los permisos de la ruta (una sola lectura de su puesto, con la conexión de la transacción). Si algo falla, lanza el 403
 * `AUTORIZACION_NO_SIRVE` y la transacción se revierte entera (el PIN no queda gastado).
 */
import { StaffRole } from '@prisma/client'
import {
  AutorizacionNoSirveError,
  autorizacionValeParaLeer,
  exigirPinDeOperacionEnTx,
  pinGastadoEnSuLlave,
  type AutorizacionAtada,
} from '@/services/mobile/permission-override.mobile.service'

const VENUE = 'venue-1'
const LLAVE = 'pedido-en-linea:listo:cmn3a6xr8000kn227eg8zeh50'
const AHORA = new Date('2026-12-16T10:00:00Z')
const a: AutorizacionAtada = { token: 'tok-1', llave: LLAVE, permisos: ['orders:update'], pidio: 'sv-cajera', requerido: true }

const fila = (o: Record<string, unknown> = {}) => ({
  operationKey: LLAVE,
  permission: 'orders:update',
  requestedById: 'sv-cajera',
  authorizedById: 'sv-gerente',
  expiresAt: new Date('2026-12-20T00:00:00Z'),
  consumedAt: null,
  consumedRoute: null,
  ...o,
})

function base(o: { fila?: any; switchOn?: boolean; gerente?: any; rolPermite?: string[]; reclamo?: number; cajeraViva?: boolean } = {}) {
  const db: any = {
    permissionOverride: {
      findFirst: jest.fn().mockResolvedValue(o.fila === undefined ? fila() : o.fila),
      updateMany: jest.fn().mockResolvedValue({ count: o.reclamo ?? 1 }),
    },
    venueSettings: { findUnique: jest.fn().mockResolvedValue({ managerPinOverrideEnabled: o.switchOn ?? true }) },
    staffVenue: {
      // Membresías vivas de las pedidas: el gerente (salvo `gerente: null`) y la cajera que pidió (salvo `cajeraViva: false`).
      findMany: jest
        .fn()
        .mockImplementation(async ({ where }: any) =>
          (where.id.in as string[])
            .filter(id => (id === 'sv-gerente' ? o.gerente !== null : id === 'sv-cajera' ? o.cajeraViva !== false : false))
            .map(id => ({ id })),
        ),
      findFirst: jest.fn().mockResolvedValue(
        o.gerente === null
          ? null
          : (o.gerente ?? {
              role: StaffRole.MANAGER,
              permissionSetId: 'ps-1',
              permissionSet: { permissions: o.rolPermite ?? ['orders:update', 'payments:create'] },
            }),
      ),
    },
    venueRolePermission: { findUnique: jest.fn().mockResolvedValue(null) },
    $executeRaw: jest.fn().mockResolvedValue(1),
  }
  return db
}

describe('exigirPinDeOperacionEnTx', () => {
  it('vigente, de su llave, de quien lo pidió y con un gerente que puede: lo gasta en su llave y dice quién autorizó', async () => {
    const db = base()
    await expect(exigirPinDeOperacionEnTx(db, VENUE, a, AHORA)).resolves.toBe('sv-gerente')
    expect(db.permissionOverride.updateMany).toHaveBeenCalledWith({
      where: { token: 'tok-1', venueId: VENUE, operationKey: LLAVE, consumedAt: null },
      data: { consumedAt: AHORA, consumedRoute: LLAVE },
    })
  })

  it.each([
    ['de otra llave', { fila: fila({ operationKey: 'pedido-en-linea:entregado:cmn3a6xr8000kn227eg8zeh50' }) }],
    ['pedido por otra persona', { fila: fila({ requestedById: 'sv-otra' }) }],
    ['de otro permiso', { fila: fila({ permission: 'discounts:apply' }) }],
    ['vencido', { fila: fila({ expiresAt: new Date('2026-12-16T09:00:00Z') }) }],
    ['que no existe', { fila: null }],
    ['con el PIN de gerente apagado en el negocio', { switchOn: false }],
    ['ya gastado (otra petición lo ganó)', { reclamo: 0 }],
    ['pedido por una cajera que ya no está activa (quitada o dada de baja después, Codex plan r3 nuevo #1)', { cajeraViva: false }],
  ])('%s: lanza 403 AUTORIZACION_NO_SIRVE', async (_n, o) => {
    const db = base(o as any)
    const e = await exigirPinDeOperacionEnTx(db, VENUE, a, AHORA).catch(x => x)
    expect(e).toBeInstanceOf(AutorizacionNoSirveError)
    expect(e.statusCode).toBe(403)
    expect(e.code).toBe('AUTORIZACION_NO_SIRVE')
    expect(e.message).toBe('La autorización ya no sirve para este pedido. Pide el PIN otra vez.')
  })

  it('una llave de cuenta que no sirve dice «esta cuenta»', async () => {
    const llave = `cuenta:cancelar:c${'a'.repeat(24)}`
    const e = await exigirPinDeOperacionEnTx(base({ fila: null }), VENUE, { ...a, llave }, AHORA).catch(x => x)
    expect(e).toBeInstanceOf(AutorizacionNoSirveError)
    expect(e.message).toBe('La autorización ya no sirve para esta cuenta. Pide el PIN otra vez.')
  })

  it('si el gerente ya no está activo o le falta uno de los permisos de la ruta: lanza con su texto', async () => {
    for (const o of [{ gerente: null }, { rolPermite: ['payments:create'] }]) {
      const e = await exigirPinDeOperacionEnTx(
        base(o as any),
        VENUE,
        { ...a, permisos: ['payments:create', 'orders:update'] },
        AHORA,
      ).catch(x => x)
      expect(e).toBeInstanceOf(AutorizacionNoSirveError)
      expect(e.message).toBe('El gerente que autorizó ya no puede autorizar esto. Pide el PIN a otro.')
    }
  })

  it('el puesto del gerente se lee UNA vez y con la conexión de la transacción (Codex plan r1 #3)', async () => {
    const db = base()
    await exigirPinDeOperacionEnTx(db, VENUE, { ...a, permisos: ['payments:create', 'orders:update'] }, AHORA)
    expect(db.staffVenue.findFirst).toHaveBeenCalledTimes(1)
  })
})

describe('autorizacionValeParaLeer (antes de contestar un camino que no escribe, Codex plan r2 #5)', () => {
  it('viva: sirve y no está aplicada; no gasta nada', async () => {
    const db = base()
    await expect(autorizacionValeParaLeer(db, VENUE, a, AHORA)).resolves.toEqual({ vale: true, aplicada: false })
    expect(db.permissionOverride.updateMany).not.toHaveBeenCalled()
  })

  it('ya gastada en SU llave por quien la pidió: sirve como aplicada, aunque luego se apague el interruptor o venza', async () => {
    const db = base({ fila: fila({ consumedAt: AHORA, consumedRoute: LLAVE, expiresAt: new Date('2026-12-01') }), switchOn: false })
    // Permisos 4e-3 (hz:1c2e2347:D7): y dice quién autorizó, para la bitácora de lo que se enseña con ella.
    await expect(autorizacionValeParaLeer(db, VENUE, a, AHORA)).resolves.toEqual({
      vale: true,
      aplicada: true,
      autorizadoPor: 'sv-gerente',
    })
  })

  it.each([
    ['gastada en otra cosa', { fila: fila({ consumedAt: AHORA, consumedRoute: 'otra' }) }],
    ['de otra persona', { fila: fila({ requestedById: 'sv-otra' }) }],
    ['con el interruptor apagado', { switchOn: false }],
    ['con el gerente sin el permiso', { rolPermite: [] }],
  ])('%s: no sirve', async (_n, o) => {
    await expect(autorizacionValeParaLeer(base(o as any), VENUE, a, AHORA)).resolves.toMatchObject({ vale: false })
  })

  // Permisos 4e-4 (hz:1c2e2347:D7): lo que se lee es de hoy, no el resultado de algo ya aplicado.
  it('con vigente, un PIN gastado y vencido ya no sirve', async () => {
    const leer = (expiresAt: string) =>
      autorizacionValeParaLeer(
        base({ fila: fila({ consumedAt: AHORA, consumedRoute: LLAVE, expiresAt: new Date(expiresAt) }) }),
        VENUE,
        a,
        AHORA,
        { vigente: true },
      )
    await expect(leer('2026-12-16T09:00:00Z')).resolves.toEqual({ vale: false, motivo: 'NO_SIRVE' })
    await expect(leer('2026-12-16T11:00:00Z')).resolves.toEqual({ vale: true, aplicada: true, autorizadoPor: 'sv-gerente' })
  })
})

describe('pinGastadoEnSuLlave', () => {
  it('sólo el gastado en su llave, por quien lo pidió', async () => {
    const db = base()
    db.permissionOverride.findFirst.mockResolvedValueOnce({ token: 'tok-1' })
    await expect(pinGastadoEnSuLlave(db, VENUE, a)).resolves.toBe(true)
    expect(db.permissionOverride.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          token: 'tok-1',
          venueId: VENUE,
          operationKey: LLAVE,
          requestedById: 'sv-cajera',
          consumedRoute: LLAVE,
          consumedAt: { not: null },
        },
      }),
    )
    db.permissionOverride.findFirst.mockResolvedValueOnce(null)
    await expect(pinGastadoEnSuLlave(db, VENUE, a)).resolves.toBe(false)
  })
})
