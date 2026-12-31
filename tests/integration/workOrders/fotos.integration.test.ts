import { randomUUID } from 'crypto'

/** El almacén privado simulado: guarda en memoria y no pisa un archivo que ya existe, como el de verdad. */
const mockAlmacen = new Map<string, { buffer: Buffer; tipo: string }>()
const mockSubir = jest.fn()
const mockBorrar = jest.fn()
jest.mock('@/services/privateStorage.service', () => ({
  ...jest.requireActual('@/services/privateStorage.service'),
  savePrivateFileAtPath: (...args: unknown[]) => mockSubir(...args),
  deletePrivateFile: (...args: unknown[]) => mockBorrar(...args),
  signPrivatePreviewUrl: async (path: string) => `https://almacen.test/${path}`,
}))

import logger from '@/config/logger'
import { MASTER_ADMIN_PRINCIPAL_ID } from '@/lib/authPrincipals'
import * as activityAudit from '@/services/activityAudit.service'
import { crearEncargo, guardarBorrador, quitarCambio } from '@/services/workOrders/borrador.service'
import * as candado from '@/services/workOrders/candado'
import { cancelar, mandar } from '@/services/workOrders/cotizacion.service'
import { borrarFoto, subirFoto } from '@/services/workOrders/fotos.service'
import type { PiezaInput } from '@/services/workOrders/tipos'
import { fichaDe } from '@/services/workOrders/vista'
import prisma from '@/utils/prismaClient'
import { cruzar, enEspera, esperarBloqueado } from '../../__helpers__/candadosDePostgres'
import { alta, borrador, escenarioDeEncargos, pieza } from '../../__helpers__/encargos'

const PNG = Buffer.alloc(32)
Buffer.from('89504e470d0a1a0a', 'hex').copy(PNG)
PNG.write('IHDR', 12, 'latin1')
PNG.writeUInt32BE(640, 16)
PNG.writeUInt32BE(480, 20)
const JPG = Buffer.concat([Buffer.from('ffd8ffc000110801e0028003', 'hex'), Buffer.alloc(20)])
const WEBP = Buffer.alloc(40)
WEBP.write('RIFF', 0, 'latin1')
WEBP.write('WEBPVP8X', 8, 'latin1')

