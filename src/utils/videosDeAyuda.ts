import type { VenueType } from '@prisma/client'
import { categoryOfVenueType } from './venueTypeCategory'

/** Los videos de avoqado.io/help y de los correos de la prueba (éstos, «no listados»: se abren con su liga). El correo no reproduce video: el botón los abre en YouTube. */
export const VIDEO = {
  // El anterior (4lpF6Nsy_Us) se queda «no listado», nunca privado: lo abren los correos ya enviados.
  productos: {
    url: 'https://youtu.be/9UCtnV5ztXA',
    titulo: 'Crea tus categorías y productos',
    duracion: '1:42',
    imagen: 'https://i.ytimg.com/vi/9UCtnV5ztXA/maxresdefault.jpg',
  },
  mostrador: { url: 'https://youtu.be/R01H0LHrNKU', titulo: 'Cobra en el mostrador', duracion: '1:29' },
  mesas: { url: 'https://youtu.be/r-CvtGLjSXc', titulo: 'Atiende tus mesas', duracion: '1:17' },
  citas: { url: 'https://youtu.be/c_9uTRS8I3A', titulo: 'Abre tus reservas en línea', duracion: '1:36' },
  clases: { url: 'https://youtu.be/OV3V-HD2KxQ', titulo: 'Crea tus clases y véndelas en paquete', duracion: '2:14' },
  documentos: {
    url: 'https://youtu.be/wngzJOtP1zw',
    titulo: 'Sube tus documentos desde la computadora',
    duracion: '1:09',
    imagen: 'https://i.ytimg.com/vi/wngzJOtP1zw/maxresdefault.jpg',
  },
  terminal: {
    url: 'https://youtu.be/d00_qdepldY',
    titulo: 'Elige y compra tu terminal',
    duracion: '1:07',
    imagen: 'https://i.ytimg.com/vi/d00_qdepldY/maxresdefault.jpg',
  },
  primerCobro: {
    url: 'https://youtu.be/cuK4dfVcVZ0',
    titulo: 'Tu primer cobro con la terminal',
    duracion: '1:02',
    imagen: 'https://i.ytimg.com/vi/cuK4dfVcVZ0/maxresdefault.jpg',
  },
  claude: {
    url: 'https://youtu.be/xYIjY46msiw',
    titulo: 'Conéctalo con Claude',
    duracion: '1:05',
    imagen: 'https://i.ytimg.com/vi/xYIjY46msiw/maxresdefault.jpg',
  },
  chatgpt: {
    url: 'https://youtu.be/86Yc9vJyFas',
    titulo: 'Conéctalo con ChatGPT',
    duracion: '1:44',
    imagen: 'https://i.ytimg.com/vi/86Yc9vJyFas/maxresdefault.jpg',
  },
} as const

/** El primer video que le sirve a ese giro. Lo que no es de comida, citas o clases empieza por el mostrador. */
export function videoParaEmpezar(type: VenueType): { url: string; titulo: string; duracion: string } {
  if (type === 'FITNESS' || type === 'FITNESS_STUDIO') return VIDEO.clases
  if (type === 'SALON' || type === 'SPA' || type === 'CLINIC' || type === 'VETERINARY') return VIDEO.citas
  if (type === 'RESTAURANT' || type === 'BAR' || type === 'NIGHTCLUB' || type === 'HOTEL_RESTAURANT') return VIDEO.mesas
  return categoryOfVenueType(type) === 'OTHER' ? VIDEO.productos : VIDEO.mostrador
}
