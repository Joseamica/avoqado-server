/**
 * Fotos de las piezas: privadas; se ven con una liga firmada que dura 10 minutos.
 *
 * Los archivos se escriben y se borran FUERA de la transacción, que se puede repetir. Cada intento de subir escribe el suyo y sólo borra el
 * suyo. Si algo se corta a la mitad puede sobrar un archivo; una fila sin su archivo, nunca.
 */
import { randomUUID } from 'crypto'
import type { Prisma, WorkOrder, WorkOrderFile } from '@prisma/client'
import logger from '@/config/logger'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { inspectImage } from '@/services/customer-display/customerDisplayAsset.service'
import { buildPrivateFilePath, deletePrivateFile, savePrivateFileAtPath, signPrivatePreviewUrl } from '@/services/privateStorage.service'
import prisma from '@/utils/prismaClient'
import { anotarPaso, conEncargo, personaDe, versionesDe, type Actor } from './candado'
import type { FichaVista } from './tipos'
import { fichaDe } from './vista'

type Tx = Prisma.TransactionClient

const FOTOS_POR_PIEZA = 6

/** La aprobada, la vigente o el borrador, dicho sin leer antes el encargo. */
const ES_DE_LAS_QUE_CUENTAN: Prisma.WorkOrderQuoteWhereInput = {
  OR: [{ sentAt: null }, { currentOf: { isNot: null } }, { acceptedOf: { isNot: null } }],
}

/**
 * Liga por id de foto. La que no se pudo firmar no viene, y quien llama decide: la ficha del panel abre sin ella; la página del cliente,
 * no. Firmar detiene el hilo (120 fotos, ~80 ms): va de 10 en 10, y entre grupos el servidor atiende lo demás.
 */
