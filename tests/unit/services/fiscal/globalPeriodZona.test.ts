// D10 (hz:117e7d39:D10): la factura global corta sus periodos con el reloj del NEGOCIO (`Venue.timezone`), no con el de CDMX.
// Sigue siendo día de calendario (SAT); sólo cambia la zona. Sin zona válida, la de CDMX como siempre.
// Todas las fechas van con su instante UTC explícito: nunca `new Date('AAAA-MM-DD')` (depende de la zona del host). Se corre con TZ=UTC y
// con TZ=America/Mexico_City.
import { formatInTimeZone } from 'date-fns-tz'
import {
  anioPermitido,
  closedPeriodFor,
  periodosCerradosRecientes,
  periodoRecienteQueEmpiezaEn,
  type ClosedPeriod,
} from '../../../../src/services/fiscal/globalPeriod'
import {
  emitirGlobalesPendientes,
  issueGlobalForEmisor,
  leerGlobal,
  llaveDeLaGlobal,
  periodoDeLaFila,
  type GlobalEmisor,
  type IssueGlobalDeps,
} from '../../../../src/services/fiscal/cfdiGlobal.service'
import { huellaDeEntrada } from '../../../../src/services/fiscal/entradaDocumental'
import { globalDe, ticketsDelPlan } from '../../../__helpers__/global-de-prueba'

const MX = 'America/Mexico_City'
const TIJUANA = 'America/Tijuana'
const CANCUN = 'America/Cancun'
const PERIODICIDADES = ['DIARIO', 'SEMANAL', 'QUINCENAL', 'MENSUAL', 'BIMESTRAL'] as const
const iso = (d: Date) => d.toISOString()
const dentro = (q: ClosedPeriod, t: Date) => q.periodStart <= t && t < q.periodEnd
const horaLocal = (d: Date, zona: string) => formatInTimeZone(d, zona, 'HH:mm:ss.SSS')

