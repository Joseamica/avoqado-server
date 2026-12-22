---
title: Ver a qué hora entró y salió cada comanda de cocina en el panel
description: Historial de cocina dice a qué hora entró cada comanda, a qué hora se marcó lista y cuánto tardó, y qué significan «Sin marcar», «De golpe» y «—».
product: dashboard
category: reportes
task: historial-de-cocina
requiredPermissions:
  - reports:read
sourceRepo: avoqado-web-dashboard
sourceRef: 14bb4ce1a23b10ce6a55ceca47e66a723729fbc2
keywords:
  - a qué hora salió la comanda
  - a qué hora entró la comanda
  - comanda de la mesa
  - cuánto tarda la cocina
  - la cocina se tarda
  - historial de comandas
  - sale sin marcar
  - marcadas de golpe
  - tiempo típico
  - sale una raya en tardó
  - no aparecen comandas anteriores
  - comandas impresas en papel
---

## Antes de empezar

Necesitas permiso para ver reportes. Viene con la pantalla de cocina, en el plan Pro.

## Pasos

1. En *Reportes* › *Historial de cocina*, elige las fechas (hasta 3 meses). Son días de 4:00 a. m. a 4:00 a. m. del día siguiente.
2. Para hallar una comanda, escribe en *Buscar por mesa, nombre o folio*, por ejemplo *mesa 7*.
3. *Entró* es cuando llegó a la cocina, *Lista* cuando la marcaron en la pantalla y *Tardó*, lo que pasó entre las dos.
4. Toca la cuenta para ver cada producto con su hora. *Empezó* sale en el que no arrancó al entrar la comanda.
5. Arriba ves *Comandas*, *Tiempo típico*, *Marcadas de golpe* y *Sin marcar*.

## Problemas frecuentes

- *Sin marcar*: terminó el día y nadie la marcó lista. La de hoy que sigue pendiente dice *En cocina*.
- *De golpe*: cinco o más de la misma estación marcadas casi al mismo tiempo; su hora no dice cuánto tardó la cocina.
- «—» es un dato que no se sabe, no un cero.
- Con hora en *Entró* y *Lista* pero «—» en *Tardó*: un producto esperó su tiempo. Ábrela: cada uno trae el suyo.
- *Tiempo típico* no es un promedio: la mitad tardó menos y la otra mitad, más. No cuenta las de golpe ni las que esperaron un tiempo; con menos de 5 medidas sale «—».
- Hay historial desde que prendiste tu primera pantalla de cocina. Lo que sólo sale en papel no se mide: nadie lo marca. Si nunca la has usado, dice *Todavía no usas la pantalla de cocina*.
