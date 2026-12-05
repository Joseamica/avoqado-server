/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3): pasa TODAS las filas heredadas de `VenueRolePermission` a lista exacta en
 * UN solo paso, contra una foto que alguien revisó y aprobó.
 *
 *   # 1. Foto (sólo lee). Se corre cuando Render ya dice «Live» para 3a y pasaron al menos 10 min.
 *   npx tsx scripts/permisos-f3-migrar-a-lista-exacta.ts --base render --foto <carpeta privada>/foto.json --servidor https://<SERVIDOR>
 *   # 2. Aplicar esa foto (escribe).
 *   npx tsx scripts/permisos-f3-migrar-a-lista-exacta.ts --base render --aplicar --foto-aprobada <carpeta privada>/foto.json \
 *     --confirm-host=<host> --servidor https://<SERVIDOR> --confirmo-produccion
 *   # Las dos exigen que `<SERVIDOR>/health` diga 5 veces `listasExactas: 1` y la misma `bd` (huella `sys-…`/`oid-…`) que esta base.
 *   # Medir sin base, sobre una foto ya tomada:
 *   npx tsx scripts/permisos-f3-migrar-a-lista-exacta.ts --desde-foto <foto.json>
 *
 * `--aplicar`, en UNA transacción (plazo 30 s): `lock_timeout` de 2 s y `LOCK TABLE … IN EXCLUSIVE MODE` como PRIMER candado
 * (choca con el ROW EXCLUSIVE que todo escritor toma en `candadosDePuestos`; las lecturas no esperan); relee las heredadas y
 * compara su huella con la de la foto (si algo cambió, no escribe nada); escribe la lista exacta de cada fila en un solo UPDATE
 * por lote, con `updatedAt` adelantado (la versión vieja de una pestaña abierta recibe 409); pone la marca
 * `PlatformSettings.listasExactasDesde` y un `ActivityLog` por negocio sin actor. Todo se confirma junto o nada.
 *
 * 🔴 Las fotos traen datos de negocios: van a la carpeta privada del workspace, nunca a este repo (es público).
 * 🔴 Sin imports estáticos que alcancen `src/utils/prismaClient`: la base se elige antes de cargar Prisma.
 */
import 'dotenv/config'

import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Prisma, type PrismaClient, StaffRole } from '@prisma/client'

import { correr, elegirBase, exigirHostConfirmado, hostDeLaBase, leerValor, Rechazo } from './lib/linkingNumbers/baseCli'
import { diferenciasPorLector, listaDeMigracion, type Lector } from '../src/lib/migracionListaExacta'
import { MARCA_DE_SALUD, SELECT_FILA_DE_ROL, filaConcedeElCatalogoDeSucursal, type FilaDeRol } from '../src/lib/permisosDelRol'
import { permissionListGrants } from '../src/lib/permissions'
import { calcularHuellaDeLaBase, metodoDeHuella, type MetodoDeHuella } from '../src/lib/huellaDeLaBase'
import { accesoPorFuncion, leerMarcaBlancaDeSucursales, type MarcaBlancaDelPuesto } from '../src/services/access/marcaBlanca'

/** La migración de 3a: sin ella en la base, el SERVIDOR que corre no sabe de listas exactas. */
export const MIGRACION_3A = '20261204153408_platform_settings_listas_exactas_desde'
const TOPE_FILAS = 5_000
const LECTORES: Lector[] = ['general', 'sesionDelPanel', 'pin', 'catalogoDeSucursal', 'tpv', 'chatbot']
/** Una foto tomada antes de medir al chatbot con la marca blanca real (Codex f3-código r1 #2). */
export const FOTO_SIN_MARCA_BLANCA = 'La foto no trae marca blanca; tómala otra vez.'
const RECORDATORIO = 'Recuerda: se corre cuando Render ya dice «Live» para 3a y pasaron al menos 10 min (la instancia vieja ya no atiende).'

