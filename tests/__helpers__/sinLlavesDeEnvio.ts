// hz:6dab954e:D1 — la integración nunca manda correo ni WhatsApp de verdad.
// `dotenv.config()` del setup de integración trae la llave real de la Mac de quien corre la prueba (o la del shell). Sin llave,
// el servicio de correo queda apagado (igual que en el CI, que no tiene .env) y WhatsApp no manda. Una prueba que necesite el
// envío lo simula con `jest.mock('@/services/email.service')` o pone su propia llave falsa dentro de la prueba.
export const LLAVES_DE_ENVIO = ['RESEND_API_KEY', 'WHATSAPP_ACCESS_TOKEN', 'SUPPORT_WHATSAPP_ACCESS_TOKEN'] as const

export function quitarLlavesDeEnvio(env: NodeJS.ProcessEnv = process.env): void {
  for (const llave of LLAVES_DE_ENVIO) delete env[llave]
}
