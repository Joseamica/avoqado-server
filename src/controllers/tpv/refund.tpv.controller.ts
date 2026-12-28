import { NextFunction, Request, Response } from 'express'
import * as refundTpvService from '../../services/tpv/refund.tpv.service'
import { permisoConcedidoDe } from '../../middlewares/permisoDeReembolso.middleware'
import { esCantidadNoNegativaEnCentavos, esCantidadPositivaEnCentavos, vieneAusente } from '../../services/shared/devueltoDeUnCobro'
import { llaveDelEnvio } from '../../services/tpv/reembolsoRechazadoConCaso'
import { casoSiLaTerminalYaDevolvio, rechazoDirectoConCaso } from '../../middlewares/casoDelReembolsoRechazado.middleware'

/**
 * Record a refund for an existing payment
 *
 * **Endpoint:** POST /tpv/venues/:venueId/refunds
 *
 * **Request Body:**
 * ```json
 * {
 *   "venueId": "clxxx...",
 *   "originalPaymentId": "clyyy...",
 *   "originalOrderId": "clzzz...",
 *   "amount": 5000,
 *   "reason": "CUSTOMER_REQUEST",
 *   "staffId": "claaa...",
 *   "shiftId": null,         // la PAX SIEMPRE lo manda vacío (medido); se ignora igual
 *   "merchantAccountId": "clccc...",
 *   "blumonSerialNumber": "2841548417",
 *   "authorizationNumber": "502511",
 *   "referenceNumber": "000000188231",
 *   "maskedPan": "411111******1111",
 *   "cardBrand": "VISA",
 *   "entryMode": "CHIP",
 *   "isPartialRefund": false,
 *   "currency": "MXN"
 * }
 * ```
 *
 * **Response:**
 * ```json
 * {
 *   "success": true,
 *   "data": {
 *     "id": "clxxx...",
 *     "originalPaymentId": "clyyy...",
 *     "amount": 50.00,
 *     "status": "COMPLETED",
 *     "digitalReceipt": { ... }
 *   },
 *   "message": "Refund recorded successfully"
 * }
 * ```
 */
export async function recordRefund(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    // La ruta está detrás de authenticateTokenMiddleware; el actor autenticado es
    // obligatorio para que el servicio nunca audite el staffId controlado por body.
    const userId = req.authContext!.userId
    const venueId: string = req.params.venueId

    // hz:ac5a6c53:D1: la terminal pudo haber devuelto ya; antes de contestar se abre el caso si toca (misma forma de respuesta).
    if (!esCantidadPositivaEnCentavos(req.body.amount)) {
      return rechazoDirectoConCaso(req, res, next, 'amount debe ser un entero seguro positivo expresado en centavos')
    }
    if (!vieneAusente(req.body.tipRefundCents) && !esCantidadNoNegativaEnCentavos(req.body.tipRefundCents)) {
      return rechazoDirectoConCaso(req, res, next, 'tipRefundCents debe ser un entero seguro no negativo expresado en centavos')
    }

    // Extract refund data from request body
    const refundData = {
      venueId,
      originalPaymentId: req.body.originalPaymentId,
      originalOrderId: req.body.originalOrderId,
      amount: req.body.amount, // In cents
      reason: req.body.reason,
      // `staffId` del body se tolera por compatibilidad de wire, pero no se
      // propaga: la única autoridad de actor es `authContext.userId`.
      // 🔴 `req.body.shiftId` NO se lee: el turno de caja es del NEGOCIO y lo resuelve el
      // servidor (`services/shared/turnoDeCaja.ts`). Quitar la llave del contrato rompería a
      // las terminales que ya están en la calle, así que se tolera y se descarta.
      //
      // ⚠️ Y hoy NO HAY NADA que rescatar de ahí, medido el 3-sep-2026 sobre avoqado-tpv: los
      // DOS constructores del contexto de reembolso ponen `shiftId = null` y Retrofit usa
      // `GsonConverterFactory.create()` sin `serializeNulls()`, que OMITE los nulos — la llave
      // ni siquiera viaja en el JSON. Detalle y evidencia en el STEP 3 del servicio.
      merchantAccountId: req.body.merchantAccountId,
      blumonSerialNumber: req.body.blumonSerialNumber,
      authorizationNumber: req.body.authorizationNumber,
      referenceNumber: req.body.referenceNumber,
      maskedPan: req.body.maskedPan,
      cardBrand: req.body.cardBrand,
      entryMode: req.body.entryMode,
      isPartialRefund: req.body.isPartialRefund || false,
      currency: req.body.currency || 'MXN',
      // Preserve zero: it means "refund sale only; keep the staff tip intact".
      // A truthiness check would silently restore the proportional default.
      tipRefundCents: typeof req.body.tipRefundCents === 'number' ? req.body.tipRefundCents : undefined,
      // Optional processor tag — 'blumon' (default for legacy TPVs) or
      // 'angelpay' (sent by TPV v2.31+ when refunding Nexgo payments).
      // Persisted into Payment.processor for downstream reconciliation.
      processor: req.body.processor,

      // 🛡️ Llave de idempotencia — SIN esta línea el arreglo del servicio es decorativo.
      //
      // El servicio corta el reintento y persiste la llave en el `Payment` para que el
      // `@@unique([venueId, idempotencyKey])` proteja de verdad; pero este objeto se arma
      // campo por campo, así que una llave que no se copie aquí llega al servicio como
      // `undefined` y el endpoint sigue duplicando reembolsos parciales. Las pruebas del
      // servicio NO lo cazan: llaman al servicio directo, saltándose esta capa.
      //
      // Se aceptan las DOS vías porque la terminal manda las dos
      // (`PaymentApiService.recordRefund`: `@Body` + `@Header("Idempotency-Key")`). El body
      // gana; el header cubre a cualquier cliente que sólo use la convención HTTP.
      //
      // ⚠️ El body llega CRUDO: la ruta valida con `recordFastPaymentParamsSchema`, que sólo
      // declara `params`, y `validateRequest` únicamente reemplaza el body cuando el esquema
      // trae `body`. Añadirle un `body:` a ese esquema descartaría esta llave en silencio.
      // Se toma el primer valor NO EN BLANCO, no el primero no-nulo: `'' ?? header` devuelve
      // `''`, y como el servicio trata la cadena vacía como «ausente», una llave vacía en el
      // body TAPABA silenciosamente una buena en el header.
      // hz:ac5a6c53:D1: la misma elección que usa el caso del rechazo (`llaveDelEnvio`), para que su llave coincida.
      idempotencyKey: llaveDelEnvio(req.body, req.header('Idempotency-Key')),
      terminalSerial: req.authContext?.terminalSerialNumber,
    }

    // Call service to record the refund
    const result = await refundTpvService.recordRefund(venueId, refundData, userId, orgId, permisoConcedidoDe(req))

    // Send success response
    res.status(201).json({
      success: true,
      data: result,
      message: 'Refund recorded successfully',
    })
  } catch (error) {
    // hz:ac5a6c53:D1: todo rechazo definitivo del servicio (que no sea de saldo) abre su caso si la terminal ya devolvió.
    await casoSiLaTerminalYaDevolvio(error, req, res, next)
  }
}
