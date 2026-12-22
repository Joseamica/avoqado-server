// Pedir sin caja prendida (§3.9/§3.10, Task 6a): anotar la señal de la caja, ubicar su aparato y el aviso de cajas viejas.
// El SQL real (GREATEST, la versión con la marca más nueva) se prueba contra Postgres en `alLlegar.cajas.integration.test.ts`.
import { prismaMock } from '@tests/__helpers__/setup'
import { Prisma } from '@prisma/client'
import {
  anotarSenalDeCaja,
  estadoDeCajas,
  hayCajaCapazDePagados,
  hayCajaCapazDeSalidas,
  terminalDeLaCaja,
} from '@/services/online-ordering/alLlegar/cajaSignal.service'
import { AL_LLEGAR_SENAL_VENTANA_MS } from '@/services/online-ordering/constants'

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

/** El SQL completo (con los fragmentos de `Prisma.sql` ya metidos) y sus valores, de la primera llamada a `$executeRaw`. */
const escritura = () => {
  const [partes, ...valores] = (prismaMock.$executeRaw as jest.Mock).mock.calls[0]
  return Prisma.sql(partes, ...valores)
}
/** El SQL en una línea, sin espacios junto a los paréntesis (los valores quedan como `?`). */
const sinEspacios = (t: string) => t.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')')

describe('anotarSenalDeCaja · la caja que muestra los pagados (hz:be9ff982:D1, Task 3)', () => {
  const base = { venueId: 'v1', deviceKey: 'AVQD-1', staffId: 's1', at: AHORA, terminalId: 't1', appVersion: '2.30.0' }
  beforeEach(() => prismaMock.$executeRaw.mockResolvedValue(1 as any))

  it('CAPAZ con pagados: en el MISMO upsert también avanza ultimaCapazPagadosAt, con GREATEST y la misma hora de entrada', async () => {
    await anotarSenalDeCaja({ ...base, tipo: 'CAPAZ', pagados: true })
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1)
    const q = escritura()
    const sql = sinEspacios(q.sql)
    expect(sql).toContain('"ultimaCapazAt"')
    expect(sql).toContain('"ultimaCapazPagadosAt"')
    expect(sql).toContain('"ultimaCapazAt" = GREATEST(s."ultimaCapazAt", EXCLUDED."ultimaCapazAt")')
    expect(sql).toContain('"ultimaCapazPagadosAt" = GREATEST(s."ultimaCapazPagadosAt", EXCLUDED."ultimaCapazPagadosAt")')
    // La misma hora (la de ENTRADA de la petición) para las dos marcas y para lastSeenAt: tres veces, no una por columna aparte.
    expect(q.values.filter(v => v === AHORA)).toHaveLength(3)
  })

  it('CAPAZ sin pagados (o pagados: false): NO toca ultimaCapazPagadosAt (así la caja que volvió a una app sin la cabecera la invalida)', async () => {
    await anotarSenalDeCaja({ ...base, tipo: 'CAPAZ' })
    await anotarSenalDeCaja({ ...base, tipo: 'CAPAZ', pagados: false })
    for (const c of (prismaMock.$executeRaw as jest.Mock).mock.calls) {
      const q = Prisma.sql(c[0], ...c.slice(1))
      expect(q.sql).not.toContain('ultimaCapazPagadosAt')
      expect(q.sql).toContain('"ultimaCapazAt"')
    }
  })

  it('sólo CAPAZ anota pagados: SIN_PERMISO y VIEJA ignoran la bandera', async () => {
    for (const tipo of ['SIN_PERMISO', 'VIEJA'] as const) {
      ;(prismaMock.$executeRaw as jest.Mock).mockClear()
      await anotarSenalDeCaja({ ...base, tipo, pagados: true })
      expect(escritura().sql).not.toContain('ultimaCapazPagadosAt')
    }
  })
})

