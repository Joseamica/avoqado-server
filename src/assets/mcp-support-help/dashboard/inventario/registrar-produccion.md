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
lastVerified: 2026-12-07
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
  - no sabemos si se registró
  - es otra tanda
  - ya se registró una producción
  - deshacer producción
  - me equivoqué al registrar la producción
  - registré de más
  - se sumó dos veces
  - existencia en negativo después de deshacer
  - ya habían caducado y no se volvieron a quitar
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
   quedarán. Debajo de cada ingrediente sale su **Última producción** (cuántas, a qué hora y quién). Toca **Registrar**. Puedes
   registrar varios a la vez (hasta 100).
5. La existencia del ingrediente sube en la lista. Si iba en negativo (vendieron antes de registrar), se descuenta primero lo que
   se debía.

### Deshacer una producción

Si registraste de más o en el ingrediente equivocado, abre **Registrar producción** y baja a **Últimas producciones**. Toca
**Deshacer** en la que sobra y confirma con **Sí, deshacer**. Salen esas piezas aunque ya se hayan vendido (la existencia puede
quedar en negativo hasta la siguiente tanda). La producción se queda en la lista marcada «Deshecha por … · hora»; no se borra, y
si alguien más toca **Deshacer** en la misma, no se quita dos veces. Si parte de esa tanda ya había caducado, esas piezas ya
salieron del inventario y no se quitan otra vez: al terminar, el aviso dice cuántas. Pide el mismo permiso que ajustar inventario.
Para corregir la cantidad, deshazla y registra la buena.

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
- **«No sabemos si se registró. Toca «Registrar» otra vez: no se suma dos veces».** Se fue la conexión antes de saber si llegó.
  Lo que escribiste se queda en la pantalla: toca **Registrar** otra vez sin cambiarlo. Si ya había llegado, dice «Esta
  producción ya estaba registrada; no se sumó otra vez».
- **«¿Es otra tanda?».** Ya hay una producción de ese ingrediente que tu pantalla no había mostrado (la registró otra persona,
  otra pestaña, o tu primer intento sí llegó). La ventana dice cuántas, a qué hora y quién. Si lo que escribiste es una tanda
  distinta, toca **Sí, registrar otra**; si es la misma, toca **No** y no se suma nada.
- **«Las piezas … están retenidas» al deshacer.** Esa tanda está en cuarentena (retenida por calidad; hoy se retiene y se libera
  desde el asistente de Avoqado en Claude, no desde el panel). Pide que la libere y luego toca **Deshacer**.
- **«Sin conexión: no se registró».** No se mandó nada. Vuelve a registrar cuando regrese la red.

## Cuándo pedir ayuda

Escala a soporte si una producción registrada no sube la existencia, si se sumó dos veces y **Deshacer** no la quita, o si el
costo de la receta cambió sin que nadie le pusiera costo al ingrediente. Incluye el ingrediente, la hora del registro, la sucursal y una captura de **Historial**.
