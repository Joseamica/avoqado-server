/**
 * hz:fa9494ad:D12: el estado de una cita (o de una entrada de la lista de espera) en español, para los rechazos por estado.
 * Antes salía el enum crudo («No se puede modificar una reservacion con estado CANCELLED») en el POS, el panel y el MCP.
 * Sin efectos secundarios: lo importan servicios y pruebas.
 */
const CITA: Record<string, string> = {
  PENDING: 'la cita está pendiente',
  CONFIRMED: 'la cita está confirmada',
  CHECKED_IN: 'la cita ya está marcada como «Llegó»',
  COMPLETED: 'la cita ya está completada',
  CANCELLED: 'la cita ya está cancelada',
  NO_SHOW: 'la cita está marcada como «No se presentó»',
}

const ENTRADA: Record<string, string> = {
  WAITING: 'sigue en espera',
  NOTIFIED: 'ya se le avisó',
  PROMOTED: 'ya se convirtió en cita',
  EXPIRED: 'ya venció',
  CANCELLED: 'ya está cancelada',
}

export const laCitaEsta = (status: string): string => CITA[status] ?? 'la cita cambió de estado'
export const laEntradaEsta = (status: string): string => ENTRADA[status] ?? 'cambió de estado'
