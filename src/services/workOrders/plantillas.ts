// Puntos de partida por giro; el negocio los edita. Todos los datos nacen privados: el negocio marca cuáles ve el cliente.
import type { Plantilla } from './tipos'

const privados = (...labels: string[]): Plantilla['fields'] => labels.map(label => ({ label, visibleToCustomer: false }))

export const PLANTILLAS: readonly Plantilla[] = [
  { key: 'general', itemNoun: 'pieza', stages: ['Por empezar', 'En proceso', 'Terminado'], fields: privados('Medidas', 'Color') },
  {
    key: 'jewelry',
    itemNoun: 'pieza',
    stages: ['Diseño', 'Material', 'En taller', 'Acabado'],
    fields: privados('Talla', 'Metal', 'Piedra'),
  },
  {
    key: 'bakery',
    itemNoun: 'pastel',
    stages: ['Por hornear', 'Horneado', 'Decorado'],
    fields: privados('Personas', 'Sabor', 'Relleno', 'Dedicatoria'),
  },
  {
    key: 'auto',
    itemNoun: 'vehículo',
    stages: ['Por revisar', 'Esperando refacciones', 'En reparación', 'Prueba'],
    fields: privados('Placas', 'Marca y modelo', 'Kilometraje'),
  },
]
