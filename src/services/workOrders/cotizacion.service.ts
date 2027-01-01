/**
 * Encargos: lo que le pasa a una cotización ya escrita: mandarla, aprobarla, mover la fecha, hacer otra liga y cancelar.
 *
 * Sólo `aprobarEnTx` aprueba, venga del personal o de la liga del cliente. Aquí no sale ningún aviso: la transacción se puede repetir.
 */
import type { Order, Prisma, WorkOrder, WorkOrderAcceptedVia, WorkOrderQuote } from '@prisma/client'
import { BadRequestError, ConflictError, ForbiddenError } from '@/errors/AppError'
import { generateTrackingToken, TRACKING_TOKEN_PATTERN } from '@/services/online-ordering/trackingToken'
import prisma from '@/utils/prismaClient'
import type { TxConReintento } from '@/utils/serializableRetry'
import { ajustesParaEscribir } from './ajustes.service'
import { ajustarCuentaEnTx, porQueNoCabe } from './cambioDePrecio'
import {
  anotarPaso,
  conEncargo,
  encargoCambiado,
  encargoCerrado,
  encargoNoEncontrado,
  estaCerrado,
  personaDe,
  versionesDe,
  type Actor,
} from './candado'
import {
  cerrarSinCobroEnTx,
  dejarEnCeroEnTx,
  reescribirCuentaEnTx,
  sinEsperarEnLaTerminal,
  trasCerrarSinCobro,
  type CierreSinCobro,
} from './contenido'
import { saldoDelEncargo } from './cuenta'
import { suLiga } from './publico.service'
import { diaDeLaFecha, estaVencida, fechaDelDia, hayCambioPendiente, queAprueba } from './reglas'
import type { FichaVista, TasaDeEncargo } from './tipos'
import { fichaDe } from './vista'

type Tx = Prisma.TransactionClient

/** De 1 a 80 caracteres y alguno que se lea; sin los de control ni medio emoji, que la base no guarda. */
const NOMBRE = /^(?=.*[\p{L}\p{N}])[^\p{Cc}\p{Cs}]{1,80}$/u

const cotizacionCambio = () => new ConflictError('La cotización cambió. Revisa la nueva.', 'WORK_ORDER_QUOTE_CHANGED')

async function yaVencio(tx: Tx, { venueId }: WorkOrder, { validUntil }: WorkOrderQuote): Promise<boolean> {
  const { timezone } = await tx.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
  return estaVencida(diaDeLaFecha(validUntil), new Date(), timezone)
}

/** El número de la que ve el cliente o, si nunca se le mandó, el del borrador. */
async function numeroALaVista(tx: Tx, encargo: WorkOrder): Promise<number> {
  const { aprobada, mandada, borrador } = await versionesDe(tx, encargo)
  return (mandada ?? aprobada ?? borrador)!.number
}

/** Quien aprueba: una persona del negocio, o el cliente desde su liga con el nombre que escribió. */
interface QuienAprueba {
  via: WorkOrderAcceptedVia
  staffId: string | null
  name: string | null
  ip?: string
}

/** Truena si no se puede. Al cliente se le dice a quién preguntarle, no lo que el negocio tiene que arreglar. */
function exigirQueSePuedaAprobar(
  encargo: WorkOrder,
  abierta: Order | null,
  saldo: Awaited<ReturnType<typeof saldoDelEncargo>>,
  quote: WorkOrderQuote,
  delCliente: boolean,
): void {
  if (delCliente && abierta?.terminalRequestedAt)
    throw new ConflictError('Te están cobrando este encargo. Intenta en unos minutos.', 'WORK_ORDER_AT_TERMINAL')
  sinEsperarEnLaTerminal(abierta, 'aprobar el cambio')
  const no = porQueNoCabe(encargo, saldo, quote)
  if (!no) return
  throw delCliente ? new ConflictError('El negocio tiene que revisar este cambio. Escríbele.', 'WORK_ORDER_PRICE_BELOW_PAID') : no
}

