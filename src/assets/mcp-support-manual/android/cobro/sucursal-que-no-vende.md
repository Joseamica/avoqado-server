---
title: «Aquí no se vende»: almacén o sucursal con las ventas apagadas en el POS Android
description: Por qué Cobrar y Mesas dicen «aquí no se vende» en un almacén o en una sucursal con las ventas apagadas, y qué sí se puede hacer.
product: android
category: cobro
task: sucursal-que-no-vende
requiredPermissions: []
money: false
sourceRepo: avoqado-android
sourceRef: b48fbbaace1a8cc218274f6d2130c4653aca670b
deviceTested: 2026-12-08
keywords:
  - aquí no se vende
  - almacén
  - CEDIS
  - bodega
  - ventas apagadas
  - no puedo cobrar
  - no sale cobrar
  - no me deja apagar las ventas
  - ya ha vendido
  - ventas apagadas no tienes permiso
  - operaciones por revisar ventas apagadas
  - ya prendí las ventas y sigue igual
---

## Antes de empezar

Esto pasa cuando el dueño marcó la sucursal como almacén, o le apagó las ventas en el panel. Ahí el POS sirve para el inventario, no para vender.

## Pasos

1. En *Cobrar* (y en *Mesas*, si la usas) sale en gris «Esta sucursal es un almacén: aquí no se vende.» o «Esta sucursal tiene las ventas apagadas: aquí no se vende.».
2. Si tu puesto tiene «Inventario», para contar, registrar merma o recibir mercancía entra a *Inventario*: ahí todo funciona como siempre.
3. Si esa sucursal sí debe vender, pídele al dueño que lo revise en el panel; cuando lo cambie, entra otra vez a la sucursal en el POS.

## Problemas frecuentes

- Si trabajas en varias sucursales, revisa en *Más* cuál está elegida: una tienda normal cobra como siempre.
- Ninguna venta se guarda en el aparato en esa sucursal, ni en efectivo: no hay nada pendiente por subir.
- Si al cobrar sale la ventana «Ventas apagadas», el dueño acaba de apagar las ventas de esa sucursal y esa venta no se registró. No es falta de permiso: no hay que revisar puestos ni pedir el PIN de un gerente.
- Si el dueño ya prendió (o apagó) las ventas y el POS sigue como antes, entra a *Más*, toca «Cambiar usuario» y teclea tu PIN. Si no, en unos 10 minutos el POS se pone al día solo: sal de *Cobrar* a otra pestaña (por ejemplo *Ventas*) y regresa para verlo.
- Si una venta en efectivo hecha sin internet quedó en «Operaciones por revisar» con «La sucursal tenía las ventas apagadas y este cobro no se registró», no la vuelvas a cobrar: el dueño prende las ventas en el panel y después un gerente toca «Reintentar» ahí mismo; la venta se sube sola.
- Si el dueño quiere apagar las ventas o volverla almacén y el panel no lo deja («Esta sucursal ya ha vendido»), es porque sólo se puede en una sucursal que nunca ha tenido ventas, cobros, caja ni terminal de cobro (la tablet del POS y las impresoras no cuentan). Para convertir en almacén una sucursal que ya vendió, escribe a soporte de Avoqado.

## Sin internet

El aviso sale igual sin conexión, porque el POS recuerda cómo está marcada cada sucursal. La merma sin conexión se guarda en el aparato y se sube sola.