describe('hayCajaCapazDePagados (hz:be9ff982:D1, Task 3)', () => {
  const consulta = () => {
    const [partes, ...valores] = (prismaMock.$queryRaw as jest.Mock).mock.calls[0]
    return Prisma.sql(partes, ...valores)
  }

  it('contesta lo que dice el EXISTS, de un solo viaje, y no lee filas sueltas (el filtro va en SQL)', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ hay: true }] as any)
    await expect(hayCajaCapazDePagados('v1', AHORA, prismaMock as any)).resolves.toBe(true)
    prismaMock.$queryRaw.mockResolvedValueOnce([{ hay: false }] as any)
    await expect(hayCajaCapazDePagados('v1', AHORA, prismaMock as any)).resolves.toBe(false)
    prismaMock.$queryRaw.mockResolvedValueOnce([] as any)
    await expect(hayCajaCapazDePagados('v1', AHORA, prismaMock as any)).resolves.toBe(false)
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(3)
    expect(prismaMock.onlineOrderingCajaSignal.findMany).not.toHaveBeenCalled()
  })

  it('el SQL: ventana de 7 días sobre ultimaCapazPagadosAt, no anulada por un SIN_PERMISO ni por una app vieja del aparato ni por un CAPAZ sin pagados', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([{ hay: false }] as any)
    await hayCajaCapazDePagados('v1', AHORA, prismaMock as any)
    const q = consulta()
    const sql = sinEspacios(q.sql)
    expect(sql).toContain('SELECT EXISTS')
    expect(sql).toContain('s."venueId" = ?')
    expect(sql).toContain('s."ultimaCapazPagadosAt" >=')
    expect(sql).toContain('s."ultimaCapazPagadosAt" >= s."ultimaCapazAt"') // un CAPAZ posterior sin pagados la invalida
    expect(sql).toContain('s."ultimaSinPermisoAt" IS NULL OR s."ultimaCapazPagadosAt" > s."ultimaSinPermisoAt"')
    expect(sql).toMatch(
      /NOT EXISTS \(SELECT 1 FROM "OnlineOrderingCajaSignal" v WHERE v\."venueId" = s\."venueId" AND v\."deviceKey" = s\."deviceKey" AND v\."ultimaViejaAt" >= s\."ultimaCapazPagadosAt"\)/,
    )
    // Fix ronda 1: la versión es del APARATO. El último CAPAZ de ese aparato, de CUALQUIER persona, debe traer pagados: otra persona que
    // consultó después como CAPAZ sin la cabecera (su marca de pagados vacía o por detrás de su capaz) invalida a las demás del aparato.
    expect(sql).toMatch(
      /AND NOT EXISTS \(SELECT 1 FROM "OnlineOrderingCajaSignal" c WHERE c\."venueId" = s\."venueId" AND c\."deviceKey" = s\."deviceKey" AND c\."ultimaCapazAt" > s\."ultimaCapazPagadosAt" AND \(c\."ultimaCapazPagadosAt" IS NULL OR c\."ultimaCapazPagadosAt" < c\."ultimaCapazAt"\)\)/,
    )
    expect(sql).not.toMatch(/LIMIT/)
    expect(q.values[0]).toBe('v1')
    // La ventana es la misma de la caja capaz de la fase 1 (7 días): el límite es «ahora − 7 días».
    expect(q.values).toContainEqual(new Date(AHORA.getTime() - AL_LLEGAR_SENAL_VENTANA_MS))
  })
})

describe('la caja que muestra lo pagado que espera su salida (hz:a5bfc2b4:D1)', () => {
  const base = { venueId: 'v1', deviceKey: 'AVQD-1', staffId: 's1', at: AHORA, terminalId: 't1', appVersion: '2.32.0' }
  beforeEach(() => prismaMock.$executeRaw.mockResolvedValue(1 as any))

  it.each([
    { dice: { salida: true }, avanza: ['ultimaCapazAt', 'ultimaCapazSalidaAt'] },
    { dice: { pagados: true }, avanza: ['ultimaCapazAt', 'ultimaCapazPagadosAt'] },
    { dice: { pagados: true, salida: true }, avanza: ['ultimaCapazAt', 'ultimaCapazPagadosAt', 'ultimaCapazSalidaAt'] },
    { dice: { salida: false }, avanza: ['ultimaCapazAt'] },
  ])('CAPAZ con $dice: en UN upsert avanza $avanza y nada más, a la misma hora', async ({ dice, avanza }) => {
    await anotarSenalDeCaja({ ...base, tipo: 'CAPAZ', ...dice })
    expect(prismaMock.$executeRaw).toHaveBeenCalledTimes(1)
    const q = escritura()
    const sql = sinEspacios(q.sql)
    for (const c of avanza) expect(sql).toContain(`"${c}" = GREATEST(s."${c}", EXCLUDED."${c}")`)
    expect(new Set(sql.match(/ultimaCapaz\w*/g))).toEqual(new Set(avanza))
    // Una vez por marca y otra para `lastSeenAt`.
    expect(q.values.filter(v => v === AHORA)).toHaveLength(avanza.length + 1)
  })

  it('sólo CAPAZ la anota: SIN_PERMISO y VIEJA ignoran la bandera', async () => {
    for (const tipo of ['SIN_PERMISO', 'VIEJA'] as const) {
      ;(prismaMock.$executeRaw as jest.Mock).mockClear()
      await anotarSenalDeCaja({ ...base, tipo, salida: true })
      expect(escritura().sql).not.toContain('ultimaCapazSalidaAt')
    }
  })

  it('`hayCajaCapazDeSalidas` es la MISMA consulta que la de pagados, con su columna', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ hay: true }] as any)
    await expect(hayCajaCapazDePagados('v1', AHORA, prismaMock as any)).resolves.toBe(true)
    await expect(hayCajaCapazDeSalidas('v1', AHORA, prismaMock as any)).resolves.toBe(true)
    const [pagados, salidas] = (prismaMock.$queryRaw as jest.Mock).mock.calls.map(([partes, ...v]) => Prisma.sql(partes, ...v))
    expect(salidas.sql).toBe(pagados.sql.replaceAll('ultimaCapazPagadosAt', 'ultimaCapazSalidaAt'))
    expect(salidas.sql).not.toBe(pagados.sql)
    expect(salidas.values).toEqual(pagados.values)
    prismaMock.$queryRaw.mockResolvedValue([] as any)
    await expect(hayCajaCapazDeSalidas('v1', AHORA, prismaMock as any)).resolves.toBe(false)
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
