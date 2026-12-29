---
title: Agregar y probar una impresora en el POS Windows
description: Agrega una impresora de tickets o de comandas al POS Windows, elige para qué sirve e imprime una página de prueba.
product: windows
category: impresoras
task: agregar-y-probar-impresora
requiredPermissions: []
versionMin: 2.25.4
sourceRepo: avoqado-android
sourceRef: 9a562f05ed6a24165a9d71630b595ed0142f72d9
keywords:
  - agregar impresora
  - conectar impresora
  - impresora de cocina
  - comanda en dos impresoras
  - la comanda sale sólo en una impresora
  - impresora de tickets
  - página de prueba
  - impresora no responde
  - cajón de dinero
  - letras chinas
  - acentos raros
  - QR sale como texto
  - hardware y aparatos
  - impresora de recibos
  - recibos y cajón de esta caja
---

## Antes de empezar

La impresora tiene que estar encendida y en la misma red del local, o conectada a esta computadora: instalada en Windows o en un puerto COM.

## Pasos

1. En *Más*, toca *Ajustes* y luego *Impresoras y cajón*. Si tu POS ya tiene la pantalla de Ajustes nueva (con buscador), *Impresoras y cajón* está dentro de *Hardware y aparatos*, y también directo en *Más*.
2. En «Disponibles para agregar» (la app las busca sola), toca *Agregar* junto a tu impresora.
3. Si es de red y no aparece, en «¿No aparece tu impresora?» escribe su *Dirección IP* y toca *Agregar impresora*.
4. En *Configurar impresora*, en *Funciones* deja prendido sólo para qué es: *Tickets* (en versiones anteriores, *Recibos*) para los tickets del cliente o *Cocina* para comandas.
5. Si es para comandas, prende también *Imprimir comandas automáticamente*.
6. Toca *Imprimir página de prueba*.

## Problemas frecuentes

- Una impresora conectada a esta computadora sólo sale en «Disponibles para agregar» si Windows la tiene instalada (sale como «… (impresora de Windows)») o si está en un puerto COM (sale como «Puerto …» o «Bluetooth (…)»).
- Junto a cada impresora sale su estado, por ejemplo *Responde*, *No responde* o *Sin comprobar* (todavía no se sabe). Para saber si imprime, ábrela y toca *Imprimir página de prueba*.
- Si aparece «No se pudo conectar con …» al agregarla por IP, revisa que esté encendida, en esta misma red y el puerto (el normal es 9100).
- Si en «Tickets y cajón de esta caja» aparece «No configurada», esta computadora no tiene guardada una impresora de tickets: agrégala en «Disponibles para agregar».
- En «Tickets y cajón de esta caja», *Imprimir prueba* y *Abrir cajón* prueban la impresora de tickets y el cajón. Desde la versión 2.25.88, *Abrir cajón* pide su permiso o el PIN de alguien que lo tenga.
- Si el negocio no tiene estaciones de cocina en el panel y esta caja tiene dos o más impresoras con *Cocina*, la comanda completa sale en la primera y en las demás que tengan prendido *Imprimir comandas automáticamente*. Si sólo quieres que salga en una, apágalo en las otras. Si una no contesta, el aviso «No salió la comanda de: …» dice cuál. Los pedidos en línea, de Uber y de Rappi salen igual, en cada una. Esto llega con la versión 2.25.81: antes, la de una mesa o una venta con tiempos salía sólo en la primera.
- Si arriba aparece «El pedido #… no salió en … Revisa la impresora.», la comanda de ese pedido en línea salió en tus otras impresoras de cocina y faltó en la que dice el aviso. Revisa que esté prendida y con papel, y toca *Reimprimir*: sale el pedido completo en todas, con «REIMPRESIÓN: revisa si ya salió» arriba. *Entendido* sólo quita el aviso. Ese aviso vive en esta caja hasta que cierras la app.
- Las impresoras de «Comandas del local» vienen del panel web: se cambian ahí, no en el POS.
- Si los acentos salen como letras chinas o el QR del ticket sale como texto (pasa con algunas impresoras genéricas), abre la impresora y, en *Tabla de acentos*, prende *Impresora genérica: corregir acentos y QR*. Luego toca *Imprimir página de prueba*. Este ajuste llega con la versión 2.25.68 o una más nueva; si no lo ves, actualiza la app.
- Para quitar una impresora, ábrela, toca *Eliminar impresora* y luego *Eliminar*.
