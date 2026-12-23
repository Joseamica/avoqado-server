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
sourceRef: ccca8a4bed4d1eea1c545d8ad31be0963beb78ab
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
  - surtir en cajas
  - mandar por caja, cono o kilo a otra sucursal
  - surtir a cocina y a barra por separado
  - área del traslado
---

## Antes de empezar

Arriba, elige tu sucursal. Las dos sucursales tienen que ser de la misma organización y tener incluida la función de inventario, y el insumo tiene que existir en las dos con la misma unidad.

## Pasos

1. En *Inventario* › *Traslados entre sucursales*, toca *Nuevo traslado*.
2. En *Modo* elige *Solicitud del destino* (tú pides) o *Envío del origen* (tú mandas).
3. Elige la otra sucursal en *Sucursal de origen* o *Sucursal de destino*, según el modo.
4. En *Insumos* elige *Insumo de origen* e *Insumo de destino*. Si el insumo tiene presentaciones, en *Presentación* elige en qué se surte (caja, cono) o *Por* kilo, litro o pieza.
5. Escribe la *Cantidad* y, si quieres, el *Área* de la tienda (Cocina, Barra). Con *Agregar insumo* sumas más.
6. Toca *Crear traslado*. Sale «Traslado creado.».

## Qué sigue

- *Solicitud del destino* queda en *Solicitado*: la otra sucursal la aprueba y la despacha.
- *Envío del origen* queda en *Aprobado*: falta que tú lo despaches.
- Crear un traslado no mueve inventario.

## Surtir en caja, cono o kilo

- *Presentación* sale sólo si el insumo de la sucursal que manda tiene presentaciones. Se dan de alta en *Inventario* › *Ingredientes*, en la ficha del insumo, en *Presentaciones de compra y salida*.
- Debajo de la cantidad sale a cuánto equivale (2 cajas de 21.96 kg son 43.92 kg). El inventario siempre se lleva en la unidad del insumo.
- El mismo insumo puede ir varias veces si cambia la presentación o el área: 3 cajas a Pastelería y 2 conos a Cocina.
- El *Área* es sólo una etiqueta: sale en la remisión y en *Surtido por área*. No separa las existencias de la tienda.

## Problemas frecuentes

- Si no sale la otra sucursal, revisa que sea de la misma organización, que esté activa y que tengas acceso a ella.
- Si sale «Los insumos deben usar la misma unidad base.», elige dos insumos con la misma unidad.
- Si sale un aviso de que el insumo «está repetido con la misma presentación y la misma área», junta las cantidades en un solo renglón.
- Si sale que la presentación «cambió mientras capturabas», alguien cambió cuánto trae o su precio. No se creó nada: elige otra vez la *Presentación*, revisa la equivalencia y el precio nuevos y toca *Crear traslado*.
- Si sale «No se pudo crear el traslado.» o se cortó el internet, revisa la lista antes de crearlo otra vez: repetirlo hace un segundo traslado.
