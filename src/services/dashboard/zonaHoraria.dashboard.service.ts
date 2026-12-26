import logger from '../../config/logger'

/**
 * Zona horaria IANA de unas coordenadas, o `null` si no se pudo saber (la persona la elige a mano).
 *
 * La pide el servidor y no el navegador: la llave del panel va limitada a nuestros sitios y Google rechaza esas llaves en
 * esta API (hz:65d26dd8:D1).
 */
export async function zonaHorariaDeCoordenadas(latitude: number, longitude: number): Promise<string | null> {
  const apiKey = process.env.GOOGLE_GEOLOCATION_API_KEY
  if (!apiKey) return null

  const url = new URL('https://maps.googleapis.com/maps/api/timezone/json')
  url.searchParams.set('location', `${latitude},${longitude}`)
  url.searchParams.set('timestamp', String(Math.floor(Date.now() / 1000)))
  url.searchParams.set('key', apiKey)

  try {
    const res = await fetch(url.toString(), { signal: AbortSignal.timeout(5_000) })
    const data = (await res.json()) as { status?: string; timeZoneId?: string }
    if (res.ok && data.status === 'OK' && data.timeZoneId) return data.timeZoneId
    logger.warn('🕐 [TIMEZONE] Google no dio la zona horaria', { http: res.status, status: data.status })
  } catch (error) {
    logger.warn('🕐 [TIMEZONE] Google no contestó', { error: error instanceof Error ? error.name : 'desconocido' })
  }
  return null
}