describe('D10 · closedPeriodFor con la zona del negocio', () => {
  it('🔴 regresión: sin zona, con CDMX o con una zona inválida/vacía, el periodo es EXACTAMENTE el de hoy (CDMX)', () => {
    const instantes = ['2026-10-06T05:59:59.999Z', '2026-10-06T06:00:00.000Z', '2027-01-01T05:59:59Z', '2026-03-08T09:30:00Z']
    for (const p of PERIODICIDADES)
      for (const t of instantes.map(s => new Date(s))) {
        const hoy = closedPeriodFor(p, t)
        expect(hoy.periodStart.toISOString().endsWith('T06:00:00.000Z')).toBe(true) // medianoche de CDMX (UTC-6, sin horario de verano)
        for (const zona of [MX, undefined, null, '', 'GMT-6', 'Marte/Olimpo'])
          expect([p, zona, closedPeriodFor(p, t, zona as any)]).toEqual([p, zona, hoy])
      }
  })

  it('🔴 Tijuana: un cobro a las 23:30 de Tijuana cae en la global de SU día (hoy caía en la del día siguiente)', () => {
    const cobro = new Date('2026-10-06T06:30:00Z') // 5-oct 23:30 en Tijuana (PDT, UTC-7) = 6-oct 00:30 en CDMX
    const ahora = new Date('2026-10-06T10:00:00Z') // la corrida de las 4:00 de CDMX (3:00 en Tijuana)
    const dia = closedPeriodFor('DIARIO', ahora, TIJUANA)
    expect([iso(dia.periodStart), iso(dia.periodEnd), dia.meses, dia.anio]).toEqual([
      '2026-10-05T07:00:00.000Z',
      '2026-10-06T07:00:00.000Z',
      '10',
      2026,
    ])
    expect(dentro(dia, cobro)).toBe(true)
    expect(dentro(closedPeriodFor('DIARIO', ahora), cobro)).toBe(false) // control: con el reloj de CDMX se iba al día siguiente
    expect(llaveDeLaGlobal('e1', dia)).toBe('cfdi-global-e1-2026-10-01-20261005')
  })

  it('🔴 Cancún: un cobro a las 00:30 de Cancún cae en la global del día que EMPIEZA (no en la del anterior)', () => {
    const cobro = new Date('2026-10-05T05:30:00Z') // 5-oct 00:30 en Cancún (UTC-5) = 4-oct 23:30 en CDMX
    const ahora = new Date('2026-10-06T10:00:00Z')
    const dia = closedPeriodFor('DIARIO', ahora, CANCUN)
    expect([iso(dia.periodStart), iso(dia.periodEnd), dia.meses]).toEqual(['2026-10-05T05:00:00.000Z', '2026-10-06T05:00:00.000Z', '10'])
    expect(dentro(dia, cobro)).toBe(true)
    // La llave lleva el día del negocio (5-oct), no el de CDMX en ese instante (4-oct a las 23:00).
    expect(llaveDeLaGlobal('e1', dia)).toBe('cfdi-global-e1-2026-10-01-20261005')
    // El mes de Cancún también: el 1-may a las 00:30 de Cancún ya es mayo (en CDMX todavía es 30-abr).
    const mayo = closedPeriodFor('MENSUAL', new Date('2026-06-03T17:00:00Z'), CANCUN)
    expect([iso(mayo.periodStart), iso(mayo.periodEnd), mayo.meses]).toEqual(['2026-05-01T05:00:00.000Z', '2026-06-01T05:00:00.000Z', '05'])
    expect(dentro(mayo, new Date('2026-05-01T05:30:00Z'))).toBe(true)
  })

  describe('🔴 Tijuana en sus cambios de horario de 2026 (8-mar y 1-nov): sin horas fuera ni repetidas', () => {
    const esperado: Record<(typeof PERIODICIDADES)[number], Array<[string, string]>> = {
      DIARIO: [
        ['2026-03-08T08:00:00.000Z', '2026-03-09T07:00:00.000Z'], // 23 h
        ['2026-11-01T07:00:00.000Z', '2026-11-02T08:00:00.000Z'], // 25 h
      ],
      SEMANAL: [
        ['2026-03-02T08:00:00.000Z', '2026-03-09T07:00:00.000Z'],
        ['2026-10-26T07:00:00.000Z', '2026-11-02T08:00:00.000Z'],
      ],
      QUINCENAL: [
        ['2026-03-01T08:00:00.000Z', '2026-03-16T07:00:00.000Z'],
        ['2026-11-01T07:00:00.000Z', '2026-11-16T08:00:00.000Z'],
      ],
      MENSUAL: [
        ['2026-03-01T08:00:00.000Z', '2026-04-01T07:00:00.000Z'],
        ['2026-11-01T07:00:00.000Z', '2026-12-01T08:00:00.000Z'],
      ],
      BIMESTRAL: [
        ['2026-03-01T08:00:00.000Z', '2026-05-01T07:00:00.000Z'],
        ['2026-11-01T07:00:00.000Z', '2027-01-01T08:00:00.000Z'],
      ],
    }
    // Desde enero de 2027 hacia atrás, suficientes periodos para cruzar los dos cambios de horario de 2026.
    const ahora = new Date('2027-01-20T12:00:00Z')
    const cuantos = { DIARIO: 330, SEMANAL: 50, QUINCENAL: 24, MENSUAL: 12, BIMESTRAL: 6 }
    it.each(PERIODICIDADES)('%s: contiguos, cada borde es medianoche de Tijuana, y los de los cambios de horario son los esperados', p => {
      const ps = periodosCerradosRecientes(p, ahora, cuantos[p], TIJUANA)
      for (let i = 0; i + 1 < ps.length; i++) expect(iso(ps[i + 1].periodEnd)).toBe(iso(ps[i].periodStart))
      for (const q of ps) {
        expect(horaLocal(q.periodStart, TIJUANA)).toBe('00:00:00.000')
        expect(horaLocal(q.periodEnd, TIJUANA)).toBe('00:00:00.000')
      }
      const rangos = ps.map(q => [iso(q.periodStart), iso(q.periodEnd)])
      for (const r of esperado[p]) expect(rangos).toContainEqual(r)
    })
    it('DIARIO: cada media hora del 7 al 10 de marzo y del 31-oct al 3-nov cae en exactamente UN día', () => {
      const ps = periodosCerradosRecientes('DIARIO', ahora, 330, TIJUANA)
      for (const [desde, hasta] of [
        ['2026-03-07T00:00:00Z', '2026-03-10T00:00:00Z'],
        ['2026-10-31T00:00:00Z', '2026-11-03T00:00:00Z'],
      ])
        for (let t = Date.parse(desde); t < Date.parse(hasta); t += 30 * 60_000)
          expect([new Date(t).toISOString(), ps.filter(q => dentro(q, new Date(t))).length]).toEqual([new Date(t).toISOString(), 1])
    })
  })

  it('el botón «Emitir» con `desde`: con la zona del negocio acepta el inicio de SU día y no el de CDMX', () => {
    const ahora = new Date('2026-10-06T10:00:00Z')
    const tj = closedPeriodFor('DIARIO', ahora, TIJUANA)
    expect(periodoRecienteQueEmpiezaEn('DIARIO', tj.periodStart, ahora, TIJUANA)).toEqual(tj)
    expect(periodoRecienteQueEmpiezaEn('DIARIO', closedPeriodFor('DIARIO', ahora).periodStart, ahora, TIJUANA)).toBeNull()
  })

  it('anioPermitido: el año de la emisión se cuenta en la zona del negocio', () => {
    // 1-ene-2027 00:30 en Cancún = 31-dic-2026 23:30 en CDMX.
    expect(anioPermitido(2025, new Date('2027-01-01T05:30:00Z'), CANCUN)).toBe(false)
    expect(anioPermitido(2025, new Date('2027-01-01T05:30:00Z'))).toBe(true) // control: CDMX
    // 1-ene-2027 01:00 en CDMX = 31-dic-2026 23:00 en Tijuana (PST).
    expect(anioPermitido(2025, new Date('2027-01-01T07:00:00Z'), TIJUANA)).toBe(true)
    expect(anioPermitido(2025, new Date('2027-01-01T07:00:00Z'))).toBe(false) // control: CDMX
  })
})

