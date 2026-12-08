jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { venue: { findUnique: jest.fn() } } }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'
import { avisarDineroEnSucursalSinVentas, declararSinVentaNuevaEnTx, tarjetaConEvidenciaDelBanco } from '@/services/shared/dineroYaRecibido'

/** hz:ddfcd1d0:D5 (B, Codex r4 #1 y #7): qué cuenta como dinero del banco, y que la declaración nombra a SU sucursal. */
const TARJETA = { method: 'CREDIT_CARD', status: 'COMPLETED', authorizationNumber: '123456', merchantAccountId: 'ma-1' }

describe('tarjetaConEvidenciaDelBanco', () => {
  it('tarjeta COMPLETED con autorización (o referencia) del procesador y afiliación: sí', () => {
    expect(tarjetaConEvidenciaDelBanco(TARJETA)).toBe(true)
    expect(tarjetaConEvidenciaDelBanco({ ...TARJETA, authorizationNumber: '', referenceNumber: 'REF-9' })).toBe(true)
    expect(tarjetaConEvidenciaDelBanco({ ...TARJETA, merchantAccountId: undefined, blumonSerialNumber: '2841548417' })).toBe(true)
  })

  it('Codex r5 #1: el aviso firmado de AngelPay que dice APROBADO es la palabra del banco aunque no traiga transactionId', () => {
    const delAviso = { ...TARJETA, authorizationNumber: undefined, referenceNumber: undefined, registradoVia: 'webhook' }
    expect(tarjetaConEvidenciaDelBanco(delAviso)).toBe(true)
    // Sin afiliación, ni el aviso cuenta (siempre la trae: es la del secreto que firmó).
    expect(tarjetaConEvidenciaDelBanco({ ...delAviso, merchantAccountId: undefined })).toBe(false)
    // Lo que la terminal mande por su cuenta no es aviso: el esquema de la terminal ni deja pasar ese campo.
    expect(tarjetaConEvidenciaDelBanco({ ...delAviso, registradoVia: 'terminal' })).toBe(false)
  })

  it.each([
    ['aprobado sólo del chip (PAX 2.10.0)', { authorizationNumber: 'OFFLINE_APPROVED', referenceNumber: 'OFFLINE-1733300000000' }],
    ['sin autorización ni referencia', { authorizationNumber: undefined }],
    ['sin afiliación', { merchantAccountId: ' ' }],
    ['efectivo', { method: 'CASH' }],
    ['no completada', { status: 'PENDING' }],
  ])('%s: no', (_caso, cambio) => {
    expect(tarjetaConEvidenciaDelBanco({ ...TARJETA, ...cambio })).toBe(false)
  })
})

describe('declararSinVentaNuevaEnTx', () => {
  it('declara «<sucursal>|<orden>|<motivo>» (Codex r5 #4: sólo esa orden) y contesta si la sucursal tiene las ventas apagadas', async () => {
    const $queryRaw = jest.fn().mockResolvedValue([{ salesEnabled: false }])
    await expect(declararSinVentaNuevaEnTx({ $queryRaw } as any, 'venue-1', 'orden-1', 'devolucion')).resolves.toBe(true)
    const valores = ($queryRaw.mock.calls[0] as unknown[]).slice(1)
    expect(valores).toEqual(['venue-1|orden-1|devolucion', 'venue-1'])
  })
})

describe('avisarDineroEnSucursalSinVentas (Codex r5 #3: se decide con lo que dice la base DESPUÉS del commit)', () => {
  const leer = prisma.venue.findUnique as jest.Mock
  beforeEach(() => jest.clearAllMocks())

  it('si dentro de la transacción ya se vio apagada, avisa sin volver a leer', async () => {
    await avisarDineroEnSucursalSinVentas('venue-1', { via: 'x' }, true)
    expect(leer).not.toHaveBeenCalled()
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'CAPTURED_PAYMENT_IN_SALES_DISABLED_VENUE', venueId: 'venue-1' }),
    )
  })

  it('se vio prendida pero el apagado se confirmó antes del commit: la lectura de después avisa', async () => {
    leer.mockResolvedValue({ salesEnabled: false })
    await avisarDineroEnSucursalSinVentas('venue-1', { via: 'x' }, false)
    expect(logAction).toHaveBeenCalledTimes(1)
  })

  it('prendida antes y después: no avisa', async () => {
    leer.mockResolvedValue({ salesEnabled: true })
    await avisarDineroEnSucursalSinVentas('venue-1', { via: 'x' }, false)
    expect(logAction).not.toHaveBeenCalled()
  })

  it('si la lectura falla, no truena (el cobro ya está guardado)', async () => {
    leer.mockRejectedValue(new Error('se cayó la base'))
    await expect(avisarDineroEnSucursalSinVentas('venue-1', { via: 'x' }, false)).resolves.toBeUndefined()
  })
})
