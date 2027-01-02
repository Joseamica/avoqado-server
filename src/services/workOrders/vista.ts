// La ficha de un encargo: lo acordado, lo mandado y el borrador, con sus piezas y fotos.
import { Prisma, type WorkOrderFile } from '@prisma/client'
import { nombreDeLaClienta } from '@/utils/nombreDeLaClienta'
import prisma from '@/utils/prismaClient'
import { terminalesQueSirven } from './abonar.service'
import { encargoNoEncontrado, type LoQuePuede } from './candado'
import { accionesDe, dineroDe, lasQueSePuedenMarcar, leerDinero } from './dinero'
import { ligasDeFotos } from './fotos.service'
import {
  diaDeLaFecha,
  estaVencida,
  estadoDeCotizacion,
  folioDeEncargo,
  hayCambioPendiente,
  soloLasQueCuentan,
  versionesQueCuentan,
} from './reglas'
import type { CostoInput, CotizacionVista, FichaVista, PiezaVista, TasaDeEncargo } from './tipos'

/** La página donde el cliente ve y aprueba. Las pantallas la comparten tal cual; nunca arman el host. */
export const urlDelEncargo = (token: string): string =>
  `${(process.env.WORK_ORDER_PAGE_BASE_URL || 'https://pay.avoqado.io').replace(/\/+$/, '')}/encargo/${token}`

const conPiezas = {
  items: { orderBy: { position: 'asc' }, include: { lines: { orderBy: { position: 'asc' } }, item: true } },
} satisfies Prisma.WorkOrderQuoteInclude
type Version = Prisma.WorkOrderQuoteGetPayload<{ include: typeof conPiezas }>

const instante = (fecha: Date | null): string | null => fecha?.toISOString() ?? null

const piezaDe = (p: Version['items'][number], verCostos: boolean): PiezaVista => ({
  itemId: p.itemId,
  title: p.title,
  fields: p.fields as unknown as PiezaVista['fields'],
  photoIds: p.photoIds,
  lines: p.lines.map(l => ({
    concept: l.concept,
    quantity: l.quantity.toNumber(),
    unitPrice: l.unitPrice.toNumber(),
    satProductKey: l.satProductKey,
    satUnitKey: l.satUnitKey,
    amount: l.amount.toNumber(),
  })),
  total: p.total.toNumber(),
  ...(verCostos && p.markupPercent && p.costLines
    ? { costs: { markupPercent: p.markupPercent.toNumber(), lines: p.costLines as unknown as CostoInput[] } }
    : {}),
})

/** `locked`: ya va en alguna versión que se mandó, aunque después se haya reemplazado o retirado. */
const fotosDe = (tx: Prisma.TransactionClient, itemIds: string[]) =>
  tx.$queryRaw<(Pick<WorkOrderFile, 'id' | 'itemId' | 'clientKey' | 'path' | 'mimeType'> & { locked: boolean })[]>`
    SELECT f.id, f."itemId", f."clientKey", f.path, f."mimeType", EXISTS (
      SELECT 1 FROM "WorkOrderQuoteItem" p JOIN "WorkOrderQuote" q ON q.id = p."quoteId"
      WHERE p."itemId" = f."itemId" AND q."sentAt" IS NOT NULL AND f.id = ANY(p."photoIds")
    ) AS locked
    FROM "WorkOrderFile" f WHERE f."itemId" = ANY(${itemIds}) ORDER BY f."createdAt", f.id`

/**
 * El encargo, sus versiones y sus fotos, todo del mismo momento: si alguien guarda en medio, sale entero como estaba y el siguiente
 * guardado recibe 409. Sólo lee: ni bloquea a quien escribe ni lo espera.
 */
