/**
 * «Lotes con importe» (hz:77bc0e80:D41), F1, T11 — la decisión pura del modo al arrancar: con las filas de `ValuationSwitch`, los
 * interruptores que conoce el binario, si su variable pide la carga y el reloj de la base (ya con el candado), ¿no arranca, carga,
 * arranca prendido o arranca apagado, y por qué? La carga contra Postgres real va en
 * `tests/integration/inventory/lotesConImporte.carga.integration.test.ts`.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

import { decidirModo, INTERRUPTORES_QUE_CONOCE } from '@/services/inventory/cargaDelEncendido'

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