describe('D10 · las globales guardadas se leen con la zona con que nacieron', () => {
  const ahora = new Date('2026-10-06T10:00:00Z')
  const fila = (q: ClosedPeriod, periodo: Record<string, unknown>) =>
    ({
      entrada: { version: 2, periodo },
      globalPeriod: { periodicidad: q.satPeriodicidad, meses: q.meses, anio: q.anio },
      idempotencyKey: 'k',
    }) as any
  it('🔴 una de Tijuana (con su zona) se demuestra; una de antes del cambio (sin zona) sigue siendo la de CDMX', () => {
    const tj = closedPeriodFor('DIARIO', ahora, TIJUANA)
    const mx = closedPeriodFor('DIARIO', ahora)
    expect(periodoDeLaFila(fila(tj, { desde: iso(tj.periodStart), hasta: iso(tj.periodEnd), zona: TIJUANA }))).toEqual(tj)
    expect(periodoDeLaFila(fila(mx, { desde: iso(mx.periodStart), hasta: iso(mx.periodEnd) }))).toEqual(mx)
  })
  it('control — una zona que no corresponde a su periodo, o que no es texto, no se demuestra', () => {
    const tj = closedPeriodFor('DIARIO', ahora, TIJUANA)
    const mx = closedPeriodFor('DIARIO', ahora)
    expect(periodoDeLaFila(fila(tj, { desde: iso(tj.periodStart), hasta: iso(tj.periodEnd) }))).toBeNull()
    expect(periodoDeLaFila(fila(mx, { desde: iso(mx.periodStart), hasta: iso(mx.periodEnd), zona: TIJUANA }))).toBeNull()
    expect(periodoDeLaFila(fila(tj, { desde: iso(tj.periodStart), hasta: iso(tj.periodEnd), zona: 7 }))).toBeNull()
  })
  it('🔴 el lector completo (envío, notas de crédito, extracción): una global timbrada de Tijuana con su zona se lee; sin su zona, a soporte', () => {
    const original = globalDe(ticketsDelPlan()) as any // mayo de 2026, MENSUAL, en CDMX
    expect(() => leerGlobal(original)).not.toThrow() // control: la de antes del cambio
    const mayoTj = closedPeriodFor('MENSUAL', new Date('2026-06-03T17:00:00Z'), TIJUANA)
    const conPeriodo = (periodo: Record<string, unknown>) => {
      const entrada = { ...original.entrada, periodo }
      return { ...original, entrada, entradaHuella: huellaDeEntrada(entrada) }
    }
    expect(() => leerGlobal(conPeriodo({ desde: iso(mayoTj.periodStart), hasta: iso(mayoTj.periodEnd), zona: TIJUANA }))).not.toThrow()
    expect(() => leerGlobal(conPeriodo({ desde: iso(mayoTj.periodStart), hasta: iso(mayoTj.periodEnd) }))).toThrow(/soporte/)
  })
})

