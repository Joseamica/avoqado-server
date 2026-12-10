/**
 * Cómo se llama en español cada estado de una orden de compra (hz:7b93121d:D8).
 *
 * Lo leen personas: el PROVEEDOR en el PDF y el dueño en la exportación del panel. Una sola tabla, para que no vuelvan a decir cosas
 * distintas. Un estado que la tabla no conoce sale con su nombre interno, nunca vacío.
 */
export const ESTADO_DE_ORDEN_DE_COMPRA: Record<string, string> = {
  DRAFT: 'Borrador',
  PENDING_APPROVAL: 'Pendiente de aprobación',
  REJECTED: 'Rechazada',
  APPROVED: 'Aprobada',
  SENT: 'Enviada',
  CONFIRMED: 'Confirmada',
  SHIPPED: 'En tránsito',
  PARTIAL: 'Recibida parcial',
  RECEIVED: 'Recibida',
  CANCELLED: 'Cancelada',
}

export const etiquetaDelEstadoDeLaOrden = (status: string | null | undefined): string =>
  status ? (ESTADO_DE_ORDEN_DE_COMPRA[status] ?? status) : ''
