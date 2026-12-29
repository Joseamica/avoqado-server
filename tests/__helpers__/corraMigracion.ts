import { existsSync, readFileSync } from 'fs'
import { join } from 'path'
import prisma from '@/utils/prismaClient'

/** Vuelve a correr una migración de DATOS sobre lo que armó la prueba (la base ya nació con ella aplicada, y vacía). */
export async function corraMigracion(nombre: string): Promise<void> {
  const ruta = join(__dirname, '../../prisma/migrations', nombre, 'migration.sql')
  if (!existsSync(ruta)) return
  for (const sql of readFileSync(ruta, 'utf8').split(/;\s*$/m)) if (sql.trim()) await prisma.$executeRawUnsafe(sql)
}
