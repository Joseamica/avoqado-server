// Pedir sin caja prendida (§3.9/§3.10, Task 6a): anotar la señal de la caja, ubicar su aparato y el aviso de cajas viejas.
// El SQL real (GREATEST, la versión con la marca más nueva) se prueba contra Postgres en `alLlegar.cajas.integration.test.ts`.
import { prismaMock } from '@tests/__helpers__/setup'
import { anotarSenalDeCaja, estadoDeCajas, terminalDeLaCaja } from '@/services/online-ordering/alLlegar/cajaSignal.service'

const AHORA = new Date('2026-12-04T18:00:00.000Z')
const HORA = 3_600_000
const DIA = 24 * HORA
const antes = (ms: number) => new Date(AHORA.getTime() - ms)

/** Una pareja con marca vieja. */
const vieja = (o: Partial<{ deviceKey: string; ultimaViejaAt: Date; terminalId: string | null; appVersion: string | null }> = {}) => ({
  deviceKey: 'AVQD-1234',
  ultimaViejaAt: antes(HORA),
  terminalId: null,
  appVersion: null,
  ...o,
})

/** `findMany` contesta según lo que pide: las capaces (para `hayCapaz`) o las viejas (para el aviso). */
function conSenales(p: {
  capaces?: object[]
  viejas?: object[]
  viejaDe?: { deviceKey: string; at: Date }[]
  nuevaDe?: { deviceKey: string; capaz?: Date | null; sinPermiso?: Date | null }[]
  terminales?: object[]
}) {
  prismaMock.onlineOrderingCajaSignal.findMany.mockImplementation(((args: any) =>
    Promise.resolve(args.where.ultimaViejaAt ? (p.viejas ?? []) : (p.capaces ?? []))) as any)
  prismaMock.onlineOrderingCajaSignal.groupBy.mockImplementation(((args: any) =>
    Promise.resolve(
      args._max.ultimaViejaAt
        ? (p.viejaDe ?? []).map(v => ({ deviceKey: v.deviceKey, _max: { ultimaViejaAt: v.at } }))
        : (p.nuevaDe ?? []).map(n => ({
            deviceKey: n.deviceKey,
            _max: { ultimaCapazAt: n.capaz ?? null, ultimaSinPermisoAt: n.sinPermiso ?? null },
          })),
    )) as any)
  prismaMock.terminal.findMany.mockResolvedValue((p.terminales ?? []) as any)
}

describe('anotarSenalDeCaja', () => {
  it('un solo upsert con la columna del tipo, la hora de ENTRADA y GREATEST (las marcas sólo avanzan)', async () => {
    prismaMock.$executeRaw.mockResolvedValue(1 as any)
    const at = antes(5_000)
    await anotarSenalDeCaja({
      venueId: 'v1',
      deviceKey: 'AVQD-1',
      staffId: 's1',
      tipo: 'VIEJA',
      at,
      terminalId: 't1',
      appVersion: '2.21.0',
    })
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1)
    const [partes, ...valores] = (prismaMock.$executeRaw as jest.Mock).mock.calls[0]
    const sql = (partes as any).strings ? (partes as any).strings.join('?') : String(partes)
    expect(sql).toContain('ON CONFLICT ("venueId", "deviceKey", "staffId")')
    expect(sql).toContain('GREATEST(s.')
    const texto = JSON.stringify(valores)
    expect(texto).toContain('ultimaViejaAt')
    expect(texto).toContain('2.21.0')
    expect(texto).toContain('AVQD-1')
  })

  it('cada tipo escribe su propia columna', async () => {
    prismaMock.$executeRaw.mockResolvedValue(1 as any)
    for (const [tipo, col] of [
      ['CAPAZ', 'ultimaCapazAt'],
      ['SIN_PERMISO', 'ultimaSinPermisoAt'],
    ] as const) {
      ;(prismaMock.$executeRaw as jest.Mock).mockClear()
      await anotarSenalDeCaja({ venueId: 'v1', deviceKey: 'd', staffId: 's1', tipo, at: AHORA })
      expect(JSON.stringify((prismaMock.$executeRaw as jest.Mock).mock.calls[0].slice(1))).toContain(col)
    }
  })
})

describe('terminalDeLaCaja', () => {
  it('la TPV por su serial, dentro de la sucursal y sin importar mayúsculas', async () => {
    prismaMock.terminal.findFirst.mockResolvedValue({ id: 't1' } as any)
    expect(await terminalDeLaCaja('v1', { serial: 'AVQD-1234', deviceId: 'otro' })).toBe('t1')
    expect(prismaMock.terminal.findFirst).toHaveBeenCalledWith({
      where: { venueId: 'v1', serialNumber: { equals: 'AVQD-1234', mode: 'insensitive' } },
      select: { id: true },
    })
  })

  it('el POS por su x-device-id (deviceUid), dentro de la sucursal', async () => {
    prismaMock.terminal.findFirst.mockResolvedValue({ id: 't2' } as any)
    expect(await terminalDeLaCaja('v1', { deviceId: 'android-abc' })).toBe('t2')
    expect(prismaMock.terminal.findFirst).toHaveBeenCalledWith({ where: { venueId: 'v1', deviceUid: 'android-abc' }, select: { id: true } })
  })

  it('sin aparato no consulta; registrado en otra sucursal da null', async () => {
    expect(await terminalDeLaCaja('v1', {})).toBeNull()
    expect(prismaMock.terminal.findFirst).not.toHaveBeenCalled()
    prismaMock.terminal.findFirst.mockResolvedValue(null)
    expect(await terminalDeLaCaja('v1', { serial: 'AVQD-9' })).toBeNull()
  })
})

