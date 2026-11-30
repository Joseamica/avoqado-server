import type { IncomingHttpHeaders } from 'http'
import { parsePlatform } from '@/utils/appHeaders'

/** La app nueva del kiosco (lista con nombres + código) se anuncia con este valor en `x-kiosk-capabilities`; la versión no cuenta. */
export const KIOSK_CAPABILITY = 'checkin-code-v1'

export function kioscoConCodigo(headers: IncomingHttpHeaders): boolean {
  if (parsePlatform(firstOf(headers['x-device-platform'])) !== 'ANDROID') return false
  const raw = headers['x-kiosk-capabilities']
  const valores = (Array.isArray(raw) ? raw : [raw ?? '']).flatMap(v => v.split(','))
  return valores.some(v => v.trim() === KIOSK_CAPABILITY)
}

function firstOf(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v
}

/** "Ana", "Gómez" → "Ana G." */
export function shortName(first?: string | null, last?: string | null): string {
  const f = (first ?? '').trim()
  const l = (last ?? '').trim()
  if (!f && !l) return 'Invitado'
  return l ? `${f} ${l[0].toUpperCase()}.` : f
}

/** "Ana Gómez" → "Ana G." */
export function shortNameFromFull(full?: string | null): string {
  const parts = (full ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return 'Invitado'
  return shortName(parts[0], parts.slice(1).join(' '))
}

/** «Ana P.» del texto final, sea que el nombre entero venga en un campo o en dos. */
export function nombreCorto(r: {
  guestName?: string | null
  customer?: { firstName?: string | null; lastName?: string | null } | null
}): string {
  const delCliente = `${r.customer?.firstName ?? ''} ${r.customer?.lastName ?? ''}`.trim()
  return shortNameFromFull(delCliente || r.guestName)
}

/** Últimos 2 dígitos del teléfono; nunca el número. */
export function pistaDelTelefono(phone: string | null | undefined): string | null {
  const d = (phone ?? '').replace(/\D/g, '')
  return d.length < 2 ? null : d.slice(-2)
}

/** «an•••@gmail.com»: dos letras del usuario y el dominio. */
export function pistaDelCorreo(email: string | null | undefined): string | null {
  const e = (email ?? '').trim()
  const at = e.lastIndexOf('@')
  if (at < 1) return null
  // Usuario de 1 o 2 caracteres: nunca completo.
  return `${at <= 2 ? '' : e.slice(0, 2)}•••${e.slice(at)}`
}
