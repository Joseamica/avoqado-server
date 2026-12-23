---
title: Crear o editar una categoría en el panel
description: Crea, cambia, pausa o borra una categoría, o ponle un área para sumar varias categorías en un total del reporte, desde Categorías en el panel.
product: dashboard
category: menu
task: crear-o-editar-categoria
requiredPermissions:
  - menu:read
sourceRepo: avoqado-web-dashboard
sourceRef: c766ecb769b99144ce54df893191cb7600661f9a
keywords:
  - nueva categoría
  - crear categoría
  - pausar categoría
  - no está a la venta su categoría está desactivada
  - un producto no sale en la caja
  - borrar categoría
  - área de la categoría
  - ventas por área
  - agrupar categorías en el reporte
  - subtotal por área
  - quitar producto de la categoría
  - sin categoría
---

## Antes de empezar

Necesitas permiso para ver el menú. Para crear una categoría necesitas permiso para crear; para cambiarla o pausarla, permiso para editar, y para borrarla, permiso para borrar. Para llenar todo en una sola pantalla, en *Nueva categoría* toca *Usar formulario manual* y al final *Guardar*.

## Pasos

1. En la barra lateral, abre el menú de tu catálogo (según tu giro, por ejemplo *Menú* o *Catálogo*), entra a *Categorías* y toca *Nueva categoría*.
2. Escribe el *Nombre* y toca *Siguiente*.
3. En *Disponibilidad*, si quieres, elige *Disponible desde*, *Disponible hasta* y *Días disponibles*. Toca *Siguiente*.
4. En *Asignaciones*, elige los *Menús en los que aparecerá la categoría* y, si quieres, los productos en *Agregar productos a esta categoría*. Toca *Finalizar*.
5. Para cambiar una, ábrela en la lista, haz el cambio y toca *Guardar*.
6. Para pausarla o activarla, usa el interruptor de la columna *Activa* en la lista, o el botón de arriba de la categoría (*✓ Activa* o *✗ Inactiva*).

## Área para sumar categorías en el reporte

- Para sumar varias categorías en un solo total del reporte (por ejemplo, tres en *Panadería*), abre cada una, baja a *Reportes* y abre *Área*.
- Elige una de *Áreas de este negocio*, o escribe el nombre y toca *+ Nueva área*. Toca *Guardar*. Para quitarla, elige *Sin área* y guarda.
- Para ver el total por área, entra a *Reportes* → *Ventas por categoría*: cada área sale con su subtotal y sus categorías debajo, y las que no tienen área quedan al final en *Sin área*.
- El archivo que exportas trae la columna *Área* y un renglón *Subtotal* por área.

## Problemas frecuentes

- Al pausar una categoría, sus productos dejan de salir en la caja, las mesas, la terminal y la tienda en línea, también al escanearlos. Lo que ya está en una cuenta se cobra igual. La caja se entera en unos 5 minutos. El POS anterior a la 2.25.86 y la terminal anterior a la 2.25.1 los siguen vendiendo.
- «… no está a la venta: su categoría … está desactivada.» en la caja o en la terminal: actívala con el interruptor de la columna *Activa*, o pasa el producto a otra categoría.
- Si quitas un producto (su ✕) y guardas, pasa a *Sin categoría* y se sigue vendiendo, con la impresora, horario, clave SAT y descuentos de esa categoría. Si la categoría estaba pausada, vuelve a venderse.
- Sin nombre, *Siguiente* no avanza y sale «El nombre es requerido.»
- Con la hora de inicio igual o después de la de cierre, *Siguiente* se apaga y sale «La hora de inicio debe ser anterior a la hora de cierre.»
- *Guardar* se prende hasta que cambias algo.
- *Área* no sale al crear la categoría: aparece cuando abres una que ya existe.
- Si escribes un área que ya tienes con otras mayúsculas o sin acento (por ejemplo «panaderia»), el panel te ofrece la que ya existe y no crea otra.
- Si en *Ventas por categoría* no ves áreas, revisa que alguna categoría que vendió en esas fechas tenga *Área*. Sin áreas, el reporte se ve como siempre.
- El área es sólo para reportes: no cambia el menú, el punto de venta ni los cobros.
- Si renombras una categoría, sus ventas de antes salen en el reporte con el nombre viejo; las nuevas, con el nuevo y su área. Las de antes quedan en *Sin área*, salvo que otra categoría con área lleve hoy ese nombre viejo: entonces salen en esa área.
- Si por centavos los subtotales no suman el *Total*, sale el renglón *Ajuste por redondeo*.
- *Ventas por categoría* necesita un plan con reportes avanzados. Sin él puedes dejar listas tus áreas; debajo de *Área* el panel dice qué plan falta para ver los totales.
- Si tocas *Eliminar* y no se borra, sale el aviso «No se pudo eliminar la categoría» con el porqué: todavía tiene productos (los pausados también cuentan) o subcategorías. Muévelos o elimínalos antes y vuelve a intentarlo.
