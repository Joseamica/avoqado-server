import cuid from 'cuid'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'
import * as activityAudit from '@/services/activityAudit.service'
import { leerAjustes } from '@/services/workOrders/ajustes.service'
import { crearEncargo, guardarBorrador, quitarCambio } from '@/services/workOrders/borrador.service'
import { aprobarPorLiga, aprobarPorPersonal, cancelar, mandar, moverFecha, otraLiga } from '@/services/workOrders/cotizacion.service'
import { historialDe } from '@/services/workOrders/historial.service'
import { leerColumna, leerTablero, moverPieza } from '@/services/workOrders/tablero.service'
import type { BorradorInput, TarjetaDelTablero } from '@/services/workOrders/tipos'
import prisma from '@/utils/prismaClient'
import { cruzar } from '../../__helpers__/candadosDePostgres'
import { alta, borrador, escenarioDeEncargos, pieza, reloj } from '../../__helpers__/encargos'

/** Encargos, bloque 1a-1: el tablero por etapa, mover una pieza y el historial. */
describe('Encargos: tablero e historial', () => {
  const { sucursal, ajustar, persona, cliente, mandar: enviar, aprobar, muchos, limpiar } = escenarioDeEncargos()
  let venueId = ''
  let customerId = ''
  let staffId = ''
  let etapas: string[] = []

  const dueno = () => ({ staffId, verCostos: true, verLiga: true })
  const encargo = (id: string) => prisma.workOrder.findUniqueOrThrow({ where: { id } })
  const laPieza = (id: string) => prisma.workOrderItem.findUniqueOrThrow({ where: { id } })
  const crear = (cambios: Partial<BorradorInput> = {}, donde = venueId, quien = customerId) =>
    crearEncargo(donde, alta(quien, { draft: borrador(cambios) }), dueno())
  /** Un encargo aprobado y sus piezas, en el orden de la cotización. */
  const aprobado = async (cambios: Partial<BorradorInput> = {}) => {
    const { id, draft } = await crear(cambios)
    await aprobar(id)
    return { id, piezas: draft!.pieces.map(p => p.itemId) }
  }
  const llamadas = (...titulos: string[]) => ({ pieces: titulos.map(title => pieza({ title })) })
  const guardar = async (id: string, cambios: Partial<BorradorInput>) =>
    guardarBorrador(venueId, id, { expectedVersion: (await encargo(id)).version, draft: borrador(cambios) }, dueno())
  const mover = (id: string, itemId: string, to: string, actor = dueno()) => moverPieza(venueId, id, itemId, to, actor)
  /** Deja vivas estas etapas, en este orden, y contesta sus ids. */
  const conEtapas = async (...nombres: string[]) => {
    const { stages } = await leerAjustes(venueId, { verCostos: false })
    await ajustar(venueId, { stages: nombres.map(name => ({ id: stages.find(e => e.name === name)?.id, name })) })
    return (await leerAjustes(venueId, { verCostos: false })).stages.map(e => e.id)
  }
  const columnas = async (donde = venueId) => (await leerTablero(donde)).columns
  const columna = async (key: string) => (await columnas()).find(c => c.key === key)!
  const quienes = (cards: TarjetaDelTablero[]) => cards.map(c => c.itemId ?? c.workOrderId)

  beforeAll(async () => {
    staffId = await persona()
  })
  beforeEach(async () => {
    venueId = await sucursal()
    customerId = await cliente(venueId)
    etapas = await conEtapas('Por empezar', 'En taller')
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })
  afterAll(limpiar)

  describe('las columnas', () => {
    it('vacío: Cotizado, cada etapa viva en su orden y Listo', async () => {
      expect(await columnas()).toEqual([
        { key: 'quoted', name: null, total: 0, cards: [] },
        { key: etapas[0], name: 'Por empezar', total: 0, cards: [] },
        { key: etapas[1], name: 'En taller', total: 0, cards: [] },
        { key: 'ready', name: null, total: 0, cards: [] },
      ])
      etapas = await conEtapas('En taller', 'Por empezar')
      expect((await columnas()).map(c => c.name)).toEqual([null, 'En taller', 'Por empezar', null])
    })

    it('en una sucursal que nunca configuró Encargos, el tablero y sus columnas contestan vacíos', async () => {
      const nueva = await sucursal()
      await prisma.workOrderStage.deleteMany({ where: { venueId: nueva } })
      await prisma.workOrderSettings.deleteMany({ where: { venueId: nueva } })
      expect(await columnas(nueva)).toEqual(['quoted', 'ready'].map(key => ({ key, name: null, total: 0, cards: [] })))
      for (const key of ['quoted', 'archived', 'ready', etapas[0]])
        expect(await leerColumna(nueva, key, 1, 20)).toEqual({ cards: [], total: 0, page: 1, pageSize: 20 })
    })

    it('cada tarjeta trae todo lo del contrato: un renglón por encargo cotizado y uno por pieza en las etapas', async () => {
      const cotizado = await crear({ ...llamadas('Reloj', 'Correa'), promisedOn: '2100-02-14', promisedTime: '18:30' })
      const { id, piezas } = await aprobado({ ...llamadas('Anillo', 'Dije'), promisedOn: '2100-03-01' })
      await guardar(id, llamadas('Otra cosa'))
      await mover(id, piezas[1], 'ready')
      const comun = {
        stageName: null,
        workOrderId: id,
        folio: 'E-0002',
        customerName: 'Cliente Prueba',
        pieces: 2,
        changePending: true,
        when: null,
        depositMissing: false,
      }
      expect((await columnas()).map(c => c.cards)).toEqual([
        [
          {
            stageName: null,
            workOrderId: cotizado.id,
            itemId: null,
            folio: 'E-0001',
            customerName: 'Cliente Prueba',
            title: 'Reloj',
            pieces: 2,
            promisedOn: '2100-02-14',
            promisedTime: '18:30',
            changePending: false,
            when: null,
          },
        ],
        [{ ...comun, itemId: piezas[0], title: 'Anillo', promisedOn: '2100-03-01', promisedTime: null }],
        [],
        [{ ...comun, itemId: piezas[1], title: 'Dije', promisedOn: '2100-03-01', promisedTime: null }],
      ])
    })

    it('«when» es de ESA pieza: tarde sólo la que falta; la de hoy, hasta en «Listo»', async () => {
      // En Kiritimati ya es día 31 (0:30); para el servidor y para UTC sigue siendo 30.
      reloj('2026-12-30T10:30:00.000Z')
      venueId = await sucursal('Pacific/Kiritimati')
      customerId = await cliente(venueId)
      etapas = await conEtapas('Por empezar')
      const atrasado = await aprobado({ ...llamadas('Falta', 'Hecha'), promisedOn: '2026-12-30' })
      const deHoy = await aprobado({ ...llamadas('Falta', 'Hecha'), promisedOn: '2026-12-31' })
      for (const { id, piezas } of [atrasado, deHoy]) await mover(id, piezas[1], 'ready')
      await crear({ promisedOn: '2026-12-30' })

      const salen = (cards: TarjetaDelTablero[]) => cards.map(c => [c.itemId, c.when])
      expect((await columnas()).map(c => salen(c.cards))).toEqual([
        [[null, null]],
        [
          [atrasado.piezas[0], 'late'],
          [deHoy.piezas[0], 'today'],
        ],
        [
          [atrasado.piezas[1], null],
          [deHoy.piezas[1], 'today'],
        ],
      ])
      expect(salen((await leerColumna(venueId, etapas[0], 1, 20)).cards)).toEqual([
        [atrasado.piezas[0], 'late'],
        [deHoy.piezas[0], 'today'],
      ])
    })

    it('un cotizado sale con el título y la entrega de lo que se mandó, no de su borrador nuevo', async () => {
      const { id } = await crear({ ...llamadas('Mandada'), promisedOn: '2100-01-01' })
      await enviar(id)
      await guardar(id, { ...llamadas('Borrador'), promisedOn: '2100-01-02' })
      expect((await columna('quoted')).cards).toMatchObject([{ title: 'Mandada', promisedOn: '2100-01-01' }])
    })

    it('sólo entra lo vivo: ni cancelados, ni entregados, ni piezas retiradas, ni las que sólo trae un cambio', async () => {
      const [cancelado, entregado, sigue] = [await aprobado(), await aprobado(), await aprobado(llamadas('Sigue', 'Se va'))]
      await cancelar(venueId, cancelado.id, { expectedVersion: 2, reason: 'Ya no' }, dueno())
      await prisma.workOrder.update({ where: { id: entregado.id }, data: { status: 'DELIVERED' } })
      const cotizado = await crear()
      await cancelar(venueId, cotizado.id, { expectedVersion: 1, reason: 'Ya no' }, dueno())
      await guardar(sigue.id, { pieces: [pieza({ itemId: sigue.piezas[0] })] })
      await aprobar(sigue.id)
      await guardar(sigue.id, { pieces: [pieza({ itemId: sigue.piezas[0] }), pieza({ title: 'Nueva' })] })
      const tablero = await columnas()
      expect(tablero.map(c => c.total)).toEqual([0, 1, 0, 0])
      expect(quienes(tablero.flatMap(c => c.cards))).toEqual([sigue.piezas[0]])
      // Un cancelado conserva sus piezas vivas: lo que lo saca es su estado.
      expect(await laPieza(cancelado.piezas[0])).toMatchObject({ addedAt: expect.any(Date), removedAt: null })
    })

    it('45 piezas en una etapa: total 45, 20 tarjetas, y las tres páginas suman las 45 sin repetir', async () => {
      const todas = await muchos(venueId, 3, { stageId: etapas[0], piezas: 15 })
      const { columns, pageSize } = await leerTablero(venueId)
      const primera = columns.find(c => c.key === etapas[0])!
      // «Cargar más» pide las que siguen de a las mismas que ya trajo el tablero.
      expect([primera.total, primera.cards.length, pageSize]).toEqual([45, 20, 20])
      const paginas = await Promise.all([1, 2, 3, 4].map(n => leerColumna(venueId, etapas[0], n, pageSize)))
      expect(paginas.map(p => [p.cards.length, p.total, p.page, p.pageSize])).toEqual([
        [20, 45, 1, 20],
        [20, 45, 2, 20],
        [5, 45, 3, 20],
        [0, 45, 4, 20],
      ])
      expect(paginas[0].cards).toEqual(primera.cards)
      const vistas = quienes(paginas.flatMap(p => p.cards))
      expect([...vistas].sort()).toEqual([...todas].sort())
      // Todas empatan en entrega, y las de un encargo también en folio: el folio más nuevo primero y luego la pieza.
      const folio = new Map(paginas.flatMap(p => p.cards.map(c => [c.itemId!, c.folio])))
      expect(vistas).toEqual([...vistas].sort((a, b) => folio.get(b)!.localeCompare(folio.get(a)!) || (a < b ? -1 : 1)))
    })

    it('por entrega, sin fecha al final; y una columna trae a lo más 50, pida lo que pida', async () => {
      await muchos(venueId, 51)
      const [tarde, pronto] = [await crear({ promisedOn: '2100-02-01' }), await crear({ promisedOn: '2100-01-01' })]
      const { cards, total, pageSize } = await leerColumna(venueId, 'quoted', 1, 100_000)
      expect([cards.length, total, pageSize]).toEqual([50, 53, 50])
      expect(quienes(cards).slice(0, 2)).toEqual([pronto.id, tarde.id])
      expect(cards[2].folio).toBe('E-0051')
    })

    it('25 etapas archivadas con piezas siguen siendo una sola columna, y cada tarjeta dice su etapa', async () => {
      const nombres = Array.from({ length: 25 }, (_, i) => `Archivada ${i + 1}`)
      const piezas = await muchos(venueId, 25, { stageId: etapas[0] })
      const archivadas = await prisma.workOrderStage.createManyAndReturn({
        data: nombres.map(name => ({ venueId, name, position: 0, archivedAt: new Date() })),
      })
      for (const [i, id] of piezas.entries()) await prisma.workOrderItem.update({ where: { id }, data: { stageId: archivadas[i].id } })
      // Lista manda sobre archivada.
      await prisma.workOrderItem.update({ where: { id: piezas[0] }, data: { readyAt: new Date() } })
      const tablero = await columnas()
      expect(tablero.map(c => [c.key, c.total])).toEqual([
        ['quoted', 0],
        [etapas[0], 0],
        [etapas[1], 0],
        ['archived', 24],
        ['ready', 1],
      ])
      const pagina = await leerColumna(venueId, 'archived', 2, 20)
      const deCual = [...tablero[3].cards, ...pagina.cards].map(c => [c.itemId, c.stageName])
      expect(new Map(deCual as [string, string][])).toEqual(new Map(piezas.slice(1).map((id, i) => [id, nombres[i + 1]])))
      expect(tablero[4].cards[0].stageName).toBeNull()
      // La archivada, por su id, ya no es una columna.
      expect(await leerColumna(venueId, archivadas[3].id, 1, 20)).toEqual({ cards: [], total: 0, page: 1, pageSize: 20 })
    })

    it('un encargo de otra sucursal nunca sale', async () => {
      await aprobado()
      await crear()
      const otra = await sucursal()
      expect((await columnas(otra)).map(c => c.total)).toEqual([0, 0, 0])
      for (const key of ['quoted', etapas[0], 'ready', 'archived'])
        expect(await leerColumna(otra, key, 1, 20)).toMatchObject({ cards: [], total: 0 })
    })
  })

  describe('mover una pieza', () => {
    it('de etapa a etapa, a «Listo» y de regreso, sin cambiar la versión del encargo', async () => {
      const { id, piezas } = await aprobado(llamadas('Una', 'Otra'))
      const antes = await encargo(id)
      const quieta = await laPieza(piezas[1])
      const ficha = await mover(id, piezas[0], etapas[1])
      expect(ficha.items).toEqual([
        { id: piezas[0], title: 'Una', stageId: etapas[1], ready: false },
        { id: piezas[1], title: 'Otra', stageId: etapas[0], ready: false },
      ])

      const desde = Date.now()
      expect((await mover(id, piezas[0], 'ready')).items[0]).toMatchObject({ stageId: etapas[1], ready: true })
      expect((await laPieza(piezas[0])).readyAt!.getTime()).toBeGreaterThanOrEqual(desde)
      expect((await mover(id, piezas[0], etapas[0])).items[0]).toMatchObject({ stageId: etapas[0], ready: false })
      // De «Listo» se puede regresar a la misma etapa de la que salió.
      await mover(id, piezas[0], 'ready')
      expect((await mover(id, piezas[0], etapas[0])).items[0]).toMatchObject({ stageId: etapas[0], ready: false })
      expect((await laPieza(piezas[0])).readyAt).toBeNull()

      expect(await encargo(id)).toEqual(antes)
      expect(await laPieza(piezas[1])).toEqual(quieta)
    })

    it('dos movimientos seguidos: queda el último y los dos salen en el historial, con los nombres de ese momento', async () => {
      const { id, piezas } = await aprobado(llamadas('Anillo'))
      const otra = { staffId: await persona(), verCostos: false, verLiga: true }
      await prisma.staff.update({ where: { id: otra.staffId }, data: { firstName: 'Otra', lastName: 'Persona' } })
      await mover(id, piezas[0], etapas[1])
      await mover(id, piezas[0], 'ready', otra)
      await mover(id, piezas[0], etapas[0])
      await ajustar(venueId, { stages: etapas.map((e, i) => ({ id: e, name: `Con otro nombre ${i}` })) })
      expect((await columna(etapas[0])).cards).toHaveLength(1)
      const { events } = await historialDe(venueId, id, 1, 50)
      const comun = { folio: 'E-0001', quoteNumber: 1, piece: 'Anillo' }
      // `null` es «Listo»: no es una etapa y nadie le puso nombre.
      expect(events.slice(0, 3).map(({ id: _id, ...paso }) => paso)).toEqual([
        {
          action: 'WORK_ORDER_PIECE_MOVED',
          at: expect.any(String),
          by: 'Persona Prueba',
          data: { ...comun, from: null, to: 'Por empezar' },
        },
        { action: 'WORK_ORDER_PIECE_MOVED', at: expect.any(String), by: 'Otra Persona', data: { ...comun, from: 'En taller', to: null } },
        {
          action: 'WORK_ORDER_PIECE_MOVED',
          at: expect.any(String),
          by: 'Persona Prueba',
          data: { ...comun, from: 'Por empezar', to: 'En taller' },
        },
      ])
    })

    it('a donde ya está no cambia nada ni deja paso', async () => {
      const { id, piezas } = await aprobado()
      const [quieta, pasos] = [await laPieza(piezas[0]), await prisma.activityLog.count({ where: { entityId: id } })]
      expect((await mover(id, piezas[0], etapas[0])).items[0]).toMatchObject({ stageId: etapas[0], ready: false })
      expect(await laPieza(piezas[0])).toEqual(quieta)
      await mover(id, piezas[0], 'ready')
      const lista = await laPieza(piezas[0])
      await mover(id, piezas[0], 'ready')
      expect(await laPieza(piezas[0])).toEqual(lista)
      expect(await prisma.activityLog.count({ where: { entityId: id } })).toBe(pasos + 1)
    })

    it('a una etapa archivada → 409 WORK_ORDER_STAGE_ARCHIVED, y de una archivada sí se saca', async () => {
      const { id, piezas } = await aprobado()
      const [archivada, viva] = etapas
      await conEtapas('En taller')
      expect((await columna('archived')).cards).toMatchObject([{ itemId: piezas[0], stageName: 'Por empezar' }])
      await mover(id, piezas[0], 'ready')
      const antes = await laPieza(piezas[0])
      // También la suya: de «Listo» no regresa a una etapa que ya no está.
      await expect(mover(id, piezas[0], archivada)).rejects.toMatchObject({
        statusCode: 409,
        code: 'WORK_ORDER_STAGE_ARCHIVED',
        message: 'Esa etapa ya no se usa. Elige otra.',
      })
      expect(await laPieza(piezas[0])).toEqual(antes)
      expect((await mover(id, piezas[0], viva)).items).toMatchObject([{ stageId: viva, ready: false }])
      expect((await columnas()).map(c => c.key)).toEqual(['quoted', viva, 'ready'])
    })

    it('una etapa que no es de esta sucursal → 400; una pieza que no está en lo acordado → 404', async () => {
      const { id, piezas } = await aprobado(llamadas('Sigue', 'Se va'))
      const otra = await sucursal()
      const [ajena] = await prisma.workOrderStage.findMany({ where: { venueId: otra }, take: 1 })
      for (const to of [ajena.id, 'no-existe', 'quoted', 'archived'])
        await expect(mover(id, piezas[0], to)).rejects.toMatchObject({
          statusCode: 400,
          message: 'Esa etapa ya no existe. Recarga la página.',
        })

      await guardar(id, { pieces: [pieza({ itemId: piezas[0] })] })
      await aprobar(id)
      const { draft } = await guardar(id, { pieces: [pieza({ itemId: piezas[0] }), pieza({ title: 'Nueva' })] })
      const deOtro = await aprobado()
      for (const itemId of [piezas[1], draft!.pieces[1].itemId, deOtro.piezas[0], 'no-existe'])
        await expect(mover(id, itemId, etapas[1])).rejects.toMatchObject({
          statusCode: 404,
          code: 'WORK_ORDER_NOT_FOUND',
          message: 'Esa pieza ya no está en el encargo. Vuelve a abrirlo.',
        })
      await expect(moverPieza(otra, id, piezas[0], etapas[1], dueno())).rejects.toMatchObject({ statusCode: 404 })
      expect(await prisma.activityLog.count({ where: { venueId, action: 'WORK_ORDER_PIECE_MOVED' } })).toBe(0)
    })

    it('de un encargo cotizado, cancelado o entregado → 409', async () => {
      const { id, draft } = await crear()
      const { itemId } = draft!.pieces[0]
      for (const to of [etapas[1], 'ready'])
        await expect(mover(id, itemId, to)).rejects.toMatchObject({
          statusCode: 409,
          message: 'Este encargo todavía no está aprobado. Sus piezas se mueven cuando se apruebe.',
        })
      expect(await laPieza(itemId)).toMatchObject({ stageId: null, readyAt: null })
      await aprobar(id)
      for (const status of ['CANCELLED', 'DELIVERED'] as const) {
        await prisma.workOrder.update({ where: { id }, data: { status } })
        await expect(mover(id, itemId, etapas[1])).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED' })
      }
    })

    it('si la bitácora falla, la pieza no se mueve', async () => {
      const { id, piezas } = await aprobado()
      const antes = await laPieza(piezas[0])
      jest.spyOn(activityAudit, 'writeLegacyActivityAuditTx').mockRejectedValueOnce(new Error('sin bitácora'))
      await expect(mover(id, piezas[0], etapas[1])).rejects.toThrow('sin bitácora')
      expect(await laPieza(piezas[0])).toEqual(antes)
    })
  })

  describe('mover al mismo tiempo que otra cosa', () => {
    const TOMAR = /"WorkOrder".*FOR UPDATE/
    const o = <T>(p: Promise<T>) => p.catch(e => e)

    /** Aprobado con dos piezas y un cambio que quita la segunda. */
    const conCambio = async () => {
      const { id, piezas } = await aprobado(llamadas('Sigue', 'Se va'))
      await guardar(id, { pieces: [pieza({ itemId: piezas[0], title: 'Sigue' })] })
      const { version } = await encargo(id)
      return {
        id,
        piezas,
        apruebaElCambio: () => aprobarPorPersonal(venueId, id, { expectedVersion: version, quoteNumber: 2 }, dueno()),
      }
    }

    it('contra aprobar: si aprobar entra primero, la pieza que se quitó ya no se mueve', async () => {
      const { id, piezas, apruebaElCambio } = await conCambio()
      const [, movida] = await cruzar(prisma, apruebaElCambio, () => o(mover(id, piezas[1], etapas[1])), TOMAR)
      expect(movida).toMatchObject({ statusCode: 404, code: 'WORK_ORDER_NOT_FOUND' })
      expect(await laPieza(piezas[1])).toMatchObject({ stageId: etapas[0], removedAt: expect.any(Date) })
    })

    it('contra aprobar: si mover entra primero, la que sigue conserva su etapa nueva', async () => {
      const { id, piezas, apruebaElCambio } = await conCambio()
      const [, ficha] = await cruzar(prisma, () => mover(id, piezas[0], etapas[1]), apruebaElCambio, TOMAR)
      expect(ficha.items).toEqual([{ id: piezas[0], title: 'Sigue', stageId: etapas[1], ready: false }])
      const { events } = await historialDe(venueId, id, 1, 2)
      expect(events.map(e => [e.action, e.data.quoteNumber])).toEqual([
        ['WORK_ORDER_APPROVED', 2],
        ['WORK_ORDER_PIECE_MOVED', 1],
      ])
    })

    it('contra archivar la etapa: si archivar entra primero, mover espera y contesta que ya no se usa', async () => {
      const { id, piezas } = await aprobado()
      const [, movida] = await cruzar(
        prisma,
        () => ajustar(venueId, { stages: [{ id: etapas[0], name: 'Por empezar' }] }),
        () => o(mover(id, piezas[0], etapas[1])),
        /"WorkOrderSettings".*FOR SHARE/,
      )
      expect(movida).toMatchObject({ statusCode: 409, code: 'WORK_ORDER_STAGE_ARCHIVED' })
      expect(await laPieza(piezas[0])).toMatchObject({ stageId: etapas[0] })
    })

    it('contra archivar la etapa: si mover entra primero, archivar espera y la pieza sale en «Etapas archivadas»', async () => {
      const { id, piezas } = await aprobado()
      await cruzar(
        prisma,
        () => mover(id, piezas[0], etapas[1]),
        () => ajustar(venueId, { stages: [{ id: etapas[0], name: 'Por empezar' }] }),
        /"WorkOrderSettings".*FOR UPDATE/,
      )
      expect((await columna('archived')).cards).toMatchObject([{ itemId: piezas[0], stageName: 'En taller' }])
    })

    it('contra cancelar: si cancelar entra primero → 409 WORK_ORDER_CLOSED; si mover entra primero, los dos quedan', async () => {
      const cancelarlo = (id: string) => cancelar(venueId, id, { expectedVersion: 2, reason: 'Ya no' }, dueno())
      const uno = await aprobado()
      const [, movida] = await cruzar(
        prisma,
        () => cancelarlo(uno.id),
        () => o(mover(uno.id, uno.piezas[0], etapas[1])),
        TOMAR,
      )
      expect(movida).toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED' })
      expect(await laPieza(uno.piezas[0])).toMatchObject({ stageId: etapas[0] })

      const dos = await aprobado()
      const [, cancelado] = await cruzar(
        prisma,
        () => mover(dos.id, dos.piezas[0], etapas[1]),
        () => cancelarlo(dos.id),
        TOMAR,
      )
      expect(cancelado).toMatchObject({ status: 'CANCELLED', items: [{ stageId: etapas[1] }] })
    })

    it('dos personas mueven la misma pieza: gana la última y las dos quedan en el historial, una detrás de otra', async () => {
      const { id, piezas } = await aprobado()
      await cruzar(
        prisma,
        () => mover(id, piezas[0], etapas[1]),
        () => mover(id, piezas[0], 'ready'),
        TOMAR,
      )
      const { events } = await historialDe(venueId, id, 1, 2)
      expect(events.map(e => [e.data.from, e.data.to])).toEqual([
        ['En taller', null],
        ['Por empezar', 'En taller'],
      ])
    })
  })

  describe('el historial', () => {
    it('lo más nuevo primero, con quién: la persona, «Cliente» si fue por la liga, y nadie si fue la cuenta maestra', async () => {
      const { id } = await crear({ promisedOn: '2100-01-01' })
      await mandar(venueId, id, 1, dueno())
      const { publicToken } = await encargo(id)
      await aprobarPorLiga(publicToken, { quoteNumber: 1, name: 'Quien Aprueba' }, { ip: '203.0.113.7' })
      await moverFecha(
        venueId,
        id,
        { expectedVersion: 3, promisedOn: '2100-01-02', promisedTime: '10:00' },
        {
          staffId: MASTER_ADMIN_PRINCIPAL_ID,
          verCostos: true,
          verLiga: true,
        },
      )
      const comun = { folio: 'E-0001', quoteNumber: 1 }
      const { events, total } = await historialDe(venueId, id, 1, 50)
      expect(total).toBe(4)
      expect(events.map(e => [e.action, e.by, e.data])).toEqual([
        [
          'WORK_ORDER_DATE_CHANGED',
          null,
          {
            ...comun,
            before: { promisedOn: '2100-01-01', promisedTime: null },
            after: { promisedOn: '2100-01-02', promisedTime: '10:00' },
          },
        ],
        ['WORK_ORDER_APPROVED', 'Cliente', { ...comun, via: 'LINK', name: 'Quien Aprueba' }],
        ['WORK_ORDER_QUOTE_SENT', 'Persona Prueba', comun],
        ['WORK_ORDER_CREATED', 'Persona Prueba', comun],
      ])
      for (const { at } of events) expect(at).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/)
    })

    it('nunca trae la llave de la liga, costos ni rutas, aunque un paso los llegara a guardar', async () => {
      // Con punto: un id o los milisegundos de la hora podrían traer «777» por casualidad.
      const costs = { markupPercent: 30, lines: [{ concept: 'Oro', quantity: 1, unit: 'g', unitCost: 77.77, extraPercent: 0 }] }
      const { id } = await crear({ pieces: [pieza({ costs })] })
      await mandar(venueId, id, 1, dueno())
      await otraLiga(venueId, id, 2, dueno())
      await guardar(id, { pieces: [pieza({ costs })] })
      await quitarCambio(venueId, id, 4, dueno())
      await prisma.activityLog.create({
        data: {
          venueId,
          action: 'WORK_ORDER_QUOTE_SENT',
          entity: 'WorkOrder',
          entityId: id,
          data: {
            ...{ folio: 'E-0001', publicToken: 'secreto', costs: 77.77, path: 'private/x', previewUrl: 'https://x', unknownStaffId: 'u' },
            before: { promisedOn: null, publicToken: 'secreto', lines: [{ unitCost: 77.77 }] },
          },
        },
      })
      const { events, total } = await historialDe(venueId, id, 1, 50)
      expect(total).toBe(6)
      expect(events[0].data).toEqual({ folio: 'E-0001', before: { promisedOn: null } })
      const { publicToken } = await encargo(id)
      for (const secreto of ['secreto', publicToken, '77.77', 'private/', 'https:', 'unknownStaffId', 'ipAddress'])
        expect(JSON.stringify(events)).not.toContain(secreto)
    })

    it('por páginas de a lo más 100, sin repetir; el de otra sucursal → 404', async () => {
      const { id } = await crear()
      // Todos a la misma hora y guardados en otro orden que el de sus ids: el orden no puede depender de la suerte.
      const createdAt = new Date()
      const pasos = Array.from({ length: 101 }, () => cuid())
        .sort()
        .map((llave, i) => ({ id: llave, data: { quoteNumber: i } }))
      await prisma.activityLog.createMany({
        data: [...pasos.filter((_, i) => i % 2), ...pasos.filter((_, i) => i % 2 === 0)].map(p => ({
          ...p,
          ...{ venueId, action: 'WORK_ORDER_DRAFT_SAVED', entity: 'WorkOrder', entityId: id, createdAt },
        })),
      })
      const { events, total } = await historialDe(venueId, id, 1, 100_000)
      expect([events.length, total]).toEqual([100, 102])
      const enPaginas = [
        await historialDe(venueId, id, 1, 51),
        await historialDe(venueId, id, 2, 51),
        await historialDe(venueId, id, 3, 51),
      ]
      expect(enPaginas.map(p => [p.events.length, p.total])).toEqual([
        [51, 102],
        [51, 102],
        [0, 102],
      ])
      // Cada paso con su id: si otro entra entre dos páginas, el panel reconoce el que le llega repetido.
      const guardados = await prisma.activityLog.findMany({ where: { entityId: id }, select: { id: true }, take: 102 })
      expect(new Set(enPaginas.flatMap(p => p.events.map(e => e.id)))).toEqual(new Set(guardados.map(g => g.id)))
      const enOrden = enPaginas.flatMap(p => p.events).filter(e => e.action === 'WORK_ORDER_DRAFT_SAVED')
      expect(enOrden.map(e => e.data.quoteNumber)).toEqual(pasos.map(p => p.data.quoteNumber).reverse())
      const otra = await sucursal()
      for (const [donde, cual] of [
        [otra, id],
        [venueId, 'no-existe'],
      ])
        await expect(historialDe(donde, cual, 1, 50)).rejects.toMatchObject({ statusCode: 404, code: 'WORK_ORDER_NOT_FOUND' })
    })
  })
})
