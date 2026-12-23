/**
 * hz:d8f737a3:D6: sólo el NOMBRE de una clienta, para enseñar a la clienta ligada a una cuenta. Sin correo ni teléfono:
 * esa lectura la hace quien tiene `orders:read`, no necesariamente `customers:read` (Codex r1 #1). null si no
 * tiene nombre. Módulo aparte (sin dependencias) para que las pruebas que simulan los servicios no lo borren.
 */
export function nombreDeLaClienta(customer: { firstName?: string | null; lastName?: string | null } | null | undefined): string | null {
  return `${customer?.firstName || ''} ${customer?.lastName || ''}`.trim() || null
}