const leer = (venueId: string, id: string) =>
  prisma.$transaction(
    async tx => {
      const encargo = await tx.workOrder.findUnique({
        where: { id, venueId },
        include: {
          venue: { select: { timezone: true } },
          customer: { select: { phone: true, active: true } },
          seller: { select: { id: true, firstName: true, lastName: true } },
        },
      })
      if (!encargo) throw encargoNoEncontrado()
      const versiones = await tx.workOrderQuote.findMany({
        where: { workOrderId: id, ...soloLasQueCuentan(encargo) },
        include: conPiezas,
        take: 3,
      })
      return {
        encargo,
        versiones,
        fotos: await fotosDe(tx, [...new Set(versiones.flatMap(v => v.items.map(p => p.itemId)))]),
        dinero: encargo.acceptedQuoteId ? await leerDinero(tx, encargo) : null,
      }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )

export async function fichaDe(venueId: string, id: string, quien: LoQuePuede): Promise<FichaVista> {
  const { verCostos, verLiga } = quien
  const { encargo, versiones, fotos, dinero } = await leer(venueId, id)
  const cuentan = versionesQueCuentan(encargo, versiones)
  const { aprobada, mandada, borrador } = cuentan
  // Firmar tarda y no necesita la base, y las terminales y las facturas son las de ahora: ya con la lectura cerrada.
  const [ligas, terminal, marcables] = await Promise.all([
    ligasDeFotos(fotos),
    dinero && terminalesQueSirven(venueId),
    dinero && quien.facturar ? lasQueSePuedenMarcar(venueId, dinero) : null,
  ])

  const ahora = new Date()
  const cotizacion = (v: Version | null): CotizacionVista | null => {
    if (!v) return null
    const state = estadoDeCotizacion(v, encargo.currentQuoteId)
    const validUntil = diaDeLaFecha(v.validUntil)
    return {
      number: v.number,
      state,
      expired: state !== 'ACCEPTED' && estaVencida(validUntil, ahora, encargo.venue.timezone),
      ivaTratamiento: v.ivaTratamiento as TasaDeEncargo,
      total: v.total.toNumber(),
      depositAmount: v.depositAmount.toNumber(),
      validUntil,
      promisedOn: v.promisedOn && diaDeLaFecha(v.promisedOn),
      promisedTime: v.promisedTime,
      terms: v.terms,
      sentAt: instante(v.sentAt),
      acceptedAt: instante(v.acceptedAt),
      acceptedVia: v.acceptedVia,
      acceptedByName: v.acceptedByName,
      pieces: v.items.map(p => piezaDe(p, verCostos)),
    }
  }

  return {
    id,
    folio: folioDeEncargo(encargo.number),
    status: encargo.status,
    version: encargo.version,
    createdAt: encargo.createdAt.toISOString(),
    customer: {
      id: encargo.customerId,
      name: encargo.customerName,
      // El de hoy: con el viejo, la liga le llegaría a otra persona. Al eliminar a un cliente su ficha suelta el teléfono: queda la copia.
      phone: encargo.customer.phone ?? (encargo.customer.active ? null : encargo.customerPhone),
    },
    seller: encargo.seller && { id: encargo.seller.id, name: nombreDeLaClienta(encargo.seller) ?? '' },
    ivaTratamiento: encargo.ivaTratamiento as TasaDeEncargo,
    promisedOn: encargo.promisedOn && diaDeLaFecha(encargo.promisedOn),
    promisedTime: encargo.promisedTime,
    link: verLiga && encargo.currentQuoteId ? urlDelEncargo(encargo.publicToken) : null,
    agreed: cotizacion(aprobada),
    pending: cotizacion(mandada),
    draft: cotizacion(borrador),
    items: (aprobada?.items ?? [])
      .filter(({ item }) => item.addedAt && !item.removedAt)
      .map(({ item }) => ({ id: item.id, title: item.title, stageId: item.stageId, ready: item.readyAt !== null })),
    photos: fotos.map(({ id, itemId, clientKey, locked }) => ({ id, itemId, clientKey, previewUrl: ligas.get(id) ?? '', locked })),
    cancelledAt: instante(encargo.cancelledAt),
    cancelReason: encargo.cancelReason,
    costsVisible: verCostos,
    ...(encargo.receivedBefore?.greaterThan(0) && { receivedBefore: encargo.receivedBefore.toNumber() }),
    ...(dinero && terminal && { money: dineroDe(encargo, dinero, { zona: encargo.venue.timezone, terminal, quien, marcables }) }),
    actions: accionesDe(encargo, dinero, { conCambio: hayCambioPendiente(cuentan), conTerminal: !!terminal?.any, quien }),
  }
}