describe('D10 · la pasada del job y el botón con un negocio de Tijuana', () => {
  const emisorTj: GlobalEmisor = {
    id: 'e1',
    venueId: 'v1',
    globalPeriodicity: 'DIARIO',
    regimenFiscal: '601',
    serie: null,
    lugarExpedicion: '22000',
    csdStatus: 'ACTIVE',
    providerKeyEnc: null,
    provider: 'FACTURAPI',
    invoiceCashSales: false,
    includeOffTerminalSalesInGlobal: false,
    globalDelNegocio: false,
    globalPorFormaDePago: false,
    zona: TIJUANA,
  }
  const ahora = new Date('2026-10-06T10:00:00Z')
  const deps = (over: Partial<IssueGlobalDeps>): Partial<IssueGlobalDeps> => ({
    loadEmisor: jest.fn().mockResolvedValue(emisorTj),
    globalesPorForma: jest.fn().mockResolvedValue([]),
    loadGlobalesSinTimbrar: jest.fn().mockResolvedValue([]),
    ultimoAvisoDelPeriodo: jest.fn().mockResolvedValue(null),
    registrarAvisoDelPeriodo: jest.fn().mockResolvedValue(undefined),
    tieneCandidatos: jest.fn().mockResolvedValue(false),
    contarEmisores: jest.fn().mockResolvedValue(1),
    ...over,
  })
  it('🔴 el job emite los 7 días recientes cortados a medianoche de Tijuana, cada uno con la llave de SU día', async () => {
    const emitidos: Array<{ desde: string; key: string }> = []
    const d = deps({
      findGlobalDelPeriodo: jest.fn().mockResolvedValue(null),
      emitirPeriodo: jest.fn(async ({ period, key }: any) => {
        emitidos.push({ desde: iso(period.periodStart), key })
        return { status: 'STAMPED', period } as any
      }),
    })
    await emitirGlobalesPendientes({ emisorId: 'e1', now: ahora, sandbox: true }, d)
    expect(emitidos).toHaveLength(7)
    expect(emitidos[6]).toEqual({ desde: '2026-10-05T07:00:00.000Z', key: 'cfdi-global-e1-2026-10-01-20261005' })
    expect(emitidos[0]).toEqual({ desde: '2026-09-29T07:00:00.000Z', key: 'cfdi-global-e1-2026-09-01-20260929' })
  })
  it('🔴 «Emitir» sin `desde` busca y devuelve el día de Tijuana', async () => {
    const timbrada = { id: 'g1', venueId: 'v1', fiscalEmisorId: 'e1', status: 'STAMPED', entrada: {} }
    const d = deps({ findExistingGlobal: jest.fn().mockResolvedValue(timbrada) })
    const r = await issueGlobalForEmisor({ emisorId: 'e1', now: ahora, sandbox: true }, d)
    expect(d.findExistingGlobal).toHaveBeenCalledWith('cfdi-global-e1-2026-10-01-20261005')
    expect(iso(r.period!.periodStart)).toBe('2026-10-05T07:00:00.000Z')
  })
})