/** Encargos, bloque 1a-1: las fotos privadas de cada pieza. El almacén siempre es simulado. */
describe('Encargos: fotos de una pieza', () => {
  const { sucursal, persona, cliente, foto, aprobar, limpiar } = escenarioDeEncargos()
  const TOMAR = /"WorkOrder".*FOR UPDATE/
  let venueId = ''
  let customerId = ''
  let staffId = ''

  const dueno = () => ({ staffId, verCostos: true, verLiga: true })
  const crear = (pieces: PiezaInput[] = [pieza()]) => crearEncargo(venueId, alta(customerId, { draft: borrador({ pieces }) }), dueno())
  /** Un encargo con una pieza que ya tiene `n` fotos. */
  const conFotos = async (n = 0) => {
    const { id, draft } = await crear()
    const itemId = draft!.pieces[0].itemId
    const fotos: string[] = []
    for (let i = 0; i < n; i++) fotos.push(await foto(itemId))
    return { id, itemId, fotos }
  }
  const subir = (e: { id: string; itemId: string }, clientKey: string = randomUUID(), buffer: Buffer = PNG, actor = dueno()) =>
    subirFoto(venueId, e.id, e.itemId, { clientKey, buffer }, actor)
  const encargo = (id: string) => prisma.workOrder.findUniqueOrThrow({ where: { id } })
  const abrir = (id: string) => fichaDe(venueId, id, dueno())
  const borrar = async (id: string, photoId: string) => borrarFoto(venueId, id, photoId, (await encargo(id)).version, dueno())
  const guardar = async (id: string, pieces: PiezaInput[]) =>
    guardarBorrador(venueId, id, { expectedVersion: (await encargo(id)).version, draft: borrador({ pieces }) }, dueno())
  const quitar = async (id: string) => quitarCambio(venueId, id, (await encargo(id)).version, dueno())
  const enviar = async (id: string) => mandar(venueId, id, (await encargo(id)).version, dueno())
  const filas = (itemId: string) =>
    prisma.workOrderFile.findMany({ where: { itemId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 10 })
  const pasos = (entityId: string, action?: string) =>
    prisma.activityLog.findMany({ where: { venueId, entityId, action }, orderBy: { createdAt: 'asc' }, take: 20 })
  /** Cada archivo tiene su fila y cada fila su archivo. */
  const cuadra = async (itemId: string) => expect((await filas(itemId)).map(f => f.path).sort()).toEqual([...mockAlmacen.keys()].sort())
  const rechazo = (p: Promise<unknown>) =>
    p.then(
      () => null,
      e => ({ statusCode: e.statusCode, code: e.code, message: e.message }),
    )
  /** La respuesta no espera al almacén: aquí se espera a que termine de quitar lo que ya le pidieron. */
  const almacenListo = () => Promise.allSettled(mockBorrar.mock.results.map(r => r.value))
  const anotaciones = () =>
    jest
      .spyOn(logger, 'error')
      .mockClear()
      .mockImplementation(() => logger)
  /** La próxima transacción sí se guarda, pero quien la pidió nunca se entera. */
  const perderLaRespuesta = () => {
    const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
    return jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
      await real(...args)
      throw new Error('se cortó la conexión')
    }) as never)
  }
  const TAL_VEZ = 'Encargos: puede haber quedado una foto sin dueño en el almacén'
  const SIN_PIEZA = {
    statusCode: 404,
    code: 'WORK_ORDER_NOT_FOUND',
    message: 'Esa pieza ya no está en el encargo. Vuelve a abrirlo.',
  }

  beforeAll(async () => {
    venueId = await sucursal()
    customerId = await cliente(venueId)
    staffId = await persona(venueId)
  })

  beforeEach(() => {
    mockAlmacen.clear()
    mockSubir.mockReset().mockImplementation(async (path: string, buffer: Buffer, tipo: string) => {
      if (mockAlmacen.has(path)) throw new Error('ese archivo ya existe')
      mockAlmacen.set(path, { buffer, tipo })
    })
    mockBorrar.mockReset().mockImplementation(async (path: string) => void mockAlmacen.delete(path))
  })

  afterEach(() => jest.restoreAllMocks())
  afterAll(limpiar)

  describe('subir', () => {
    it.each<[string, Buffer, string, string]>([
      ['PNG', PNG, 'image/png', 'png'],
      ['JPG', JPG, 'image/jpeg', 'jpg'],
    ])('%s: queda privada, sin ids en su ruta, y la ficha la trae firmada', async (_tipo, buffer, mimeType, ext) => {
      const e = await conFotos()
      const antes = await encargo(e.id)
      const { photoId, ...deMas } = await subir(e, undefined, buffer)
      expect(deMas).toEqual({}) // sólo su id: la ficha se lee aparte, una vez

      const ficha = await abrir(e.id)
      const [fila] = await filas(e.itemId)
      expect(fila).toMatchObject({ id: photoId, itemId: e.itemId, mimeType, sizeBytes: buffer.length, createdByStaffId: staffId })
      expect(fila.path).toMatch(new RegExp(`^private/dev/encargos/[\\w-]{20,}\\.${ext}$`))
      for (const ajeno of [venueId, e.id, e.itemId, photoId, fila.clientKey]) expect(fila.path).not.toContain(ajeno)
      expect(mockAlmacen.get(fila.path)).toEqual({ buffer, tipo: mimeType })
      expect(ficha.photos).toEqual([
        { id: photoId, itemId: e.itemId, clientKey: fila.clientKey, previewUrl: `https://almacen.test/${fila.path}`, locked: false },
      ])
      // Nadie la ve hasta elegirla: no cambia la versión ni sale en ninguna cotización.
      expect(await encargo(e.id)).toEqual(antes)
      expect(ficha.version).toBe(antes.version)
      expect(ficha.draft!.pieces[0].photoIds).toEqual([])
    })

    it('después de mandada, subir otra no la mete en lo que ve el cliente', async () => {
      const e = await conFotos()
      await enviar(e.id)
      const { photoId } = await subir(e)
      const ficha = await abrir(e.id)
      expect(ficha.pending ?? ficha.agreed).toMatchObject({ number: 1, pieces: [{ photoIds: [] }] })
      expect(ficha.photos).toMatchObject([{ id: photoId, locked: false }])
      const conElla = await prisma.workOrderQuoteItem.count({ where: { itemId: e.itemId, photoIds: { has: photoId } } })
      expect(conElla).toBe(0)
    })

    it.each<[string, Buffer]>([
      ['un PDF que se llama .jpg', Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF, con relleno de más')],
      ['un WEBP', WEBP],
      ['nada', Buffer.alloc(0)],
    ])('%s → 400 y no se guarda ningún archivo', async (_que, buffer) => {
      const e = await conFotos()
      expect(await rechazo(subir(e, undefined, buffer))).toMatchObject({ statusCode: 400, message: 'Sube la foto en JPG o PNG.' })
      expect(mockSubir).not.toHaveBeenCalled()
      await cuadra(e.itemId)
    })

    it('la séptima → 400 antes de escribir su archivo; repetir la sexta contesta la sexta', async () => {
      const e = await conFotos(5)
      const llave = randomUUID()
      const { photoId } = await subir(e, llave)
      expect(await rechazo(subir(e))).toMatchObject({ statusCode: 400, message: 'Puedes tener hasta 6 fotos por pieza.' })
      expect(mockSubir).toHaveBeenCalledTimes(1)
      expect(mockAlmacen.size).toBe(1)

      expect(await subir(e, llave)).toEqual({ photoId })
      expect(mockSubir).toHaveBeenCalledTimes(1)
      expect(await filas(e.itemId)).toHaveLength(6)
    })

    it('el tope es de cada pieza', async () => {
      const { id, draft } = await crear([pieza(), pieza({ title: 'Otra' })])
      const [llena, otra] = draft!.pieces.map(p => p.itemId)
      for (let i = 0; i < 6; i++) await foto(llena)
      await expect(subir({ id, itemId: otra })).resolves.toMatchObject({ photoId: expect.any(String) })
    })

    it('de otra sucursal, de otro encargo o que no existe → 404 y no llega nada al almacén', async () => {
      const e = await conFotos()
      const otro = await conFotos()
      const ajena = await sucursal()
      const { clientKey } = await prisma.workOrderFile.findUniqueOrThrow({ where: { id: await foto(e.itemId) } })
      for (const intento of [
        () => subirFoto(ajena, e.id, e.itemId, { clientKey, buffer: PNG }, dueno()),
        () => subirFoto(venueId, otro.id, e.itemId, { clientKey, buffer: PNG }, dueno()),
        () => subirFoto(venueId, 'no-existe', e.itemId, { clientKey, buffer: PNG }, dueno()),
        () => subirFoto(venueId, e.id, 'no-existe', { clientKey, buffer: PNG }, dueno()),
      ])
        expect(await rechazo(intento())).toEqual(SIN_PIEZA)
      expect(mockSubir).not.toHaveBeenCalled()
      expect(await filas(e.itemId)).toHaveLength(1)
    })

    it('a una pieza que ya no está en ninguna versión que cuente → el mismo 404 que si no existiera, sin escribir el archivo', async () => {
      const { id, draft } = await crear([pieza(), pieza({ title: 'Reemplazada' })])
      const [queda, reemplazada] = draft!.pieces.map(p => p.itemId)
      await enviar(id)
      await guardar(id, [pieza({ itemId: queda })])
      // Sigue en la mandada: se le puede subir.
      await expect(subir({ id, itemId: reemplazada })).resolves.toMatchObject({ photoId: expect.any(String) })
      const acordadas = await guardar(id, [pieza({ itemId: queda }), pieza({ title: 'Sólo en la aprobada' })])
      const soloAprobada = acordadas.draft!.pieces[1].itemId
      await enviar(id)
      await aprobar(id)
      const cambio = await guardar(id, [pieza({ itemId: queda }), pieza({ title: 'Retirada' })])
      const retirada = cambio.draft!.pieces[1].itemId
      await enviar(id)
      for (const itemId of [retirada, soloAprobada])
        await expect(subir({ id, itemId })).resolves.toMatchObject({ photoId: expect.any(String) })
      await quitar(id)
      mockSubir.mockClear()

      for (const itemId of [reemplazada, retirada]) {
        expect(await prisma.workOrderItem.count({ where: { id: itemId } })).toBe(1)
        expect(await rechazo(subir({ id, itemId }))).toEqual(SIN_PIEZA)
      }
      expect(mockSubir).not.toHaveBeenCalled()
      await expect(subir({ id, itemId: queda })).resolves.toMatchObject({ photoId: expect.any(String) })
    })

    it('entregado o cancelado → 409 WORK_ORDER_CLOSED sin dejar archivo; repetir una que ya había entrado la contesta', async () => {
      const e = await conFotos()
      const llave = randomUUID()
      const { photoId } = await subir(e, llave)
      for (const status of ['DELIVERED', 'CANCELLED'] as const) {
        await prisma.workOrder.update({ where: { id: e.id }, data: { status } })
        expect(await rechazo(subir(e))).toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED' })
        await cuadra(e.itemId)
        expect(await subir(e, llave)).toMatchObject({ photoId })
      }
    })

    it('la cuenta maestra no se guarda como persona del negocio', async () => {
      const e = await conFotos()
      const { photoId } = await subir(e, undefined, PNG, { staffId: MASTER_ADMIN_PRINCIPAL_ID, verCostos: true, verLiga: true })
      expect(await filas(e.itemId)).toMatchObject([{ id: photoId, createdByStaffId: null }])
    })
  })

  describe('dos a la vez', () => {
    it.each([0, 5])('la misma llave dos veces, con %i fotos: una fila, la misma respuesta y su archivo sigue ahí', async n => {
      const e = await conFotos(n)
      const llave = randomUUID()
      const tomar = jest.spyOn(candado, 'conEncargo')
      const [una, otra] = await cruzar(
        prisma,
        () => subir(e, llave),
        () => subir(e, llave),
        TOMAR,
      )
      expect(otra.photoId).toBe(una.photoId)
      // Una vez cada una: la que perdió lo vio con el encargo tomado, sin tronar primero.
      expect(tomar).toHaveBeenCalledTimes(2)
      const todas = await filas(e.itemId)
      expect(todas).toHaveLength(n + 1)
      // Las dos escribieron su propio archivo y sólo se fue el de la que perdió.
      const rutas = mockSubir.mock.calls.map(c => c[0])
      expect(new Set(rutas).size).toBe(2)
      expect([...mockAlmacen.keys()]).toEqual([todas.find(f => f.id === una.photoId)!.path])
      expect(mockBorrar.mock.calls).toEqual([[rutas.find(r => !mockAlmacen.has(r))]])
      expect(await pasos(e.id, 'WORK_ORDER_PHOTO_ADDED')).toHaveLength(1)
    })

    it('la misma llave, y el otro intento no puede guardar su archivo: contesta la que entró y no la toca', async () => {
      const e = await conFotos()
      const llave = randomUUID()
      const guardarDeVerdad = mockSubir.getMockImplementation()!
      let falla!: () => void
      const espera = new Promise<void>(r => (falla = r))
      mockSubir.mockImplementationOnce(async () => {
        await espera
        throw new Error('el almacén no contestó')
      })
      const lenta = enEspera(subir(e, llave))
      while (mockSubir.mock.calls.length === 0) await new Promise(r => setImmediate(r))
      mockSubir.mockImplementation(guardarDeVerdad)
      const { photoId } = await subir(e, llave)
      falla()
      expect(await lenta).toMatchObject({ photoId })
      await cuadra(e.itemId)
      expect(mockAlmacen.size).toBe(1)
    })

    it('dos personas a la vez: cada una recibe SU foto', async () => {
      const e = await conFotos()
      const colega = { staffId: await persona(venueId), verCostos: false, verLiga: true }
      const [mia, suya] = await cruzar(
        prisma,
        () => subir(e),
        () => subir(e, undefined, JPG, colega),
        TOMAR,
      )
      expect(mia.photoId).not.toBe(suya.photoId)
      const quien = Object.fromEntries((await filas(e.itemId)).map(f => [f.id, [f.createdByStaffId, f.mimeType]]))
      expect(quien).toEqual({ [mia.photoId]: [staffId, 'image/png'], [suya.photoId]: [colega.staffId, 'image/jpeg'] })
      await cuadra(e.itemId)
      expect(mockAlmacen.size).toBe(2)
    })

    it('dos por el último lugar: entra una, la otra recibe el tope y no deja archivo', async () => {
      const e = await conFotos(5)
      const [, tarde] = await cruzar(
        prisma,
        () => subir(e),
        () => rechazo(subir(e)),
        TOMAR,
      )
      expect(tarde).toMatchObject({ statusCode: 400, message: 'Puedes tener hasta 6 fotos por pieza.' })
      // Las dos vieron lugar antes de escribir: quien decide es la revisión con el encargo tomado.
      expect(mockSubir).toHaveBeenCalledTimes(2)
      expect(await filas(e.itemId)).toHaveLength(6)
      await almacenListo()
      expect(mockAlmacen.size).toBe(1)
    })

    it('si guardar quita la pieza primero, la foto contesta 404 y no deja archivo', async () => {
      const { id, draft } = await crear([pieza(), pieza({ title: 'Se va' })])
      const [queda, seVa] = draft!.pieces.map(p => p.itemId)
      const [, tarde] = await cruzar(
        prisma,
        () => guardar(id, [pieza({ itemId: queda })]),
        () => rechazo(subir({ id, itemId: seVa })),
        TOMAR,
      )
      expect(tarde).toEqual(SIN_PIEZA)
      expect(mockSubir).toHaveBeenCalledTimes(1)
      expect(mockAlmacen.size).toBe(0)
      expect(await prisma.workOrderItem.count({ where: { id: seVa } })).toBe(0)
    })

    it('si la foto entra primero, guardar se lleva la pieza, su foto y su archivo', async () => {
      const { id, draft } = await crear([pieza(), pieza({ title: 'Se va' })])
      const [queda, seVa] = draft!.pieces.map(p => p.itemId)
      const [subida, guardada] = await cruzar(
        prisma,
        () => subir({ id, itemId: seVa }),
        () => guardar(id, [pieza({ itemId: queda })]),
        TOMAR,
      )
      expect(subida.photoId).toEqual(expect.any(String))
      expect(guardada.photos).toEqual([])
      expect(await prisma.workOrderItem.count({ where: { id: seVa } })).toBe(0)
      expect(await filas(seVa)).toEqual([])
      await almacenListo()
      expect(mockSubir).toHaveBeenCalledTimes(1)
      expect(mockAlmacen.size).toBe(0)
    })

    it('si lo cancelan mientras sube, 409 WORK_ORDER_CLOSED y no deja archivo', async () => {
      const e = await conFotos()
      const { version } = await encargo(e.id)
      const [, tarde] = await cruzar(
        prisma,
        () => cancelar(venueId, e.id, { expectedVersion: version, reason: 'Ya no lo quiere' }, dueno()),
        () => rechazo(subir(e)),
        TOMAR,
      )
      expect(tarde).toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED' })
      expect(mockSubir).toHaveBeenCalledTimes(1)
      expect(mockAlmacen.size).toBe(0)
    })
  })

  describe('cuando algo falla', () => {
    it('el almacén falla después de haber guardado: no hay fila y ese archivo se quita', async () => {
      const e = await conFotos()
      const guardarDeVerdad = mockSubir.getMockImplementation()!
      mockSubir.mockImplementationOnce(async (...args) => {
        await guardarDeVerdad(...args)
        throw new Error('el almacén no contestó')
      })
      await expect(subir(e)).rejects.toThrow('el almacén no contestó')
      expect(await filas(e.itemId)).toEqual([])
      expect(mockAlmacen.size).toBe(0)
    })

    it('sin su paso en el historial no queda la foto, ni su archivo', async () => {
      const e = await conFotos()
      jest.spyOn(activityAudit, 'writeLegacyActivityAuditTx').mockRejectedValueOnce(new Error('sin bitácora'))
      await expect(subir(e)).rejects.toThrow('sin bitácora')
      expect(await filas(e.itemId)).toEqual([])
      expect(mockAlmacen.size).toBe(0)
    })

    it('la fila entró y se perdió la respuesta de la base: la contesta y su archivo sigue ahí', async () => {
      const e = await conFotos()
      perderLaRespuesta()
      const { photoId } = await subir(e)
      expect((await filas(e.itemId)).map(f => f.id)).toEqual([photoId])
      await cuadra(e.itemId)
      expect(mockBorrar).not.toHaveBeenCalled()
    })

    it('se cortó la conexión y la base todavía está guardando: espera a saber si entró antes de tocar el archivo', async () => {
      const e = await conFotos()
      const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
      let terminar!: () => void
      const puedeTerminar = new Promise<void>(r => (terminar = r))
      let avisar!: (pid: number) => void
      const pid = new Promise<number>(r => (avisar = r))
      let guardando!: Promise<unknown>
      jest.spyOn(prisma, '$transaction').mockImplementationOnce(
        ((cuerpo: (tx: unknown) => Promise<unknown>) =>
          new Promise((_, rechazar) => {
            guardando = real(
              async (tx: any) => {
                const r = await cuerpo(tx)
                const [fila] = await tx.$queryRaw`SELECT pg_backend_pid() AS pid`
                avisar(fila.pid)
                rechazar(new Error('se cortó la conexión'))
                await puedeTerminar
                return r
              },
              { timeout: 30_000 },
            )
          })) as never,
      )
      const subiendo = enEspera(subir(e))
      let espera: unknown = null
      try {
        espera = await esperarBloqueado(prisma, { bloqueadoPor: [await pid], consulta: TOMAR })
        expect(mockBorrar).not.toHaveBeenCalled()
      } finally {
        terminar()
        await guardando
      }
      expect(espera).not.toBeNull()
      const { photoId } = await subiendo
      expect((await filas(e.itemId)).map(f => f.id)).toEqual([photoId])
      await cuadra(e.itemId)
    })

    it('si tampoco se puede preguntar si entró, el archivo se queda, su ruta va al log y sale el primer error', async () => {
      const e = await conFotos()
      const aviso = anotaciones()
      jest
        .spyOn(prisma, '$transaction')
        .mockRejectedValueOnce(new Error('se cortó la conexión'))
        .mockRejectedValueOnce(new Error('sigue sin contestar'))
      await expect(subir(e)).rejects.toThrow('se cortó la conexión')
      expect(mockBorrar).not.toHaveBeenCalled()
      expect(mockAlmacen.size).toBe(1)
      expect(aviso.mock.calls).toEqual([[TAL_VEZ, { path: mockSubir.mock.calls[0][0], error: 'se cortó la conexión' }]])
    })

    it('si no se puede quitar el archivo que sobra, contesta lo de siempre y queda en el log', async () => {
      const e = await conFotos()
      const aviso = anotaciones()
      jest.spyOn(activityAudit, 'writeLegacyActivityAuditTx').mockRejectedValueOnce(new Error('sin bitácora'))
      mockBorrar.mockRejectedValueOnce(new Error('sin permiso en el almacén'))
      await expect(subir(e)).rejects.toThrow('sin bitácora')
      await almacenListo()
      expect(aviso.mock.calls).toEqual([
        ['Encargos: quedó una foto sin dueño en el almacén', { path: mockSubir.mock.calls[0][0], error: 'sin permiso en el almacén' }],
      ])
    })

    it('se borró la foto o la pieza y se perdió la respuesta de la base: sale el error y la ruta queda en el log', async () => {
      const { id, draft } = await crear([pieza(), pieza({ title: 'Se va' })])
      const [queda, seVa] = draft!.pieces.map(p => p.itemId)
      const { photoId } = await subir({ id, itemId: queda })
      await subir({ id, itemId: seVa })
      const [deQueda, deSeVa] = mockSubir.mock.calls.map(c => c[0])
      for (const [intento, path] of [
        [() => borrar(id, photoId), deQueda],
        [() => guardar(id, [pieza({ itemId: queda })]), deSeVa],
      ] as const) {
        const aviso = anotaciones()
        perderLaRespuesta()
        await expect(intento()).rejects.toThrow('se cortó la conexión')
        expect(aviso.mock.calls).toEqual([[TAL_VEZ, { path, error: 'se cortó la conexión' }]])
      }
      expect(await prisma.workOrderFile.count({ where: { itemId: { in: [queda, seVa] } } })).toBe(0)
      // Pudo no guardarse: el archivo no se toca.
      expect(mockBorrar).not.toHaveBeenCalled()
    })

    it('la respuesta no espera al almacén: con él colgado, borrar, guardar y repetir contestan igual', async () => {
      const { id, draft } = await crear([pieza(), pieza({ title: 'Se va' })])
      const [queda, seVa] = draft!.pieces.map(p => p.itemId)
      const { photoId } = await subir({ id, itemId: queda })
      await subir({ id, itemId: seVa })
      mockBorrar.mockReset().mockReturnValue(new Promise(() => undefined))
      expect((await borrar(id, photoId)).photos).toHaveLength(1)
      expect((await guardar(id, [pieza({ itemId: queda })])).photos).toEqual([])
      const llave = randomUUID()
      const [una, otra] = await cruzar(
        prisma,
        () => subir({ id, itemId: queda }, llave),
        () => subir({ id, itemId: queda }, llave),
        TOMAR,
      )
      expect(otra.photoId).toBe(una.photoId)
      jest.spyOn(activityAudit, 'writeLegacyActivityAuditTx').mockRejectedValueOnce(new Error('sin bitácora'))
      await expect(subir({ id, itemId: queda })).rejects.toThrow('sin bitácora')
      expect(mockBorrar).toHaveBeenCalledTimes(4)
    })

    it('si la base repite la transacción, el archivo se escribe y se borra una sola vez', async () => {
      const e = await conFotos()
      const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
      const trabarUnaVez = () => {
        const cuerpos = jest.fn()
        jest.spyOn(prisma, '$transaction').mockImplementationOnce(((cuerpo: (tx: unknown) => Promise<unknown>, opciones: unknown) =>
          real(async (tx: unknown) => {
            await cuerpo(tx)
            cuerpos()
            throw Object.assign(new Error('bloqueo mutuo'), { code: '40P01' })
          }, opciones)) as never)
        return cuerpos
      }
      const alSubir = trabarUnaVez()
      const { photoId } = await subir(e)
      expect([alSubir.mock.calls.length, mockSubir.mock.calls.length, mockBorrar.mock.calls.length]).toEqual([1, 1, 0])
      expect(await pasos(e.id, 'WORK_ORDER_PHOTO_ADDED')).toHaveLength(1)
      await cuadra(e.itemId)

      const alBorrar = trabarUnaVez()
      await borrar(e.id, photoId)
      expect([alBorrar.mock.calls.length, mockBorrar.mock.calls.length, mockAlmacen.size]).toEqual([1, 1, 0])

      const conDos = await guardar(e.id, [pieza({ itemId: e.itemId }), pieza({ title: 'Se va' })])
      await subir({ id: e.id, itemId: conDos.draft!.pieces[1].itemId })
      mockBorrar.mockClear()
      const alGuardar = trabarUnaVez()
      await guardar(e.id, [pieza({ itemId: e.itemId })])
      expect([alGuardar.mock.calls.length, mockBorrar.mock.calls.length, mockAlmacen.size]).toEqual([1, 1, 0])
    })

    it('la base la repite y ya no toca: contesta por qué, y no anota una foto que nadie quitó', async () => {
      const e = await conFotos()
      const { photoId } = await subir(e)
      const real = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
      jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (cuerpo: (tx: unknown) => Promise<unknown>, opciones: unknown) => {
        const trabada = Object.assign(new Error('bloqueo mutuo'), { code: '40P01' })
        await real(async (tx: unknown) => {
          await cuerpo(tx)
          throw trabada
        }, opciones).catch(() => undefined)
        await prisma.workOrder.update({ where: { id: e.id }, data: { version: { increment: 1 } } }) // otra persona guardó antes
        throw trabada
      }) as never)
      const aviso = anotaciones()
      expect(await rechazo(borrar(e.id, photoId))).toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CHANGED' })
      expect(aviso).not.toHaveBeenCalled()
      expect(mockBorrar).not.toHaveBeenCalled()
      await cuadra(e.itemId)
    })

    it('si guardar no se guarda, la pieza que se iba sigue con su foto y su archivo', async () => {
      const { id, draft } = await crear([pieza(), pieza({ title: 'Se va' })])
      const [queda, seVa] = draft!.pieces.map(p => p.itemId)
      await subir({ id, itemId: seVa })
      jest.spyOn(activityAudit, 'writeLegacyActivityAuditTx').mockRejectedValueOnce(new Error('sin bitácora'))
      await expect(guardar(id, [pieza({ itemId: queda })])).rejects.toThrow('sin bitácora')
      expect(mockBorrar).not.toHaveBeenCalled()
      await cuadra(seVa)
      expect(mockAlmacen.size).toBe(1)
    })
  })

  describe('borrar', () => {
    it('la saca del borrador sin mover las demás, sube la versión y después quita su archivo', async () => {
      const e = await conFotos(2)
      const { photoId } = await subir(e)
      const [primera, segunda] = e.fotos
      await guardar(e.id, [pieza({ itemId: e.itemId, photoIds: [segunda, photoId, primera] })])
      const { version } = await encargo(e.id)

      const ficha = await borrar(e.id, photoId)
      expect(ficha.version).toBe(version + 1)
      expect(ficha.draft!.pieces[0].photoIds).toEqual([segunda, primera])
      expect(ficha.photos.map(f => f.id).sort()).toEqual([primera, segunda].sort())
      expect((await filas(e.itemId)).map(f => f.id).sort()).toEqual([primera, segunda].sort())
      expect(mockAlmacen.size).toBe(0)
    })

    it('con una versión vieja → 409 WORK_ORDER_CHANGED y la foto sigue, elegida y con su archivo', async () => {
      const e = await conFotos()
      const { photoId } = await subir(e)
      const { version } = await encargo(e.id)
      await guardar(e.id, [pieza({ itemId: e.itemId, photoIds: [photoId] })])
      expect(await rechazo(borrarFoto(venueId, e.id, photoId, version, dueno()))).toMatchObject({
        statusCode: 409,
        code: 'WORK_ORDER_CHANGED',
      })
      expect(mockBorrar).not.toHaveBeenCalled()
      await cuadra(e.itemId)
      expect(await prisma.workOrderQuoteItem.count({ where: { itemId: e.itemId, photoIds: { has: photoId } } })).toBe(1)
    })

    it('ya va en una versión mandada, aunque la hayan reemplazado → 409 WORK_ORDER_PHOTO_IN_QUOTE', async () => {
      const e = await conFotos()
      const { photoId } = await subir(e)
      await guardar(e.id, [pieza({ itemId: e.itemId, photoIds: [photoId] })])
      await enviar(e.id)
      const noSePuede = {
        statusCode: 409,
        code: 'WORK_ORDER_PHOTO_IN_QUOTE',
        message: 'Esa foto ya va en una cotización que mandaste. No se puede borrar.',
      }
      const aviso = anotaciones()
      expect(await rechazo(borrar(e.id, photoId))).toEqual(noSePuede)
      expect(aviso).not.toHaveBeenCalled()
      await guardar(e.id, [pieza({ itemId: e.itemId, photoIds: [] })])
      await enviar(e.id)
      const antes = await encargo(e.id)
      expect(await rechazo(borrar(e.id, photoId))).toEqual(noSePuede)
      expect(await encargo(e.id)).toEqual(antes)
      expect(mockBorrar).not.toHaveBeenCalled()
      await cuadra(e.itemId)
    })

    it('mandar contra borrar una elegida, a la vez: entra uno y el cliente nunca recibe una foto que ya no existe', async () => {
      for (const primero of ['mandar', 'borrar'] as const) {
        mockAlmacen.clear()
        const e = await conFotos()
        const { photoId } = await subir(e)
        const { version } = await guardar(e.id, [pieza({ itemId: e.itemId, photoIds: [photoId] })])
        const mandarla = () => rechazo(mandar(venueId, e.id, version, dueno()))
        const borrarla = () => rechazo(borrarFoto(venueId, e.id, photoId, version, dueno()))
        const [bien, tarde] = await (primero === 'mandar'
          ? cruzar(prisma, mandarla, borrarla, TOMAR)
          : cruzar(prisma, borrarla, mandarla, TOMAR))
        expect([bien, tarde]).toEqual([null, expect.objectContaining({ statusCode: 409, code: 'WORK_ORDER_CHANGED' })])
        const queda = primero === 'mandar' ? [photoId] : []
        expect((await filas(e.itemId)).map(f => f.id)).toEqual(queda)
        const quote = await prisma.workOrderQuoteItem.findFirstOrThrow({ where: { itemId: e.itemId } })
        expect(quote.photoIds).toEqual(queda)
        await cuadra(e.itemId)
      }
    })

    it('de otra sucursal, de otro encargo o que no existe → 404 y no toca nada', async () => {
      const e = await conFotos()
      const otro = await conFotos()
      const { photoId } = await subir(e)
      const ajena = await sucursal()
      for (const [sucursalId, id, suFoto, message] of [
        [ajena, e.id, photoId, 'No encontramos este encargo.'],
        [venueId, otro.id, photoId, 'Esa foto ya no está en el encargo.'],
        [venueId, e.id, 'no-existe', 'Esa foto ya no está en el encargo.'],
      ])
        expect(await rechazo(borrarFoto(sucursalId, id, suFoto, 1, dueno()))).toEqual({
          statusCode: 404,
          code: 'WORK_ORDER_NOT_FOUND',
          message,
        })
      expect(mockBorrar).not.toHaveBeenCalled()
      await cuadra(e.itemId)
    })

    it('entregado o cancelado → 409 WORK_ORDER_CLOSED y la foto sigue', async () => {
      const e = await conFotos()
      const { photoId } = await subir(e)
      for (const status of ['DELIVERED', 'CANCELLED'] as const) {
        await prisma.workOrder.update({ where: { id: e.id }, data: { status } })
        expect(await rechazo(borrar(e.id, photoId))).toMatchObject({ statusCode: 409, code: 'WORK_ORDER_CLOSED' })
      }
      expect(mockBorrar).not.toHaveBeenCalled()
      await cuadra(e.itemId)
    })

    it('si el almacén no la puede quitar, la foto ya se fue: contesta la ficha y queda en el log', async () => {
      const e = await conFotos()
      const { photoId } = await subir(e)
      const [{ path }] = await filas(e.itemId)
      const aviso = anotaciones()
      mockBorrar.mockRejectedValueOnce(new Error('el almacén no contestó'))
      expect((await borrar(e.id, photoId)).photos).toEqual([])
      await almacenListo()
      expect(aviso.mock.calls).toEqual([['Encargos: quedó una foto sin dueño en el almacén', { path, error: 'el almacén no contestó' }]])
    })

    it('si borrar no se guarda, el archivo no se toca', async () => {
      const e = await conFotos()
      const { photoId } = await subir(e)
      jest.spyOn(activityAudit, 'writeLegacyActivityAuditTx').mockRejectedValueOnce(new Error('sin bitácora'))
      await expect(borrar(e.id, photoId)).rejects.toThrow('sin bitácora')
      expect(mockBorrar).not.toHaveBeenCalled()
      await cuadra(e.itemId)
    })
  })

  it('cada subida y cada borrado dejan su paso: quién, de qué pieza y sin la ruta ni la liga', async () => {
    const e = await conFotos()
    await aprobar(e.id)
    const { photoId } = await subir(e)
    await borrar(e.id, photoId)
    const suyos = (await pasos(e.id)).filter(p => p.action.includes('PHOTO'))
    expect(suyos.map(p => [p.action, p.staffId, p.entity])).toEqual([
      ['WORK_ORDER_PHOTO_ADDED', staffId, 'WorkOrder'],
      ['WORK_ORDER_PHOTO_DELETED', staffId, 'WorkOrder'],
    ])
    for (const { data } of suyos) expect(data).toEqual({ folio: expect.any(String), quoteNumber: 1, photoId, piece: 'Pieza' })
  })
})
