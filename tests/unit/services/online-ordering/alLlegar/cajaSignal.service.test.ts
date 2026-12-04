// Pedir sin caja prendida (§3.9/§3.10, Task 6a): anotar la señal de la caja, ubicar su aparato y el aviso de cajas viejas.
// El SQL real (GREATEST, la versión con la marca más nueva) se prueba contra Postgres en `alLlegar.cajas.integration.test.ts`.
import { prismaMock } from '@tests/__helpers__/setup'
import { anotarSenalDeCaja, estadoDeCajas, terminalDeLaCaja } from '@/services/online-ordering/alLlegar/cajaSignal.service'

const AHORA = new Date('2026-12-04T18:00:00.000Z')
const antes = (ms: number) => new Date(AHORA.getTime() - ms)

/** Un aparato con marca vieja, ya filtrado y agrupado por el SQL (Codex C6: el filtro va en la base, no aquí). */
const vieja = (o: Partial<{ deviceKey: string; terminalId: string | null; appVersion: string | null }> = {}) => ({
  deviceKey: 'AVQD-1234',
  terminalId: null,
  appVersion: null,
  ...o,
})

/** `$queryRaw` contesta según la consulta: el `EXISTS` de la caja capaz o la lista de viejas (ya agrupada por aparato). */
function conSenales(p: { hayCapaz?: boolean; viejas?: object[]; terminales?: object[] }) {
  prismaMock.$queryRaw.mockImplementation(((sql: any) =>
    Promise.resolve(sqlDe(sql).includes('SELECT EXISTS') ? [{ hay: p.hayCapaz ?? false }] : (p.viejas ?? []))) as any)
  prismaMock.terminal.findMany.mockResolvedValue((p.terminales ?? []) as any)
}
/** El texto del SQL de una llamada a `$queryRaw` (plantilla o `Prisma.Sql`). */
const sqlDe = (q: any): string => (Array.isArray(q) ? q.join('?') : (q?.strings?.join('?') ?? q?.sql ?? String(q)))
const llamadas = () => prismaMock.$queryRaw.mock.calls.map((c: unknown[]) => sqlDe(c[0]))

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

describe('estadoDeCajas — caja capaz y aviso de cajas viejas (§3.9, F11; Codex C6)', () => {
  it('sin conViejas (la admisión y el interruptor) sólo hace el EXISTS de la caja capaz', async () => {
    conSenales({ hayCapaz: true, viejas: [vieja()] })
    expect(await estadoDeCajas('v1', AHORA)).toEqual({ hayCapaz: true, viejas: [], hayMasViejas: false })
    expect(llamadas()).toHaveLength(1)
    expect(llamadas()[0]).toContain('SELECT EXISTS')
  })

  it('C6: la caja capaz se decide en SQL sin tope previo (EXISTS que filtra sin permiso y app vieja del mismo aparato)', async () => {
    conSenales({ hayCapaz: false })
    expect((await estadoDeCajas('v1', AHORA)).hayCapaz).toBe(false)
    const sql = llamadas()[0]
    expect(sql).toMatch(/"ultimaCapazAt" > s\."ultimaSinPermisoAt"/)
    expect(sql).toMatch(/NOT EXISTS[\s\S]*"ultimaViejaAt" >= s\."ultimaCapazAt"/)
    expect(sql).not.toMatch(/LIMIT/)
    expect(prismaMock.onlineOrderingCajaSignal.findMany).not.toHaveBeenCalled()
  })

  it('C6: las viejas se agrupan por aparato en SQL y se topan DESPUÉS (101 = «quedaron más»)', async () => {
    conSenales({ viejas: Array.from({ length: 101 }, (_, i) => vieja({ deviceKey: `AVQD-${i}` })) })
    const r = await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })
    expect(r.viejas).toHaveLength(100)
    expect(r.hayMasViejas).toBe(true)
    const sql = llamadas()[1]
    expect(sql).toMatch(/DISTINCT ON \(s\."deviceKey"\)[\s\S]*NOT EXISTS[\s\S]*LIMIT/)
  })

  it('con 100 o menos, hayMasViejas es false', async () => {
    conSenales({ viejas: [vieja()] })
    expect((await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })).hayMasViejas).toBe(false)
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

  it('sin viejas no consulta aparatos', async () => {
    conSenales({ viejas: [] })
    await estadoDeCajas('v1', AHORA, undefined, { conViejas: true })
    expect(prismaMock.terminal.findMany).not.toHaveBeenCalled()
  })
})
