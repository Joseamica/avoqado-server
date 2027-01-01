---
title: Agregar un cliente a la venta de Cobrar en la terminal
description: En el carrito de Cobrar, liga a la venta un cliente que ya existe, cámbialo o quítalo antes de cobrar.
product: tpv
category: clientes
task: agregar-cliente-a-la-venta
requiredPermissions:
  - customers:read
versionMin: 2.14.0
sourceRepo: avoqado-tpv
sourceRef: cb62f4208915c9dc88c00924cc3c95457542f871
keywords:
  - agregar cliente a la venta
  - cliente en la terminal
  - ligar cliente
  - cambiar cliente
  - quitar cliente de la venta
  - no encuentra a mi cliente en la terminal
  - dice sin resultados y el cliente sí existe
  - no se pudo buscar cliente
---

## Antes de empezar

Es en *Cobrar*, con la venta armada. Buscar clientes pide el permiso de ver clientes (de fábrica, del mesero para arriba). Desde la terminal sólo se eligen clientes que ya existen: para dar de alta uno nuevo, hazlo en el panel o en el punto de venta.

## Pasos

1. En *Cobrar*, toca *Cobrar* abajo (dice el total) para abrir el carrito.
2. Arriba del carrito, toca *Agregar cliente*.
3. Elige uno de *Recientes* o escribe en «Buscar por nombre, teléfono o correo» y tócalo: su nombre queda arriba del carrito.
4. Para cambiarlo, toca su nombre y elige otro; para quitarlo, toca su nombre y luego *Quitar*.

## Problemas frecuentes

- Si dice «No se pudo buscar. Revisa la conexión y vuelve a intentar.», la terminal no pudo preguntar: que no salga no quiere decir que no exista. Toca *Reintentar*; no lo des de alta otra vez.
- Si dice «No tienes permiso para ver clientes. Pídeselo a tu gerente.», a tu puesto le falta ese permiso.
- Si sale «Sin resultados para …», revisa cómo lo escribiste. En la versión 2.25.1 y anteriores también sale eso cuando falla la conexión o falta el permiso: antes de darlo de alta en el panel, revisa las dos cosas, porque se duplicaría.
- Si dice «Sin clientes recientes. Empieza a escribir para buscar.», escribe el nombre, teléfono o correo.

## Sin internet

- Si arriba del carrito dice «Necesita internet», no se puede elegir cliente hasta que vuelva la conexión.