/** El script se detuvo a propósito sin escribir nada; `detalle` dice por qué (filas, lectores). */
export class Detenido extends Error {
  constructor(
    mensaje: string,
    readonly detalle: string[] = [],
  ) {
    super(mensaje)
    this.name = 'Detenido'
  }
}

export interface FilaHeredada {
  id: string
  venueId: string
  role: StaffRole
  permissions: string[]
  deniedPermissions: string[]
  updatedAt: string
}
type Diferencias = ReturnType<typeof diferenciasPorLector>
/** `marcaBlanca`: el filtro REAL de su sucursal para su puesto, con lo que se mide al chatbot. Falta en una foto vieja. */
export type FilaRevisada = FilaHeredada & { lista: string[]; diferencias: Diferencias; marcaBlanca?: MarcaBlancaDelPuesto }

export interface Resumen {
  filas: number
  vacias: number
  porLector: Record<
    string,
    { filasQuePierden: number; bajas: number; filasQueGanan: number; altas: number; nombres: Record<string, number> }
  >
  ganan: string[]
  /** Lo que el operador debe saber antes de aprobar (p. ej. una foto sin marca blanca). */
  avisos: string[]
}
export interface Foto {
  tomadaEn: string
  host: string
  huella: string
  resumen: Resumen
  filas: FilaRevisada[]
}

type Base = Pick<
  PrismaClient,
  'venueRolePermission' | 'platformSettings' | 'venue' | 'venueModule' | 'organizationModule' | '$queryRaw' | '$transaction'
>
type Tx = Prisma.TransactionClient

const comoFila = (f: FilaHeredada): FilaDeRol => ({
  permissions: f.permissions,
  deniedPermissions: f.deniedPermissions,
  exactPermissions: [],
  exactSince: null,
})
const firma = (f: FilaHeredada) => JSON.stringify([f.id, f.venueId, f.role, f.permissions, f.deniedPermissions, f.updatedAt])

/** sha256 de las heredadas ordenadas por id, con las columnas que deciden su lista. */
export function huella(filas: FilaHeredada[]): string {
  const ordenadas = [...filas].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return createHash('sha256')
    .update(`[${ordenadas.map(firma).join(',')}]`)
    .digest('hex')
}

/** La lista exacta de la fila: `catalogo` = lo que hoy contesta la ruta del catálogo de sucursal a un miembro SIN Conjunto. */
function listaDe(f: FilaHeredada): string[] {
  const fila = comoFila(f)
  const catalogo = {
    read: filaConcedeElCatalogoDeSucursal(f.role, fila, 'catalog-venue:read'),
    requestOverride: filaConcedeElCatalogoDeSucursal(f.role, fila, 'catalog-venue:request-override'),
  }
  return listaDeMigracion(f.role, fila, catalogo).sort()
}

function revisar(f: FilaHeredada, marcaBlanca?: MarcaBlancaDelPuesto): FilaRevisada {
  const fila = comoFila(f)
  const catalogo = {
    read: filaConcedeElCatalogoDeSucursal(f.role, fila, 'catalog-venue:read'),
    requestOverride: filaConcedeElCatalogoDeSucursal(f.role, fila, 'catalog-venue:request-override'),
  }
  const r = { ...f, lista: listaDe(f), diferencias: diferenciasPorLector(f.role, fila, catalogo, marcaBlanca) }
  return marcaBlanca ? { ...r, marcaBlanca } : r
}

const sinMarcaBlanca = (filas: Array<{ marcaBlanca?: unknown }>) => filas.some(f => f.marcaBlanca == null)

/**
 * Lo que alguna fila GANARÍA: detiene `--aplicar`. Única excepción: la TPV gana los nombres que abre un `*:acción` de la lista
 * (en una fila exacta los abre; en la heredada los dejaba como texto).
 */
