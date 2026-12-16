---
title: Ver lo surtido por área en el panel
description: Revisa cuánto mandaste a cada tienda y a cada área, en cantidad y en dinero, desde Traslados entre sucursales.
product: dashboard
category: inventario
task: ver-surtido-por-area
requiredPermissions:
  - inventory:read
  - inventory-transfers:read
featureCode: INVENTORY_TRACKING
gateKind: FEATURE
sourceRepo: avoqado-web-dashboard
sourceRef: ccca8a4bed4d1eea1c545d8ad31be0963beb78ab
keywords:
  - surtido por área
  - cuánto mandé a cocina
  - cuánto se surtió a cada tienda
  - reporte de traslados por área
  - total de lo que mandé a otra sucursal
  - el surtido por área sale en cero
  - una parte salió sin precio
---

## Antes de empezar

Arriba, elige la sucursal **que manda** la mercancía (el almacén). El área es la que alguien escribió al crear el traslado.

## Pasos

1. En *Inventario* › *Traslados entre sucursales*, abre la pestaña *Surtido por área*.
2. Elige las fechas. Cuenta el día en que salió la mercancía, no el día en que se pidió ni en que se recibió.
3. Lee cada grupo: la tienda y el área, sus insumos con su cantidad, y su importe. Al final sale el total.

## Qué cuenta

- Lo que de verdad salió, aunque la tienda todavía no lo reciba. Lo que se pidió y no se mandó no cuenta.
- El importe es el precio de surtido que tenía la presentación al crear el traslado. No es el costo ni una venta.
- Lo que se mandó sin escribir un área sale en *Sin área*.

## Problemas frecuentes

- Si sale «En esos días no salió ningún traslado de esta sucursal.», revisa que arriba esté la sucursal que manda, no la que recibe, y cambia las fechas.
- Si dice *Sin precio*, se mandó en una presentación sin *Precio de surtido*, o en la unidad del insumo. Se pone en la ficha del insumo, en *Presentaciones de compra y salida*, y vale para los traslados nuevos.
- Si dice «Una parte salió sin precio», el importe suma sólo lo que sí tenía precio.
- Si la misma área sale dos veces, es que se escribió distinto. Al crear el traslado, elige el área de la lista que se sugiere.
