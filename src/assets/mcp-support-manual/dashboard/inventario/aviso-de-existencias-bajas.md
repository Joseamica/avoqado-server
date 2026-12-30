---
title: Saber cuándo ya casi no hay de algo en el panel
description: Cómo te avisa Avoqado cuando se está acabando un ingrediente o un producto, dónde lo ves y cómo pones desde qué cantidad.
product: dashboard
category: inventario
task: aviso-de-existencias-bajas
requiredPermissions:
  - menu:read
browserTested: 2026-12-30
sourceRepo: avoqado-web-dashboard
sourceRef: 680ca4ca190ae36d82312b12a98d99ec8bc74ce9
keywords:
  - como hago q me avise cuando ya casi no hay de algo
  - aviso de existencias bajas
  - que me avise cuando se acabe
  - stock bajo
  - punto de reorden
  - ya casi no hay producto
  - avisar cuando falte mercancía
  - correo de inventario bajo
  - no me llegó el aviso de inventario
  - poner un mínimo de existencias
  - alerta de inventario
  - low stock alert
  - qué tengo que resurtir
  - me quedé sin producto y no me avisó
---

## Antes de empezar

Depende de qué quieras vigilar:

- Un ingrediente o insumo: sí te avisa, en la campana del panel y por correo. Es del plan Premium. Para ponerle el límite necesitas permiso para ver y para editar el inventario.
- Un producto que cuentas por piezas: no manda aviso ni correo. El panel lo marca en naranja o en rojo y ahí lo revisas. Es de todos los planes.

## Pasos

1. Para productos: abre el menú de tu catálogo (*Menú*, *Catálogo* o *Productos/Servicios*, según tu giro) y entra a *Productos*. Si algo se está acabando, arriba sale una franja roja con «productos con stock bajo».
2. Toca la franja para ver sólo ésos. También sirve el filtro *Stock* › *Stock bajo* › *Aplicar*.
3. Para ingredientes: abre *Inventario* › *Ingredientes* y, en los tres puntos del ingrediente, elige *Editar*.
4. En *Punto de Reorden*, escribe la cantidad desde la que quieres el aviso y deja marcada *Notificar cuando el stock sea bajo*.
5. Toca *Guardar*. El aviso no sale al guardar, sino cuando el ingrediente baja hasta esa cantidad. Les llega al dueño, a los administradores y a los gerentes.
6. Revisa que no lo tengas apagado: en *Configuración* › *Notificaciones*, toca *Sistema* y, en *Inventario Bajo*, prende *Web* y *Correo*.

## Cómo funciona

- Un producto por piezas se marca en naranja al llegar a su *Punto de Reorden*, el que le pusiste en *Inventario* al darlo de alta, y en rojo cuando ya no queda. Uno con receta, cuando sus ingredientes alcanzan para 5 o menos.
- Cambiar ese límite después, en el panel, es del plan Premium: toca el producto, abre *Inventario*, cambia el *Punto de Reorden* y guarda. Si sale «El costo por unidad debe ser mayor que 0», llena *Costo por Unidad*.
- Mientras siga bajo, el aviso no se repite con cada venta. En la noche puede llegar un resumen de lo que está por acabarse.
- El aviso de un ingrediente puede llegar con el título en inglés: «Low Stock Alert» es que queda poco y «Out of Stock Alert» es que se acabó.

## Problemas frecuentes

- ¿No te sale *Editar* en el ingrediente? A tu usuario le falta el permiso para editar el inventario.
- ¿No llegó el aviso? Puede que ya te hubiera avisado y siga bajo. Si no, revisa el paso 6, que el ingrediente tenga marcada la casilla del paso 4 y tu carpeta de spam. Las preferencias son de cada persona.
- ¿Sale «El stock mínimo debe ser menor o igual al punto de reorden…»? Baja el *Stock Mínimo* o sube el *Punto de Reorden*.
- ¿Un producto se acaba y no sale marcado? Quizá no lleva sus piezas: en la lista de *Productos*, revisa su columna *Stock*.
