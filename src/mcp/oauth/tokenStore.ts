import { randomBytes, createHash, createHmac } from 'crypto'
import type { McpRefreshToken, Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { AUTH_CODE_TTL_SECONDS, REFRESH_TTL_SECONDS } from './config'

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
const randomToken = () => randomBytes(32).toString('hex')

export interface AuthCodeData {
  clientId: string
  staffId: string
  activeOrg: string
  codeChallenge: string
  redirectUri: string
  scopes: string[]
  resource?: string
  /** Sólo al LEER (`createdAt` de la fila): el corte de sesión se compara contra esto. */
  issuedAt?: Date
  /**
   * Sólo al CREAR: cuándo se verificó la identidad (contraseña, sesión o selector). Va a `createdAt`,
   * que es la fecha de concesión de toda la cadena (Codex ronda 9, P1: con la del insert, un cambio
   * de contraseña entre verificar y crear el código dejaba viva la cadena).
   */
  grantedAt?: Date
}

export async function createAuthCode(d: AuthCodeData): Promise<{ code: string }> {
  const code = randomToken()
  await prisma.mcpAuthCode.create({
    data: {
      codeHash: sha256(code),
      clientId: d.clientId,
      staffId: d.staffId,
      activeOrg: d.activeOrg,
      codeChallenge: d.codeChallenge,
      redirectUri: d.redirectUri,
      scopes: d.scopes,
      resource: d.resource ?? null,
      expiresAt: new Date(Date.now() + AUTH_CODE_TTL_SECONDS * 1000),
      ...(d.grantedAt ? { createdAt: d.grantedAt } : {}),
    },
  })
  return { code }
}

/** Returns the code's bound data and marks it consumed; null if missing/expired/used. */
export async function consumeAuthCode(code: string): Promise<AuthCodeData | null> {
  const codeHash = sha256(code)
  // WHY atomic claim (not findUnique→check→update): an OAuth code is single-use. With a read then a
  // separate write, two concurrent /token exchanges both read consumedAt=null, both pass the check,
  // and both get the code — a replay that mints two token sets from one code. updateMany flips
  // consumedAt in ONE statement gated on `consumedAt: null`; its count tells us if WE won the race.
  const claimed = await prisma.mcpAuthCode.updateMany({
    where: { codeHash, consumedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date() },
  })
  if (claimed.count !== 1) return null // missing, expired, or already consumed by a concurrent exchange
  const row = await prisma.mcpAuthCode.findUnique({ where: { codeHash } })
  if (!row) return null // defensive: we just updated it, so this should never be null
  return {
    clientId: row.clientId,
    staffId: row.staffId,
    activeOrg: row.activeOrg,
    codeChallenge: row.codeChallenge,
    redirectUri: row.redirectUri,
    scopes: row.scopes,
    resource: row.resource ?? undefined,
    issuedAt: row.createdAt,
  }
}

/** Returns the bound challenge for a code WITHOUT consuming it (SDK calls this before exchange). */
export async function peekAuthCodeChallenge(code: string): Promise<string | null> {
  const row = await prisma.mcpAuthCode.findUnique({
    where: { codeHash: sha256(code) },
    select: { codeChallenge: true, consumedAt: true, expiresAt: true },
  })
  if (!row || row.consumedAt || row.expiresAt.getTime() < Date.now()) return null
  return row.codeChallenge
}

export interface RefreshData {
  clientId: string
  staffId: string
  activeOrg: string
  scopes: string[]
  resource?: string
  /** Sólo al LEER (`createdAt` de la fila): el corte de sesión se compara contra esto. */
  issuedAt?: Date
  /**
   * Sólo al CREAR: la fecha de la autorización ORIGINAL de la cadena, que el reemplazo hereda en
   * `createdAt`. 🔴 Con la fecha de hoy, un cambio de contraseña entre validar y emitir dejaba al
   * reemplazo «posterior» al corte y la cadena seguía rotando (Codex ronda 8, P1). `createdAt` sólo
   * se usa como fecha de concesión (la limpieza va por `expiresAt`).
   */
  grantedAt?: Date
}

type Db = Pick<Prisma.TransactionClient, 'mcpRefreshToken'>

export async function createRefreshToken(
  d: RefreshData,
  token = randomToken(),
  db: Db = prisma,
): Promise<{ token: string; tokenHash: string }> {
  const tokenHash = sha256(token)
  await db.mcpRefreshToken.create({
    data: {
      tokenHash,
      clientId: d.clientId,
      staffId: d.staffId,
      activeOrg: d.activeOrg,
      scopes: d.scopes,
      expiresAt: new Date(Date.now() + REFRESH_TTL_SECONDS * 1000),
      resource: d.resource ?? null,
      ...(d.grantedAt ? { createdAt: d.grantedAt } : {}),
    },
  })
  return { token, tokenHash }
}

/**
 * hz:4c6cc82a:D1 · ¿el SERVIDOR guardó el permiso con el que nació este pase, para esa persona y esa app? No se mira `revokedAt`: renovar
 * consume el permiso anterior, y el pase de 1 h que ya se había dado sigue valiendo mientras tanto, como siempre.
 */
export async function permisoGuardado(d: { tokenHash: string; staffId: string; clientId: string }): Promise<boolean> {
  return !!(await prisma.mcpRefreshToken.findFirst({ where: { ...d, expiresAt: { gt: new Date() } }, select: { tokenHash: true } }))
}

/**
 * Atomically consume (revoke) a refresh token and return its data, or null if missing/expired/used.
 * WHY revoke here (not a separate call): rotation must be atomic. The old flow read the token, then
 * the caller revoked it in a second statement — two concurrent refreshes both saw revokedAt=null and
 * both rotated, replaying one token into two live sessions. Flipping revokedAt in ONE updateMany and
 * checking count makes exactly one caller win.
 */
export async function consumeRefreshToken(token: string, db: Db = prisma, llego = new Date()): Promise<RefreshData | null> {
  const tokenHash = sha256(token)
  const claimed = await db.mcpRefreshToken.updateMany({
    where: { tokenHash, revokedAt: null, expiresAt: { gt: llego } },
    data: { revokedAt: new Date() },
  })
  if (claimed.count !== 1) return null // missing, expired, or already consumed by a concurrent refresh
  const row = await db.mcpRefreshToken.findUnique({ where: { tokenHash } })
  return row && datosDelPermiso(row) // null is defensive: we just updated it
}

const datosDelPermiso = (row: McpRefreshToken): RefreshData => ({
  clientId: row.clientId,
  staffId: row.staffId,
  activeOrg: row.activeOrg,
  scopes: row.scopes,
  resource: row.resource ?? undefined,
  issuedAt: row.createdAt,
})

/** hz:81730e9b:D1 · lo mismo que tolera la caja (`refreshGrant.service.ts`): dos renovaciones a la vez, o la respuesta que se perdió. */
const REPETICION_MS = 60_000

/**
 * hz:81730e9b:D1 · el permiso que sigue a `token`. Sale del anterior con la llave del SERVIDOR, así una renovación repetida recibe el MISMO
 * sin guardarlo en claro ni cifrado: con la base sola, o con el permiso viejo solo, no se puede calcular. 🔴 Si la llave se cambia porque se
 * filtró, apaga también los `mcp_refresh_tokens` vivos: con ella y un permiso viejo se calculan los que siguieron.
 */
export function siguientePermiso(token: string): string {
  return createHmac('sha256', process.env.ACCESS_TOKEN_SECRET!).update(`mcp-siguiente-permiso:${token}`).digest('hex')
}

/** Lo que autorizó este permiso, SIN gastarlo: para revisarlo antes de renovar. null si no existe o venció. */
export async function leerPermiso(token: string, llego: Date): Promise<RefreshData | null> {
  const row = await prisma.mcpRefreshToken.findUnique({ where: { tokenHash: sha256(token) } })
  return row && row.expiresAt > llego ? datosDelPermiso(row) : null
}

/**
 * hz:81730e9b:D1 · gasta `token` y guarda el siguiente, las dos cosas o ninguna. Quien renueva a la vez espera en el UPDATE de
 * `consumeRefreshToken` y encuentra el siguiente ya guardado. Si `token` ya se había gastado, es la misma renovación repetida sólo si se gastó
 * menos de {@link REPETICION_MS} antes de que ésta llegara y el siguiente existe, sigue vigente y nadie lo ha usado ni apagado: recibe ése.
 * Uno que se apagó sin renovar no tiene siguiente. Los plazos se miden con `llego`, no con lo que haya tardado la base. `scopes` son los del permiso entregado; null = no renueva.
 */
export async function renovarPermiso(
  token: string,
  siguiente: RefreshData,
  llego: Date,
): Promise<{ token: string; tokenHash: string; scopes: string[]; repetida: boolean } | null> {
  const nuevo = siguientePermiso(token)
  return prisma.$transaction(async tx => {
    if (await consumeRefreshToken(token, tx, llego)) {
      return { ...(await createRefreshToken(siguiente, nuevo, tx)), scopes: siguiente.scopes, repetida: false }
    }
    const gastado = await tx.mcpRefreshToken.findUnique({ where: { tokenHash: sha256(token) }, select: { revokedAt: true } })
    if (!gastado?.revokedAt || gastado.revokedAt.getTime() <= llego.getTime() - REPETICION_MS) return null
    const row = await tx.mcpRefreshToken.findUnique({ where: { tokenHash: sha256(nuevo) } })
    if (!row || row.revokedAt || row.expiresAt <= llego) return null
    return { token: nuevo, tokenHash: row.tokenHash, scopes: row.scopes, repetida: true }
  })
}

/** Apaga `token` y, si ya se había renovado, el que le siguió: si no, repetir la renovación dentro del minuto reviviría lo que se desconectó. */
export async function revokeRefreshToken(token: string): Promise<void> {
  const tokenHash = { in: [sha256(token), sha256(siguientePermiso(token))] }
  await prisma.mcpRefreshToken.updateMany({ where: { tokenHash, revokedAt: null }, data: { revokedAt: new Date() } })
}
