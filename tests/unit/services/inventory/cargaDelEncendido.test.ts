/**
 * «Lotes con importe» (hz:77bc0e80:D41), F1 y F1b — el arranque del servidor y la tarea de cada minuto. La carga contra Postgres real va
 * en `tests/integration/inventory/lotesConImporte.carga.integration.test.ts`.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

import logger from '@/config/logger'
import { EncendidoDeLotesJob } from '@/jobs/encendido-de-lotes.job'
import * as carga from '@/services/inventory/cargaDelEncendido'
import { fijarInterruptorDeLotes, interruptorDeLotes } from '@/services/inventory/importeDelLote'

const { fijarModoAlArrancar, INTERRUPTORES_QUE_CONOCE } = carga
const CARGADA = new Date('2030-01-01T10:00:00.000Z')

/** Una base que sólo sabe contestar las filas del interruptor: si alguien abriera una transacción o escribiera, truena. */
const baseCon = (filas: Array<{ id: string; loadedAt: Date | null }>) =>
  ({ $queryRaw: jest.fn().mockResolvedValue(filas) }) as never as Parameters<typeof fijarModoAlArrancar>[0]

beforeEach(() => {
  fijarInterruptorDeLotes(null)
  ;(logger.error as jest.Mock).mockClear()
})
afterAll(() => fijarInterruptorDeLotes(null))

describe('fijarModoAlArrancar: sólo lee', () => {
  it('este binario conoce sólo el interruptor «lotes»', () => {
    expect(INTERRUPTORES_QUE_CONOCE).toEqual(['lotes'])
  })

  it('deja en memoria lo que dice la base: con fecha, prendido; sin fecha o sin la fila, apagado', async () => {
    await fijarModoAlArrancar(baseCon([{ id: 'lotes', loadedAt: CARGADA }]))
    expect(interruptorDeLotes()).toEqual({ prendido: true, loadedAt: CARGADA })
    for (const filas of [[{ id: 'lotes', loadedAt: null }], []]) {
      await fijarModoAlArrancar(baseCon(filas))
      expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
    }
  })

  it('🔴 una fila que NO conoce, ya cargada: no arranca, lo dice UNA vez con 🚨 y no toca la memoria', async () => {
    const base = baseCon([
      { id: 'lotes', loadedAt: CARGADA },
      { id: 'deuda', loadedAt: CARGADA },
    ])
    await expect(fijarModoAlArrancar(base)).rejects.toThrow(/no conoce «deuda»/)
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect((logger.error as jest.Mock).mock.calls[0][0]).toMatch(/^🚨 Lotes con importe: este binario no conoce «deuda»/)
    expect(interruptorDeLotes()).toEqual({ prendido: false, loadedAt: null })
  })

  it('una fila que no conoce y no está cargada se ignora', async () => {
    await fijarModoAlArrancar(baseCon([{ id: 'deuda', loadedAt: null }]))
    expect(interruptorDeLotes().prendido).toBe(false)
  })

  it('si la base no contesta, LANZA: el servidor no arranca sin saber qué trae cargado', async () => {
    const falla = new Error('la base no contesta')
    const prisma = { $queryRaw: jest.fn().mockRejectedValue(falla) } as never as Parameters<typeof fijarModoAlArrancar>[0]
    await expect(fijarModoAlArrancar(prisma)).rejects.toBe(falla)
  })
})

describe('modoDeLotesEnTx: lo que usa quien toca lotes', () => {
  const { modoDeLotesEnTx } = jest.requireActual<typeof import('@/services/inventory/modoDeLotes')>('@/services/inventory/modoDeLotes')
  const tx = (loadedAt: Date | null) => ({ $queryRaw: jest.fn().mockResolvedValue([{ loadedAt }]) })

  it('🔴 con la memoria apagada le pregunta a la base cada vez, con la fila tomada', async () => {
    const base = tx(null)
    expect((await modoDeLotesEnTx(base as never)).prendido).toBe(false)
    expect((await modoDeLotesEnTx(base as never)).prendido).toBe(false)
    expect(base.$queryRaw).toHaveBeenCalledTimes(2)
    expect(base.$queryRaw.mock.calls[0][0].join('')).toMatch(/WHERE id = 'lotes' FOR SHARE$/)
  })

  it('en cuanto la base dice prendido, se queda sabido y ya no pregunta', async () => {
    const base = tx(CARGADA)
    expect(await modoDeLotesEnTx(base as never)).toEqual({ prendido: true, loadedAt: CARGADA })
    expect(await modoDeLotesEnTx(base as never)).toEqual({ prendido: true, loadedAt: CARGADA })
    expect(base.$queryRaw).toHaveBeenCalledTimes(1)
    expect(interruptorDeLotes().prendido).toBe(true)
  })
})

