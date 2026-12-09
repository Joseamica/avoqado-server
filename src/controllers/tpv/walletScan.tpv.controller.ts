import { Request, Response } from 'express'
import { scanWalletPass } from '../../services/wallet/scanWalletPass.service'
import { tienePermisoEnElVenue } from '../../middlewares/permissionFlag.middleware'
import { conPlazo } from '../../utils/conPlazo'

const PLAZO_DEL_PERMISO_MS = 1000

/**
 * La terminal escaneó el QR de la tarjeta de un cliente.
 *
 * 🔴 Va por POST y no por GET a propósito: el código del QR es un secreto, y en una
 * URL quedaría escrito en los registros del servidor, en los del proxy y en cualquier
 * herramienta de monitoreo por la que pase. En el cuerpo no.
 *
 * Un código que no resuelve —de otro negocio, revocado, o basura escaneada— devuelve
 * 200 con `found: false`, no un 404. Todos se ven igual: nada le dice a quien esté
 * probando qué códigos son reales.
 */
export async function scanWalletPassHandler(req: Request, res: Response) {
  const { venueId } = req.params
  const qrToken = String((req.body ?? {}).qrToken ?? '').trim()

  if (!qrToken) return res.status(400).json({ message: 'Falta el código escaneado.' })

  // S4 (hz:ca384958:D3): sólo la caja que sabe canjear un combo lo ve. Sin la marca (iOS, la TPV, ANDROID 2.25.70), los combos no viajan.
  // hz:9520ac8a:D4 · B: la ficha (su descuento) sólo para quien puede ver clientes, como en «Clientes». Codex B r4 #2: es una lectura
  // secundaria: si falla o tarda, el escaneo sale igual (nombre, sellos y premios), sin ficha.
  const conFicha = await conPlazo(tienePermisoEnElVenue(req, venueId, 'customers:read'), PLAZO_DEL_PERMISO_MS).catch(() => false)
  const result = await scanWalletPass(venueId, qrToken, {
    conFicha,
    aceptaCombos: (req.body ?? {}).acceptsComboRewards === true,
  })

  return res.status(200).json(result)
}
