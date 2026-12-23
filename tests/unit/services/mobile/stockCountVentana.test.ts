import * as fs from 'fs'
import * as path from 'path'
import { VENTANA_DE_LA_TANDA_MS } from '@/services/mobile/stockCountBase'

/**
 * D10 (Codex esperado r3 #1): bajo el candado de cada línea, el conteo busca movimientos «recientes» desde un rato antes de
 * leer la tanda. Un movimiento cuya transacción empezó ANTES de ese rato y confirmó después se escaparía. Por construcción no
 * pasa si ninguna transacción del servidor puede durar más que la ventana: este guardia falla si alguien sube un plazo de
 * transacción por encima (o achica la ventana por debajo) del más largo que existe.
 */
describe('la ventana del conteo cubre la transacción más larga del servidor', () => {
  const plazos: Array<{ archivo: string; ms: number }> = []
  const recorrer = (dir: string) => {
    for (const nombre of fs.readdirSync(dir)) {
      const ruta = path.join(dir, nombre)
      if (fs.statSync(ruta).isDirectory()) recorrer(ruta)
      else if (ruta.endsWith('.ts')) {
        for (const m of fs.readFileSync(ruta, 'utf8').matchAll(/\btimeout:\s*([\d_]+)/g)) {
          plazos.push({ archivo: path.relative(process.cwd(), ruta), ms: Number(m[1].replace(/_/g, '')) })
        }
      }
    }
  }
  recorrer(path.join(__dirname, '../../../../src'))

  it('encuentra plazos que revisar (el guardia no corre en vacío)', () => {
    expect(VENTANA_DE_LA_TANDA_MS).toBeGreaterThan(0)
    expect(plazos.length).toBeGreaterThan(0)
  })

  it('ningún plazo de transacción llega a la ventana', () => {
    const fuera = plazos.filter(p => p.ms >= VENTANA_DE_LA_TANDA_MS)
    expect(fuera).toEqual([])
  })
})
