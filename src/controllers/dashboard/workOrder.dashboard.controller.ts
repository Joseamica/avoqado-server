// Encargos: controller del panel. Delgado: la ruta ya validó y revisó el permiso.
import { Prisma } from '@prisma/client'
import type { Request, Response } from 'express'
import { permisosEnElVenue } from '@/middlewares/permissionFlag.middleware'
import { veElContacto } from '@/middlewares/veElContacto'
import { abonar, cajasParaCobrar, mandarALaTerminal, quitarDeLaTerminal } from '@/services/workOrders/abonar.service'
import { guardarAjustes, leerAjustes } from '@/services/workOrders/ajustes.service'
import { crearEncargo, guardarBorrador, quitarCambio } from '@/services/workOrders/borrador.service'
import { cambiarLoRecibidoAntes } from '@/services/workOrders/cambioDePrecio'
import type { LoQuePuede } from '@/services/workOrders/candado'
import { aprobarPorPersonal, cancelar, mandar, moverFecha, otraLiga } from '@/services/workOrders/cotizacion.service'
import { seOfrecenEncargos } from '@/services/workOrders/disponibles'
import { corregirAbono, regresarDinero, todaviaLoDebe } from '@/services/workOrders/devolver.service'
import { deshacerEntrega, entregar, perdonar } from '@/services/workOrders/entregar.service'
import { marcarFacturadaPorFuera } from '@/services/workOrders/facturaPorFuera'
import { borrarFoto, subirFoto } from '@/services/workOrders/fotos.service'
import { historialDe } from '@/services/workOrders/historial.service'
import { listarEncargos } from '@/services/workOrders/lista.service'
import { leerColumna, leerTablero, moverPieza } from '@/services/workOrders/tablero.service'
import type { ColumnaDelTablero, FichaVista, ListaVista, RespuestaDeAjustes, TarjetaDelTablero } from '@/services/workOrders/tipos'
import { fichaDe } from '@/services/workOrders/vista'
import { staffDe } from '@/utils/giftCardRequest'

const PERMISOS = {
  verCostos: 'work-orders:view-costs',
  verLiga: 'work-orders:manage',
  cobrar: 'work-orders:collect',
  devolver: 'work-orders:refund',
  fiar: 'work-orders:credit',
  sacarEfectivo: 'payments:refund-to-cash',
  facturar: 'cfdi:issue',
} as const satisfies Record<keyof LoQuePuede, string>

/** Lo que quien hace la petición puede ver y hacer en esta sucursal, con una sola lectura de su puesto. */
const loQuePuede = async (req: Request) => {
  const tiene = await permisosEnElVenue(req, req.params.venueId, Object.values(PERMISOS))
  return Object.fromEntries(Object.entries(PERMISOS).map(([que, permiso]) => [que, tiene[permiso]])) as Record<keyof LoQuePuede, boolean>
}

const actorDe = async (req: Request) => ({ staffId: staffDe(req), ...(await loQuePuede(req)) })

export async function getSettings(req: Request, res: Response<RespuestaDeAjustes>) {
  // Escondida contesta aquí y no con 404: es como el panel sabe que no debe enseñar nada.
  if (!seOfrecenEncargos()) return res.json({ available: false })
  return res.json({ available: true, ...(await leerAjustes(req.params.venueId, await loQuePuede(req))) })
}

export async function updateSettings(req: Request, res: Response<RespuestaDeAjustes>) {
  return res.json({ available: true, ...(await guardarAjustes(req.params.venueId, req.body, await actorDe(req))) })
}

/** La validación ya dejó números en la consulta. */
const consulta = <T = { page: number; pageSize: number }>(req: Request) => req.query as unknown as T

export async function list(req: Request, res: Response<ListaVista>) {
  const filtros = consulta<Omit<Parameters<typeof listarEncargos>[1], 'sinContacto'>>(req)
  return res.json(await listarEncargos(req.params.venueId, { ...filtros, sinContacto: !(await veElContacto(req)) }))
}

export async function board(req: Request, res: Response<{ columns: ColumnaDelTablero[]; pageSize: number }>) {
  return res.json(await leerTablero(req.params.venueId))
}

export async function boardColumn(
  req: Request,
  res: Response<{ cards: TarjetaDelTablero[]; total: number; page: number; pageSize: number }>,
) {
  const { page, pageSize } = consulta(req)
  return res.json(await leerColumna(req.params.venueId, req.params.column, page, pageSize))
}

export async function history(req: Request, res: Response<Awaited<ReturnType<typeof historialDe>>>) {
  const { page, pageSize } = consulta(req)
  return res.json(await historialDe(req.params.venueId, req.params.id, page, pageSize))
}

export async function create(req: Request, res: Response<FichaVista>) {
  return res.status(201).json(await crearEncargo(req.params.venueId, req.body, await actorDe(req)))
}

export async function getOne(req: Request, res: Response<FichaVista>) {
  return res.json(await fichaDe(req.params.venueId, req.params.id, await loQuePuede(req)))
}

export async function saveDraft(req: Request, res: Response<FichaVista>) {
  return res.json(await guardarBorrador(req.params.venueId, req.params.id, req.body, await actorDe(req)))
}

export async function discardChange(req: Request, res: Response<FichaVista>) {
  return res.json(await quitarCambio(req.params.venueId, req.params.id, req.body.expectedVersion, await actorDe(req)))
}

