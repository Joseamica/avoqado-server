---
title: Agregar y probar una impresora en el POS Windows
description: Agrega una impresora de tickets o de comandas al POS Windows, elige para qué sirve e imprime una página de prueba.
product: windows
category: impresoras
task: agregar-y-probar-impresora
requiredPermissions: []
versionMin: 2.25.4
sourceRepo: avoqado-android
sourceRef: f0c4782deae2d2d6db3ee0bbcbb9f41d39294ce2
keywords:
  - agregar impresora
  - conectar impresora
  - impresora de cocina
  - impresora de tickets
  - página de prueba
  - impresora no responde
  - cajón de dinero
  - letras chinas
  - acentos raros
  - QR sale como texto
  - hardware y aparatos
---

## Antes de empezar

La impresora tiene que estar encendida y en la misma red del local, o conectada a esta computadora: instalada en Windows o en un puerto COM.

## Pasos

1. En *Más*, toca *Ajustes* y luego *Impresoras y cajón*. Si tu POS ya tiene la pantalla de Ajustes nueva (con buscador), *Impresoras y cajón* está dentro de *Hardware y aparatos*, y también directo en *Más*.
2. En «Disponibles para agregar» (la app las busca sola), toca *Agregar* junto a tu impresora.
3. Si es de red y no aparece, en «¿No aparece tu impresora?» escribe su *Dirección IP* y toca *Agregar impresora*.
4. En *Configurar impresora*, en *Funciones* deja prendido sólo para qué es: *Recibos* para tickets o *Cocina* para comandas.
5. Si es para comandas, prende también *Imprimir comandas automáticamente*.
6. Toca *Imprimir página de prueba*.

## Problemas frecuentes

- Una impresora conectada a esta computadora sólo sale en «Disponibles para agregar» si Windows la tiene instalada (sale como «… (impresora de Windows)») o si está en un puerto COM (sale como «Puerto …» o «Bluetooth (…)»).
- Junto a cada impresora sale su estado, por ejemplo *Responde*, *No responde* o *Sin comprobar* (todavía no se sabe). Para saber si imprime, ábrela y toca *Imprimir página de prueba*.
- Si aparece «No se pudo conectar con …» al agregarla por IP, revisa que esté encendida, en esta misma red y el puerto (el normal es 9100).
- Si en «Recibos y cajón de esta caja» aparece «No configurada», esta computadora no tiene guardada una impresora de tickets: agrégala en «Disponibles para agregar».
- En «Recibos y cajón de esta caja», *Imprimir prueba* y *Abrir cajón* prueban la impresora de tickets y el cajón.
- Las impresoras de «Comandas del local» vienen del panel web: se cambian ahí, no en el POS.
- Si los acentos salen como letras chinas o el QR del ticket sale como texto (pasa con algunas impresoras genéricas), abre la impresora y, en *Tabla de acentos*, prende *Impresora genérica: corregir acentos y QR*. Luego toca *Imprimir página de prueba*. Este ajuste llega con la versión 2.25.68 o una más nueva; si no lo ves, actualiza la app.
- Para quitar una impresora, ábrela, toca *Eliminar impresora* y luego *Eliminar*.
