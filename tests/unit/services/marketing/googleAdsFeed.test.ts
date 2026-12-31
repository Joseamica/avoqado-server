import express from 'express'
import request from 'supertest'
import { csvDeCobros, ENCABEZADO } from '@/services/marketing/googleAdsFeed.service'
import * as feed from '@/services/marketing/googleAdsFeed.service'
import { descargarCobrosParaGoogleAds } from '@/controllers/public/googleAdsFeed.public.controller'

const cobro = (utm: Record<string, unknown>, currency: string | null = 'MXN') => ({
  organizationId: 'corg1',
  eventTime: new Date('2026-12-30T16:05:09.123Z'),
  cents: 115884n,
  currency,
  utm: utm as never,
})

describe('csvDeCobros', () => {
  it('una fila por cobro, en pesos, con la hora en UTC y el id de la organización como Order ID', () => {
    expect(csvDeCobros([cobro({ gclid: 'Cj0KCQ-a_b' })])).toBe(
      `${ENCABEZADO}\nCj0KCQ-a_b,,,Primer cobro,2026-12-30T16:05:09Z,1158.84,MXN,corg1\n`,
    )
  })

  it('gbraid y wbraid van en su columna; sin moneda, MXN', () => {
    expect(csvDeCobros([cobro({ gbraid: 'G1', wbraid: 'W1' }, null)])).toContain('\n,G1,W1,Primer cobro,')
    expect(csvDeCobros([cobro({ gbraid: 'G1' }, null)])).toContain(',MXN,corg1')
  })

  it('una marca que no parece de Google no sale: ni fórmulas ni comas ni saltos de línea', () => {
    for (const mala of ['=cmd', '+1', '-1', '@x', 'a,b', 'a\nb', 'a"b', 'a b', 5]) {
      expect(csvDeCobros([cobro({ gclid: mala })])).toBe(`${ENCABEZADO}\n`)
    }
  })

  it('sin cobros, sólo el encabezado', () => expect(csvDeCobros([])).toBe(`${ENCABEZADO}\n`))
})

describe('GET /conversiones/google-ads.csv', () => {
  const app = express().get('/f.csv', descargarCobrosParaGoogleAds)
  const antes = { ...process.env }
  let leer: jest.SpyInstance
  beforeEach(() => {
    process.env.GOOGLE_ADS_FEED_USER = 'google'
    process.env.GOOGLE_ADS_FEED_PASSWORD = 'secreto:con dos puntos'
    leer = jest.spyOn(feed, 'archivoDeGoogleAds').mockResolvedValue(`${ENCABEZADO}\n`)
  })
  afterEach(() => {
    process.env = { ...antes }
    leer.mockRestore()
  })

  it('con usuario y contraseña entrega el CSV sin que nadie lo guarde en caché', async () => {
    const r = await request(app).get('/f.csv').auth('google', 'secreto:con dos puntos')
    expect(r.status).toBe(200)
    expect(r.headers['content-type']).toContain('text/csv')
    expect(r.headers['cache-control']).toBe('no-store')
    expect(r.text).toBe(`${ENCABEZADO}\n`)
  })

  it('sin credencial o con una mala, 401 y no se lee nada', async () => {
    expect((await request(app).get('/f.csv')).status).toBe(401)
    expect((await request(app).get('/f.csv').auth('google', 'otra')).status).toBe(401)
    expect((await request(app).get('/f.csv').auth('otro', 'secreto:con dos puntos')).status).toBe(401)
    expect((await request(app).get('/f.csv').set('Authorization', 'Bearer x')).status).toBe(401)
    expect(leer).not.toHaveBeenCalled()
  })

  it('apagado (falta una variable): 404 aunque manden credenciales', async () => {
    delete process.env.GOOGLE_ADS_FEED_PASSWORD
    expect((await request(app).get('/f.csv').auth('google', '')).status).toBe(404)
    expect(leer).not.toHaveBeenCalled()
  })
})