export async function ligasDeFotos(fotos: Pick<WorkOrderFile, 'id' | 'path' | 'mimeType'>[]): Promise<Map<string, string>> {
  const ligas = new Map<string, string>()
  for (let i = 0; i < fotos.length; i += 10) {
    if (i > 0) await new Promise(resolve => setImmediate(resolve))
    await Promise.all(
      fotos.slice(i, i + 10).map(async ({ id, path, mimeType }) => {
        try {
          ligas.set(id, await signPrivatePreviewUrl(path, mimeType))
        } catch (error) {
          logger.error('Encargos: no se pudo firmar una foto', {
            fotoId: id,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }),
    )
  }
  return ligas
}

const anotarRuta = (mensaje: string, path: string, error: unknown) =>
  logger.error(mensaje, { path, error: error instanceof Error ? error.message : String(error) })

/** Nadie lo espera y nunca truena: ninguna fila lo nombra ya y, si no se puede quitar, su ruta queda en el log. */
const quitarArchivo = (path: string) =>
  deletePrivateFile(path).catch(error => anotarRuta('Encargos: quedó una foto sin dueño en el almacén', path, error))

/** No se sabe qué quedó guardado: el archivo no se toca y su ruta queda en el log para revisarla. */
const talVezSinDueno = (path: string, error: unknown) =>
  anotarRuta('Encargos: puede haber quedado una foto sin dueño en el almacén', path, error)

/** Como `conEncargo`, para lo que borra fotos: `fn` contesta sus rutas y los archivos se quitan cuando ya se guardó. */
export async function conEncargoQuitandoFotos(
  venueId: string,
  id: string,
  opciones: Parameters<typeof conEncargo>[2],
  fn: (tx: Tx, encargo: WorkOrder) => Promise<string[]>,
): Promise<void> {
  let rutas: string[] = []
  try {
    await conEncargo(venueId, id, opciones, async (tx, encargo) => {
      rutas = []
      rutas = await fn(tx, encargo)
    })
  } catch (error) {
    // Con rutas, todo se escribió y falló al cerrar: pudo guardarse y perderse la respuesta. Un rechazo nuestro, no: las rutas son de un
    // intento que la base deshizo antes de repetirlo.
    if (!(error instanceof AppError)) for (const path of rutas) talVezSinDueno(path, error)
    throw error
  }
  for (const path of rutas) void quitarArchivo(path)
}

/** El paso lleva el número del borrador, donde se eligen las fotos; si no hay, el de lo último que se mandó. */
async function anotarFoto(tx: Tx, encargo: WorkOrder, action: string, foto: { photoId: string; piece: string }, actor: Actor) {
  const { borrador, mandada, aprobada } = await versionesDe(tx, encargo)
  await anotarPaso(tx, encargo, action, (borrador ?? mandada ?? aprobada)!.number, actor, foto)
}

/** Sólo la guarda, sin subir `version`: nadie la ve hasta que se elige en el borrador. Repetir la misma `clientKey` contesta la misma. */
export async function subirFoto(
  venueId: string,
  id: string,
  itemId: string,
  { clientKey, buffer }: { clientKey: string; buffer: Buffer },
  actor: Actor,
): Promise<{ photoId: string }> {
  const imagen = inspectImage(buffer)
  if (imagen?.mime !== 'image/jpeg' && imagen?.mime !== 'image/png') throw new BadRequestError('Sube la foto en JPG o PNG.')

  // Antes de escribir el archivo, para no escribirlo de balde, y otra vez con el encargo tomado, que es la que decide.
  const leerPieza = async (db: Tx) => {
    const pieza = await db.workOrderItem.findFirst({
      where: { id: itemId, workOrder: { id, venueId }, quoteItems: { some: { quote: ES_DE_LAS_QUE_CUENTAN } } },
      select: {
        title: true,
        files: { where: { clientKey }, select: { id: true, path: true } },
        _count: { select: { files: true } },
      },
    })
    if (!pieza) throw new NotFoundError('Esa pieza ya no está en el encargo. Vuelve a abrirlo.', 'WORK_ORDER_NOT_FOUND')
    if (!pieza.files[0] && pieza._count.files >= FOTOS_POR_PIEZA)
      throw new BadRequestError(`Puedes tener hasta ${FOTOS_POR_PIEZA} fotos por pieza.`)
    return pieza
  }

  let [foto] = (await leerPieza(prisma)).files
  if (!foto) {
    const path = buildPrivateFilePath('encargos', `${randomUUID()}.${imagen.ext}`)
    try {
      await savePrivateFileAtPath(path, buffer, imagen.mime)
      foto = await conEncargo(venueId, id, {}, async (tx, encargo) => {
        const pieza = await leerPieza(tx)
        if (pieza.files[0]) return pieza.files[0]
        const nueva = await tx.workOrderFile.create({
          data: { itemId, clientKey, path, mimeType: imagen.mime, sizeBytes: buffer.length, createdByStaffId: personaDe(actor) },
          select: { id: true, path: true },
        })
        await anotarFoto(tx, encargo, 'WORK_ORDER_PHOTO_ADDED', { photoId: nueva.id, piece: pieza.title }, actor)
        return nueva
      })
    } catch (error) {
      // La fila pudo entrar aunque se perdiera la respuesta: con el encargo tomado otra vez, ya se sabe. Si ni eso se puede saber, el
      // archivo se queda.
      const quedo = await conEncargo(venueId, id, { cerrado: 'dejar' }, tx =>
        tx.workOrderFile.findUnique({ where: { itemId_clientKey: { itemId, clientKey } }, select: { id: true, path: true } }),
      ).catch(() => {
        talVezSinDueno(path, error)
        throw error
      })
      if (!quedo) {
        void quitarArchivo(path)
        throw error
      }
      foto = quedo
    }
    if (foto.path !== path) void quitarArchivo(path)
  }
  return { photoId: foto.id }
}

/** La saca del borrador y sube `version`. La que ya va en una versión mandada no se borra: el cliente la vio o la puede ver. */
export async function borrarFoto(venueId: string, id: string, photoId: string, expectedVersion: number, actor: Actor): Promise<FichaVista> {
  await conEncargoQuitandoFotos(venueId, id, { expectedVersion }, async (tx, encargo) => {
    const foto = await tx.workOrderFile.findFirst({
      where: { id: photoId, item: { workOrderId: id } },
      select: { path: true, itemId: true, item: { select: { title: true } } },
    })
    if (!foto) throw new NotFoundError('Esa foto ya no está en el encargo.', 'WORK_ORDER_NOT_FOUND')
    const mandadas = await tx.workOrderQuoteItem.count({
      where: { itemId: foto.itemId, photoIds: { has: photoId }, quote: { sentAt: { not: null } } },
    })
    if (mandadas > 0)
      throw new ConflictError('Esa foto ya va en una cotización que mandaste. No se puede borrar.', 'WORK_ORDER_PHOTO_IN_QUOTE')
    await tx.$executeRaw`
      UPDATE "WorkOrderQuoteItem" SET "photoIds" = array_remove("photoIds", ${photoId})
      WHERE "itemId" = ${foto.itemId} AND ${photoId} = ANY("photoIds")`
    await tx.workOrderFile.delete({ where: { id: photoId } })
    await tx.workOrder.update({ where: { id, venueId }, data: { version: { increment: 1 } } })
    await anotarFoto(tx, encargo, 'WORK_ORDER_PHOTO_DELETED', { photoId, piece: foto.item.title }, actor)
    return [foto.path]
  })
  return fichaDe(venueId, id, actor)
}