export function gananciasNoPermitidas(filas: FilaRevisada[]): string[] {
  return filas.flatMap(f => {
    const deAccion = f.lista.filter(p => p.startsWith('*:') && p !== '*:*')
    return f.diferencias.flatMap(({ lector, gana }) => {
      const malas = lector === 'tpv' ? gana.filter(p => !permissionListGrants(deAccion, p)) : gana
      return malas.length ? [`${f.id} (${f.role}, negocio ${f.venueId}) · ${lector} ganaría: ${malas.join(', ')}`] : []
    })
  })
}

function resumir(filas: FilaRevisada[]): Resumen {
  const porLector: Resumen['porLector'] = {}
  for (const l of LECTORES) porLector[l] = { filasQuePierden: 0, bajas: 0, filasQueGanan: 0, altas: 0, nombres: {} }
  for (const f of filas)
    for (const { lector, gana, pierde } of f.diferencias) {
      const r = porLector[lector]
      if (pierde.length) r.filasQuePierden++
      if (gana.length) r.filasQueGanan++
      r.bajas += pierde.length
      r.altas += gana.length
      for (const p of pierde) r.nombres[`-${p}`] = (r.nombres[`-${p}`] ?? 0) + 1
      for (const p of gana) r.nombres[`+${p}`] = (r.nombres[`+${p}`] ?? 0) + 1
    }
  return {
    filas: filas.length,
    vacias: filas.filter(f => f.lista.length === 0).length,
    porLector,
    ganan: gananciasNoPermitidas(filas),
    avisos: sinMarcaBlanca(filas) ? [FOTO_SIN_MARCA_BLANCA] : [],
  }
}

async function leerHeredadas(db: Pick<Tx, 'venueRolePermission'>): Promise<FilaHeredada[]> {
  const filas = await db.venueRolePermission.findMany({
    where: { exactSince: null },
    select: { id: true, venueId: true, role: true, updatedAt: true, ...SELECT_FILA_DE_ROL },
    orderBy: { id: 'asc' },
    take: TOPE_FILAS + 1,
  })
  if (filas.length > TOPE_FILAS) throw new Detenido(`Hay más de ${TOPE_FILAS} filas heredadas: este script no está medido para eso.`)
  return filas.map(f => ({
    id: f.id,
    venueId: f.venueId,
    role: f.role,
    permissions: f.permissions,
    deniedPermissions: f.deniedPermissions,
    updatedAt: f.updatedAt.toISOString(),
  }))
}