/** Con la cuenta y el encargo tomados. Si bajó justo a lo ya pagado la cierra, y contesta ese cierre. */
async function aprobarEnTx(
  tx: TxConReintento,
  encargo: WorkOrder,
  abierta: Order | null,
  quote: WorkOrderQuote,
  quien: QuienAprueba,
): Promise<CierreSinCobro | null> {
  const { id, venueId, acceptedQuoteId } = encargo
  const saldo = await saldoDelEncargo(tx, encargo)
  exigirQueSePuedaAprobar(encargo, abierta, saldo, quote, quien.via === 'LINK')
  const ahora = new Date()
  // Con los ajustes tomados, nadie archiva la etapa a la que van a entrar las piezas.
  await ajustesParaEscribir(tx, venueId)
  const primera = await tx.workOrderStage.findFirst({
    where: { venueId, archivedAt: null },
    orderBy: [{ position: 'asc' }, { id: 'asc' }],
    select: { id: true },
  })

  // Las que ya estaban acordadas y siguen no se tocan: ni su etapa, aunque esté archivada, ni si ya están listas.
  const entran: Prisma.WorkOrderItemWhereInput = {
    workOrderId: id,
    quoteItems: { some: { quoteId: quote.id } },
    OR: [{ addedAt: null }, { removedAt: { not: null } }],
  }
  // Una que regresa conserva su etapa si sigue viva, pero ya no está lista: puede traer otras medidas. Va antes de darles vida: después
  // ya no se distinguen.
  await tx.workOrderItem.updateMany({
    where: { AND: [entran, { OR: [{ stageId: null }, { stage: { archivedAt: { not: null } } }] }] },
    data: { stageId: primera?.id ?? null },
  })
  await tx.workOrderItem.updateMany({ where: entran, data: { addedAt: ahora, removedAt: null, readyAt: null } })
  if (acceptedQuoteId)
    await tx.workOrderItem.updateMany({
      where: { workOrderId: id, quoteItems: { some: { quoteId: acceptedQuoteId }, none: { quoteId: quote.id } } },
      data: { removedAt: ahora },
    })
  await tx.$executeRaw`
    UPDATE "WorkOrderItem" i SET title = p.title FROM "WorkOrderQuoteItem" p WHERE p."itemId" = i.id AND p."quoteId" = ${quote.id}`

  await tx.workOrderQuote.update({
    where: { id: quote.id },
    data: {
      sentAt: quote.sentAt ?? ahora,
      acceptedAt: ahora,
      acceptedVia: quien.via,
      acceptedByName: quien.name,
      acceptedByStaffId: personaDe(quien),
    },
  })
  const aprobado = await tx.workOrder.update({
    where: { id, venueId },
    data: {
      status: 'ACCEPTED',
      currentQuoteId: quote.id,
      acceptedQuoteId: quote.id,
      promisedOn: quote.promisedOn,
      promisedTime: quote.promisedTime,
      ivaTratamiento: quote.ivaTratamiento,
      version: { increment: 1 },
    },
  })
  await anotarPaso(tx, encargo, 'WORK_ORDER_APPROVED', quote.number, quien, { via: quien.via, ...(quien.name && { name: quien.name }) })
  const cambio = quote.total.minus(saldo.acordado)
  return ajustarCuentaEnTx(tx, aprobado, abierta, { cambio, motivo: 'Ajuste de precio', persona: personaDe(quien) })
}

export async function mandar(venueId: string, id: string, expectedVersion: number, actor: Actor): Promise<FichaVista> {
  await conEncargo(venueId, id, { expectedVersion }, async (tx, encargo) => {
    const { borrador } = await versionesDe(tx, encargo)
    if (!borrador) throw new ConflictError('No hay una cotización nueva que mandar.', 'WORK_ORDER_NO_DRAFT')
    if (await yaVencio(tx, encargo, borrador)) throw new BadRequestError('La vigencia ya pasó. Pon una de hoy en adelante.')
    // Si no, el cliente podría aprobar una entrega que ya pasó.
    if (borrador.promisedOn && borrador.validUntil > borrador.promisedOn)
      throw new BadRequestError('La vigencia no puede pasar del día de entrega.')
    const no = porQueNoCabe(encargo, await saldoDelEncargo(tx, encargo), borrador)
    if (no) throw no
    await tx.workOrderQuote.update({ where: { id: borrador.id }, data: { sentAt: new Date() } })
    await tx.workOrder.update({ where: { id, venueId }, data: { currentQuoteId: borrador.id, version: { increment: 1 } } })
    await anotarPaso(tx, encargo, 'WORK_ORDER_QUOTE_SENT', borrador.number, actor)
  })
  return fichaDe(venueId, id, actor)
}

