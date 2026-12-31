import { createHash, timingSafeEqual } from 'crypto'
import type { NextFunction, Request, Response } from 'express'
import { archivoDeGoogleAds } from '../../services/marketing/googleAdsFeed.service'

const igual = (a: string, b: string) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())

/**
 * `GET /api/v1/public/conversiones/google-ads.csv`: Google Ads lo recoge con usuario y contraseña (HTTP Basic). Sin las dos
 * variables está apagado (404). La cabecera `Authorization` no se escribe en ningún log.
 */
export async function descargarCobrosParaGoogleAds(req: Request, res: Response, next: NextFunction) {
  const usuario = process.env.GOOGLE_ADS_FEED_USER?.trim()
  const clave = process.env.GOOGLE_ADS_FEED_PASSWORD?.trim()
  if (!usuario || !clave) return res.status(404).json({ error: 'No encontrado' })

  const basic = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(req.headers.authorization ?? '')
  const recibido = basic ? Buffer.from(basic[1], 'base64').toString('utf8') : ''
  if (!igual(recibido, `${usuario}:${clave}`)) {
    res.set('WWW-Authenticate', 'Basic realm="Avoqado"')
    return res.status(401).json({ error: 'No autorizado' })
  }

  try {
    const csv = await archivoDeGoogleAds()
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Cache-Control': 'no-store' })
    return res.send(csv)
  } catch (err) {
    return next(err)
  }
}