/** La base debe correr la migración de 3a (la del SERVIDOR que sabe de listas exactas). Sin llamadas HTTP. */
export async function revisarMigracion3a(db: Pick<PrismaClient, '$queryRaw'>): Promise<void> {
  let n = 0
  try {
    const r = await db.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM "_prisma_migrations"
      WHERE migration_name = ${MIGRACION_3A} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`
    n = Number(r[0]?.n ?? 0)
  } catch {
    n = 0
  }
  if (n === 0)
    throw new Detenido(`Esta base no corre la migración de 3a (${MIGRACION_3A}): publica 3a, espera «Live» y 10 min, y vuelve a correrlo.`)
}

/**
 * Foto de sólo lectura: cada heredada con su lista, la marca blanca de su sucursal para su puesto (la misma regla que
 * `getUserAccess`), sus diferencias por lector (también el chatbot), un resumen y la huella.
 */
export async function tomarFoto(
  db: Pick<Base, 'venueRolePermission' | 'venue' | 'venueModule' | 'organizationModule'>,
  host: string,
): Promise<Foto> {
  const heredadas = await leerHeredadas(db)
  const modulos = await leerMarcaBlancaDeSucursales(
    db,
    heredadas.map(f => f.venueId),
  )
  const filas = heredadas.map(f => {
    const { whiteLabelEnabled, featureAccess } = accesoPorFuncion(modulos.get(f.venueId) ?? null, f.role)
    const permitidas = Object.fromEntries(Object.entries(featureAccess).map(([code, a]) => [code, { allowed: a.allowed }]))
    return revisar(f, { whiteLabelEnabled, featureAccess: permitidas })
  })
  return { tomadaEn: new Date().toISOString(), host, huella: huella(filas), resumen: resumir(filas), filas }
}

/**
 * `--desde-foto`: lo mismo que la foto calcula, sobre filas ya guardadas (acepta `denied`, la forma de la foto del 1-dic). Sin la
 * marca blanca de cada fila no mide al chatbot y lo avisa (`FOTO_SIN_MARCA_BLANCA`).
 */
export function medirDesdeFoto(
  filas: Array<{
    id: string
    role: string
    permissions: string[]
    deniedPermissions?: string[]
    denied?: string[]
    venueId?: string
    marcaBlanca?: MarcaBlancaDelPuesto
  }>,
): Resumen {
  return resumir(
    filas.map(f =>
      revisar(
        {
          id: f.id,
          venueId: f.venueId ?? '',
          role: f.role as StaffRole,
          permissions: f.permissions,
          deniedPermissions: f.deniedPermissions ?? f.denied ?? [],
          updatedAt: '',
        },
        f.marcaBlanca,
      ),
    ),
  )
}

/** Qué filas no son las de la foto: nuevas (una sucursal duplicada), borradas o cambiadas. */
function filasDistintas(foto: FilaHeredada[], ahora: FilaHeredada[]): string[] {
  const antes = new Map(foto.map(f => [f.id, f]))
  const hoy = new Map(ahora.map(f => [f.id, f]))
  return [
    ...ahora.filter(f => !antes.has(f.id)).map(f => `nueva: ${f.id} (${f.role}, negocio ${f.venueId})`),
    ...foto.filter(f => !hoy.has(f.id)).map(f => `ya no es heredada o se borró: ${f.id} (${f.role}, negocio ${f.venueId})`),
    ...ahora
      .filter(f => antes.has(f.id) && firma(antes.get(f.id)!) !== firma(f))
      .map(f => `cambió: ${f.id} (${f.role}, negocio ${f.venueId})`),
  ]
}

const esFaltaDeCandado = (e: unknown) => {
  const x = e as { meta?: { code?: string }; message?: string }
  return x?.meta?.code === '55P03' || /55P03|lock timeout/i.test(String(x?.message ?? ''))
}

/** `--aplicar` contra la foto aprobada. Lanza `Detenido` (sin escribir nada) si algo no cuadra. */
export async function aplicarEnUnPaso(
  db: Pick<Base, '$transaction'>,
  foto: Pick<Foto, 'huella' | 'filas'>,
): Promise<{ nada?: true; convertidas: number; quedan: number; msConLaTabla: number }> {
  if (huella(foto.filas) !== foto.huella) throw new Detenido('La foto no cuadra con su propia huella (¿se editó a mano?): toma otra.')
  if (sinMarcaBlanca(foto.filas)) throw new Detenido(FOTO_SIN_MARCA_BLANCA)
  // Lo caro (comparar cada lector) se hace FUERA del candado, sobre la foto: bajo el candado, la huella garantiza que son esas filas.
  const ganan = gananciasNoPermitidas(foto.filas.map(f => revisar(f, f.marcaBlanca)))
  if (ganan.length) throw new Detenido('Alguna fila GANARÍA permisos al convertirse: no se convierte nada.', ganan)

  let apartadaDesde = 0
  const r = await db.$transaction(
    async tx => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`
      try {
        await tx.$executeRaw`LOCK TABLE "VenueRolePermission" IN EXCLUSIVE MODE`
      } catch (e) {
        if (esFaltaDeCandado(e))
          throw new Detenido('No se pudo apartar la tabla; vuelve a correrlo. (Un guardado largo la tenía; no se escribió nada.)')
        throw e
      }
      apartadaDesde = Date.now()
      const marca = await tx.platformSettings.findUnique({ where: { id: 'default' }, select: { listasExactasDesde: true } })
      const filas = await leerHeredadas(tx)
      if (filas.length === 0 && marca?.listasExactasDesde != null) return { nada: true as const, convertidas: 0, quedan: 0 }
      if (huella(filas) !== foto.huella)
        throw new Detenido(
          'Algo cambió desde la foto: no se escribió nada. Toma otra foto y vuelve a aprobarla.',
          filasDistintas(foto.filas, filas),
        )

      if (filas.length > 0) {
        // `updatedAt` siempre avanza (aunque el reloj de la base vaya atrás del de la app): la versión vieja de una pestaña da 409.
        const escritas = await tx.$executeRaw(Prisma.sql`
          UPDATE "VenueRolePermission" AS v
          SET "exactPermissions" = x.lista,
              "exactSince" = (now() AT TIME ZONE 'UTC'),
              "updatedAt" = GREATEST((now() AT TIME ZONE 'UTC'), v."updatedAt" + interval '1 millisecond')
          FROM (VALUES ${Prisma.join(filas.map(f => Prisma.sql`(${f.id}, ${listaDe(f)}::text[])`))}) AS x(id, lista)
          WHERE v.id = x.id AND v."exactSince" IS NULL`)
        if (escritas !== filas.length)
          throw new Detenido(`Se esperaban ${filas.length} filas escritas y fueron ${escritas}: no se escribió nada.`)
      }
      if (marca?.listasExactasDesde == null) {
        const ahora = new Date()
        await tx.platformSettings.upsert({
          where: { id: 'default' },
          create: { id: 'default', listasExactasDesde: ahora },
          update: { listasExactasDesde: ahora },
        })
      }
      const porNegocio = new Map<string, FilaHeredada[]>()
      for (const f of filas) porNegocio.set(f.venueId, [...(porNegocio.get(f.venueId) ?? []), f])
      if (porNegocio.size > 0)
        await tx.activityLog.createMany({
          data: [...porNegocio].map(([venueId, del]) => ({
            action: 'ROLE_PERMISSIONS_MIGRATED',
            entity: 'VenueRolePermission',
            venueId,
            staffId: null, // sin actor: el disparador no aparta la fila de `Venue` y no se cruza con un borrado
            data: { roles: [...new Set(del.map(f => f.role))].sort(), totalFilas: del.length, script: 'permisos-f3-migrar-a-lista-exacta' },
          })),
        })
      const quedan = await tx.venueRolePermission.count({ where: { exactSince: null } })
      if (quedan !== 0) throw new Detenido(`Quedarían ${quedan} heredadas: no se escribió nada.`)
      return { convertidas: filas.length, quedan }
    },
    { timeout: 30_000 },
  )
  return { ...r, msConLaTabla: apartadaDesde ? Date.now() - apartadaDesde : 0 }
}