/** «Aprobar por el cliente»: lo más nuevo que falta, aunque sea un borrador o ya haya vencido. */
export async function aprobarPorPersonal(
  venueId: string,
  id: string,
  { expectedVersion, quoteNumber }: { expectedVersion: number; quoteNumber: number },
  actor: Actor,
): Promise<FichaVista> {
  const cierre = await conEncargo(venueId, id, { conCuenta: true, expectedVersion }, async (tx, encargo, abierta) => {
    const quote = queAprueba(await versionesDe(tx, encargo))
    if (quote?.number !== quoteNumber) throw cotizacionCambio()
    return aprobarEnTx(tx, encargo, abierta, quote, { via: 'STAFF', staffId: actor.staffId, name: null })
  })
  if (cierre) await trasCerrarSinCobro(venueId, cierre)
  return fichaDe(venueId, id, actor)
}

/** El cliente aprueba la versión que tiene enfrente. Repetir la que ya quedó aprobada contesta igual y no cambia nada. */
export async function aprobarPorLiga(
  token: string,
  { quoteNumber, name }: { quoteNumber: number; name: string },
  { ip }: { ip: string },
): Promise<{ venueId: string; workOrderId: string; approvedNumber: number }> {
  const suyo = TRACKING_TOKEN_PATTERN.test(token)
    ? await prisma.workOrder.findUnique({ where: suLiga(token), select: { id: true, venueId: true } })
    : null
  if (!suyo) throw encargoNoEncontrado()
  const nombre = name.trim()
  if (!NOMBRE.test(nombre)) throw new BadRequestError('Escribe tu nombre para aprobar, con hasta 80 letras.')

  const { id, venueId } = suyo
  const cierre = await conEncargo(venueId, id, { conCuenta: true, cerrado: 'dejar' }, async (tx, encargo, abierta) => {
    // La liga pudo cambiar mientras se esperaba el encargo; y sin nada mandado, para el cliente todavía no existe.
    if (encargo.publicToken !== token || !encargo.currentQuoteId) throw encargoNoEncontrado()
    const quote = await tx.workOrderQuote.findUnique({ where: { workOrderId_number: { workOrderId: id, number: quoteNumber } } })
    const approved = !!quote?.acceptedAt
    if (approved && encargo.status !== 'CANCELLED') return null
    if (estaCerrado(encargo)) throw encargoCerrado({ approved })
    if (!quote || quote.id !== encargo.currentQuoteId) throw cotizacionCambio()
    if (await yaVencio(tx, encargo, quote))
      throw new ConflictError('Esta cotización ya venció. Pídele al negocio que la renueve.', 'WORK_ORDER_QUOTE_EXPIRED')
    return aprobarEnTx(tx, encargo, abierta, quote, { via: 'LINK', staffId: null, name: nombre, ip })
  })
  if (cierre) await trasCerrarSinCobro(venueId, cierre)
  return { venueId, workOrderId: id, approvedNumber: quoteNumber }
}

