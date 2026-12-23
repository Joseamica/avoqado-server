import { PrismaClient } from '@prisma/client'

/**
 * Cuenta las consultas de un cliente Prisma propio. Prisma emite el evento `query` un instante DESPUÉS de resolver la promesa: leer el
 * conteo en seguida perdía la última consulta (−1) y la anotaba en la medición siguiente (+1), así que la prueba salía roja a veces en
 * el CI bajo carga (28-oct). `consultas()` y `reiniciar()` esperan a que el conteo se quede quieto antes de leerlo o borrarlo.
 *
 * Tampoco cuenta el `SELECT 1` con que el pool de Prisma revisa una conexión que llevaba ociosa (medido en la nube el 3-dic: sale
 * como evento `query` tras 12 s o más sin usarla, no tras 6 s). No es una consulta del código medido: con el runner del CI congelado
 * se colaba como la consulta 25 de una lectura de 24 (hz:e81bf885:D3). Se descarta sólo el texto exacto; un `SELECT 1` dentro de
 * otra consulta trae más texto y sí cuenta.
 */
export function clienteQueCuenta(): {
  db: PrismaClient
  consultas(): Promise<number>
  reiniciar(): Promise<void>
  cerrar(): Promise<void>
} {
  let count = 0
  const db = new PrismaClient({ datasourceUrl: process.env.TEST_DATABASE_URL, log: [{ emit: 'event', level: 'query' }] })
  db.$on('query', e => {
    if (e.query !== 'SELECT 1') count++
  })
  const calma = async () => {
    for (let antes = -1; antes !== count; ) {
      antes = count
      await new Promise(r => setTimeout(r, 25))
    }
  }
  return {
    db,
    consultas: async () => {
      await calma()
      return count
    },
    reiniciar: async () => {
      await calma()
      count = 0
    },
    cerrar: () => db.$disconnect(),
  }
}
