---
title: Pedir un traslado a otra sucursal en el POS Windows
description: Pide insumos a otra de tus sucursales desde el POS Windows.
product: windows
category: inventario
task: pedir-traslado
requiredPermissions:
  - inventory-transfers:read
  - inventory-transfers:request
  - inventory:pos-section
  - inventory:read
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 88ce27e99d5f0cf424487753b5ac3b4572f8590a
versionMin: 2.22.2
keywords:
  - pedir traslado
  - solicitar traslado
  - traspaso entre sucursales
  - pedir insumos a otra sucursal
  - pedir mercancía a otra sucursal
  - nueva solicitud
  - no me sale la otra sucursal
  - no aparecen los insumos de la otra sucursal
---

## Antes de empezar

La sucursal en la que está la computadora es la que **recibe**: desde el POS se pide; para mandar mercancía desde la tuya usa el panel. *Inventario* sale a quien su puesto le da «Entrar a «Inventario» en el punto de venta» y «Ver inventario» (de fábrica: gerente, administrador y dueño; antes de la 2.25.81, sólo por puesto); *Traslados* depende del plan: sin él sale con candado. El insumo tiene que existir en las dos sucursales y con la misma unidad.

## Pasos

1. En *Inventario*, abre *Traslados* y toca *Nueva solicitud*.
2. En *Sucursal de origen*, elige a quién le pides.
3. En cada renglón elige el insumo en *Del origen* y en *Entra como* (el tuyo), y escribe la *Cantidad* (usa punto para decimales). Con *Agregar* sumas renglones.
4. Toca *Enviar solicitud*.
5. Si sale «Solicitud enviada», queda en *Solicitado*. Todavía no se mueve inventario: la otra sucursal tiene que aprobarla y despacharla.

## Problemas frecuentes

- Si dice «No tienes otra sucursal accesible», tu usuario no tiene acceso a otra sucursal: pide que te lo den.
- Si los insumos de la otra sucursal no aparecen, revisa que estén dados de alta ahí y que tengas acceso a su inventario.
- Si sale «Los insumos vinculados deben usar exactamente la misma unidad base», elige dos insumos con la misma unidad.
- Si sale «No se puede repetir el mismo insumo dentro del traslado», junta las cantidades en un solo renglón.
- Si sale «No se pudo completar», no la mandes otra vez todavía: regresa a la lista y revisa si ya aparece. Mandarla de nuevo crea una segunda solicitud.

## Sin internet

- Los traslados necesitan internet y no quedan en cola. Cuando vuelva la conexión, revisa la lista antes de pedir otra vez.
