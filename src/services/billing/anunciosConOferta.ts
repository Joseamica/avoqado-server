/**
 * Anuncios cuyos negocios reciben una oferta al terminar su prueba (aviso «tu prueba termina»).
 * Otro anuncio = otra entrada en `ANUNCIOS_CON_OFERTA`, sin tocar el job. La marca es
 * `OnboardingProgress.acquisitionUtm.utm_campaign` de la organización del negocio.
 */
import emailService from '@/services/email.service'
import logger from '@/config/logger'
import { getDestinatariosDelAlta } from '@/services/superadmin/platformSettings.service'
import { zonaValida } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { escapeHtml } from '@/controllers/public/publicHtml'

export interface OfertaDeAnuncio {
  /** Texto de la oferta para el cliente (en el correo). */
  pregunta: string
  botonLabel: string
  /** `src` de la liga de WhatsApp y mensaje que ya llega escrito. */
  waSrc: string
  waTexto: string
  /** Nombre corto del anuncio para el correo interno y la oferta que se le hace. */
  nombre: string
  ofertaInterna: string
}

export const ANUNCIOS_CON_OFERTA: Record<string, OfertaDeAnuncio> = {
  'pro-599': {
    pregunta: '¿Te gustó Avoqado? Escríbenos por WhatsApp y te dejamos Pro a $599 + IVA al mes, para siempre.',
    botonLabel: 'Escribir por WhatsApp',
    waSrc: 'correo_fin_prueba_pro599',
    waTexto: 'Hola, quiero Pro a $599 + IVA al mes para siempre (anuncio pro-599)',
    nombre: 'Pro $599',
    ofertaInterna:
      'Ofrécele Pro a $599 + IVA al mes para siempre (receta en docs/audit/2026-12-02-oferta-sin-tarjeta-para-siempre/promesa.md, v6)',
  },
}

export function ligaDeWhatsApp(o: OfertaDeAnuncio): string {
  return `https://avoqado.io/wa?${new URLSearchParams({ src: o.waSrc, text: o.waTexto }).toString()}`
}

export interface DatosDelAnuncio {
  oferta: OfertaDeAnuncio
  telefono: string | null
}

/** La oferta del anuncio por el que llegó el negocio, o `null` (no vino de un anuncio con oferta, o no se pudo leer). */
export async function ofertaDelAnuncio(venueId: string): Promise<DatosDelAnuncio | null> {
  try {
    const v = await prisma.venue.findUnique({
      where: { id: venueId },
      select: {
        phone: true,
        organization: { select: { phone: true, onboardingProgress: { select: { acquisitionUtm: true } } } },
      },
    })
    const utm = v?.organization?.onboardingProgress?.acquisitionUtm as { utm_campaign?: unknown } | null | undefined
    const campana = typeof utm?.utm_campaign === 'string' ? utm.utm_campaign : null
    const oferta = campana && Object.prototype.hasOwnProperty.call(ANUNCIOS_CON_OFERTA, campana) ? ANUNCIOS_CON_OFERTA[campana] : null
    return oferta ? { oferta, telefono: v?.phone || v?.organization?.phone || null } : null
  } catch (err) {
    logger.warn('anuncio con oferta: no se pudo leer la marca; el aviso sale sin la oferta', {
      venueId,
      error: err instanceof Error ? err.message : 'Unknown error',
    })
    return null
  }
}

/** Correo interno «casi se le vence la prueba: contáctalo». Nunca lanza: un fallo aquí no toca el aviso al cliente. */
export async function avisarAlEquipoPruebaPorVencer(d: {
  venueId: string
  venueName: string
  ownerName: string | null
  email: string | null
  telefono: string | null
  finDePrueba: Date
  /** Zona del negocio para la fecha; por defecto CDMX. */
  timeZone?: string
  oferta: OfertaDeAnuncio
}): Promise<void> {
  try {
    const destinatarios = await getDestinatariosDelAlta()
    if (!destinatarios.length) {
      logger.warn('anuncio con oferta: sin destinatarios de avisos internos; no se avisa al equipo', { venueId: d.venueId })
      return
    }
    const fin = d.finDePrueba.toLocaleDateString('es-MX', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      timeZone: zonaValida(d.timeZone),
    })
    const subject = `A ${d.venueName} casi se le vence la prueba: contáctalo`
    const filas: [string, string][] = [
      ['Negocio', d.venueName],
      ['Dueño', d.ownerName ?? '—'],
      ['WhatsApp / teléfono', d.telefono ?? '—'],
      ['Correo', d.email ?? '—'],
      ['La prueba termina', fin],
    ]
    const linea = `Vino del anuncio ${d.oferta.nombre}. ${d.oferta.ofertaInterna}.`
    const text = [subject, '', ...filas.map(([k, v]) => `${k}: ${v}`), '', linea].join('\n')
    const html =
      `<p><strong>${escapeHtml(subject)}</strong></p>` +
      filas.map(([k, v]) => `<p style="margin:0 0 6px 0;">${escapeHtml(k)}: <strong>${escapeHtml(v)}</strong></p>`).join('') +
      `<p>${escapeHtml(linea)}</p>`
    const fecha = d.finDePrueba.toISOString().slice(0, 10)
    // Resend recuerda la llave ~24 h; el candado real de «una sola vez» es el sello del aviso al cliente (el job manda esto después).
    const idempotencyKey = `aviso-anuncio:${d.venueId}:${fecha}`
    for (const to of destinatarios) {
      await emailService.sendEmail({ to, subject, html, text, idempotencyKey: `${idempotencyKey}:${to}` })
    }
  } catch (err) {
    logger.error('anuncio con oferta: falló el correo interno (el aviso al cliente no se afecta)', {
      venueId: d.venueId,
      error: err instanceof Error ? err.message : 'Unknown error',
    })
  }
}
