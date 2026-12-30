/** Encargos: guardar, abrir, mandar y aprobar cuestan las mismas consultas con pocas piezas y con 20 llenas; la lista y el tablero, con 1 encargo y con 200. */
import { clienteQueCuenta } from '../exchanges/contarConsultas'

const contador = clienteQueCuenta()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  get default() {
    return contador.db
  },
}))

import { crearEncargo, guardarBorrador } from '@/services/workOrders/borrador.service'
import { aprobarPorPersonal, mandar } from '@/services/workOrders/cotizacion.service'
import { listarEncargos } from '@/services/workOrders/lista.service'
import { leerColumna, leerTablero } from '@/services/workOrders/tablero.service'
import { fichaDe } from '@/services/workOrders/vista'
import { alta, borrador, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'

describe('Encargos: consultas acotadas', () => {
  const { sucursal, persona, cliente, muchos, limpiar } = escenarioDeEncargos()
  afterAll(async () => {
    await limpiar()
    await contador.cerrar()
  })

  it('crear, guardar, abrir, mandar y aprobar no crecen con las piezas, los renglones ni los costos', async () => {
    const venueId = await sucursal()
    const actor = { staffId: await persona(venueId), verCostos: true, verLiga: true }
    const customerId = await cliente(venueId)
    const con = (piezas: number, renglones: number) =>
      borrador({
        pieces: Array.from({ length: piezas }, () =>
          pieza({
            lines: Array.from({ length: renglones }, () => ({ concept: 'Trabajo', quantity: 1, unitPrice: 1 })),
            costs: {
              markupPercent: 30,
              lines: Array.from({ length: 40 }, () => ({ concept: 'Material', quantity: 1, unit: 'g', unitCost: 1, extraPercent: 0 })),
            },
          }),
        ),
      })
    const medir = async (piezas: number, renglones: number) => {
      const cuesta = async <T>(que: () => Promise<T>) => {
        await contador.reiniciar()
        const r = await que()
        return [await contador.consultas(), r] as const
      }
      const [crear, ficha] = await cuesta(() => crearEncargo(venueId, alta(customerId, { draft: con(piezas, renglones) }), actor))
      const pieces = con(piezas, renglones).pieces.map((p, i) => ({ ...p, itemId: ficha.draft!.pieces[i].itemId }))
      const [guardar] = await cuesta(() =>
        guardarBorrador(venueId, ficha.id, { expectedVersion: 1, draft: borrador({ pieces: [...pieces.slice(1), pieza()] }) }, actor),
      )
      const [abrir, leida] = await cuesta(() => fichaDe(venueId, ficha.id, { verCostos: true, verLiga: true }))
      expect(leida.draft!.pieces).toHaveLength(piezas)
      const [manda] = await cuesta(() => mandar(venueId, ficha.id, 2, actor))
      const [aprueba, { items }] = await cuesta(() => aprobarPorPersonal(venueId, ficha.id, { expectedVersion: 3, quoteNumber: 1 }, actor))
      expect(items).toHaveLength(piezas)
      return { crear, guardar, abrir, manda, aprueba }
    }
    expect(await medir(20, 30)).toEqual(await medir(2, 1))
  })

  it('la lista, su búsqueda, el tablero y una columna no crecen con los encargos', async () => {
    const con = async (cuantos: number) => {
      const venueId = await sucursal()
      const etapas = await contador.db.workOrderStage.findMany({ where: { venueId }, orderBy: { position: 'asc' }, take: 10 })
      await muchos(venueId, cuantos, { piezas: 3 })
      for (const { id } of etapas) await muchos(venueId, cuantos, { stageId: id, piezas: 3 })
      const consultas: number[] = []
      for (const leer of [
        () => listarEncargos(venueId, { view: 'active', page: 1, pageSize: 100, sinContacto: false }),
        () => listarEncargos(venueId, { view: 'active', q: 'cliente', stageId: etapas[0].id, page: 1, pageSize: 100, sinContacto: false }),
        () => leerTablero(venueId),
        () => leerColumna(venueId, etapas[0].id, 1, 50),
      ]) {
        await contador.reiniciar()
        await leer()
        consultas.push(await contador.consultas())
      }
      expect((await leerTablero(venueId)).columns.map(c => c.total)).toEqual([cuantos, ...etapas.map(() => cuantos * 3), 0])
      return consultas
    }
    expect(await con(200)).toEqual(await con(1))
  })
})
