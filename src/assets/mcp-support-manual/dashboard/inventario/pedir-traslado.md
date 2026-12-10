---
title: Crear un traslado entre sucursales en el panel
description: Pide insumos a otra sucursal, o envíale desde la tuya, desde el panel.
product: dashboard
category: inventario
task: pedir-traslado
requiredPermissions:
  - inventory:read
  - inventory-transfers:read
  - inventory-transfers:request
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: 82c13670f9a2ed00e0a51df13d947ab81ea72ce5
keywords:
  - pedir traslado
  - crear traslado
  - nuevo traslado
  - traspaso entre sucursales
  - enviar insumos a otra sucursal
  - pedir mercancía a otra sucursal
  - envío del origen
  - no me sale la otra sucursal
  - no me deja crear el traslado
---

## Antes de empezar

Arriba, elige tu sucursal. Las dos sucursales tienen que ser de la misma organización y tener incluida la función de inventario, y el insumo tiene que existir en las dos con la misma unidad.

## Pasos

1. En *Inventario* › *Traslados entre sucursales*, toca *Nuevo traslado*.
2. En *Modo* elige *Solicitud del destino* (tú pides) o *Envío del origen* (tú mandas).
3. Elige la otra sucursal en *Sucursal de origen* o *Sucursal de destino*, según el modo.
4. En *Insumos* elige *Insumo de origen*, *Insumo de destino* y *Cantidad*. Con *Agregar insumo* sumas más.
5. Toca *Crear traslado*. Sale «Traslado creado.».

## Qué sigue

- *Solicitud del destino* queda en *Solicitado*: la otra sucursal la aprueba y la despacha.
- *Envío del origen* queda en *Aprobado*: falta que tú lo despaches.
- Crear un traslado no mueve inventario.

## Problemas frecuentes

- Si no sale la otra sucursal, revisa que sea de la misma organización, que esté activa y que tengas acceso a ella.
- Si sale «Los insumos deben usar la misma unidad base.», elige dos insumos con la misma unidad.
- Si sale «No se puede repetir el mismo insumo dentro del traslado», junta las cantidades en un solo renglón.
- Si sale «No se pudo crear el traslado.» o se cortó el internet, revisa la lista antes de crearlo otra vez: repetirlo hace un segundo traslado.
