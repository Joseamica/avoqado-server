/**
 * «Mandar por correo» una orden de compra al proveedor (hz:99a60f18:D1, founder 9-dic: «A», como Square).
 *
 * El correo es un paso APARTE que confirma quien lo manda: «Enviar orden» sólo cambia el estado. Se manda en el momento, con la
 * plantilla de siempre, y quien lo pidió ve el resultado («Correo enviado» o por qué no salió). Cada envío es una fila que existe antes
 * de llamar a Resend (`envioDelCorreoDeLaOrden.ts`): repetirlo nunca le llega dos veces al proveedor. El reorden tiene su propio envío
 * (`autoReorderDispatch.service.ts`) y aquí no entra.
 *
 * Como Square (founder, 10-dic: «A»): sin avisos de Resend después (rebote, entrega). La ficha enseña cómo terminó el ÚLTIMO envío y,
 * aparte, el que PUDO LLEGARLE al proveedor. Dos personas que lo mandan a la vez mandan dos correos (founder, 10-dic: «B»), y la ventana
 * no avisa de un envío anterior (11-dic): lo dice la ficha. Ya confirmado, mandarlo otra vez a propósito es otro correo.
 */
import { PurchaseOrderEmailStatus, Prisma, type PurchaseOrderEmail } from '@prisma/client'
import { ConflictError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { operationHash } from '../../utils/operationHash'
import { conNegocio } from '../demo/candadoDemo'
import emailService from '../email.service'
import { pedidoSellado } from '../resend.service'
import { emailOutcomeUncertain } from './autoReorderDispatch.service'
import {
  DIRECCION_NO_VALIDA,
  SE_MANDA,
  bloquearParaElCorreo,
  empezarEnvio,
  envioDeEstaConfirmacion,
  envioEnDuda,
  ligarEnvio,
  llaveDeResend,
  llaveVencida,
  motivoSinCorreo,
  repetirEnvio,
  terminarEnvio,
  type Confirmacion,
  type MotivoSinCorreo,
  type OrdenQueSeRevisa,
} from './envioDelCorreoDeLaOrden'
import { datosDelCorreoDeLaOrden, incluirParaElCorreo } from './purchaseOrder.service'

export const textoSinCorreo: Record<MotivoSinCorreo, string> = {
  DEL_REORDEN: 'Esta orden es del reorden automático: su correo se manda desde el panel de Avoqado.',
  DE_UNA_FACTURA: 'Esta compra se registró con la factura del proveedor: no es un pedido que mandarle.',
  SIN_ENVIAR: 'Primero toca «Enviar orden»; después se la mandas al proveedor por correo.',
  CANCELADA: 'La orden está cancelada: ya no se le manda al proveedor.',
  RECIBIDA: 'La orden ya se recibió completa.',
  SIN_CORREO: 'El proveedor no tiene correo. Agrégaselo en el panel de Avoqado para mandarle la orden.',
  PROVEEDOR_INACTIVO: 'El proveedor está dado de baja.',
}

export type EstadoDelCorreo = 'ENVIADO' | 'NO_SALIO' | 'EN_DUDA'
type Intento = { estado: EstadoDelCorreo; correo: string; fecha: string }

/**
 * Lo que la ficha de la orden enseña del correo: a dónde iría, si se puede mandar, cómo terminó el último envío y lo que pudo llegarle
 * («Ya se le había mandado…» o «No sabemos si salió…»). `revision` es la que la pantalla regresa al mandar. Campo nuevo y opcional.
 */
export interface CorreoDeLaOrden {
  correo: string | null
  puedeMandar: boolean
  motivo: string | null
  /** El motivo como clave, para que el panel lo diga en su idioma (hz:bac16d16:D1). */
  motivoClave: MotivoSinCorreo | null
  revision: number
  ultimo: Intento | null
  pudoLlegar: Intento | null
  /** El último acaba de salir y todavía no se sabe cómo termina: «Crear Orden» del panel lo manda por detrás (hz:bac16d16:D1). */
  enCamino: boolean
  /** Conviene volver a leer en segundos: va en camino, o la orden se acaba de guardar y su correo todavía ni se anota. */
  porSaberse: boolean
}

/** Resend contesta en segundos: pasado esto, «en duda» ya no es «va en camino». */
const EN_CAMINO_MS = 30_000

const estadoDe = (envio: PurchaseOrderEmail): EstadoDelCorreo =>
  envio.status === PurchaseOrderEmailStatus.SENT ? 'ENVIADO' : envio.status === PurchaseOrderEmailStatus.FAILED ? 'NO_SALIO' : 'EN_DUDA'

const intento = (envio: PurchaseOrderEmail | null): Intento | null =>
  envio && { estado: estadoDe(envio), correo: envio.to, fecha: envio.changedAt.toISOString() }

const hacePoco = (fecha: Date) => Date.now() - fecha.getTime() < EN_CAMINO_MS

export async function correoDeLaOrden(po: OrdenQueSeRevisa & { updatedAt: Date }): Promise<CorreoDeLaOrden> {
  const motivo = await motivoSinCorreo(prisma, po)
  // Una sola foto: la revisión que se regresa al mandar es la de ESTOS envíos.
  const [ultimo, salio, enDuda, { _max }] = await prisma.$transaction(
    async tx => {
      // «El último» es el que empezó al final, no el que cambió al final: confirmar tarde uno viejo no esconde el más reciente (r18 #3).
      const masNuevo = (status?: PurchaseOrderEmailStatus) =>
        tx.purchaseOrderEmail.findFirst({
          where: { purchaseOrderId: po.id, status },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        })
      return Promise.all([
        masNuevo(),
        masNuevo(PurchaseOrderEmailStatus.SENT),
        masNuevo(PurchaseOrderEmailStatus.SENDING),
        tx.purchaseOrderEmail.aggregate({ where: { purchaseOrderId: po.id }, _max: { revision: true } }),
      ])
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
  const enCamino = ultimo?.status === PurchaseOrderEmailStatus.SENDING && hacePoco(ultimo.changedAt)
  return {
    correo: po.supplier.email?.trim() || null,
    puedeMandar: motivo === null,
    motivo: motivo && textoSinCorreo[motivo],
    motivoClave: motivo,
    revision: _max.revision ?? 0,
    ultimo: intento(ultimo),
    pudoLlegar: intento(salio ?? enDuda),
    enCamino,
    porSaberse: enCamino || (!ultimo && !motivo && hacePoco(po.updatedAt)),
  }
}

/** Cómo terminó y, con eso, lo que ya enseña la ficha (`correoAlProveedor`): quien lo mandó no tiene que deducir ni volver a leer. */
export interface ResultadoDelCorreo {
  estado: EstadoDelCorreo
  correo: string
  mensaje?: string
  /** Ese correo llevaba otra versión de la orden: la cambiaron después y la de ahora no ha salido (hz:bac16d16:D1, Codex r4 #1 y r5 #1). */
  ordenCambio: boolean
  correoAlProveedor: CorreoDeLaOrden
}

/**
 * Manda la orden al proveedor por correo, en el momento. `vista` es la versión (`updatedAt`) que vio quien la manda: si la orden
 * cambió, no sale (el proveedor recibiría cantidades o precios que nadie revisó).
 */
export async function mandarCorreoDeLaOrden(
  args: Confirmacion & { venueId: string; provenance?: Record<string, string> },
): Promise<ResultadoDelCorreo> {
  const { venueId, purchaseOrderId: id, staffId, provenance } = args
  const { po, envio, sealedRequest, ordenCambio } = await prisma.$transaction(async tx => {
    if (!(await bloquearParaElCorreo(tx, venueId, id))) throw new NotFoundError('No encontramos esta orden de compra.')
    const po = await tx.purchaseOrder.findFirstOrThrow({ where: { id, venueId }, include: incluirParaElCorreo })
    const staff = await tx.staff.findUnique({ where: { id: staffId }, select: { firstName: true, lastName: true, email: true } })
    const datos = datosDelCorreoDeLaOrden(po, staff)
    const requestHash = operationHash(datos)
    // Va antes que la versión: si la respuesta se perdió y la orden cambió después, el reintento sabe cómo terminó.
    const propio = await envioDeEstaConfirmacion(tx, args)
    if (propio && propio.status !== PurchaseOrderEmailStatus.SENDING) {
      const laDeAhora = {
        purchaseOrderId: id,
        status: PurchaseOrderEmailStatus.SENT,
        OR: [{ requestHash }, { orderVersion: po.updatedAt }],
      }
      const ordenCambio =
        propio.requestHash !== requestHash && !(await tx.purchaseOrderEmail.findFirst({ where: laDeAhora, select: { id: true } }))
      return { po, envio: propio, sealedRequest: null, ordenCambio }
    }

    const motivo = await motivoSinCorreo(tx, po)
    if (!propio) {
      if (po.updatedAt.getTime() !== new Date(args.vista).getTime()) {
        throw new ConflictError('La orden cambió desde que la abriste. Ábrela de nuevo antes de mandarla.', 'PURCHASE_ORDER_CHANGED')
      }
      if (motivo) throw new ConflictError(textoSinCorreo[motivo], `PURCHASE_ORDER_EMAIL_${motivo}`)
      if (po.supplier.email?.trim() !== args.correo.trim()) {
        throw new ConflictError(
          'El correo del proveedor cambió desde que lo viste. Ábrela de nuevo antes de mandarla.',
          'PURCHASE_ORDER_CHANGED',
        )
      }
    } else if (motivo) {
      throw new ConflictError(`${SIN_CONFIRMAR} ${textoSinCorreo[motivo]}`, 'PURCHASE_ORDER_EMAIL_UNCONFIRMED')
    }

    if (propio && (llaveVencida(propio) || propio.requestHash !== requestHash)) {
      // Nunca «no salió»: el primer intento pudo llegarle. Repetir con otra llave le llegaría dos veces, así que lo decide la persona.
      throw new ConflictError(
        `${SIN_CONFIRMAR} La orden o el proveedor cambiaron, o pasó mucho tiempo. Si hace falta, toca «Mandar por correo» para mandarle la orden como está ahora.`,
        'PURCHASE_ORDER_EMAIL_UNCONFIRMED',
      )
    }
    // Lo que ya revisó el primer toque no se vuelve a revisar; si lo que ve es una duda con este mismo pedido, se termina ésa.
    const enDuda = propio ? null : await envioEnDuda(tx, args, requestHash)
    if (enDuda?.status === PurchaseOrderEmailStatus.SENT) {
      return { po, envio: await ligarEnvio(tx, enDuda, new Date(args.vista)), sealedRequest: null, ordenCambio: false }
    }
    const envio = propio
      ? await repetirEnvio(tx, propio)
      : enDuda
        ? await repetirEnvio(tx, enDuda, new Date(args.vista))
        : await empezarEnvio(
            tx,
            venueId,
            { purchaseOrderId: id, staffId, to: datos.supplierEmail, orderVersion: po.updatedAt, requestHash },
            provenance,
          )
    return { po, envio, sealedRequest: pedidoSellado(datos), ordenCambio: false }
  })
  if (!sealedRequest) return respuesta(po, envio, ordenCambio)

  const result = await conNegocio(venueId, () =>
    emailService.sendEmailWithResult({
      sealedRequest,
      idempotencyKey: llaveDeResend(envio),
      logSeguro: true,
      // Justo antes de mandarlo: si alguien cambió o canceló la orden, o el correo del proveedor, ya no sale.
      validarPeticionVigente: async () => {
        const ahora = await prisma.purchaseOrder.findFirst({
          where: { id, venueId },
          select: { updatedAt: true, status: true, supplier: { select: { email: true, active: true } } },
        })
        const vigente =
          ahora &&
          ahora.updatedAt.getTime() === po.updatedAt.getTime() &&
          SE_MANDA.includes(ahora.status) &&
          ahora.supplier.active &&
          ahora.supplier.email?.trim() === sealedRequest.to
        return vigente ? null : 'PURCHASE_ORDER_EMAIL_CLAIM_CHANGED'
      },
    }),
  )
  // Si esto falla, la fila sigue «en duda», que es la verdad: la tablet recibe un error y su «Reintentar» repite el mismo envío.
  const terminado = await prisma.$transaction(async tx => {
    await bloquearParaElCorreo(tx, venueId, id)
    return terminarEnvio(
      tx,
      venueId,
      envio.id,
      {
        salio: result.ok,
        enDuda: emailOutcomeUncertain(result),
        motivo: result.invalidRecipient ? DIRECCION_NO_VALIDA : result.errorCode,
      },
      provenance,
    )
  })
  return respuesta(po, terminado)
}

async function respuesta(
  po: Parameters<typeof correoDeLaOrden>[0],
  envio: PurchaseOrderEmail,
  ordenCambio = false,
): Promise<ResultadoDelCorreo> {
  const estado = estadoDe(envio)
  return {
    estado,
    correo: envio.to,
    ...(estado !== 'ENVIADO' && { mensaje: estado === 'EN_DUDA' ? MENSAJE_EN_DUDA : mensajeNoSalio(envio.failureReason) }),
    ordenCambio,
    correoAlProveedor: await correoDeLaOrden(po),
  }
}

const MENSAJE_EN_DUDA = 'No sabemos si el correo salió. Toca «Reintentar»: si ya le llegó, no se le manda otro.'
const SIN_CONFIRMAR = 'No sabemos si salió el correo de tu primer intento, y ya no se puede repetir igual.'

function mensajeNoSalio(errorCode?: string | null) {
  if (errorCode === DIRECCION_NO_VALIDA) {
    return 'El correo del proveedor no es válido. Corrígelo en el panel de Avoqado y vuelve a intentarlo.'
  }
  if (errorCode === 'PURCHASE_ORDER_EMAIL_CLAIM_CHANGED') return 'La orden o el proveedor cambiaron mientras se mandaba. Ábrela de nuevo.'
  if (errorCode === 'NEGOCIO_DEMO') return 'Es un negocio de demostración: el correo no se le manda al proveedor.'
  return 'No se pudo mandar el correo. Vuelve a intentarlo en un momento.'
}
