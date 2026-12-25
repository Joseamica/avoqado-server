/**
 * Planes libres D2 (Codex código r3 #5): la bienvenida del alta que terminó el SERVIDOR sin el navegador (la prueba sin tarjeta o el
 * barrido con la compra del alta). El cierre del navegador (`completeV2Onboarding`) manda la suya; quien llama aquí es SÓLO el cierre que
 * ganó (`TERMINADA`), así que sale una vez. Sin esperarla y sin lanzar nunca: un correo que falla no deshace el alta.
 */
import logger from '@/config/logger'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import * as resendService from '@/services/resend.service'

export function mandarBienvenidaDelAlta(venue: { id: string; name?: string | null; slug: string }): void {
  void resolvePlanNotificationTarget(venue.id)
    .then(target =>
      target.email
        ? resendService.sendOnboardingWelcomeEmail({
            venueId: venue.id,
            ownerEmail: target.email,
            ownerFirstName: target.ownerName ?? '',
            venueName: target.venueName ?? venue.name ?? '',
            venueSlug: venue.slug,
            hasKycDocuments: false,
          })
        : false,
    )
    .catch(error =>
      logger.warn('No se pudo mandar la bienvenida del alta', {
        venueId: venue.id,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
}
