---
title: Registrar producción (lo que preparan ustedes)
description: Lleva el inventario de lo que hornean o preparan en el negocio, como pan o salsas, y súmalo cada vez que sale una tanda.
product: dashboard
category: inventario
featureCode: AVOQADO_INVENTORY
dashboardRoutes:
  - inventory/raw-materials
  - inventory/ingredients
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-06
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - gestionar-inventario
  - gestionar-inventario-avanzado
keywords:
  - registrar producción
  - lo hacemos aquí
  - piezas horneadas
  - pan que horneamos
  - cómo sumo lo que horneé
  - el pan sale agotado
  - la concha sale agotada en la tablet
  - no me deja poner costo cero
  - el costo debe ser mayor a cero
  - no aparece registrar producción
  - no se confirmó
  - va en camino
---

## Antes de empezar

Sirve para lo que el negocio prepara y después vende dentro de otro producto: el pan que hornean, una salsa, una masa. Cada cosa
que preparan es un **ingrediente** marcado **«Lo hacemos aquí»**, y el producto que venden lo lleva en su receta. Así la
existencia baja con cada venta y sube cada vez que registran una tanda.

Ejemplo de una panadería: el ingrediente «Concha horneada» (unidad: pieza, «Lo hacemos aquí») y el producto «Concha», con receta
de 1 pieza de «Concha horneada» más los gramos de harina y azúcar.

## Pasos

1. Abre **Inventario > Ingredientes** y toca **Agregar Ingrediente** (o abre uno que ya exista).
2. Marca la casilla **«Lo hacemos aquí»**. Con ella el costo puede quedar en $0: el costo de verdad ya está en la receta del
   producto que lo vende (los gramos de harina, azúcar…). Guarda.
3. Abre la receta del producto que vendes y agrega ese ingrediente (por ejemplo, 1 pieza de «Concha horneada»).
4. Cada vez que salga una tanda, en **Inventario > Ingredientes** toca **Registrar producción**. Busca el ingrediente (si hay
   dos con el mismo nombre, se distinguen por su SKU), escribe cuántas piezas salieron y revisa el resumen: dice cuántas
   quedarán. Toca **Registrar**. Puedes registrar varios a la vez.
5. La existencia del ingrediente sube en la lista. Si iba en negativo (vendieron antes de registrar), se descuenta primero lo que
   se debía.

## Problemas frecuentes

- **No aparece «Registrar producción».** El botón sale para quien puede ajustar inventario. Si no lo ves, pide a tu
  administrador que revise el permiso de tu puesto.
- **«Aún no tienes nada marcado «Lo hacemos aquí»».** Abre el ingrediente que preparan (por ejemplo, «Concha horneada»), marca
  la casilla y guarda; después vuelve a **Registrar producción**.
- **«El costo debe ser mayor a cero».** Sin la casilla «Lo hacemos aquí», un ingrediente necesita costo. Márcala si lo preparan
  ustedes, o escribe su costo.
- **El producto sale «Agotado» en la tablet aunque hay pan.** La tablet calcula cuántos alcanzan con TODOS los ingredientes de la
  receta: las piezas registradas y también los gramos de harina, azúcar, etc. Si la harina está en 0 en el sistema, sale «Agotado ·
  0» aunque haya piezas; se puede vender igual. Registra la producción y corrige las existencias de los otros ingredientes.
- **«Tu registro de las 10:42 (…) no se confirmó».** Se fue la conexión antes de saber si llegó. Toca **Confirmar ahora**: si ya
  había llegado no se suma dos veces. Si lo descartas, antes revisa en la lista si las piezas ya subieron.
- **«Tu registro de las 10:42 (…) va en camino».** Todavía espera la respuesta (normalmente es un segundo). Mientras, no deja
  registrar otro, para que la misma tanda no se sume dos veces. Si no contesta, a más tardar en un minuto y medio cambia a «no se
  confirmó».
- **«Sin conexión: no se registró».** No se mandó nada. Vuelve a registrar cuando regrese la red.

## Cuándo pedir ayuda

Escala a soporte si una producción registrada no sube la existencia, si se sumó dos veces o si el costo de la receta cambió sin
que nadie le pusiera costo al ingrediente. Incluye el ingrediente, la hora del registro, la sucursal y una captura de **Historial**.
