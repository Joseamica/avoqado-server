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
  - inventory:pos-section
  - inventory:read
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 88ce27e99d5f0cf424487753b5ac3b4572f8590a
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

Aprobar y despachar se hacen en la computadora de la sucursal **a la que le piden**. *Inventario* sale a quien su puesto le da «Entrar a «Inventario» en el punto de venta» y «Ver inventario» (de fábrica: gerente, administrador y dueño; antes de la 2.25.81, sólo por puesto); *Traslados* depende del plan: sin él sale con candado.

## Pasos

1. En *Inventario*, abre *Traslados* y toca el traslado. Con *Requiere mi acción* ves los que te toca atender.
2. Si está en *Solicitado*, toca *Aprobar*. Sale «Traslado aprobado»; todavía no se mueve inventario.
3. Ten la mercancía lista y completa: el POS despacha **todo** lo solicitado.
4. Toca *Despachar*. Si sale «¿Despachar traslado?», revisa cada insumo y su cantidad y confirma, o ciérrala sin enviar. Si no sale (versiones anteriores), ese toque ya pide el envío de todo: mira el paso 5.
5. Si sale «Traslado despachado», queda *En tránsito* y los insumos ya salieron de tu inventario. La otra sucursal los recibe.

## Si no vas a mandar todo

- No toques *Despachar*: hazlo desde el panel, donde puedes bajar la cantidad y escribir el motivo.
- Si ya despachaste de más, no se puede deshacer. Cuando llegue, la otra sucursal lo recibe y te lo regresa con un traslado nuevo.

## Cancelar

- *Cancelar* sale sólo antes del envío (*Solicitado* o *Aprobado*), en cualquiera de las dos sucursales: toca *Cancelar*, escribe el motivo (mínimo 3 caracteres) y confirma con *Cancelar traslado*. No se mueve inventario.
- Un traslado *En tránsito* ya no se cancela.

## Problemas frecuentes

- Si no sale un botón, revisa que estés en la sucursal correcta y que tu puesto tenga su permiso: *Aprobar* y *Rechazar*, el de aprobar traspasos; *Despachar*, el de despachar; *Cancelar*, el de aprobar en la sucursal que surte y el de pedir traspasos en la que pidió.
- Si sale «Existencia insuficiente para despachar «<insumo>»», no hay suficiente de ese insumo (antes el mensaje traía un código, o decía «Stock insuficiente para el traslado»). Cuenta ese insumo, o despacha menos desde el panel.
- Si sale «No se pudo completar» sin internet, cuando vuelva la conexión toca *Despachar* otra vez y confirma: si ya había salido, no sale dos veces. Hasta la versión 2.25.79, regresa a la lista, abre el traslado y mira el estado antes: si ya dice *En tránsito*, ya salió.
- Si sale «Este traslado cambió mientras capturabas…», alguien más ya lo movió (lo despachó, lo canceló o lo cambió) y no salió nada de tu inventario: regresa a la lista y mira cómo quedó.

## Sin internet

- Los traslados necesitan internet y no quedan en cola. Sin conexión sale «Sin conexión. Cuando vuelva la red, toca otra vez «Despachar»: no sale dos veces.».