// ── Codex r1 (docs/audit/2026-12-03-factura-global-zona/codex-r1.md) ──────────────────────────────────────────────────────────────────
import { periodosDeLaGlobal } from '../../../../src/services/fiscal/cfdiGlobal.service'

describe('D10 · Codex r1 #3: una zona que adelanta el reloj A MEDIANOCHE (Cuba, Chile) no pierde días', () => {
  const HABANA = 'America/Havana' // 8-mar-2026: de 00:00 salta a 01:00
  it('🔴 el 8-mar de La Habana empieza a la 01:00 (su primer instante) y los días quedan contiguos', () => {
    const ps = periodosCerradosRecientes('DIARIO', new Date('2026-03-12T12:00:00Z'), 8, HABANA)
    for (let i = 0; i + 1 < ps.length; i++) expect(iso(ps[i + 1].periodEnd)).toBe(iso(ps[i].periodStart))
    const rangos = ps.map(q => [iso(q.periodStart), iso(q.periodEnd)])
    expect(rangos).toContainEqual(['2026-03-07T05:00:00.000Z', '2026-03-08T05:00:00.000Z']) // 7-mar: 24 h
    expect(rangos).toContainEqual(['2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z']) // 8-mar: 23 h
  })
  it.each([MX, TIJUANA, CANCUN, HABANA, 'America/Santiago'])(
    '🔴 %s: el periodo cerrado de cada medio día de 2026 lo acepta el lector (las cinco periodicidades)',
    zona => {
      for (let t = Date.parse('2026-01-01T00:00:00Z'); t < Date.parse('2027-01-01T00:00:00Z'); t += 12 * 3_600_000)
        for (const p of PERIODICIDADES) {
          const q = closedPeriodFor(p, new Date(t), zona)
          const periodo = { desde: iso(q.periodStart), hasta: iso(q.periodEnd), ...(q.zona !== MX ? { zona: q.zona } : {}) }
          const fila = { entrada: { version: 2, periodo }, globalPeriod: { periodicidad: q.satPeriodicidad, meses: q.meses, anio: q.anio } }
          const leido = periodoDeLaFila({ ...fila, idempotencyKey: 'k' } as any)
          if (!leido || !dentro(q, new Date(q.periodEnd.getTime() - 1)) || iso(leido.periodStart) !== periodo.desde)
            expect([p, new Date(t).toISOString(), periodo, leido]).toEqual([p, new Date(t).toISOString(), periodo, q])
        }
    },
  )
})

