/**
 * «Lotes con importe» (hz:77bc0e80:D41), F1, T11 — la decisión pura del modo al arrancar: con las filas de `ValuationSwitch`, los
 * interruptores que conoce el binario, si su variable pide la carga y el reloj de la base (ya con el candado), ¿no arranca, carga,
 * arranca prendido o arranca apagado, y por qué? La carga contra Postgres real va en
 * `tests/integration/inventory/lotesConImporte.carga.integration.test.ts`.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

import logger from '@/config/logger'
import {
  decidirModo,
  encenderAlArrancar,
  fijarModoDesdeLaBase,
  INTERRUPTORES_QUE_CONOCE,
  TRANSACCION_DE_LA_CARGA,
} from '@/services/inventory/cargaDelEncendido'
import { fijarInterruptorDeLotes, interruptorDeLotes } from '@/services/inventory/importeDelLote'

const AHORA = new Date('2030-01-01T10:00:00.000Z')
const antes = (ms: number) => new Date(AHORA.getTime() - ms)
const despues = (ms: number) => new Date(AHORA.getTime() + ms)
const fila = (id: string, o: { loadedAt?: Date | null; boletoHasta?: Date | null } = {}) => ({
  id,
  loadedAt: o.loadedAt ?? null,
  boletoHasta: o.boletoHasta ?? null,
})
const LOTES_PIDE = [{ id: 'lotes', pideLaCarga: true }]
const LOTES_NO_PIDE = [{ id: 'lotes', pideLaCarga: false }]

describe('decidirModo (T11)', () => {
  it('el binario de F1 conoce sólo el interruptor «lotes»', () => {
    expect(INTERRUPTORES_QUE_CONOCE).toEqual(['lotes'])
  })

  // fila de la base × variable × boleto → acción y motivo
  it.each([
    ['con loadedAt y la variable pidiendo', fila('lotes', { loadedAt: antes(1) }), LOTES_PIDE, 'prendido', 'ya-cargado'],
    ['con loadedAt y sin la variable', fila('lotes', { loadedAt: antes(1) }), LOTES_NO_PIDE, 'prendido', 'ya-cargado'],
    [
      'con loadedAt, sin variable y con un boleto vigente (no recalcula)',
      fila('lotes', { loadedAt: antes(1), boletoHasta: despues(60_000) }),
      LOTES_NO_PIDE,
      'prendido',
      'ya-cargado',
    ],
    [
      'con loadedAt y un boleto vigente con la variable (no recalcula)',
      fila('lotes', { loadedAt: antes(1), boletoHasta: despues(60_000) }),
      LOTES_PIDE,
      'prendido',
      'ya-cargado',
    ],
    ['sin loadedAt, variable y boleto vigente', fila('lotes', { boletoHasta: despues(1) }), LOTES_PIDE, 'cargar', 'boleto-vigente'],
    ['sin loadedAt, variable y sin boleto', fila('lotes'), LOTES_PIDE, 'apagado', 'sin-boleto'],
    ['sin loadedAt, variable y boleto vencido', fila('lotes', { boletoHasta: antes(1) }), LOTES_PIDE, 'apagado', 'boleto-vencido'],
    ['el boleto que vence justo ahora ya venció', fila('lotes', { boletoHasta: AHORA }), LOTES_PIDE, 'apagado', 'boleto-vencido'],
    ['sin loadedAt, sin variable y boleto vigente', fila('lotes', { boletoHasta: despues(1) }), LOTES_NO_PIDE, 'apagado', 'sin-variable'],
    ['sin loadedAt, sin variable ni boleto (hoy, F1 en producción)', fila('lotes'), LOTES_NO_PIDE, 'apagado', 'sin-variable'],
  ])('%s → %s (%s)', (_caso, f, conocidos, accion, motivo) => {
    expect(decidirModo({ filas: [f], conocidos, ahora: AHORA })).toEqual({
      arranca: true,
      interruptores: [{ id: 'lotes', accion, motivo }],
    })
  })

  it('una fila que conoce y no está en la tabla cuenta como sin marca ni boleto: apagado', () => {
    expect(decidirModo({ filas: [], conocidos: LOTES_PIDE, ahora: AHORA })).toEqual({
      arranca: true,
      interruptores: [{ id: 'lotes', accion: 'apagado', motivo: 'sin-boleto' }],
    })
    expect(decidirModo({ filas: [], conocidos: LOTES_NO_PIDE, ahora: AHORA })).toEqual({
      arranca: true,
      interruptores: [{ id: 'lotes', accion: 'apagado', motivo: 'sin-variable' }],
    })
  })

  it('🔴 una fila que NO conoce, con loadedAt: no arranca y dice cuál (pase lo que pase con las que conoce)', () => {
    for (const lotes of [fila('lotes'), fila('lotes', { loadedAt: antes(1) }), fila('lotes', { boletoHasta: despues(1) })]) {
      expect(decidirModo({ filas: [lotes, fila('deuda', { loadedAt: antes(1) })], conocidos: LOTES_PIDE, ahora: AHORA })).toEqual({
        arranca: false,
        desconocidas: ['deuda'],
      })
    }
  })

  it('una fila que no conoce, SIN loadedAt (aunque traiga boleto), se ignora: no es de este binario y no está cargada', () => {
    expect(
      decidirModo({
        filas: [fila('lotes'), fila('deuda', { boletoHasta: despues(1) })],
        conocidos: LOTES_NO_PIDE,
        ahora: AHORA,
      }),
    ).toEqual({ arranca: true, interruptores: [{ id: 'lotes', accion: 'apagado', motivo: 'sin-variable' }] })
  })

  it('con dos interruptores conocidos, decide cada uno con su fila y su variable', () => {
    expect(
      decidirModo({
        filas: [fila('lotes', { loadedAt: antes(1) }), fila('otro', { boletoHasta: despues(1) })],
        conocidos: [
          { id: 'lotes', pideLaCarga: false },
          { id: 'otro', pideLaCarga: true },
        ],
        ahora: AHORA,
      }),
    ).toEqual({
      arranca: true,
      interruptores: [
        { id: 'lotes', accion: 'prendido', motivo: 'ya-cargado' },
        { id: 'otro', accion: 'cargar', motivo: 'boleto-vigente' },
      ],
    })
  })
})

describe('el arranque del servidor (T11)', () => {
  const archivo = path.join(__dirname, '../../../../src/server.ts')
  const fuente = ts.createSourceFile(archivo, fs.readFileSync(archivo, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)

  /** El cuerpo de `const startApplication = async (...) => { ... }` del nivel superior. */
  const cuerpo = (() => {
    for (const sentencia of fuente.statements) {
      if (!ts.isVariableStatement(sentencia)) continue
      for (const d of sentencia.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.name.text === 'startApplication' && d.initializer && ts.isArrowFunction(d.initializer))
          return d.initializer.body
      }
    }
    throw new Error('No encontré startApplication en src/server.ts')
  })()

  it('🔴 lo PRIMERO de startApplication (dentro de su try, para que un fallo siga el camino de siempre) es `await encenderAlArrancar(prisma, { variables: process.env })`', () => {
    if (!ts.isBlock(cuerpo)) throw new Error('startApplication no tiene cuerpo de bloque')
    const [intento] = cuerpo.statements
    if (!intento || !ts.isTryStatement(intento)) throw new Error('lo primero de startApplication ya no es su try')
    const primera = intento.tryBlock.statements[0]
    expect(primera?.getText(fuente).replace(/\s+/g, ' ')).toBe('await encenderAlArrancar(prisma, { variables: process.env })')
    // Y nada más del arranque la llama: una sola carga por intento de arranque.
    expect(fuente.getFullText().match(/encenderAlArrancar\(/g)).toHaveLength(1)
  })
})

