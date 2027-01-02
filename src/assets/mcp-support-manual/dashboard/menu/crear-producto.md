---
title: Crear un producto en el panel
description: Da de alta un producto suelto (sin variantes) desde Productos en el panel, con su tipo, nombre, precio, categoría y, si quieres, sus piezas.
product: dashboard
category: menu
task: crear-producto
requiredPermissions:
  - menu:read
  - menu:create
sourceRepo: avoqado-web-dashboard
sourceRef: 3871b891535347d870ab82327c317ce9ef59b92c
browserTested: 2026-11-24
keywords:
  - dar de alta un producto
  - agregar producto
  - nuevo producto
  - agregar platillo
  - marca del producto
  - no me deja contar piezas
  - inventario sale bloqueado
  - no tengo acceso al inventario
---

## Antes de empezar

Para guardar un producto nuevo necesitas permiso para crear productos y, si le cuentas piezas o lleva receta, también para editar el inventario. Dar de alta productos y contar sus piezas es de todos los planes; llevar un producto por receta es del plan Premium.

## Pasos

1. En la barra lateral, abre el menú de tu catálogo (su nombre cambia según tu giro, por ejemplo *Menú*, *Catálogo* o *Productos/Servicios*), entra a *Productos* y toca *Nuevo producto*.
2. Elige el tipo de producto y toca *Siguiente*.
3. Escribe el *Nombre del Producto* y el *Precio* y, si aparece, elige la *Categoría*. Si quieres, en *Marca* elige una de tu negocio o escribe una nueva (por ejemplo Sabritas).
4. Para llevar piezas, toca *Inventario* (o búscalo en *Más opciones*; lo digital y las donaciones no llevan), deja *Seguimiento de Cantidad* y escribe *Stock Inicial* y *Costo por Unidad* (por peso: *Costo por kilo*).
5. Toca *Finalizar*.

## Problemas frecuentes

- Si sale «La categoría es requerida», elige una categoría de la lista. Si todavía no tienes ninguna, créala primero en *Categorías*.
- Si sale «El nombre del producto es requerido» o «El precio es requerido», llena ese campo.
- Si cambias *Se vende por peso* después de escribir el costo, el costo se borra y sale en ámbar «Cambiaste cómo se vende: el costo anterior ya no aplica. Escríbelo de nuevo.»: escribe el *Costo por kilo* otra vez. Si tocas *Finalizar* sin costo, sale «Escribe el costo por kilo».
- Si al tocar *Finalizar* falta un dato de *Inventario*, el producto no se guardó: con «Escribe cuántas tienes (puede ser 0)» llena el *Stock Inicial*; con «El costo por unidad debe ser mayor que 0», el *Costo por Unidad*; con «Escribe el punto de reorden (puede ser 0)», el *Punto de Reorden*.
- Si *Inventario* no se abre y dice «Tu usuario no tiene acceso al inventario de este negocio. Pídeselo a tu administrador.», tu usuario no puede contar piezas en este negocio: pídele ese permiso a tu administrador.
- Si al tocar *Finalizar* sale «Ya no puedes contar las piezas de este producto: cambió tu acceso o tu plan. Apaga «Inventario» para guardarlo sin piezas, o pídele el permiso a tu administrador.», el producto no se guardó. Toca la ✕ de *Inventario* (si te pregunta, confirma con *Quitar*) y vuelve a tocar *Finalizar*.
- Si sale «No pudimos revisar tu plan. Cierra esta ventana y vuelve a abrirla.», el producto no se guardó: cierra la ventana, ábrela otra vez y vuelve a llenarlo.
- Si sale «Error» con «No tienes permiso para hacer esto. Pídeselo a quien administra el negocio.», el producto no se guardó: a tu usuario le falta el permiso para crear productos o, si lleva piezas o receta, para editar el inventario, y te lo da tu administrador.
- Si al tocar *Finalizar* sale cualquier otro «Error», no lo vuelvas a crear ni le pidas a otra persona que lo cree: pudo quedar creado aunque saliera el error. Pide que lo revise una persona del equipo de Avoqado.