/** Escribir en la base de Render pide `--confirmo-produccion` (además de `--confirm-host`). */
export function exigirConfirmacionDeProduccion(o: {
  host: string
  base: string | undefined
  confirmo: boolean
  hostDeRender?: string
}): void {
  const esProduccion = o.base === 'render' || /\.render\.com$/i.test(o.host) || (o.hostDeRender != null && o.host === o.hostDeRender)
  if (esProduccion && !o.confirmo) throw new Detenido('Esta es la base de producción: falta --confirmo-produccion. No se escribió nada.')
}

type Fetch = (url: string) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>

/**
 * Codex f3-código r1 #1, r2 #1 y r3: antes de tomar la foto o de `--aplicar`, el SERVIDOR en vivo tiene que ser ya el 3a (si no,
 * una petición atendida por el servidor viejo lee las filas convertidas con la regla vieja) Y hablar con la MISMA base que este
 * script (si no, `--servidor` podría ser el de otro ambiente). Pide `<servidor>/health` 5 veces, con ~2 s entre una y otra; cada
 * respuesta debe traer `MARCA_DE_SALUD` y una `bd` igual a la que este script calcula con SU conexión y con el MISMO método que dice
 * esa `bd` (`calcularHuellaDeLaBase`): así una credencial que lee `system_identifier` coincide con un servidor que sólo pudo usar el
 * oid. 5 lecturas para alcanzar a ver una instancia vieja durante un despliegue. Las 5 caben en ~8 s, menos que el minuto que
 * `/health` guarda su huella (Codex r4): justo después de reiniciar Postgres el servidor puede traer la vieja en las 5, y el aviso
 * dice «reintenta en un minuto».
 */
