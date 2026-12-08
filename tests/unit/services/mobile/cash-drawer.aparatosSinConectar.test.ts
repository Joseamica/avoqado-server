/**
 * hz:de3ca3e4:D1 (plan v12 §9, sólo SERVIDOR): al cerrar la caja, la hoja enseña las OTRAS tablets o PCs de la sucursal que se callaron
 * hace más de 60 s y menos de 12 h («Última actividad de Barra: 20:45»). Sin el aparato que pide, sin las retiradas, sin las de otra
 * sucursal y sin terminales de cobro. Si la lectura falla, `/current` sale igual, sin el campo.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import logger from '@/config/logger'
import { runWithContext } from '@/observability/executionContext'
import { aparatosSinConectar } from '@/services/mobile/cash-drawer.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const AHORA = new Date('2026-12-08T21:00:00.000Z')
const hace = (ms: number) => new Date(AHORA.getTime() - ms)
const SEG = 1000
const HORA = 60 * 60 * SEG

const terminal = (over: Record<string, unknown>) => ({
  id: 't-x',
  venueId: 'v-1',
  name: 'Barra',
  type: 'POS_ANDROID',
  status: 'ACTIVE',
  serialNumber: null,
  deviceUid: null,
  lastHeartbeat: hace(5 * 60 * SEG),
  ...over,
})

/** Base falsa que aplica el `where` de la consulta: las pruebas miden el filtro, no lo que el mock devuelva. */
function enLaBase(filas: any[]) {
  ;(prismaMock.terminal.findMany as jest.Mock).mockImplementation(async (a: any) => {
    const w = a.where
    return filas
      .filter(
        t =>
          t.venueId === w.venueId &&
          w.type.in.includes(t.type) &&
          t.status !== w.status.not &&
          t.lastHeartbeat &&
          t.lastHeartbeat < w.lastHeartbeat.lt &&
          t.lastHeartbeat > w.lastHeartbeat.gt,
      )
      .sort((x, y) => y.lastHeartbeat - x.lastHeartbeat)
      .slice(0, a.take)
  })
}

const nombres = (r: Array<{ nombre: string }> | undefined) => r?.map(a => a.nombre)

describe('aparatosSinConectar', () => {
  it('🔴 otra tablet de la sucursal callada hace 5 min sale, con su última vez', async () => {
    enLaBase([terminal({ name: 'Barra' })])
    expect(await aparatosSinConectar('v-1', AHORA)).toEqual([{ nombre: 'Barra', ultimaVez: hace(5 * 60 * SEG).toISOString() }])
  })

  it('la que habló hace menos de 60 s no sale (está viva)', async () => {
    enLaBase([terminal({ lastHeartbeat: hace(30 * SEG) })])
    expect(await aparatosSinConectar('v-1', AHORA)).toEqual([])
  })

  it('la que lleva más de 12 h callada no sale (apagada o abandonada)', async () => {
    enLaBase([terminal({ lastHeartbeat: hace(13 * HORA) })])
    expect(await aparatosSinConectar('v-1', AHORA)).toEqual([])
  })

  it('la retirada no sale', async () => {
    enLaBase([terminal({ status: 'RETIRED' })])
    expect(await aparatosSinConectar('v-1', AHORA)).toEqual([])
  })

  it('la de otra sucursal no sale', async () => {
    enLaBase([terminal({ venueId: 'v-2' })])
    expect(await aparatosSinConectar('v-1', AHORA)).toEqual([])
  })

  it('una terminal de cobro (TPV) no sale: sólo las cajas POS (ANDROID, iOS, WINDOWS)', async () => {
    enLaBase([
      terminal({ name: 'PAX', type: 'TPV_ANDROID' }),
      terminal({ name: 'iPad', type: 'POS_IOS' }),
      terminal({ name: 'PC', type: 'POS_DESKTOP' }),
    ])
    expect(nombres(await aparatosSinConectar('v-1', AHORA))?.sort()).toEqual(['PC', 'iPad'])
  })

  it('🔴 el aparato que pide no sale (por su X-Device-ID del POS)', async () => {
    enLaBase([terminal({ name: 'Yo', deviceUid: 'mi-tablet' }), terminal({ name: 'Barra', deviceUid: 'otra' })])
    const r = await runWithContext({ aparatoDelPos: 'mi-tablet' } as any, () => aparatosSinConectar('v-1', AHORA))
    expect(nombres(r)).toEqual(['Barra'])
  })

  it('el aparato que pide no sale (por su serial)', async () => {
    enLaBase([terminal({ name: 'Yo', serialNumber: 'SN-1' }), terminal({ name: 'Barra', serialNumber: 'SN-2' })])
    const r = await runWithContext({ terminalSerial: 'SN-1' } as any, () => aparatosSinConectar('v-1', AHORA))
    expect(nombres(r)).toEqual(['Barra'])
  })

  it('acotada y de la más reciente a la más vieja', async () => {
    enLaBase(Array.from({ length: 60 }, (_, i) => terminal({ id: `t-${i}`, name: `T${i}`, lastHeartbeat: hace((2 + i) * 60 * SEG) })))
    const r = (await aparatosSinConectar('v-1', AHORA))!
    expect(r).toHaveLength(50)
    expect(r[0].nombre).toBe('T0')
    expect((prismaMock.terminal.findMany as jest.Mock).mock.calls[0][0].take).toBeLessThanOrEqual(51)
  })

  it('🔴 si la lectura falla, contesta `undefined` (sin el campo) y lo deja en el log; nunca lanza', async () => {
    ;(prismaMock.terminal.findMany as jest.Mock).mockRejectedValue(new Error('se cayó la base'))
    await expect(aparatosSinConectar('v-1', AHORA)).resolves.toBeUndefined()
    expect(logger.error).toHaveBeenCalled()
  })
})