/**
 * T11b: la transacción de la carga contra un Postgres de mentira. Contesta por el texto de cada sentencia: el candado, las filas de
 * `ValuationSwitch`, el reloj y el UPDATE que confirma. Guarda cada sentencia para poder decir qué se escribió.
 */
function baseDeMentira(filas: Array<{ id: string; loadedAt: Date | null; boletoHasta: Date | null }>) {
  const escrituras: string[] = []
  const tx = {
    $queryRaw: jest.fn(async (partes: TemplateStringsArray) => {
      const sql = partes.join('?')
      if (sql.includes('pg_advisory_xact_lock')) return [{ candado: '' }]
      if (sql.includes('UPDATE "ValuationSwitch"')) {
        escrituras.push(sql)
        return [{ loadedAt: AHORA }]
      }
      if (sql.includes('FROM "ValuationSwitch"')) return filas
      if (sql.includes('clock_timestamp() AS ahora')) return [{ ahora: AHORA }]
      throw new Error(`sentencia inesperada: ${sql}`)
    }),
    $executeRaw: jest.fn(async (partes: TemplateStringsArray) => {
      escrituras.push(partes.join('?'))
      return 0
    }),
  }
  const prisma = { $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>, _o?: unknown) => fn(tx)) }
  return { prisma: prisma as never as Parameters<typeof encenderAlArrancar>[0], transaccion: prisma.$transaction, escrituras }
}

