---
title: Marcar una sucursal como almacén (CEDIS)
description: Cómo dejar una sucursal sólo para guardar y surtir, sin que pueda vender, y qué hacer si el panel no te deja.
product: dashboard
category: configuracion
featureCode: AVOQADO_SETTINGS
dashboardRoutes:
  - settings/local
  - inventory/inter-venue-transfers
roles:
  - OWNER
  - ADMIN
lastVerified: 2026-12-10
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - editar-venue-local
  - gestionar-inventario-avanzado
keywords:
  - almacén
  - CEDIS
  - bodega
  - centro de distribución
  - sucursal que no vende
  - rol operativo
  - ventas habilitadas
  - apagar las ventas de una sucursal
  - esta sucursal ya ha vendido
  - no me deja apagar las ventas
  - volver a vender en el almacén
  - prendí las ventas y sigue sin vender
  - el almacén no sale en el correo de ventas
  - no se pudo guardar el almacén
  - la dirección es requerida
---

## Antes de empezar

Un almacén (CEDIS) es una sucursal que guarda y surte mercancía, pero **no vende**. Ahí se cuenta el inventario, se registra la
merma y se recibe mercancía; ninguna caja ni terminal puede cobrar.

Márcalo **antes de estrenar la sucursal**. Las ventas sólo se pueden apagar en una sucursal que nunca ha vendido ni cobrado: tampoco
debe haber tenido turno o caja abiertos, terminal de cobro, ligas de pago, tarjetas de regalo, vales por área, reservaciones con
anticipo ni delivery conectado. La tablet del punto de venta y las impresoras no cuentan: puedes tenerlas ahí.

Lo hace el dueño o un administrador. Antes de guardar, revisa que estás en la sucursal correcta.

## Pasos

1. Cambia a la sucursal que va a ser almacén.
2. Abre **Configuración** y, en **Esta sucursal**, entra a **Información de la sucursal** (pestaña **Información Básica**).
3. En **Rol operativo** elige **CEDIS**. El interruptor **Ventas habilitadas** se apaga solo y queda bloqueado, y el **Tipo de
   sucursal** cambia a **Otro**.
4. Toca **Guardar**.

Si el negocio también vende en mostrador desde ese lugar, no elijas CEDIS: déjalo como **Tienda** o **Híbrido**.

## Qué cambia en un almacén

- En el punto de venta no se puede vender. Contar inventario, registrar merma y recibir mercancía sigue igual.
- El punto de venta se entera si en **Más** tocas **Cambiar usuario** y entras con tu PIN. Si no, se pone al día solo en unos
  10 minutos: sal de **Cobrar** a otra pestaña y regresa para verlo.
- No recibe el correo diario de ventas ni compite con tus tiendas en las comparaciones de ventas de la organización.
- Para surtir a tus tiendas, usa **Inventario > Traslados entre sucursales**.

## Volver a vender

1. En **Información de la sucursal**, cambia **Rol operativo** a **Tienda** o **Híbrido**.
2. Prende **Ventas habilitadas**: no se prende solo.
3. Elige otra vez tu **Tipo de sucursal** (quedó en **Otro**) y toca **Guardar**.

Ojo: en cuanto esa sucursal venda algo, ya no podrás regresarla a almacén desde el panel.

## Problemas frecuentes

- **«Esta sucursal ya ha vendido. Para convertirla en almacén, escribe a soporte de Avoqado.»** La sucursal ya tiene alguna
  actividad de las de arriba, aunque sea una venta cancelada o una caja que se abrió de prueba. No se guardó nada. Escribe a soporte.
- **«No se pudo guardar»**, con «La dirección es requerida» (o la ciudad, el estado o el código postal). A la sucursal le falta su
  domicilio, que es obligatorio aunque sólo sea un almacén. Llénalo en esa misma pestaña y toca **Guardar** otra vez.
- **La regresé a Tienda y sigue sin vender.** Falta prender **Ventas habilitadas** y guardar. Después, en el punto de venta toca
  **Cambiar usuario** o espera unos 10 minutos.
- **No me deja mover Ventas habilitadas.** Con **Rol operativo** en CEDIS está bloqueado a propósito. Si no es CEDIS y sigue
  bloqueado, tu usuario no tiene permiso para editar el local.
- **No veo «Información de la sucursal».** Esa sección es del dueño o un administrador.

## Cuándo pedir ayuda

Escribe a soporte de Avoqado si la sucursal ya vendió y quieres convertirla en almacén, o si un almacén sigue cobrando después de
guardar. Incluye el nombre de la sucursal, la hora y una captura de **Información de la sucursal**.