export async function exigirServidorConListasExactas(
  servidor: string | undefined,
  db: Pick<PrismaClient, '$queryRaw'>,
  o: { fetch?: Fetch; esperar?: (ms: number) => Promise<unknown>; veces?: number } = {},
): Promise<void> {
  if (!servidor || !/^https:\/\/[^/\s]+/i.test(servidor))
    throw new Detenido('Falta --servidor <https://…>: la dirección del SERVIDOR en vivo, para comprobar que ya es el 3a.')
  const pedir = o.fetch ?? (globalThis.fetch as unknown as Fetch)
  const esperar = o.esperar ?? ((ms: number) => new Promise(r => setTimeout(r, ms)))
  const url = `${servidor.replace(/\/+$/, '')}/health`
  const veces = o.veces ?? 5
  const propias = new Map<MetodoDeHuella, string>()
  const propia = async (metodo: MetodoDeHuella): Promise<string> => {
    if (!propias.has(metodo)) {
      try {
        propias.set(metodo, await calcularHuellaDeLaBase(db, metodo))
      } catch (e) {
        throw new Detenido(
          `Esta conexión no puede calcular la huella «${metodo}» que reporta el servidor en vivo (${(e as Error).message}): usa una credencial que pueda, o vuelve a desplegar el SERVIDOR. No se escribió nada.`,
        )
      }
    }
    return propias.get(metodo)!
  }
  // Codex r5: una lectura SIN `bd` (la primera huella del servidor todavía se calcula) no detiene ni cuenta entre las buenas:
  // se espera y se vuelve a leer, hasta `veces` lecturas así. Una `bd` mal formada o distinta detiene al instante.
  let buenas = 0
  let sinHuella = 0
  for (let leidas = 0; buenas < veces; leidas++) {
    if (leidas > 0) await esperar(2000)
    let cuerpo: unknown
    try {
      const r = await pedir(url)
      if (!r.ok) throw new Error(`HTTP ${r.status}`)
      cuerpo = await r.json()
    } catch (e) {
      throw new Detenido(`No se pudo leer ${url} del servidor en vivo (${(e as Error).message}). No se escribió nada.`)
    }
    const salud = (cuerpo ?? {}) as Record<string, unknown>
    const lectura = `${url}, lectura ${leidas + 1}`
    if (salud.listasExactas !== MARCA_DE_SALUD.listasExactas)
      throw new Detenido(`El servidor en vivo (${lectura}) todavía no es el 3a: publica el SERVIDOR 3a primero. No se escribió nada.`)
    if (salud.bd == null) {
      if (++sinHuella <= veces) continue
      throw new Detenido(
        `El servidor en vivo (${lectura}) todavía no tiene la huella de su base, o su base falló un momento: reintenta en un minuto. No se escribió nada.`,
      )
    }
    const metodo = metodoDeHuella(salud.bd)
    if (!metodo)
      throw new Detenido(
        `El servidor en vivo (${lectura}) no trae una huella válida de su base (bd: ${String(salud.bd ?? 'ausente')}): no se puede saber si es esta base. No se escribió nada.`,
      )
    const esta = await propia(metodo)
    if (salud.bd !== esta)
      throw new Detenido(
        `El servidor en vivo (${lectura}) habla con otra base (huella ${String(salud.bd)}, esta base es ${esta}): revisa --servidor y --base; si Postgres se acaba de reiniciar, el servidor tarda hasta un minuto en verlo: reintenta en un minuto. No se escribió nada.`,
      )
    buenas++
  }
}