describe('fijarModoDesdeLaBase: un proceso que no es el servidor fija la memoria y NUNCA carga (T11b, R32)', () => {
  const variableAntes = process.env.IMPORTE_DE_LOTES
  beforeEach(() => {
    fijarInterruptorDeLotes(null)
    process.env.IMPORTE_DE_LOTES = 'prendido'
  })
  afterAll(() => {
    if (variableAntes === undefined) delete process.env.IMPORTE_DE_LOTES
    else process.env.IMPORTE_DE_LOTES = variableAntes
    fijarInterruptorDeLotes(null)
  })

  it('🔴 con la variable «prendido» en el entorno y un boleto vigente: no carga ni escribe nada, y queda apagado', async () => {
    const base = baseDeMentira([fila('lotes', { boletoHasta: despues(60_000) })])
    const modos = await fijarModoDesdeLaBase(base.prisma)
    expect(base.escrituras).toEqual([])
    expect(modos).toEqual([{ id: 'lotes', modo: 'apagado', motivo: 'sin-variable', loadedAt: null }])
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })

  it('con loadedAt: la memoria queda prendida con esa fecha (y no escribe nada)', async () => {
    const cargada = antes(3_600_000)
    const base = baseDeMentira([fila('lotes', { loadedAt: cargada })])
    await fijarModoDesdeLaBase(base.prisma)
    expect(base.escrituras).toEqual([])
    expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt: cargada })
  })

  it('sin loadedAt (o sin la fila): la memoria queda apagada', async () => {
    fijarInterruptorDeLotes(antes(1))
    await fijarModoDesdeLaBase(baseDeMentira([fila('lotes')]).prisma)
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
    fijarInterruptorDeLotes(antes(1))
    await fijarModoDesdeLaBase(baseDeMentira([]).prisma)
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })

  it('una fila que no conoce, con loadedAt: lanza antes de tocar la memoria', async () => {
    const base = baseDeMentira([fila('lotes', { loadedAt: antes(1) }), fila('deuda', { loadedAt: antes(1) })])
    await expect(fijarModoDesdeLaBase(base.prisma)).rejects.toThrow(/no conoce «deuda»/)
    expect(base.escrituras).toEqual([])
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })

  it('lee con el candado EXCLUSIVO de la carga, en la misma transacción de 60 s y READ COMMITTED que el arranque', async () => {
    const base = baseDeMentira([fila('lotes')])
    await fijarModoDesdeLaBase(base.prisma)
    expect(base.transaccion).toHaveBeenCalledWith(expect.any(Function), TRANSACCION_DE_LA_CARGA)
  })
})

describe('encenderAlArrancar: los menores de la revisión (T11b)', () => {
  beforeEach(() => fijarInterruptorDeLotes(null))

  it('m1: la transacción de la carga pide READ COMMITTED explícito (no el nivel por omisión de la base)', async () => {
    expect(TRANSACCION_DE_LA_CARGA).toEqual({ timeout: 60_000, maxWait: 10_000, isolationLevel: 'ReadCommitted' })
    const base = baseDeMentira([fila('lotes')])
    await encenderAlArrancar(base.prisma, { variables: {} })
    expect(base.transaccion.mock.calls[0][1]).toMatchObject({ isolationLevel: 'ReadCommitted' })
  })

  it('m2: si la carga falla, el error queda en el log ANTES de relanzarlo (los primeros intentos del arranque no lo dicen)', async () => {
    const falla = new Error('la base no contesta')
    const prisma = { $transaction: jest.fn().mockRejectedValue(falla) } as never as Parameters<typeof encenderAlArrancar>[0]
    ;(logger.error as jest.Mock).mockClear()
    await expect(encenderAlArrancar(prisma, { variables: { IMPORTE_DE_LOTES: 'prendido' } })).rejects.toBe(falla)
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('la carga del encendido falló'),
      expect.objectContaining({ error: falla }),
    )
  })

  // m3: el valor exacto. Sólo «prendido», tal cual, pide la carga.
  it.each(['Prendido', 'PRENDIDO', 'true', '1', ' prendido', 'prendido ', ''])(
    'm3: IMPORTE_DE_LOTES=%j con un boleto vigente no pide la carga',
    async valor => {
      const base = baseDeMentira([fila('lotes', { boletoHasta: despues(60_000) })])
      const modos = await encenderAlArrancar(base.prisma, { variables: { IMPORTE_DE_LOTES: valor } })
      expect(base.escrituras).toEqual([])
      expect(modos).toEqual([{ id: 'lotes', modo: 'apagado', motivo: 'sin-variable', loadedAt: null }])
    },
  )

  it('m3 (control): con «prendido» exacto y el mismo boleto, sí carga y confirma', async () => {
    const base = baseDeMentira([fila('lotes', { boletoHasta: despues(60_000) })])
    const modos = await encenderAlArrancar(base.prisma, { variables: { IMPORTE_DE_LOTES: 'prendido' } })
    expect(base.escrituras).toHaveLength(2)
    expect(modos).toEqual([{ id: 'lotes', modo: 'prendido', motivo: 'cargo', loadedAt: AHORA }])
    expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt: AHORA })
  })
})