describe('lo capturado se revisa antes de abrir la transacción: si el modo cambió en medio, se revisa otra vez', () => {
  const { modoDeLotesEnTx, repetirSiCambioElModo } =
    jest.requireActual<typeof import('@/services/inventory/modoDeLotes')>('@/services/inventory/modoDeLotes')
  const tx = (loadedAt: Date | null) => ({ $queryRaw: jest.fn().mockResolvedValue([{ loadedAt }]) }) as never

  it('🔴 revisado apagado y la base ya dice prendido: repite la operación UNA vez, con el modo nuevo', async () => {
    const revisadoCon: boolean[] = []
    const operacion = async () => {
      const { prendido } = interruptorDeLotes()
      revisadoCon.push(prendido)
      await modoDeLotesEnTx(tx(CARGADA), prendido)
      return 'hecho'
    }
    expect(await repetirSiCambioElModo(operacion)).toBe('hecho')
    expect(revisadoCon).toEqual([false, true])
  })

  it('si el modo es el mismo, corre una sola vez; y cualquier otro error sale igual, sin repetir', async () => {
    const bien = jest.fn(async () => modoDeLotesEnTx(tx(null), false))
    expect(await repetirSiCambioElModo(bien)).toEqual({ prendido: false, loadedAt: null })
    expect(bien).toHaveBeenCalledTimes(1)
    const falla = new Error('no alcanza la existencia')
    const mal = jest.fn().mockRejectedValue(falla)
    await expect(repetirSiCambioElModo(mal)).rejects.toBe(falla)
    expect(mal).toHaveBeenCalledTimes(1)
  })
})

describe('la tarea de cada minuto', () => {
  const cargar = jest.spyOn(carga, 'cargarSiYaEsHora')
  afterEach(() => cargar.mockReset())
  afterAll(() => cargar.mockRestore())

  const tareaConEspia = () => {
    const tarea = new EncendidoDeLotesJob()
    return { tarea, alto: jest.spyOn(tarea, 'stop') }
  }

  it('apagado, sigue; ya prendido, se detiene', async () => {
    const { tarea, alto } = tareaConEspia()
    cargar.mockResolvedValueOnce(false)
    await tarea.tick()
    expect(alto).not.toHaveBeenCalled()
    cargar.mockResolvedValueOnce(true)
    await tarea.tick()
    expect(alto).toHaveBeenCalledTimes(1)
  })

  it('🔴 si la carga falla, lo dice con 🚨 y al minuto siguiente la vuelve a intentar', async () => {
    const { tarea, alto } = tareaConEspia()
    cargar.mockRejectedValueOnce(new Error('hay datos fuera de los límites'))
    await tarea.tick()
    expect((logger.error as jest.Mock).mock.calls[0][0]).toMatch(/^🚨 Lotes con importe/)
    expect(alto).not.toHaveBeenCalled()
    cargar.mockResolvedValueOnce(true)
    await tarea.tick()
    expect(cargar).toHaveBeenCalledTimes(2)
    expect(alto).toHaveBeenCalledTimes(1)
  })

  it('una carga que tarda más de un minuto no se encima con la siguiente', async () => {
    const { tarea } = tareaConEspia()
    let terminar!: (v: boolean) => void
    cargar.mockReturnValueOnce(new Promise<boolean>(r => (terminar = r)))
    const primera = tarea.tick()
    await tarea.tick()
    expect(cargar).toHaveBeenCalledTimes(1)
    terminar(false)
    await primera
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

  it('🔴 lo PRIMERO de startApplication (dentro de su try, para que un fallo siga el camino de siempre) es `await fijarModoAlArrancar(prisma)`', () => {
    if (!ts.isBlock(cuerpo)) throw new Error('startApplication no tiene cuerpo de bloque')
    const [intento] = cuerpo.statements
    if (!intento || !ts.isTryStatement(intento)) throw new Error('lo primero de startApplication ya no es su try')
    const primera = intento.tryBlock.statements[0]
    expect(primera?.getText(fuente).replace(/\s+/g, ' ')).toBe('await fijarModoAlArrancar(prisma)')
  })
})
