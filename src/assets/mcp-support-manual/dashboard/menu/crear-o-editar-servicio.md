---
title: Crear o editar un servicio en el panel
description: Da de alta un servicio con cita o una clase, o cambia uno que ya existe, desde Servicios en el panel.
product: dashboard
category: menu
task: crear-o-editar-servicio
requiredPermissions:
  - menu:read
sourceRepo: avoqado-web-dashboard
sourceRef: 60803518a3a0d48109f2ad624bd000a47541a185
keywords:
  - crear servicio
  - agregar clase
  - nuevo servicio
  - editar servicio
  - acepta paquetes de créditos
  - el paquete dejó de venderse
---

## Antes de empezar

Crear un servicio nuevo pide permiso para crear productos y para editar el inventario, y que tu negocio tenga incluida la función de inventario. Editar uno que ya existe pide permiso para editar productos; si ahí mismo creas una categoría con «(Crear categoría)», también necesitas permiso para crear.

## Pasos

1. En la barra lateral, abre el menú de tu catálogo (su nombre cambia según tu giro, por ejemplo *Menú* o *Catálogo*), entra a *Servicios* y toca *Crear servicio*.
2. Elige *Servicio con cita* o *Clase / Taller* y toca *Siguiente*.
3. Escribe el *Nombre* y el *Precio* y elige la *Categoría*. Si la categoría no existe, escríbela y elige la opción que termina en «(Crear categoría)».
4. Toca *Crear*: sale «Servicio creado».
5. Para cambiar uno, en la lista toca ⋯ › *Editar*, haz el cambio y toca *Guardar*: sale «Cambios guardados».

## Problemas frecuentes

- Debajo del campo sale lo que falta: «El nombre es requerido.», «El precio debe ser mayor que cero.» o «Selecciona una categoría.»
- Al apagar *Acepta paquetes de créditos* sale «Está en 1 paquete (…): no se vende mientras esto siga apagado.» (o «Está en N paquetes…»): esos paquetes dejan de salir en la caja, en tu página de reservas y en el kiosco mientras siga apagado. Al prenderlo otra vez, revisa en *Paquetes* que ya no diga «No se vende»: si otro servicio del mismo paquete también está apagado, lo sigue frenando. Quien ya compró uno conserva su saldo, pero no lo puede usar en este servicio mientras siga apagado. El aviso sólo sale si tienes permiso para ver paquetes.
- Si sale «Error» con «No se pudo completar la operación. Intenta de nuevo.», el panel no dice la razón: revisa los permisos y que tu negocio tenga la función de inventario.
- Si al tocar *Crear* sale cualquier «Error», no lo vuelvas a crear: pudo quedar creado en un primer intento. Pide que lo revise una persona del equipo de Avoqado.