export async function send(req: Request, res: Response<FichaVista>) {
  return res.json(await mandar(req.params.venueId, req.params.id, req.body.expectedVersion, await actorDe(req)))
}

export async function approve(req: Request, res: Response<FichaVista>) {
  return res.json(await aprobarPorPersonal(req.params.venueId, req.params.id, req.body, await actorDe(req)))
}

export async function movePromised(req: Request, res: Response<FichaVista>) {
  return res.json(await moverFecha(req.params.venueId, req.params.id, req.body, await actorDe(req)))
}

export async function newLink(req: Request, res: Response<FichaVista>) {
  return res.json(await otraLiga(req.params.venueId, req.params.id, req.body.expectedVersion, await actorDe(req)))
}

export async function moveItem(req: Request, res: Response<FichaVista>) {
  const { venueId, id, itemId } = req.params
  return res.json(await moverPieza(venueId, id, itemId, req.body.to, await actorDe(req)))
}

export async function cancel(req: Request, res: Response<FichaVista>) {
  const pedido = { ...req.body, keep: new Prisma.Decimal(req.body.keep ?? 0) }
  return res.json(await cancelar(req.params.venueId, req.params.id, pedido, await actorDe(req)))
}

export async function cashRegisters(req: Request, res: Response<Awaited<ReturnType<typeof cajasParaCobrar>>>) {
  return res.json(await cajasParaCobrar(req.params.venueId))
}

export async function addPayment(req: Request, res: Response<FichaVista>) {
  const { amount, expectedRemaining, note, ...abono } = req.body
  const pesos = { amount: new Prisma.Decimal(amount), expectedRemaining: new Prisma.Decimal(expectedRemaining) }
  return res.json(await abonar(req.params.venueId, req.params.id, { ...abono, ...pesos, note: note ?? undefined }, await actorDe(req)))
}

export async function sendToTerminal(req: Request, res: Response<FichaVista>) {
  const pedido = { ...req.body, expectedRemaining: new Prisma.Decimal(req.body.expectedRemaining) }
  return res.json(await mandarALaTerminal(req.params.venueId, req.params.id, pedido, await actorDe(req)))
}

export async function removeFromTerminal(req: Request, res: Response<FichaVista>) {
  return res.json(await quitarDeLaTerminal(req.params.venueId, req.params.id, await actorDe(req)))
}

export async function refundPayment(req: Request, res: Response<FichaVista>) {
  const { venueId, id, paymentId } = req.params
  const { amount, seenRefundable, ...como } = req.body
  const pesos = { amount: new Prisma.Decimal(amount), seenRefundable: new Prisma.Decimal(seenRefundable) }
  return res.json(await regresarDinero(venueId, id, paymentId, { ...como, ...pesos }, await actorDe(req)))
}

export async function correctPayment(req: Request, res: Response<FichaVista>) {
  const { venueId, id, paymentId } = req.params
  const { seenAmount, actualAmount, ...como } = req.body
  const pesos = { seenAmount: new Prisma.Decimal(seenAmount), actualAmount: new Prisma.Decimal(actualAmount) }
  return res.json(await corregirAbono(venueId, id, paymentId, { ...como, ...pesos }, await actorDe(req)))
}

export async function stillOwed(req: Request, res: Response<FichaVista>) {
  const { venueId, id, refundId } = req.params
  return res.json(await todaviaLoDebe(venueId, id, refundId, req.body, await actorDe(req)))
}

export async function updateReceivedBefore(req: Request, res: Response<FichaVista>) {
  const pedido = { ...req.body, amount: new Prisma.Decimal(req.body.amount) }
  return res.json(await cambiarLoRecibidoAntes(req.params.venueId, req.params.id, pedido, await actorDe(req)))
}

export async function deliver(req: Request, res: Response<FichaVista>) {
  const pedido = { ...req.body, expectedRemaining: new Prisma.Decimal(req.body.expectedRemaining) }
  return res.json(await entregar(req.params.venueId, req.params.id, pedido, await actorDe(req)))
}

export async function undoDelivery(req: Request, res: Response<FichaVista>) {
  return res.json(await deshacerEntrega(req.params.venueId, req.params.id, req.body, await actorDe(req)))
}

export async function forgive(req: Request, res: Response<FichaVista>) {
  const pedido = { ...req.body, amount: new Prisma.Decimal(req.body.amount) }
  return res.json(await perdonar(req.params.venueId, req.params.id, pedido, await actorDe(req)))
}

export async function markInvoicedOutside(req: Request, res: Response<FichaVista>) {
  const { venueId, id, orderId } = req.params
  return res.json(await marcarFacturadaPorFuera(venueId, id, orderId, req.body, await actorDe(req)))
}

export async function uploadPhoto(req: Request, res: Response<{ photoId: string }>) {
  const { venueId, id, itemId } = req.params
  const foto = { clientKey: req.body.clientKey, buffer: req.file?.buffer ?? Buffer.alloc(0) }
  return res.json(await subirFoto(venueId, id, itemId, foto, await actorDe(req)))
}

export async function deletePhoto(req: Request, res: Response<FichaVista>) {
  const { venueId, id, photoId } = req.params
  return res.json(await borrarFoto(venueId, id, photoId, Number(req.query.expectedVersion), await actorDe(req)))
}