export async function moverFecha(
  venueId: string,
  id: string,
  { expectedVersion, promisedOn, promisedTime }: { expectedVersion: number; promisedOn: string | null; promisedTime: string | null },
  actor: Actor,
): Promise<FichaVista> {
  await conEncargo(venueId, id, { expectedVersion }, async (tx, encargo) => {
    const versiones = await versionesDe(tx, encargo)
    // Con algo por aprobar, la fecha va ahí: movida aquí, al aprobarlo regresaría la vieja.
    if (!versiones.aprobada || hayCambioPendiente(versiones))
      throw new ConflictError('Hay un cambio sin aprobar. Cambia la fecha en la cotización.', 'WORK_ORDER_CHANGE_PENDING')
    await tx.workOrder.update({
      where: { id, venueId },
      data: { promisedOn: promisedOn && fechaDelDia(promisedOn), promisedTime, version: { increment: 1 } },
    })
    await anotarPaso(tx, encargo, 'WORK_ORDER_DATE_CHANGED', versiones.aprobada.number, actor, {
      before: { promisedOn: encargo.promisedOn && diaDeLaFecha(encargo.promisedOn), promisedTime: encargo.promisedTime },
      after: { promisedOn, promisedTime },
    })
  })
  return fichaDe(venueId, id, actor)
}

/** La liga anterior deja de abrir desde ese momento. */
export async function otraLiga(venueId: string, id: string, expectedVersion: number, actor: Actor): Promise<FichaVista> {
  await conEncargo(venueId, id, { expectedVersion }, async (tx, encargo) => {
    await tx.workOrder.update({
      where: { id, venueId },
      data: { publicToken: generateTrackingToken(), version: { increment: 1 } },
    })
    await anotarPaso(tx, encargo, 'WORK_ORDER_LINK_RENEWED', await numeroALaVista(tx, encargo), actor)
  })
  return fichaDe(venueId, id, actor)
}

export interface CancelacionInput {
  expectedVersion: number
  reason: string
  /** Lo que la ventana dijo que se queda el negocio: lo de todas sus cuentas, sin lo recibido antes de usar Avoqado. Vacío, nada. */
  keep?: Prisma.Decimal
}

/**
 * El dinero que se regresa sale antes, cada abono por su lado: con la cuenta ya cerrada se restaría de las ventas y no de los abonos.
 * Lo que se queda el negocio es venta de hoy, sin puntos ni sello. Una cuenta ya pagada se queda como está.
 */
export async function cancelar(
  venueId: string,
  id: string,
  { expectedVersion, reason, keep }: CancelacionInput,
  actor: Actor,
): Promise<FichaVista> {
  await conEncargo(venueId, id, { conCuenta: true, expectedVersion }, async (tx, encargo, abierta) => {
    sinEsperarEnLaTerminal(abierta, 'cancelar')
    const { recibido, huboCobro, cuentas } = await saldoDelEncargo(tx, encargo)
    // Una cuenta sin un solo cobro no lo pide: nace antes de cobrar, y ese cobro pudo fallar.
    if (huboCobro && !actor.devolver) throw new ForbiddenError('Para cancelar un encargo con dinero necesitas el permiso de devolver.')
    if (!recibido.equals(keep ?? 0)) throw encargoCambiado()

    const cargo = cuentas.find(c => c.id === abierta?.id)?.recibido
    if (abierta && cargo?.greaterThan(0)) {
      const renglon = {
        productName: 'Cargo por cancelación',
        quantity: 1,
        unitPrice: cargo,
        total: cargo,
        satProductKey: null,
        satUnitKey: null,
      }
      await reescribirCuentaEnTx(tx, abierta, { renglones: [{ ...renglon, ivaTratamiento: encargo.ivaTratamiento as TasaDeEncargo }] })
      await cerrarSinCobroEnTx(tx, abierta, { staffId: personaDe(actor), conEfectos: false })
    } else if (abierta) {
      await dejarEnCeroEnTx(tx, encargo, abierta, 'Encargo cancelado')
    }
    await tx.workOrder.update({
      where: { id, venueId },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancelledByStaffId: personaDe(actor),
        cancelReason: reason,
        version: { increment: 1 },
      },
    })
    const datos = huboCobro ? { keep: recibido.toNumber() } : {}
    await anotarPaso(tx, encargo, 'WORK_ORDER_CANCELLED', await numeroALaVista(tx, encargo), actor, datos)
  })
  return fichaDe(venueId, id, actor)
}