describe('D10 · Codex r1 #1: una global guardada antes del cambio (cortada en CDMX) conserva su periodo', () => {
  const emisorTj: GlobalEmisor = {
    id: 'e1',
    venueId: 'v1',
    globalPeriodicity: 'DIARIO',
    regimenFiscal: '601',
    serie: null,
    lugarExpedicion: '22000',
    csdStatus: 'ACTIVE',
    providerKeyEnc: null,
    provider: 'FACTURAPI',
    invoiceCashSales: false,
    includeOffTerminalSalesInGlobal: false,
    globalDelNegocio: false,
    globalPorFormaDePago: false,
    zona: TIJUANA,
  }
  const ahora = new Date('2026-10-06T10:00:00Z')
  const enMx = closedPeriodFor('DIARIO', ahora) // 5-oct cortado en CDMX: la fila que ya existía
  const llave = llaveDeLaGlobal('e1', enMx)
  const filaVieja = (over: Record<string, unknown>) => ({
    id: 'g1',
    venueId: 'v1',
    fiscalEmisorId: 'e1',
    idempotencyKey: llave,
    protocoloIva: 1,
    enviadoAt: null,
    entrada: { version: 2, periodo: { desde: iso(enMx.periodStart), hasta: iso(enMx.periodEnd) } },
    globalPeriod: { periodicidad: '01', meses: enMx.meses, anio: enMx.anio },
    ...over,
  })
  const deps = (over: Partial<IssueGlobalDeps>): Partial<IssueGlobalDeps> => ({
    loadEmisor: jest.fn().mockResolvedValue(emisorTj),
    globalesPorForma: jest.fn().mockResolvedValue([]),
    contarEmisores: jest.fn().mockResolvedValue(1),
    persistCfdi: jest.fn().mockResolvedValue(null),
    ultimoAvisoDelPeriodo: jest.fn().mockResolvedValue(null),
    complementariasDe: jest.fn().mockResolvedValue([]),
    contarCorregidasPendientes: jest.fn().mockResolvedValue({ n: 0, completo: true }),
    globalesDeOtraPeriodicidad: jest.fn().mockResolvedValue([]),
    comercioEnLaGlobal: jest.fn().mockResolvedValue(true),
    ...over,
  })
  it('control — la llave de ese día es la misma con las dos zonas (por eso el botón y el job dan con la fila vieja)', () => {
    expect(llaveDeLaGlobal('e1', closedPeriodFor('DIARIO', ahora, TIJUANA))).toBe(llave)
  })
  it('🔴 «Emitir» sobre la fila vieja sin enviar recaptura con SU periodo guardado, no con el de Tijuana', async () => {
    const cubre = jest.fn().mockResolvedValue({ globalPeriod: { periodicidad: '04' } }) // se detiene antes de capturar: así se ve el periodo
    const d = deps({ findExistingGlobal: jest.fn().mockResolvedValue(filaVieja({ status: 'STAMPING' })), globalApartadaQueCubre: cubre })
    const r = await issueGlobalForEmisor({ emisorId: 'e1', now: ahora, sandbox: true }, d)
    expect(cubre).toHaveBeenCalledWith('e1', enMx)
    expect(r.period).toEqual(enMx)
  })
  it('🔴 «Emitir» sobre la fila vieja timbrada devuelve SU periodo guardado', async () => {
    const d = deps({ findExistingGlobal: jest.fn().mockResolvedValue(filaVieja({ status: 'STAMPED' })) })
    expect((await issueGlobalForEmisor({ emisorId: 'e1', now: ahora, sandbox: true }, d)).period).toEqual(enMx)
  })
  it('🔴 el panel cuenta las ventas de la complementaria con el periodo guardado de la principal (el que usará la complementaria)', async () => {
    const d = deps({
      findGlobalDelPeriodo: jest.fn(async (_e: string, q: ClosedPeriod) =>
        iso(q.periodStart) === '2026-10-05T07:00:00.000Z' ? filaVieja({ status: 'STAMPED' }) : null,
      ),
    })
    const { periodos } = await periodosDeLaGlobal({ venueId: 'v1', emisorId: 'e1', now: ahora }, d)
    expect(periodos[0]).toMatchObject({ desde: '2026-10-05T07:00:00.000Z', estado: 'TIMBRADA', cfdiId: 'g1' }) // el botón sigue con el día de Tijuana
    expect(d.contarCorregidasPendientes).toHaveBeenCalledWith(emisorTj, enMx, true, undefined)
  })
})
