---
title: Pedir un traslado a otra sucursal en el POS Windows
description: Pide insumos a otra de tus sucursales desde el POS Windows.
product: windows
category: inventario
task: pedir-traslado
requiredPermissions:
  - inventory-transfers:read
  - inventory-transfers:request
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-android
sourceRef: 6d72f85f8ab454b9280fae7cfbb5f4b910c2f4cd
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

La sucursal en la que está la computadora es la que **recibe**: desde el POS se pide; para mandar mercancía desde la tuya usa el panel. *Inventario* sale para gerente, administrador y dueño; *Traslados* depende del plan: sin él sale con candado. El insumo tiene que existir en las dos sucursales y con la misma unidad.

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