describe('estadoDeCajas — el aviso de cajas viejas (§3.9, F11)', () => {
  it('sin conViejas (la admisión y el interruptor) no lee nada de viejas', async () => {
    conSenales({ viejas: [vieja()] })
    expect(await estadoDeCajas('v1', AHORA)).toEqual({ hayCapaz: false, viejas: [] })
    expect(prismaMock.onlineOrderingCajaSignal.findMany).toHaveBeenCalledTimes(1)
  })

  it('pide las viejas de 7 días de ESTA sucursal, más nuevas primero, con tope de 100', async () => {
    conSenales({})
    await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })
    expect(prismaMock.onlineOrderingCajaSignal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId: 'v1', ultimaViejaAt: { gte: antes(7 * DIA) } },
        orderBy: [{ ultimaViejaAt: 'desc' }, { id: 'asc' }],
        take: 100,
      }),
    )
  })

  it('TPV PAX: app, versión, nombre y camino «aviso de la TPV»', async () => {
    conSenales({
      viejas: [vieja({ terminalId: 't1', appVersion: '2.21.3' })],
      terminales: [{ id: 't1', name: 'Caja 1', type: 'TPV_ANDROID', brand: 'PAX' }],
    })
    expect((await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })).viejas).toEqual([
      { deviceKey: 'AVQD-1234', terminalId: 't1', nombre: 'Caja 1', app: 'TPV_PAX', version: '2.21.3', camino: 'AVISO_TPV' },
    ])
    expect(prismaMock.terminal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: 'v1', id: { in: ['t1'] } }, take: 1 }),
    )
  })

  it('TPV Nexgo: por su marca o por su versión «-nexgo-prod» → TMS', async () => {
    conSenales({
      viejas: [
        vieja({ deviceKey: 'AVQD-N1', terminalId: 't1', appVersion: '2.21.3' }),
        vieja({ deviceKey: 'AVQD-N2', terminalId: 't2', appVersion: '2.21.3-nexgo-prod' }),
      ],
      terminales: [
        { id: 't1', name: 'Nexgo 1', type: 'TPV_ANDROID', brand: 'NEXGO' },
        { id: 't2', name: 'Nexgo 2', type: 'TPV_ANDROID', brand: null },
      ],
    })
    const { viejas } = await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })
    expect(viejas.map(v => [v.app, v.camino])).toEqual([
      ['TPV_NEXGO', 'TMS'],
      ['TPV_NEXGO', 'TMS'],
    ])
  })

  it('POS de ANDROID o WINDOWS → actualizador del POS; sin aparato (staff) → abrir la app nueva', async () => {
    conSenales({
      viejas: [
        vieja({ deviceKey: 'android-abc', terminalId: 't3', appVersion: '2.25.20' }),
        vieja({ deviceKey: 'staff:s9', appVersion: '2.25.20' }),
      ],
      terminales: [{ id: 't3', name: 'Tablet barra', type: 'POS_ANDROID', brand: 'SAMSUNG' }],
    })
    const { viejas } = await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })
    expect(viejas).toEqual([
      { deviceKey: 'android-abc', terminalId: 't3', nombre: 'Tablet barra', app: 'POS', version: '2.25.20', camino: 'ACTUALIZADOR_POS' },
      { deviceKey: 'staff:s9', terminalId: null, nombre: null, app: 'DESCONOCIDA', version: '2.25.20', camino: 'ABRIR_APP_NUEVA' },
    ])
  })

  it('un aparato con señal nueva (capaz o sin permiso, de CUALQUIER persona) posterior a la vieja no sale', async () => {
    conSenales({
      viejas: [vieja({ deviceKey: 'a', ultimaViejaAt: antes(2 * HORA) }), vieja({ deviceKey: 'b', ultimaViejaAt: antes(2 * HORA) })],
      nuevaDe: [
        { deviceKey: 'a', capaz: antes(HORA) },
        { deviceKey: 'b', sinPermiso: antes(HORA) },
      ],
    })
    expect((await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })).viejas).toEqual([])
  })

  it('la misma TPV regresó a la vieja (vieja posterior a la nueva): sale en el aviso', async () => {
    conSenales({ viejas: [vieja({ ultimaViejaAt: antes(HORA) })], nuevaDe: [{ deviceKey: 'AVQD-1234', capaz: antes(2 * HORA) }] })
    expect((await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })).viejas.map(v => v.deviceKey)).toEqual(['AVQD-1234'])
  })

  it('un aparato con dos personas sale una sola vez, con la versión de la marca vieja más reciente', async () => {
    conSenales({
      viejas: [
        vieja({ appVersion: '2.21.3', ultimaViejaAt: antes(HORA) }),
        vieja({ appVersion: '2.20.0', ultimaViejaAt: antes(3 * HORA) }),
      ],
    })
    const { viejas } = await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })
    expect(viejas).toHaveLength(1)
    expect(viejas[0].version).toBe('2.21.3')
  })

  it('sin viejas no consulta aparatos ni señales nuevas', async () => {
    conSenales({ viejas: [] })
    await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })
    expect(prismaMock.onlineOrderingCajaSignal.groupBy).not.toHaveBeenCalled()
    expect(prismaMock.terminal.findMany).not.toHaveBeenCalled()
  })
})
