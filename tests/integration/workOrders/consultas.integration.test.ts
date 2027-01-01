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
import { leerEncargoPublico } from '@/services/workOrders/publico.service'
import { leerColumna, leerTablero } from '@/services/workOrders/tablero.service'
import { fichaDe } from '@/services/workOrders/vista'
import { alta, borrador, cerrar, cuentaDeEncargo, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'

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

  const cuesta = async (que: () => Promise<unknown>) => {
    await contador.reiniciar()
    await que()
    return contador.consultas()
  }

  it('el dinero de la ficha y de la liga no crece con los abonos, y sin nada aprobado la ficha no lo lee', async () => {
    const venueId = await sucursal()
    const actor = { staffId: await persona(venueId), verCostos: true, verLiga: true }
    const con = async (abonos: number) => {
      const { id } = await crearEncargo(venueId, alta(await cliente(venueId), { draft: borrador({ depositAmount: 0 }) }), actor)
      const ficha = () => cuesta(() => fichaDe(venueId, id, actor))
      const antes = await ficha()
      await mandar(venueId, id, 1, actor)
      await aprobarPorPersonal(venueId, id, { expectedVersion: 2, quoteNumber: 1 }, actor)
      const encargo = await contador.db.workOrder.findUniqueOrThrow({ where: { id } })
      const suyos = Array.from({ length: abonos }, () => ({ importe: 1, cuando: new Date() }))
      await cuentaDeEncargo(encargo, { total: 100, abonos: suyos })
      return { antes, despues: await ficha(), liga: await cuesta(() => leerEncargoPublico(encargo.publicToken)) }
    }
    const pocos = await con(1)
    expect(await con(40)).toEqual(pocos)
    // Las que hacía antes de que dijera el dinero.
    expect(pocos.antes).toBe(12)
  })

  it('cuáles cuentas puede haber facturado el contador cuesta lo mismo con tres que con una, y nada a quien no factura', async () => {
    const venueId = await sucursal()
    await contador.db.venue.update({ where: { id: venueId }, data: { seatCapExempt: true } })
    const quien = { staffId: await persona(venueId), verCostos: false, verLiga: true }
    const { id } = await crearEncargo(venueId, alta(await cliente(venueId)), quien)
    await mandar(venueId, id, 1, quien)
    await aprobarPorPersonal(venueId, id, { expectedVersion: 2, quoteNumber: 1 }, quien)
    const encargo = await contador.db.workOrder.findUniqueOrThrow({ where: { id } })
    const cuando = new Date()
    const { orderNumber } = await cuentaDeEncargo(encargo, { total: 100, abonos: [{ importe: 100, cuando }], pagadaEn: cuando })
    const ficha = (facturar: boolean) => cuesta(() => fichaDe(venueId, id, { ...quien, facturar }))
    const conUna = [await ficha(false), await ficha(true)]
    for (const n of [2, 3]) {
      const otra = { venueId, workOrderId: id, orderNumber: `${orderNumber}-${n}`, contratoDePrecio: 'IVA_INCLUIDO' as const }
      const { id: suya } = await contador.db.order.create({ data: { ...otra, subtotal: 50, taxAmount: 0, total: 50 } })
      await cerrar(suya, cuando)
    }
    const { money } = await fichaDe(venueId, id, { ...quien, facturar: true })
    expect(money!.accounts.map(c => c.canMarkInvoiced)).toEqual([true, true, true])
    expect([await ficha(false), await ficha(true)]).toEqual(conUna)
    // Dos para saber si el negocio tiene la función y una por todas las facturas.
    expect(conUna[1] - conUna[0]).toBe(3)
  })

  it('20 encargos con cuenta y abonos cuestan en la lista y en el tablero lo mismo que uno; puros cotizados, ninguna de más', async () => {
    const con = async (cuantos: number) => {
      const venueId = await sucursal()
      const [{ id: stageId }] = await contador.db.workOrderStage.findMany({ where: { venueId }, orderBy: { position: 'asc' }, take: 1 })
      await muchos(venueId, 1)
      const lista = (view: 'all' | 'owed') => () => listarEncargos(venueId, { view, page: 1, pageSize: 20, sinContacto: false })
      const cotizados = [await cuesta(lista('all')), await cuesta(() => leerTablero(venueId))]
      await muchos(venueId, cuantos, { stageId })
      const aprobados = { venueId, status: 'ACCEPTED' as const }
      for (const encargo of await contador.db.workOrder.findMany({ where: aprobados, take: cuantos }))
        await cuentaDeEncargo(encargo, { total: 100, abonos: [{ importe: 10, cuando: new Date() }] })
      const conDinero = [await cuesta(lista('all')), await cuesta(() => leerTablero(venueId))]
      await contador.db.workOrder.updateMany({
        where: aprobados,
        data: { status: 'DELIVERED', deliveredAt: new Date(), creditDueOn: new Date() },
      })
      return { cotizados, conDinero: [...conDinero, await cuesta(lista('owed'))] }
    }
    const uno = await con(1)
    expect(await con(20)).toEqual(uno)
    // El encargo, su cotización, sus cuentas y sus cobros: una vez por página.
    expect(uno.conDinero[0]).toBe(uno.cotizados[0] + 4)
  })
})
