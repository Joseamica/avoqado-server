import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'
import { cancelarSchema } from '@/schemas/dashboard/workOrder.schema'
import * as activityAudit from '@/services/activityAudit.service'
import { leerAjustes } from '@/services/workOrders/ajustes.service'
import { crearEncargo, guardarBorrador, quitarCambio } from '@/services/workOrders/borrador.service'
import { aprobarPorLiga, aprobarPorPersonal, cancelar, mandar, moverFecha, otraLiga } from '@/services/workOrders/cotizacion.service'
import { estadoDeCotizacion } from '@/services/workOrders/reglas'
import type { BorradorInput } from '@/services/workOrders/tipos'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import { cruzar } from '../../__helpers__/candadosDePostgres'
import { alta, borrador, escenarioDeEncargos, pieza, reloj } from '../../__helpers__/encargos'

/**
 * Encargos, bloque 1a-1: mandar, aprobar (el personal o el cliente desde su liga), mover la fecha, otra liga y cancelar. Vencer va
 * por el día de la sucursal: correr también con `TZ=UTC` y con `TZ=America/Tijuana`.
 */
describe('Encargos: mandar, aprobar y cancelar', () => {
  const { sucursal, ajustar, persona, cliente, foto, limpiar } = escenarioDeEncargos()
  const IP = '203.0.113.7'
  const NOMBRE = 'Quien Aprueba'
  let venueId = ''
  let customerId = ''
  let staffId = ''

  const dueno = () => ({ staffId, verCostos: true, verLiga: true })
  const crear = (cambios: Partial<BorradorInput> = {}) => crearEncargo(venueId, alta(customerId, { draft: borrador(cambios) }), dueno())
  const abrir = (id: string) => fichaDe(venueId, id, { verCostos: true, verLiga: true })
  const encargo = (id: string) => prisma.workOrder.findUniqueOrThrow({ where: { id } })
  const guardar = async (id: string, cambios: Partial<BorradorInput> = {}) =>
    guardarBorrador(venueId, id, { expectedVersion: (await encargo(id)).version, draft: borrador(cambios) }, dueno())
  const enviar = async (id: string) => mandar(venueId, id, (await encargo(id)).version, dueno())
  const quitar = async (id: string) => quitarCambio(venueId, id, (await encargo(id)).version, dueno())
  const porPersonal = async (id: string, quoteNumber: number, actor = dueno()) =>
    aprobarPorPersonal(venueId, id, { expectedVersion: (await encargo(id)).version, quoteNumber }, actor)
  const porLiga = async (id: string, quoteNumber: number, name = NOMBRE) =>
    aprobarPorLiga((await encargo(id)).publicToken, { quoteNumber, name }, { ip: IP })
  const mover = async (id: string, promisedOn: string | null, promisedTime: string | null = null) =>
    moverFecha(venueId, id, { expectedVersion: (await encargo(id)).version, promisedOn, promisedTime }, dueno())
  const cancelarlo = async (id: string, reason = 'Ya no lo quiere') =>
    cancelar(venueId, id, { expectedVersion: (await encargo(id)).version, reason }, dueno())

  /** Todo lo guardado de un encargo, para comprobar que nada cambió. */
  const enLaBase = async (id: string) => ({
    ...(await prisma.workOrder.findUniqueOrThrow({
      where: { id },
      include: { items: { orderBy: { id: 'asc' } }, quotes: { orderBy: { number: 'asc' } } },
    })),
    pasos: await prisma.activityLog.count({ where: { venueId, entityId: id } }),
  })
  const pasos = (id: string, action: string) =>
    prisma.activityLog.findMany({ where: { venueId, entityId: id, action }, orderBy: { createdAt: 'asc' }, take: 10 })
  const laPieza = (id: string) => prisma.workOrderItem.findUniqueOrThrow({ where: { id } })

  /** Deja vivas estas etapas, en este orden, y contesta sus ids. */
  const conEtapas = async (...nombres: string[]) => {
    const { stages } = await leerAjustes(venueId, { verCostos: false })
    await ajustar(venueId, { stages: nombres.map(name => ({ id: stages.find(e => e.name === name)?.id, name })) })
    return (await leerAjustes(venueId, { verCostos: false })).stages.map(e => e.id)
  }

  beforeAll(async () => {
    staffId = await persona()
  })
  beforeEach(async () => {
    venueId = await sucursal()
    customerId = await cliente(venueId)
  })
  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })
  afterAll(limpiar)

  describe('mandar', () => {
    it('mandar exige borrador (409 WORK_ORDER_NO_DRAFT) y vigencia de hoy en adelante (400)', async () => {
      venueId = await sucursal('America/Tijuana')
      customerId = await cliente(venueId)
      reloj('2026-12-30T07:59:59.999Z') // Tijuana: 29 de diciembre, 23:59
      const { id } = await crear({ validUntil: '2026-12-28' })
      const antes = await enLaBase(id)
      await expect(enviar(id)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('vigencia') })
      expect(await enLaBase(id)).toEqual(antes)

      await guardar(id, { validUntil: '2026-12-29' })
      jest.setSystemTime(new Date('2026-12-30T08:00:00.000Z')) // ya es 30
      await expect(enviar(id)).rejects.toMatchObject({ statusCode: 400 })
      jest.setSystemTime(new Date('2026-12-30T07:59:59.999Z'))
      const { version } = await encargo(id)
      const ficha = await enviar(id)
      expect(ficha).toMatchObject({ version: version + 1, status: 'QUOTED', draft: null, pending: { number: 1, state: 'SENT' } })
      expect(ficha.link).toContain((await encargo(id)).publicToken)
      expect(await pasos(id, 'WORK_ORDER_QUOTE_SENT')).toMatchObject([{ staffId, data: { folio: 'E-0001', quoteNumber: 1 } }])

      await expect(enviar(id)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_NO_DRAFT' })
    })

    it('la vigencia no pasa del día de entrega (400); el mismo día sí, y al personal no lo detiene', async () => {
      const { id } = await crear({ validUntil: '2099-06-02', promisedOn: '2099-06-01' })
      const antes = await enLaBase(id)
      await expect(enviar(id)).rejects.toMatchObject({ statusCode: 400, message: 'La vigencia no puede pasar del día de entrega.' })
      expect(await enLaBase(id)).toEqual(antes)
      expect(await porPersonal(id, 1)).toMatchObject({ status: 'ACCEPTED', promisedOn: '2099-06-01' })

      await guardar(id, { validUntil: '2099-06-01', promisedOn: '2099-06-01' })
      expect(await enviar(id)).toMatchObject({ pending: { number: 2, validUntil: '2099-06-01', promisedOn: '2099-06-01' } })
    })

    it('mandar deja una sola vigente; la anterior sale REPLACED', async () => {
      const { id } = await crear()
      await enviar(id)
      await guardar(id)
      await enviar(id)
      await guardar(id)
      expect(await enviar(id)).toMatchObject({ agreed: null, pending: { number: 3, state: 'SENT' }, draft: null })
      const { quotes, currentQuoteId } = await enLaBase(id)
      expect(quotes.map(q => [q.number, estadoDeCotizacion(q, currentQuoteId)])).toEqual([
        [1, 'REPLACED'],
        [2, 'REPLACED'],
        [3, 'SENT'],
      ])
    })

    it('mandar con una versión de antes de que otro cambiara las fotos → 409 WORK_ORDER_CHANGED', async () => {
      const { id, version, draft } = await crear()
      const { itemId } = draft!.pieces[0]
      await guardar(id, { pieces: [pieza({ itemId, photoIds: [await foto(itemId)] })] })
      const antes = await enLaBase(id)
      await expect(mandar(venueId, id, version, dueno())).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CHANGED' })
      expect(await enLaBase(id)).toEqual(antes)
    })
  })

  describe('aprobar por la liga', () => {
    it('por liga: aprueba la vigente, guarda el nombre y entra a la primera etapa viva', async () => {
      const [, segunda] = await conEtapas('Por empezar', 'En taller')
      const { id, draft } = await crear({ ivaTratamiento: 'IVA_8', promisedOn: '2100-02-14', promisedTime: '18:30' })
      await conEtapas('En taller')
      await enviar(id)
      expect(await encargo(id)).toMatchObject({ promisedOn: null, promisedTime: null })

      const contestacion = await porLiga(id, 1, `  ${NOMBRE} `)
      expect(contestacion).toEqual({ venueId, workOrderId: id, approvedNumber: 1 })
      expect(await abrir(id)).toMatchObject({
        status: 'ACCEPTED',
        version: 3,
        ivaTratamiento: 'IVA_8',
        promisedOn: '2100-02-14',
        promisedTime: '18:30',
        agreed: { number: 1, state: 'ACCEPTED', acceptedVia: 'LINK', acceptedByName: NOMBRE },
        pending: null,
        items: [{ id: draft!.pieces[0].itemId, title: 'Pieza', stageId: segunda, ready: false }],
      })
      const { quotes, currentQuoteId, acceptedQuoteId } = await enLaBase(id)
      expect([currentQuoteId, acceptedQuoteId]).toEqual([quotes[0].id, quotes[0].id])
      expect(quotes[0].acceptedByStaffId).toBeNull()
      const [paso, ...demas] = await pasos(id, 'WORK_ORDER_APPROVED')
      expect(demas).toEqual([])
      expect([paso.staffId, paso.ipAddress]).toEqual([null, IP])
      expect(paso.data).toEqual({ folio: 'E-0001', quoteNumber: 1, via: 'LINK', name: NOMBRE })
    })

    it('por liga, dos toques a la vez: una sola aprobación y las dos contestan bien', async () => {
      const { id } = await crear()
      await enviar(id)
      const [una, otra] = await cruzar(
        prisma,
        () => porLiga(id, 1),
        () => porLiga(id, 1, 'Otro Nombre'),
        /"WorkOrder".*FOR UPDATE/,
      )
      expect(otra).toEqual(una)
      const juntas = await Promise.all(Array.from({ length: 5 }, () => porLiga(id, 1, 'Otro Nombre')))
      for (const r of juntas) expect(r).toEqual(una)
      expect(await abrir(id)).toMatchObject({ version: 3, agreed: { acceptedByName: NOMBRE } })
      expect(await pasos(id, 'WORK_ORDER_APPROVED')).toHaveLength(1)
    })

    it('por liga, repetir la 2 cuando ya se aprobó la 3: éxito si la 2 sí quedó aprobada, 409 si nunca entró', async () => {
      const llegarA3 = async (apruebaLa2: boolean) => {
        const { id } = await crear()
        await enviar(id)
        await guardar(id)
        await enviar(id)
        if (apruebaLa2) await porLiga(id, 2)
        await guardar(id)
        await enviar(id)
        await porLiga(id, 3)
        return id
      }
      const si = await llegarA3(true)
      const no = await llegarA3(false)
      const antes = [await enLaBase(si), await enLaBase(no)]
      expect(await porLiga(si, 2)).toEqual({ venueId, workOrderId: si, approvedNumber: 2 })
      await expect(porLiga(no, 2)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_QUOTE_CHANGED' })
      expect([await enLaBase(si), await enLaBase(no)]).toEqual(antes)
    })

    it('por liga, la versión vieja → 409 WORK_ORDER_QUOTE_CHANGED y no aprueba nada', async () => {
      const { id } = await crear()
      await enviar(id)
      await guardar(id)
      await enviar(id)
      await guardar(id)
      const antes = await enLaBase(id)
      // La 1 ya se reemplazó, la 3 es un borrador que el cliente no ve y la 9 no existe.
      for (const quoteNumber of [1, 3, 9])
        await expect(porLiga(id, quoteNumber)).rejects.toMatchObject({
          statusCode: 409,
          code: 'WORK_ORDER_QUOTE_CHANGED',
          message: 'La cotización cambió. Revisa la nueva.',
        })
      expect(await enLaBase(id)).toEqual(antes)

      // Tampoco una que el negocio ya quitó.
      await porLiga(id, 2)
      await enviar(id)
      await quitar(id)
      await expect(porLiga(id, 3)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_QUOTE_CHANGED' })
    })

    it('por liga, vencida → 409 WORK_ORDER_QUOTE_EXPIRED; el personal sí puede', async () => {
      venueId = await sucursal('America/Tijuana')
      customerId = await cliente(venueId)
      reloj('2026-12-29T20:00:00.000Z')
      const [aTiempo, tarde] = [await crear({ validUntil: '2026-12-29' }), await crear({ validUntil: '2026-12-29' })]
      await enviar(aTiempo.id)
      await enviar(tarde.id)

      jest.setSystemTime(new Date('2026-12-30T07:59:59.999Z')) // Tijuana: 29 de diciembre, 23:59
      expect(await porLiga(aTiempo.id, 1)).toMatchObject({ approvedNumber: 1 })
      jest.setSystemTime(new Date('2026-12-30T08:00:00.000Z')) // ya es 30
      const antes = await enLaBase(tarde.id)
      await expect(porLiga(tarde.id, 1)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_QUOTE_EXPIRED' })
      expect(await enLaBase(tarde.id)).toEqual(antes)
      // Repetir la que sí entró contesta bien aunque ya haya vencido.
      expect(await porLiga(aTiempo.id, 1)).toMatchObject({ approvedNumber: 1 })
      expect(await porPersonal(tarde.id, 1)).toMatchObject({ status: 'ACCEPTED', agreed: { number: 1, acceptedVia: 'STAFF' } })
    })

    it('por liga, cancelado → 409 WORK_ORDER_CLOSED con approved=true si esa versión alcanzó a aprobarse y false si no; token desconocido o mal formado → 404', async () => {
      const { id } = await crear()
      await enviar(id)
      await porLiga(id, 1)
      await guardar(id)
      await enviar(id)
      await cancelarlo(id)
      const antes = await enLaBase(id)
      for (const [quoteNumber, approved] of [
        [1, true],
        [2, false],
        [9, false],
      ] as const)
        await expect(porLiga(id, quoteNumber)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED', details: { approved } })
      expect(await enLaBase(id)).toEqual(antes)

      const sinMandar = await crear()
      const { publicToken } = await encargo(id)
      const buscar = jest.spyOn(prisma.workOrder, 'findUnique')
      const contestaciones = []
      for (const token of ['corto', '', `${publicToken}x`, `${publicToken.slice(0, -1)}%`, publicToken.replace(/.$/, '\n')])
        contestaciones.push(await aprobarPorLiga(token, { quoteNumber: 1, name: NOMBRE }, { ip: IP }).catch(e => e))
      expect(buscar).not.toHaveBeenCalled()
      buscar.mockRestore()
      contestaciones.push(await aprobarPorLiga('x'.repeat(32), { quoteNumber: 1, name: NOMBRE }, { ip: IP }).catch(e => e))
      contestaciones.push(await porLiga(sinMandar.id, 1).catch(e => e))
      for (const e of contestaciones)
        expect([e.statusCode, e.code, e.message]).toEqual([404, 'WORK_ORDER_NOT_FOUND', 'No encontramos este encargo.'])
    })

    it('por liga, ya entregado: repetir la aprobada contesta bien y otra versión → 409 WORK_ORDER_CLOSED', async () => {
      const { id } = await crear()
      await enviar(id)
      await porLiga(id, 1)
      await guardar(id)
      await enviar(id)
      await prisma.workOrder.update({ where: { id }, data: { status: 'DELIVERED' } })
      expect(await porLiga(id, 1)).toMatchObject({ approvedNumber: 1 })
      await expect(porLiga(id, 2)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED', details: { approved: false } })
    })

    it('pide un nombre de 1 a 80 letras, con al menos una letra o número y sin caracteres de control', async () => {
      const { id } = await crear()
      await enviar(id)
      for (const name of ['', '   ', 'x'.repeat(81), 'Con\u0000nulo', 'Con\nsalto', 'Medio\ud83d', '\u200b\u2060', '...'])
        await expect(porLiga(id, 1, name)).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('Escribe tu nombre') })
      expect((await encargo(id)).status).toBe('QUOTED')
      await porLiga(id, 1, 'ñ'.repeat(80))
      expect((await abrir(id)).agreed!.acceptedByName).toBe('ñ'.repeat(80))
    })

    it('un borrador escrito después de mandar no impide aprobar la mandada, y queda como cambio', async () => {
      const { id } = await crear({ terms: 'La uno' })
      await enviar(id)
      const { draft } = await guardar(id, { terms: 'La dos' })
      await porLiga(id, 1)
      expect(await abrir(id)).toMatchObject({ status: 'ACCEPTED', agreed: { number: 1, terms: 'La uno' }, pending: null, draft })
      expect((await quitar(id)).draft).toBeNull()
    })
  })

  describe('aprobar por el personal', () => {
    it('el personal aprueba el borrador en un paso y queda quién', async () => {
      const { id, version } = await crear()
      const ficha = await porPersonal(id, 1)
      expect(ficha).toMatchObject({
        status: 'ACCEPTED',
        version: version + 1,
        // El nombre es sólo el que escribe el cliente; quién del negocio aprobó sale del historial.
        agreed: { number: 1, state: 'ACCEPTED', acceptedVia: 'STAFF', acceptedByName: null, sentAt: expect.any(String) },
        pending: null,
        draft: null,
      })
      expect(ficha.link).toContain('/encargo/')
      expect((await enLaBase(id)).quotes[0].acceptedByStaffId).toBe(staffId)
      const [paso] = await pasos(id, 'WORK_ORDER_APPROVED')
      expect([paso.staffId, paso.data]).toEqual([staffId, { folio: 'E-0001', quoteNumber: 1, via: 'STAFF' }])
    })

    it('aprueba lo más nuevo que falta; cualquier otra → 409 WORK_ORDER_QUOTE_CHANGED', async () => {
      const { id } = await crear()
      await enviar(id)
      await guardar(id)
      const antes = await enLaBase(id)
      for (const quoteNumber of [1, 3])
        await expect(porPersonal(id, quoteNumber)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_QUOTE_CHANGED' })
      expect(await enLaBase(id)).toEqual(antes)
      expect((await porPersonal(id, 2)).agreed?.number).toBe(2)
      // Ya no falta ninguna.
      await expect(porPersonal(id, 2)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_QUOTE_CHANGED' })
      await expect(aprobarPorPersonal(venueId, id, { expectedVersion: antes.version, quoteNumber: 2 }, dueno())).rejects.toMatchObject({
        statusCode: 409,
        code: 'WORK_ORDER_CHANGED',
      })
    })

    it('la cuenta maestra, que no es una persona del negocio, también puede aprobar y cancelar', async () => {
      const maestra = { staffId: MASTER_ADMIN_PRINCIPAL_ID, verCostos: true, verLiga: true }
      const { id } = await crear()
      const { version } = await porPersonal(id, 1, maestra)
      await cancelar(venueId, id, { expectedVersion: version, reason: 'Prueba' }, maestra)
      const { quotes, status, cancelledByStaffId } = await enLaBase(id)
      expect([status, cancelledByStaffId, quotes[0].acceptedByStaffId]).toEqual(['CANCELLED', null, null])
    })
  })

  describe('las piezas al aprobar', () => {
    it('aprobar un cambio conserva la etapa de las que siguen, mete la nueva y quita la que falta', async () => {
      const [primera, segunda] = await conEtapas('Por empezar', 'En taller')
      const { id, draft } = await crear({ pieces: ['Sigue', 'Lista', 'Se va'].map(title => pieza({ title })) })
      const [sigue, lista, seVa] = draft!.pieces.map(p => p.itemId)
      await enviar(id)
      await porLiga(id, 1)
      const readyAt = new Date('2026-12-01T10:00:00.000Z')
      await prisma.workOrderItem.update({ where: { id: sigue }, data: { stageId: segunda } })
      await prisma.workOrderItem.update({ where: { id: lista }, data: { stageId: segunda, readyAt } })
      const antes = await laPieza(sigue)

      const pieces = [
        pieza({ title: 'Nueva' }),
        pieza({ itemId: sigue, title: 'Sigue, corregida' }),
        pieza({ itemId: lista, title: 'Lista' }),
      ]
      const cambio = await guardar(id, { pieces, ivaTratamiento: 'EXENTO', promisedOn: '2100-03-01' })
      await enviar(id)
      await porLiga(id, 2)
      const ficha = await abrir(id)
      expect(ficha).toMatchObject({ ivaTratamiento: 'EXENTO', promisedOn: '2100-03-01', agreed: { number: 2 } })
      expect(ficha.items).toEqual([
        { id: cambio.draft!.pieces[0].itemId, title: 'Nueva', stageId: primera, ready: false },
        { id: sigue, title: 'Sigue, corregida', stageId: segunda, ready: false },
        { id: lista, title: 'Lista', stageId: segunda, ready: true },
      ])
      expect(await laPieza(sigue)).toMatchObject({ addedAt: antes.addedAt, removedAt: null })
      expect((await laPieza(lista)).readyAt).toEqual(readyAt)
      expect(await laPieza(seVa)).toMatchObject({ title: 'Se va', stageId: primera, removedAt: expect.any(Date) })
    })

    it('aprobar la 1 no toca una pieza nueva que sólo está en el borrador 2, y ese borrador se guarda y se aprueba', async () => {
      const { id, draft } = await crear()
      const { itemId } = draft!.pieces[0]
      await enviar(id)
      const cambio = await guardar(id, { pieces: [pieza({ itemId }), pieza({ title: 'Nueva' })] })
      const nueva = cambio.draft!.pieces[1].itemId
      const antes = await laPieza(nueva)
      await porLiga(id, 1)
      expect(await laPieza(nueva)).toEqual(antes)
      expect((await abrir(id)).items.map(i => i.id)).toEqual([itemId])

      await guardar(id, { pieces: [pieza({ itemId }), pieza({ itemId: nueva, title: 'Nueva' })] })
      expect((await porPersonal(id, 2)).items.map(i => i.id)).toEqual([itemId, nueva])
      expect(await laPieza(nueva)).toMatchObject({ addedAt: expect.any(Date), removedAt: null, stageId: expect.any(String) })
    })

    it('aprobar un cambio tampoco toca lo que sólo trae el borrador siguiente: ni la nueva ni la que se había retirado', async () => {
      const { id, draft } = await crear({ pieces: [pieza(), pieza({ title: 'Se fue' })] })
      const [itemId, seFue] = draft!.pieces.map(p => p.itemId)
      await porPersonal(id, 1)
      await guardar(id, { pieces: [pieza({ itemId })] })
      await porPersonal(id, 2)
      await guardar(id, { pieces: [pieza({ itemId, title: 'Corregida' })] })
      await enviar(id)
      const siguiente = await guardar(id, { pieces: [pieza({ itemId }), pieza({ itemId: seFue }), pieza({ title: 'Nueva' })] })
      const nueva = siguiente.draft!.pieces[2].itemId
      const antes = [await laPieza(seFue), await laPieza(nueva)]
      await porLiga(id, 3)
      expect([await laPieza(seFue), await laPieza(nueva)]).toEqual(antes)
      expect((await abrir(id)).items.map(i => i.title)).toEqual(['Corregida'])
    })

    it('una pieza en una etapa archivada se queda ahí cuando se aprueba un cambio que agrega otra', async () => {
      const [primera] = await conEtapas('Por empezar', 'En taller')
      const { id, draft } = await crear()
      const { itemId } = draft!.pieces[0]
      await porPersonal(id, 1)
      const [segunda] = await conEtapas('En taller')
      await guardar(id, { pieces: [pieza({ itemId }), pieza({ title: 'Nueva' })] })
      expect((await porPersonal(id, 2)).items).toMatchObject([
        { id: itemId, stageId: primera },
        { title: 'Nueva', stageId: segunda },
      ])
    })

    it('una pieza que la 2 quitó y el borrador 3 trae de regreso vuelve con su etapa al aprobarse la 3, y ya no está lista', async () => {
      const [primera, segunda, tercera] = await conEtapas('Por empezar', 'En taller', 'Acabado')
      const { id, draft } = await crear({ pieces: ['Se queda', 'Regresa', 'De archivada'].map(title => pieza({ title })) })
      const [seQueda, regresa, deArchivada] = draft!.pieces.map(p => p.itemId)
      await porPersonal(id, 1)
      const readyAt = new Date('2026-12-01T10:00:00.000Z')
      await prisma.workOrderItem.update({ where: { id: seQueda }, data: { readyAt } })
      await prisma.workOrderItem.update({ where: { id: regresa }, data: { stageId: segunda, readyAt } })
      await prisma.workOrderItem.update({ where: { id: deArchivada }, data: { stageId: tercera } })
      await guardar(id, { pieces: [pieza({ itemId: seQueda })] })
      await porPersonal(id, 2)
      const quitada = await laPieza(regresa)
      expect(quitada).toMatchObject({ removedAt: expect.any(Date), readyAt })

      await conEtapas('Por empezar', 'En taller')
      await guardar(id, { pieces: [seQueda, regresa, deArchivada].map(itemId => pieza({ itemId })) })
      // Mientras la 3 no se apruebe, siguen fuera.
      expect((await laPieza(regresa)).removedAt).toEqual(quitada.removedAt)
      // Puede traer otras medidas: la que regresa se vuelve a hacer; la que nunca salió sigue lista.
      expect((await porPersonal(id, 3)).items).toMatchObject([
        { id: seQueda, stageId: primera, ready: true },
        { id: regresa, stageId: segunda, ready: false },
        { id: deArchivada, stageId: primera, ready: false },
      ])
      expect((await laPieza(regresa)).addedAt!.getTime()).toBeGreaterThanOrEqual(quitada.removedAt!.getTime())
    })

    it('si el dueño está archivando la primera etapa en ese momento, aprobar espera y la pieza entra a la siguiente', async () => {
      const [, segunda] = await conEtapas('Por empezar', 'En taller')
      const { id } = await crear()
      await enviar(id)
      await cruzar(
        prisma,
        () => ajustar(venueId, { stages: [{ id: segunda, name: 'En taller' }] }),
        () => porLiga(id, 1),
        /"WorkOrderSettings".*FOR SHARE/,
      )
      expect((await abrir(id)).items).toMatchObject([{ stageId: segunda }])
    })
  })

  it('mover la fecha no crea versión: la acordada sigue en la aprobada; con un cambio pendiente → 409', async () => {
    const pendiente = {
      statusCode: 409,
      code: 'WORK_ORDER_CHANGE_PENDING',
      message: 'Hay un cambio sin aprobar. Cambia la fecha en la cotización.',
    }
    const { id } = await crear({ promisedOn: '2100-02-14', promisedTime: '10:00' })
    await expect(mover(id, '2027-02-20')).rejects.toMatchObject(pendiente)
    await enviar(id)
    await expect(mover(id, '2027-02-20')).rejects.toMatchObject(pendiente)
    const { version, agreed } = await porPersonal(id, 1)

    const movida = await mover(id, '2027-02-20', '17:00')
    expect(movida).toMatchObject({
      version: version + 1,
      promisedOn: '2027-02-20',
      promisedTime: '17:00',
      agreed,
      pending: null,
      draft: null,
    })
    expect(agreed).toMatchObject({ promisedOn: '2100-02-14', promisedTime: '10:00' })
    expect(await prisma.workOrderQuote.count({ where: { workOrderId: id } })).toBe(1)
    expect((await mover(id, null)).promisedOn).toBeNull()
    expect((await pasos(id, 'WORK_ORDER_DATE_CHANGED')).map(p => [p.staffId, p.data])).toEqual([
      [
        staffId,
        {
          folio: 'E-0001',
          quoteNumber: 1,
          before: { promisedOn: '2100-02-14', promisedTime: '10:00' },
          after: { promisedOn: '2027-02-20', promisedTime: '17:00' },
        },
      ],
      [
        staffId,
        {
          folio: 'E-0001',
          quoteNumber: 1,
          before: { promisedOn: '2027-02-20', promisedTime: '17:00' },
          after: { promisedOn: null, promisedTime: null },
        },
      ],
    ])

    await guardar(id)
    await expect(mover(id, '2027-02-21')).rejects.toMatchObject(pendiente)
    await enviar(id)
    await expect(mover(id, '2027-02-21')).rejects.toMatchObject(pendiente)
    await quitar(id)
    expect((await mover(id, '2027-02-21')).promisedOn).toBe('2027-02-21')
  })

  it('si la bitácora falla, la operación no queda hecha', async () => {
    const { id } = await crear()
    const falla = async (que: () => Promise<unknown>) => {
      const antes = await enLaBase(id)
      const bitacora = jest.spyOn(activityAudit, 'writeLegacyActivityAuditTx').mockRejectedValueOnce(new Error('sin bitácora'))
      await expect(que()).rejects.toThrow('sin bitácora')
      bitacora.mockRestore()
      expect(await enLaBase(id)).toEqual(antes)
    }
    await falla(() => enviar(id))
    await falla(() => porPersonal(id, 1))
    await enviar(id)
    await falla(() => porLiga(id, 1))
    await porLiga(id, 1)
    await falla(() => mover(id, '2027-02-20'))
    await falla(() => otraLiga(venueId, id, 3, dueno()))
    await falla(() => cancelarlo(id))
  })

  it('otra liga: la vieja deja de abrir', async () => {
    const { id } = await crear()
    const { link: antes, version } = await enviar(id)
    const { publicToken: vieja } = await encargo(id)
    const ficha = await otraLiga(venueId, id, version, dueno())
    const { publicToken: nueva } = await encargo(id)
    expect(nueva).toMatch(/^[\w-]{32}$/)
    expect(nueva).not.toBe(vieja)
    expect(ficha.version).toBe(version + 1)
    expect(ficha.link).toBe(antes!.replace(vieja, nueva))
    await expect(aprobarPorLiga(vieja, { quoteNumber: 1, name: NOMBRE }, { ip: IP })).rejects.toMatchObject({
      statusCode: 404,
      code: 'WORK_ORDER_NOT_FOUND',
    })

    // Si la liga cambia justo cuando el cliente toca «Aprobar», la vieja tampoco aprueba.
    const [, tarde] = await cruzar(
      prisma,
      () => otraLiga(venueId, id, version + 1, dueno()),
      () => porLiga(id, 1).catch(e => e),
      /"WorkOrder".*FOR UPDATE/,
    )
    expect(tarde).toMatchObject({ statusCode: 404, code: 'WORK_ORDER_NOT_FOUND' })
    expect(await porLiga(id, 1)).toMatchObject({ approvedNumber: 1 })

    const renovadas = await pasos(id, 'WORK_ORDER_LINK_RENEWED')
    expect(renovadas.map(p => [p.staffId, p.data])).toEqual(Array(2).fill([staffId, { folio: 'E-0001', quoteNumber: 1 }]))
  })

  it('cancelar pide motivo, guarda quién y cuándo, y después nada se edita', async () => {
    const params = { venueId, id: 'e1' }
    for (const reason of [undefined, '', '  ', 'x'.repeat(501)])
      expect(cancelarSchema.safeParse({ params, body: { expectedVersion: 1, reason } }).success).toBe(false)

    const { id } = await crear()
    await enviar(id)
    await porLiga(id, 1)
    const desde = Date.now()
    const ficha = await cancelarlo(id, 'Ya no lo quiere')
    expect(ficha).toMatchObject({ status: 'CANCELLED', version: 4, cancelReason: 'Ya no lo quiere', agreed: { number: 1 } })
    expect(new Date(ficha.cancelledAt!).getTime()).toBeGreaterThanOrEqual(desde)
    expect((await encargo(id)).cancelledByStaffId).toBe(staffId)
    expect((await pasos(id, 'WORK_ORDER_CANCELLED')).map(p => [p.staffId, p.data])).toEqual([
      [staffId, { folio: 'E-0001', quoteNumber: 1 }],
    ])

    const antes = await enLaBase(id)
    for (const intento of [
      () => guardar(id),
      () => enviar(id),
      () => porPersonal(id, 1),
      () => quitar(id),
      () => mover(id, '2027-02-20'),
      () => otraLiga(venueId, id, 4, dueno()),
      () => cancelarlo(id),
    ])
      await expect(intento()).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED' })
    expect(await enLaBase(id)).toEqual(antes)
  })

  it('cada acción pide la versión que se estaba viendo y sólo alcanza encargos de su sucursal', async () => {
    const { id } = await crear()
    const { version } = await enviar(id)
    const antes = await enLaBase(id)
    const otra = await sucursal()
    const acciones: ((v: string, expectedVersion: number) => Promise<unknown>)[] = [
      (v, n) => mandar(v, id, n, dueno()),
      (v, expectedVersion) => aprobarPorPersonal(v, id, { expectedVersion, quoteNumber: 1 }, dueno()),
      (v, expectedVersion) => moverFecha(v, id, { expectedVersion, promisedOn: '2027-02-20', promisedTime: null }, dueno()),
      (v, n) => otraLiga(v, id, n, dueno()),
      (v, expectedVersion) => cancelar(v, id, { expectedVersion, reason: 'Ya no' }, dueno()),
    ]
    for (const accion of acciones) {
      await expect(accion(venueId, version - 1)).rejects.toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CHANGED' })
      await expect(accion(otra, version)).rejects.toMatchObject({ statusCode: 404, code: 'WORK_ORDER_NOT_FOUND' })
    }
    expect(await enLaBase(id)).toEqual(antes)
  })

  describe('aprobar contra quitar el cambio', () => {
    /** Aprobada la 1 y mandada la 2. */
    const conCambio = async () => {
      const { id } = await crear()
      await porPersonal(id, 1)
      await guardar(id)
      const { version } = await enviar(id)
      return {
        id,
        aprobar: () => porLiga(id, 2).catch(e => e),
        personal: () => aprobarPorPersonal(venueId, id, { expectedVersion: version, quoteNumber: 2 }, dueno()).catch(e => e),
        quitar: () => quitarCambio(venueId, id, version, dueno()).catch(e => e),
      }
    }
    const coherente = async (id: string, acordada: 1 | 2) => {
      const { quotes, currentQuoteId, acceptedQuoteId, version } = await enLaBase(id)
      const [, dos] = quotes
      const aprobada = quotes.find(q => q.id === acceptedQuoteId)!
      expect([aprobada.number, aprobada.withdrawnAt, currentQuoteId]).toEqual([acordada, null, acceptedQuoteId])
      expect([dos.acceptedAt !== null, dos.withdrawnAt !== null]).toEqual(acordada === 2 ? [true, false] : [false, true])
      expect(version).toBe(5)
    }

    it('si aprobar entra primero, quitar espera y ya no puede', async () => {
      const { id, aprobar, quitar } = await conCambio()
      const [aprobado, quitado] = await cruzar(prisma, aprobar, quitar, /"WorkOrder".*FOR UPDATE/)
      expect(aprobado).toMatchObject({ approvedNumber: 2 })
      expect(quitado).toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CHANGED' })
      await coherente(id, 2)
    })

    it('si quitar entra primero, aprobar espera y contesta que la cotización cambió', async () => {
      const { id, aprobar, quitar } = await conCambio()
      const [quitado, aprobado] = await cruzar(prisma, quitar, aprobar, /"WorkOrder".*FOR UPDATE/)
      expect(quitado).toMatchObject({ agreed: { number: 1 }, pending: null })
      expect(aprobado).toMatchObject({ statusCode: 409, code: 'WORK_ORDER_QUOTE_CHANGED' })
      await coherente(id, 1)
    })

    it('aprobar contra quitar el cambio, a la vez: gana uno y el estado final es coherente', async () => {
      for (let ronda = 0; ronda < 20; ronda++) {
        const { id, aprobar, personal, quitar } = await conCambio()
        const aprueba = ronda % 4 < 2 ? aprobar : personal
        const [aprobado, quitado] = await Promise.all(ronda % 2 ? [aprueba(), quitar()] : [quitar(), aprueba()].reverse())
        const gano = aprobado.code ? 1 : 2
        expect([aprobado.code ?? 'aprobado', quitado.code ?? 'quitado']).toEqual(
          gano === 2
            ? ['aprobado', 'WORK_ORDER_CHANGED']
            : [aprueba === aprobar ? 'WORK_ORDER_QUOTE_CHANGED' : 'WORK_ORDER_CHANGED', 'quitado'],
        )
        await coherente(id, gano)
      }
    })
  })
})