const hostDeRender = () => {
  try {
    return process.env.RENDER_DATABASE_URL ? new URL(process.env.RENDER_DATABASE_URL).hostname : undefined
  } catch {
    return undefined
  }
}

function imprimirResumen(r: Resumen): void {
  console.log(`Filas heredadas: ${r.filas} · quedarían vacías: ${r.vacias}`)
  for (const [lector, x] of Object.entries(r.porLector))
    console.log(`  ${lector}: pierden ${x.bajas} en ${x.filasQuePierden} filas · ganan ${x.altas} en ${x.filasQueGanan} filas`)
  console.log(r.ganan.length ? `🔴 Ganarían (bloquea --aplicar):\n  ${r.ganan.join('\n  ')}` : 'Nadie gana nada.')
  for (const a of r.avisos) console.error(`🔴 ${a}`)
}

async function main(): Promise<void> {
  const desdeFoto = leerValor('--desde-foto')
  if (desdeFoto) {
    const json = JSON.parse(readFileSync(desdeFoto, 'utf8'))
    const r = medirDesdeFoto(Array.isArray(json) ? json : json.filas)
    imprimirResumen(r)
    console.log(JSON.stringify(r, null, 2))
    return
  }
  const salida = leerValor('--foto')
  const aplicar = process.argv.includes('--aplicar')
  if (!salida === !aplicar) {
    console.error(
      'Uso: --foto <salida.json> --servidor <https://…> | --aplicar --foto-aprobada <foto.json> --confirm-host=<host> --servidor <https://…> [--confirmo-produccion] | --desde-foto <json>',
    )
    throw new Rechazo(2)
  }
  elegirBase()
  const host = hostDeLaBase()
  console.log(`Base: ${host} · modo: ${aplicar ? 'APLICAR' : 'FOTO (sólo lee)'}`)
  console.log(RECORDATORIO)
  if (aplicar) {
    exigirHostConfirmado(host)
    exigirConfirmacionDeProduccion({
      host,
      base: leerValor('--base'),
      confirmo: process.argv.includes('--confirmo-produccion'),
      hostDeRender: hostDeRender(),
    })
  }
  if (salida && resolve(salida).startsWith(resolve(__dirname, '..')))
    throw new Detenido('La foto trae datos de negocios: guárdala fuera de este repo (es público).')

  const { default: prisma } = await import('../src/utils/prismaClient')
  try {
    await revisarMigracion3a(prisma)
    await exigirServidorConListasExactas(leerValor('--servidor'), prisma)
    if (salida) {
      const foto = await tomarFoto(prisma, host)
      writeFileSync(salida, JSON.stringify(foto, null, 2))
      imprimirResumen(foto.resumen)
      console.log(`Foto: ${salida} · huella ${foto.huella}`)
      if (foto.filas.length === 0) console.log('No quedan heredadas.')
      return
    }
    const ruta = leerValor('--foto-aprobada')
    if (!ruta) throw new Detenido('Falta --foto-aprobada <foto.json>.')
    const foto = JSON.parse(readFileSync(ruta, 'utf8')) as Foto
    if (foto.host !== host) throw new Detenido(`La foto es de otra base (${foto.host}), no de ${host}.`)
    const r = await aplicarEnUnPaso(prisma, foto)
    if (r.nada) console.log('Ya no hay heredadas y la marca ya estaba puesta: no se hizo nada.')
    else
      console.log(
        `✅ Convertidas ${r.convertidas} filas · heredadas que quedan: ${r.quedan} · la tabla estuvo apartada ${r.msConLaTabla} ms.`,
      )
  } finally {
    await prisma.$disconnect().catch(() => undefined)
  }
}

if (require.main === module)
  correr(() =>
    main().catch(e => {
      if (!(e instanceof Detenido)) throw e
      console.error(`🔴 ${e.message}`)
      for (const d of e.detalle) console.error(`  ${d}`)
      throw new Rechazo(3)
    }),
  )
