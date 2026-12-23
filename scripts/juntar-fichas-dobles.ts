/**
 * Junta, UNA sola vez, las fichas dobles de clientes que se midieron y el founder confirmó (hz:95925cb6:D13).
 *
 *   # Sólo ver (no escribe; cada grupo en una transacción de sólo lectura):
 *   npx tsx scripts/juntar-fichas-dobles.ts ver --pares <carpeta privada>/pares.json [--base render]
 *   # Aplicar (escribe): primero el negocio de prueba con --solo, luego el resto.
 *   npx tsx scripts/juntar-fichas-dobles.ts aplicar --pares <pares.json> --base render --confirm-host=<host> [--solo "<etiqueta>"]
 *
 * `pares.json`: { pares: [{ etiqueta, venueId, queda, seVan: [...] }], fuera: [{ etiqueta, razon }] }. Lo que esté en `fuera` no
 * se toca nunca, aunque alguien lo vuelva a poner en `pares`. Cada grupo es todo o nada (`juntarFichas`); si tiene un freno no se
 * escribe nada de ese grupo y se sigue con el siguiente. Correrlo otra vez no junta dos veces: sólo pasa lo que llegó después.
 *
 * 🔴 `pares.json` trae ids de negocios: vive en la carpeta privada del workspace, nunca en este repo (es público). La salida sólo
 * imprime etiquetas, ids y si cada ficha tiene o no cada dato, nunca el dato.
 * 🔴 Sin imports estáticos que alcancen `src/utils/prismaClient`: la base se elige antes de cargar Prisma.
 */
import 'dotenv/config'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { correr, elegirBase, exigirHostConfirmado, hostDeLaBase, leerValor, Rechazo } from './lib/linkingNumbers/baseCli'

interface Par {
  etiqueta: string
  venueId: string
  queda: string
  seVan: string[]
}

export function leerPares(ruta: string): Par[] {
  const j = JSON.parse(readFileSync(resolve(ruta), 'utf8')) as { pares?: Par[]; fuera?: Array<{ etiqueta: string }> }
  const fuera = new Set((j.fuera ?? []).map(f => f.etiqueta))
  const pares = j.pares ?? []
  const vistas = new Set<string>()
  for (const p of pares) {
    if (fuera.has(p.etiqueta)) throw new Error(`«${p.etiqueta}» está en «fuera»: no se junta.`)
    if (!p.venueId || !p.queda || !Array.isArray(p.seVan) || p.seVan.length === 0) throw new Error(`«${p.etiqueta}» está incompleta.`)
    for (const id of [p.queda, ...p.seVan]) {
      if (!/^c[a-z0-9]{24}$/.test(id)) throw new Error(`«${p.etiqueta}»: «${id}» no es un id de ficha.`)
      if (vistas.has(id)) throw new Error(`La ficha ${id} aparece en dos grupos.`)
      vistas.add(id)
    }
  }
  return pares
}

async function main() {
  const modo = process.argv[2]
  if (modo !== 'ver' && modo !== 'aplicar') {
    console.error(
      'Uso: juntar-fichas-dobles.ts ver|aplicar --pares <pares.json> [--base render] [--confirm-host=<host>] [--solo "<etiqueta>"]',
    )
    throw new Rechazo(2)
  }
  const ruta = leerValor('--pares')
  if (!ruta) {
    console.error('Falta --pares <pares.json>.')
    throw new Rechazo(2)
  }
  let pares = leerPares(ruta)
  const solo = leerValor('--solo')
  if (solo) pares = pares.filter(p => p.etiqueta === solo)
  if (pares.length === 0) {
    console.error(solo ? `Ningún grupo se llama «${solo}».` : 'No hay grupos.')
    throw new Rechazo(2)
  }

  elegirBase()
  const host = hostDeLaBase()
  if (modo === 'aplicar') exigirHostConfirmado(host)
  console.log(`Base: ${host} · ${modo} · ${pares.length} grupo(s)`)

  // Después de elegir la base: el cliente de Prisma lee DATABASE_URL al construirse.
  const { planearJunta, juntarFichas } = await import('../src/services/dashboard/juntarFichas.service')
  const { default: prisma } = await import('../src/utils/prismaClient')

  let bien = 0
  for (const p of pares) {
    const grupo = { venueId: p.venueId, quedaId: p.queda, seVanIds: p.seVan }
    const fichas = await prisma.customer.findMany({
      where: { venueId: p.venueId, id: { in: [p.queda, ...p.seVan] } },
      select: { id: true, phone: true, email: true, consumerId: true, password: true, providerId: true, loyaltyPoints: true },
      take: 1 + p.seVan.length,
    })
    console.log(`\n■ ${p.etiqueta}`)
    for (const f of fichas) {
      const tiene = [
        f.phone && 'teléfono',
        f.email && 'correo',
        f.consumerId && 'cuenta de la app',
        f.password && 'contraseña',
        f.providerId && 'Google/Apple',
      ]
        .filter(Boolean)
        .join(', ')
      console.log(`   ${f.id === p.queda ? 'queda ' : 'se va '} ${f.id} · ${f.loyaltyPoints} pts · tiene: ${tiene || 'nada'}`)
    }
    const r =
      modo === 'ver' ? await planearJunta(grupo) : await juntarFichas(grupo, { motivo: 'D13 · fichas dobles confirmadas por el founder' })
    const frenos = 'frenos' in r ? r.frenos : []
    if (frenos.length) {
      for (const f of frenos) console.log(`   ⛔ ${f.fichaId}: ${f.motivo}`)
      continue
    }
    bien++
    if ('resumen' in r && r.resumen && 'movidos' in r.resumen) {
      const { movidos, puntosQueQuedan, nada } = r.resumen
      console.log(
        nada ? '   ✓ ya estaba juntada; nada nuevo' : `   ✓ juntada · quedan ${puntosQueQuedan} pts · movidos ${JSON.stringify(movidos)}`,
      )
    } else
      console.log(
        `   ✓ se puede juntar${'resumen' in r && r.resumen && 'barrido' in r.resumen && r.resumen.barrido ? ' (ya juntada: sólo pasaría lo nuevo)' : ''}`,
      )
  }
  console.log(`\n${bien} de ${pares.length} grupo(s) ${modo === 'ver' ? 'se pueden juntar' : 'quedaron juntados'}.`)
  await prisma.$disconnect()
}

if (require.main === module) correr(main)
