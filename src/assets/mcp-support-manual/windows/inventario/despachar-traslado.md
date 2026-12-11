---
title: Aprobar, despachar o cancelar un traslado en el POS Windows
description: Atiende desde el POS Windows lo que otra sucursal te pidió: aprobarlo, enviarlo o cancelarlo.
product: windows
category: inventario
task: despachar-traslado
requiredPermissions:
  - inventory-transfers:read
  - inventory-transfers:approve
  - inventory-transfers:dispatch
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: f334fb81c6f898fa3a1fa0b3dd34b39d3ce55e11
versionMin: 2.22.2
keywords:
  - aprobar traslado
  - despachar traslado
  - cancelar traslado
  - enviar mercancía a otra sucursal
  - me pidieron insumos
  - no me sale el botón Despachar
  - no me sale el botón Aprobar
  - existencia insuficiente para despachar
  - despaché de más
  - despaché sin querer
  - confirmar despacho
---

## Antes de empezar

Aprobar y despachar se hacen en la computadora de la sucursal **a la que le piden**. *Inventario* sale para gerente, administrador y dueño; *Traslados* depende del plan: sin él sale con candado.

## Pasos

1. En *Inventario*, abre *Traslados* y toca el traslado. Con *Requiere mi acción* ves los que te toca atender.
2. Si está en *Solicitado*, toca *Aprobar*. Sale «Traslado aprobado»; todavía no se mueve inventario.
3. Ten la mercancía lista y completa: el POS despacha **todo** lo solicitado.
4. Toca *Despachar*. Sale «¿Despachar traslado?» con cada insumo y su cantidad: revísala y toca *Despachar*. Si algo no cuadra, cierra la ventana: no se mueve nada.
5. Si sale «Traslado despachado», queda *En tránsito* y los insumos ya salieron de tu inventario. La otra sucursal los recibe.

## Si no vas a mandar todo

- No confirmes *Despachar*: hazlo desde el panel, donde puedes bajar la cantidad y escribir el motivo.
- Si ya despachaste de más, no se puede deshacer. Cuando llegue, la otra sucursal lo recibe y te lo regresa con un traslado nuevo.

## Cancelar

- *Cancelar* sale sólo antes del envío (*Solicitado* o *Aprobado*), en cualquiera de las dos sucursales: toca *Cancelar*, escribe el motivo (mínimo 3 caracteres) y confirma con *Cancelar traslado*. No se mueve inventario.
- Un traslado *En tránsito* ya no se cancela.

## Problemas frecuentes

- En versiones anteriores del POS no sale «¿Despachar traslado?»: el primer toque en *Despachar* ya envía todo.
- Si no salen los botones, revisa que estés en la sucursal correcta y que tu puesto tenga el permiso de aprobar traspasos; para *Despachar* también el de despachar.
- Si sale «Existencia insuficiente para despachar «<insumo>»: hay X y el traslado envía Y» o «Stock insuficiente para el traslado», no hay suficiente de ese insumo (en versiones anteriores el primer mensaje traía un código en vez del nombre). Cuenta ese insumo, o despacha menos desde el panel.
- Si sale «No se pudo completar», regresa a la lista, abre el traslado y mira el estado: si ya dice *En tránsito*, ya salió.

## Sin internet

- Los traslados necesitan internet y no quedan en cola.
