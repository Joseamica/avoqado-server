// src/types/express.d.ts
import { AuthContext } from '../security'
import { SDKContext } from '../middlewares/sdk-auth.middleware'
import { ResolvedUserRole } from '../middlewares/checkPermission.middleware'
import type { BoundTpvCommandTarget } from '../middlewares/bindTpvCommandTarget.middleware'
import type { BoundTpvSettingsTarget } from '../middlewares/bindTpvSettingsTarget.middleware'
import type { CrmAccess } from '../services/crm/access.service'

declare global {
  namespace Express {
    export interface Request {
      authContext?: AuthContext
      correlationId?: string
      authenticated?: boolean
      /**
       * El número de un guardado del panel, ya fuera del encabezado (`envioUnico.middleware`). `huella`: la sesión de quien lo pidió, en una
       * repetición o si esperó su turno. `cerrar`: sólo pregunta si llegó.
       */
      envio?: { numero: string; huella?: string; cerrar: boolean }
      /** Esta respuesta le dice al panel que aquí puede preguntar por un guardado (`X-Envio-Unico`); `false`: apagado. Sin valor: no es del panel. */
      avisaEnvioUnico?: boolean
      sdkContext?: SDKContext
      /**
       * Memo POR PETICIÓN de `resolveUserRoleForVenue`. Vive aquí y no en un caché global
       * a propósito: muere con el request, así que dar de baja a un empleado o cambiarle
       * el PermissionSet surte efecto en la siguiente petición, no cuando expire un TTL.
       * Existe porque la resolución del rol se consulta hasta 3 veces en la misma cadena
       * (validateVenueAccess → checkPermission → checkTableOwnership). Guarda la consulta EN CURSO (la promesa), para que
       * dos llamadas simultáneas de la misma petición compartan una sola ida a la base.
       */
      __avqRoleCache?: Map<string, Promise<ResolvedUserRole>>
      /** Canonical target resolved before venue permission checks on command routes. */
      tpvCommandTarget?: BoundTpvCommandTarget
      /** Terminal de `/tpv/:tpvId/settings|reset-to-defaults|merchants`, amarrada a su venue real. */
      tpvSettingsTarget?: BoundTpvSettingsTarget
      /** CRM keys `requireCrm` read from the database for THIS request (never from the token). */
      crmAccess?: CrmAccess
      /** Referencia al cuerpo JSON crudo, sin copiar; sólo lo lee el gancho del celular de campo (ver `textoDelCuerpo`). */
      cuerpoCrudo?: { buf: Buffer; encoding: string }
      partnerContext?: {
        partnerId: string
        partnerName: string
        organizationId: string
        sandboxMode: boolean
      }
    }
  }
}

export {}
