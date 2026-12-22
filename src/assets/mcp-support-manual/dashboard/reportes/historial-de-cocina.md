---
title: Ver a qué hora entró y salió cada comanda de cocina en el panel
description: Historial de cocina dice a qué hora entró cada comanda, a qué hora se marcó lista y cuánto tardó, y qué significan «Sin marcar», «De golpe» y «—».
product: dashboard
category: reportes
task: historial-de-cocina
requiredPermissions:
  - reports:read
featureCode: KITCHEN_DISPLAY
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: 6067e6bdc41eb2e0b0c6f18f8b4ecd8d8db45e41
keywords:
  - a qué hora salió la comanda
  - a qué hora entró la comanda
  - comanda de la mesa
  - cuánto tarda la cocina
  - la cocina se tarda
  - historial de comandas
  - cambiaron la cuenta de mesa
  - pedido cancelado en cocina
  - tiempo típico
  - sale sin marcar
  - marcadas de golpe
  - sale una raya en tardó
  - no aparecen comandas anteriores
  - comandas impresas en papel
---

## Antes de empezar

Necesitas permiso para ver reportes. Viene con la pantalla de cocina, en el plan Pro.

## Pasos

1. En *Reportes* › *Historial de cocina*, elige las fechas (hasta 3 meses). Son días de 4:00 a. m. a 4:00 a. m.
2. Escribe en *Buscar por mesa, nombre o folio*, por ejemplo *mesa 7*. Si cambiaron la cuenta de mesa, sale por las dos y dice dónde se abrió.
3. Con más de una estación, bajo cada cuenta sale la suya; para ver una sola, elígela arriba.
4. *Entró* es cuando llegó a la cocina, *Lista* cuando la marcaron en la pantalla y *Tardó*, lo que pasó entre las dos.
5. Toca la cuenta para ver cada producto con su hora. *Empezó* sale en el que arrancó después de que entró la comanda.

## Problemas frecuentes

- *Sin marcar*: cuando terminó el día no estaba marcada como lista en la cocina. Pasa también con un pedido que sólo se marcó *Listo* en *Pedidos en línea*. La de hoy dice *En cocina*.
- Una estación que sólo imprime sale aquí si la pantalla de cocina enseña sus comandas; si nadie las marca ahí, quedan *Sin marcar*.
- *Cancelada*: se cancelaron todos sus productos o la cuenta entera. Ábrela: lo ya marcado conserva su hora.
- *De golpe*: 5 o más de la misma estación marcadas casi a la vez; su hora no dice cuánto tardó la cocina.
- «—» es que no se sabe, no un cero. Si *Lista* trae hora y *Tardó* no, casi siempre un producto esperó su tiempo: ábrela, cada uno trae el suyo.
- *Tiempo típico*: la mitad tardó menos y la otra, más. No cuenta las de golpe ni las que esperaron un tiempo; con menos de 5 medidas sale «—».
- No sale lo que entró con todas las pantallas apagadas ni lo que salió en papel de respaldo.
