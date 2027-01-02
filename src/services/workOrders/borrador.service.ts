/**
 * Encargos: crear, guardar el borrador y quitar un cambio.
 *
 * Un borrador es la versión sin mandar (a lo más una). Guardarlo nunca toca la mandada ni la aprobada: el cliente puede aprobar la
 * suya mientras tanto. Qué se quita en cada caso lo dice `queQuita`.
 */
import { Prisma, type WorkOrder, type WorkOrderSettings } from '@prisma/client'
import cuid from 'cuid'
import { BadRequestError, ConflictError, ForbiddenError } from '@/errors/AppError'
import { fichaVigenteEnTx } from '@/services/customer/fichaVigente'
import { exigirClienteVivo } from '@/services/customers/clienteVivo'
import { generateTrackingToken } from '@/services/online-ordering/trackingToken'
import { assertVenueSalesEnabled } from '@/services/venueSalesGuard'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { ajustesParaEscribir } from './ajustes.service'
import { exigirQueQuepaLoDeAntes, porQueNoCabe } from './cambioDePrecio'
import { anotarPaso, personaDe, versionesDe, type Actor } from './candado'
import { saldoDelEncargo } from './cuenta'
import { conEncargoQuitandoFotos } from './fotos.service'
import { exigirPermisoDeCostos, loQueSeGuarda } from './piezas'
import { fechaDelDia, importeDelRenglon, queQuita, sinRepetir, soloLasQueCuentan, totalDeLaPieza, versionesQueCuentan } from './reglas'
import type { BorradorInput, CrearInput, FichaVista } from './tipos'
import { fichaDe } from './vista'

type Tx = Prisma.TransactionClient

const TOPE = new Prisma.Decimal('99999999.99')

