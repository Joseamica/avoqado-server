---
title: Crear o editar un servicio en el panel
description: Da de alta un servicio con cita o una clase, o cambia uno que ya existe, desde Servicios en el panel.
product: dashboard
category: menu
task: crear-o-editar-servicio
requiredPermissions:
  - menu:read
sourceRepo: avoqado-web-dashboard
sourceRef: fd55a4833b8b8d24cd3fff687cb60ae0088d74f9
keywords:
  - crear servicio
  - agregar clase
  - nuevo servicio
  - editar servicio
  - acepta paquetes de créditos
  - el paquete dejó de venderse
  - clase gratis
  - valoración gratis
  - clase de cooperación voluntaria
  - no me deja poner precio cero
---

## Antes de empezar

Crear un servicio nuevo pide permiso para crear productos y para editar el inventario. Editar uno que ya existe pide permiso para editar productos; si ahí mismo creas una categoría con «(Crear categoría)», también necesitas permiso para crear.

## Pasos

1. En la barra lateral, abre el menú de tu catálogo (su nombre cambia según tu giro, por ejemplo *Menú* o *Catálogo*), entra a *Servicios* y toca *Crear servicio*.
2. Elige *Servicio con cita* o *Clase / Taller* y toca *Siguiente*.
3. Escribe el *Nombre* y el *Precio* (pon 0 si es gratis: en la lista dirá «Gratis») y elige la *Categoría*. Si la categoría no existe, escríbela y elige la opción que termina en «(Crear categoría)».
4. Toca *Crear*: sale «Servicio creado».
5. Para cambiar uno, en la lista toca ⋯ › *Editar*, haz el cambio y toca *Guardar*: sale «Cambios guardados».

## Problemas frecuentes

- Debajo del campo sale lo que falta: «El nombre es requerido.», «El precio es requerido.» o «Selecciona una categoría.»
- Una clase o cita gratis se reserva sin tarjeta y, al marcar la llegada, no abre cuenta: no hay nada que cobrar. Si la reserva lleva un extra con costo, sí se abre, sólo por el extra. Si la clienta quiere dar una cooperación, cóbrala aparte en la caja.
- Al apagar *Acepta paquetes de créditos* en algo que va solo en su renglón del paquete (o si ninguna otra de ese renglón los acepta), sale «Está en 1 paquete (…): no se vende mientras esto siga apagado.» (o «Está en N paquetes…»): esos paquetes dejan de salir en la caja, en tu página de reservas y en el kiosco mientras siga apagado. Al prenderlo otra vez, revisa en *Paquetes* que ya no diga «No se vende»: si a otro de sus renglones tampoco le queda nada que los acepte, lo sigue frenando. Quien ya compró uno conserva su saldo. El aviso sólo sale si tienes permiso para ver paquetes.
- Al apagar *Acepta paquetes de créditos* en una clase que en el paquete comparte renglón con otras que sí los aceptan (un solo total para varias clases), sale «“8 Clases” ya no servirá para Yin mientras esto siga apagado.»: ese paquete se sigue vendiendo, pero nadie puede reservar esa clase con él mientras siga apagado, tampoco quien ya lo compró. Lo que ya se reservó se respeta.
- Si sale «Error» con «No se pudo completar la operación. Intenta de nuevo.», el panel no dice la razón: revisa los permisos.
- Si al tocar *Crear* sale cualquier «Error», no lo vuelvas a crear: pudo quedar creado en un primer intento. Pide que lo revise una persona del equipo de Avoqado.