/** El siguiente folio de la sucursal. El candado va al final de los demás y se suelta con la transacción. */
async function siguienteFolio(tx: Tx, venueId: string): Promise<number> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`work-order-number:${venueId}`}, 0))::text`
  const { _max } = await tx.workOrder.aggregate({ where: { venueId }, _max: { number: true } })
  return (_max.number ?? 0) + 1
}

async function vendedorDe(tx: Tx, venueId: string, elegido: string | null | undefined, actor: Actor): Promise<string | null> {
  const aqui = await tx.staffVenue.findFirst({
    where: { venueId, staffId: elegido ?? actor.staffId, active: true, staff: { active: true } },
    select: { staffId: true },
  })
  if (elegido && !aqui) throw new BadRequestError('Ese vendedor no trabaja en esta sucursal.')
  return aqui?.staffId ?? null
}

const totalDe = ({ pieces }: BorradorInput) => Prisma.Decimal.sum(...pieces.map(p => totalDeLaPieza(p.lines)))

/** Escribe el borrador completo (el que haya se reemplaza, con su mismo número) y contesta su número. */
async function escribirBorrador(tx: Tx, encargo: WorkOrder, draft: BorradorInput, ajustes: WorkOrderSettings | null, actor: Actor) {
  const workOrderId = encargo.id
  const conocidas = draft.pieces.flatMap(p => p.itemId ?? [])
  if (!sinRepetir(conocidas)) throw new BadRequestError('Una pieza viene dos veces. Vuelve a abrir el encargo.')
  const items = await tx.workOrderItem.findMany({
    where: { workOrderId, id: { in: conocidas } },
    select: { id: true, files: { select: { id: true } } },
    take: conocidas.length,
  })
  if (items.length < conocidas.length) throw new BadRequestError('Una de las piezas no es de este encargo. Vuelve a abrirlo.')

  const total = totalDe(draft)
  if (total.gt(TOPE)) throw new BadRequestError('El total no puede pasar de $99,999,999.99.')
  if (total.lt(draft.depositAmount)) throw new BadRequestError('El anticipo no puede pasar del total.')
  const no = porQueNoCabe(encargo, await saldoDelEncargo(tx, encargo), { total, ivaTratamiento: draft.ivaTratamiento })
  // Bajar de lo recibido sí se guarda: quizá falta devolver, o corregir lo de antes. Si ya no se puede, mandarla dice que quite el cambio.
  if (no instanceof BadRequestError) throw no

  const { borrador, mandada, aprobada } = versionesQueCuentan(
    encargo,
    await tx.workOrderQuote.findMany({
      where: { workOrderId, ...soloLasQueCuentan(encargo) },
      select: {
        id: true,
        sentAt: true,
        items: { select: { itemId: true, fields: true, photoIds: true, markupPercent: true, costLines: true } },
      },
      take: 3,
    }),
  )
  // Lo que no viene en el cuerpo se toma del borrador; si la pieza no está ahí, de la mandada, y si tampoco, de la aprobada.
  const anteriores = [borrador, mandada, aprobada].flatMap(v => v?.items ?? [])
  const piezas = draft.pieces.map((p, position) => ({
    id: cuid(),
    itemId: p.itemId ?? cuid(),
    position,
    total: totalDeLaPieza(p.lines),
    ...loQueSeGuarda(p, {
      antes: anteriores.find(a => a.itemId === p.itemId),
      fotos: items.find(i => i.id === p.itemId)?.files.map(f => f.id) ?? [],
      ajustes,
    }),
  }))

  const datos = {
    ivaTratamiento: draft.ivaTratamiento,
    total,
    depositAmount: new Prisma.Decimal(draft.depositAmount),
    validUntil: fechaDelDia(draft.validUntil),
    promisedOn: draft.promisedOn ? fechaDelDia(draft.promisedOn) : null,
    promisedTime: draft.promisedTime,
    terms: draft.terms,
  }
  let quote: { id: string; number: number }
  if (borrador) {
    await tx.workOrderQuoteItem.deleteMany({ where: { quoteId: borrador.id } })
    quote = await tx.workOrderQuote.update({ where: { id: borrador.id }, data: datos })
  } else {
    const { _max } = await tx.workOrderQuote.aggregate({ where: { workOrderId }, _max: { number: true } })
    quote = await tx.workOrderQuote.create({
      data: { ...datos, workOrderId, number: (_max.number ?? 0) + 1, createdByStaffId: personaDe(actor) },
    })
  }
  await tx.workOrderItem.createMany({
    data: piezas.filter((_, i) => !draft.pieces[i].itemId).map(({ itemId: id, title }) => ({ id, workOrderId, title })),
  })
  await tx.workOrderQuoteItem.createMany({ data: piezas.map(p => ({ ...p, quoteId: quote.id })) })
  await tx.workOrderQuoteLine.createMany({
    data: draft.pieces.flatMap((p, i) =>
      p.lines.map((l, position) => ({
        quoteItemId: piezas[i].id,
        position,
        concept: l.concept,
        quantity: new Prisma.Decimal(l.quantity),
        unitPrice: new Prisma.Decimal(l.unitPrice),
        amount: importeDelRenglon(l.quantity, l.unitPrice),
        satProductKey: l.satProductKey ?? null,
        satUnitKey: l.satUnitKey ?? null,
      })),
    ),
  })
  return quote.number
}

/** Borra las piezas que ya no están en ninguna versión, con sus fotos, y contesta las rutas de sus archivos. */
async function borrarPiezasSueltas(tx: Tx, workOrderId: string): Promise<string[]> {
  const sueltas = await tx.workOrderItem.findMany({
    where: { workOrderId, addedAt: null, quoteItems: { none: {} } },
    select: { id: true, files: { select: { path: true } } },
    take: 20, // las piezas que caben en una versión; si hubiera más, se van al siguiente guardado
  })
  await tx.workOrderItem.deleteMany({ where: { id: { in: sueltas.map(p => p.id) } } })
  return sueltas.flatMap(p => p.files.map(f => f.path))
}

const crear = (venueId: string, { altaKey, customerId, sellerStaffId, receivedBefore, draft }: CrearInput, actor: Actor) =>
  withDeadlockRetry(
    async tx => {
      const ajustes = await ajustesParaEscribir(tx, venueId)
      if (!ajustes?.enabled) throw new ConflictError('Prende Encargos en Configuración para crear uno.', 'WORK_ORDER_DISABLED')
      // Toma la ficha: o el encargo entra antes y frena la baja del cliente, o la baja entra antes y aquí se ve.
      await exigirClienteVivo(tx, venueId, customerId)
      const { id: vigente } = await fichaVigenteEnTx(tx, venueId, customerId)
      const cliente = await tx.customer.findUniqueOrThrow({
        where: { id: vigente, venueId },
        select: { firstName: true, lastName: true, phone: true },
      })
      await tx.$queryRaw`SELECT 1 FROM "Venue" WHERE id = ${venueId} FOR SHARE`
      await assertVenueSalesEnabled(venueId, tx)
      if (receivedBefore) exigirQueQuepaLoDeAntes(new Prisma.Decimal(receivedBefore), totalDe(draft))

      const encargo = await tx.workOrder.create({
        data: {
          venueId,
          altaKey,
          customerId: vigente,
          customerName: nombreDeLaClienta(cliente) ?? 'Cliente sin nombre',
          customerPhone: cliente.phone,
          sellerStaffId: await vendedorDe(tx, venueId, sellerStaffId, actor),
          createdByStaffId: personaDe(actor),
          ivaTratamiento: draft.ivaTratamiento,
          receivedBefore: receivedBefore || null,
          publicToken: generateTrackingToken(),
          number: await siguienteFolio(tx, venueId),
        },
      })
      const quoteNumber = await escribirBorrador(tx, encargo, draft, ajustes, actor)
      await anotarPaso(tx, encargo, 'WORK_ORDER_CREATED', quoteNumber, actor)
      if (receivedBefore)
        await anotarPaso(tx, encargo, 'WORK_ORDER_RECEIVED_BEFORE_SET', quoteNumber, actor, { before: 0, after: receivedBefore })
      return { id: encargo.id }
    },
    { etiqueta: 'crearEncargo' },
  )

/** Repetir el alta con la misma `altaKey` contesta el encargo que ya nació, sin tocarlo y antes que cualquier otra regla. */
export async function crearEncargo(venueId: string, input: CrearInput, actor: Actor): Promise<FichaVista> {
  exigirPermisoDeCostos(input.draft, actor)
  if (input.receivedBefore && !actor.devolver) throw new ForbiddenError('Para anotar lo recibido antes necesitas el permiso de devolver.')
  const yaNacido = () =>
    prisma.workOrder.findUnique({ where: { venueId_altaKey: { venueId, altaKey: input.altaKey } }, select: { id: true } })
  const encargo =
    (await yaNacido()) ??
    (await crear(venueId, input, actor).catch(async error => {
      // La otra petición con la misma llave pudo entrar mientras ésta corría (P2002), y luego apagarse Encargos o irse el cliente.
      const nacido = await yaNacido()
      if (!nacido) throw error
      return nacido
    }))
  return fichaDe(venueId, encargo.id, actor)
}

export async function guardarBorrador(
  venueId: string,
  id: string,
  { expectedVersion, draft }: { expectedVersion: number; draft: BorradorInput },
  actor: Actor,
): Promise<FichaVista> {
  exigirPermisoDeCostos(draft, actor)
  await conEncargoQuitandoFotos(venueId, id, { expectedVersion }, async (tx, encargo) => {
    const ajustes = await ajustesParaEscribir(tx, venueId)
    const number = await escribirBorrador(tx, encargo, draft, ajustes, actor)
    await tx.workOrder.update({ where: { id, venueId }, data: { version: { increment: 1 } } })
    await anotarPaso(tx, encargo, 'WORK_ORDER_DRAFT_SAVED', number, actor)
    return borrarPiezasSueltas(tx, id)
  })
  return fichaDe(venueId, id, actor)
}

export async function quitarCambio(venueId: string, id: string, expectedVersion: number, actor: Actor): Promise<FichaVista> {
  await conEncargoQuitandoFotos(venueId, id, { expectedVersion }, async (tx, encargo) => {
    const versiones = await versionesDe(tx, encargo)
    const quita = queQuita(versiones)
    const retirada = quita?.mandada ? versiones.mandada : null
    const borrado = quita?.borrador ? versiones.borrador : null
    const quitada = retirada ?? borrado
    if (!quitada) throw new ConflictError('No hay un cambio que quitar.', 'WORK_ORDER_NO_DRAFT')

    if (borrado) await tx.workOrderQuote.delete({ where: { id: borrado.id } })
    if (retirada) await tx.workOrderQuote.update({ where: { id: retirada.id }, data: { withdrawnAt: new Date() } })
    await tx.workOrder.update({
      where: { id, venueId },
      data: { version: { increment: 1 }, ...(retirada && { currentQuoteId: encargo.acceptedQuoteId }) },
    })
    // Si se van las dos, el paso nombra la que vio el cliente y anota aparte el borrador: desaparece y su número queda libre.
    const ademas = retirada && borrado ? { draftNumber: borrado.number } : {}
    await anotarPaso(tx, encargo, 'WORK_ORDER_CHANGE_DISCARDED', quitada.number, actor, ademas)
    return borrarPiezasSueltas(tx, id)
  })
  return fichaDe(venueId, id, actor)
}
