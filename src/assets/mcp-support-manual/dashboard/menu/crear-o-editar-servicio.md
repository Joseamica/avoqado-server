---
title: Crear o editar un servicio en el panel
description: Da de alta un servicio con cita o una clase, o cambia uno que ya existe, desde Servicios en el panel.
product: dashboard
category: menu
task: crear-o-editar-servicio
requiredPermissions:
  - menu:read
sourceRepo: avoqado-web-dashboard
sourceRef: 581ac9e7400c23894458b4a4e4680985ecaaf443
keywords:
  - crear servicio
  - agregar clase
  - nuevo servicio
  - editar servicio
  - servicio inactivo
  - no sale en crear cita
  - citas pegadas
  - tiempo de limpieza
  - tiempo entre citas
  - acepta paquetes de créditos
  - el paquete dejó de venderse
  - clase gratis
  - valoración gratis
  - clase de cooperación voluntaria
  - no me deja poner precio cero
  - mi taller no sale en la página de reservas
  - evento con fecha y lugares
  - boleto de evento no se puede reservar
  - no me deja cambiar el tipo
  - el tipo sale en gris
  - clase dada de alta como cita
  - quitar un lugar del mapa de la clase
  - máquina descompuesta con lugar reservado
  - no me deja editar el servicio
  - sólo puedes ver esta información
---

## Antes de empezar

Crear un servicio nuevo pide permiso para crear productos. Editar uno que ya existe pide permiso para editar productos; si ahí mismo creas una categoría con «(Crear categoría)», también necesitas permiso para crear.

## Pasos

1. En la barra lateral, abre el menú de tu catálogo (su nombre cambia según tu giro, por ejemplo *Menú*, *Catálogo* o *Productos/Servicios*), entra a *Servicios* y toca *Crear servicio*.
2. Elige *Servicio con cita* o *Clase / Taller* y toca *Siguiente*.
3. Escribe el *Nombre* y el *Precio* (pon 0 si es gratis: en la lista dirá «Gratis») y elige la *Categoría*. Si la categoría no existe, escríbela y elige la opción que termina en «(Crear categoría)».
4. Toca *Crear*: sale «Servicio creado». Si todavía no lo quieres ofrecer, apaga *Disponible* antes de tocar *Crear*: sale en la lista como inactivo.
5. Para cambiar uno, en la lista toca ⋯ › *Editar*, haz el cambio y toca *Guardar*: sale «Cambios guardados».

## Problemas frecuentes

- Si arriba sale «Sólo puedes ver esta información. Para cambiarla, pídele el permiso a un administrador.», no hay *Guardar* y todo está en gris: a tu puesto le falta el permiso para editar. Te lo da tu administrador.
- Si al cerrar la ventana sale «¿Descartar cambios?», escribiste algo sin guardar. *Seguir editando* te regresa con lo que llevabas; *Descartar* cierra y el servicio se queda como estaba. Si dice «No supimos si se guardó…» o «No supimos si se creó…», se cortó el internet al guardar: ábrelo otra vez, o búscalo en *Servicios* antes de crearlo de nuevo.
- Si te agendan citas pegadas y necesitas un rato para limpiar o preparar, abre ⋯ › *Editar* en ese servicio con cita y escríbelo en *Tiempo de limpieza después (minutos)*, de 0 a 240. Ese rato queda apartado después de cada cita, también antes de una clase o de algo en su calendario; al cliente se le muestra la hora en que termina su servicio. Puede quedar después de la hora de salida de quien atiende: la última cita de su turno sí se ofrece en línea. Si no quieres que se quede a limpiar, pon su salida más temprano en su horario.
- Un taller, curso o evento con fecha y lugares va como *Clase / Taller*, y tus clientes lo reservan en su día y a su hora. Lo que diste de alta en *Productos* como *Boleto de evento* no sale en tu página de reservas.
- A un servicio, una clase o un evento ya creado no se le puede cambiar el tipo: sus reservas dependen de él. En su ficha de *Productos*, *Tipo* sale en gris. Si te equivocaste, crea otro con el tipo correcto y apaga el anterior cuando ya no tenga reservas pendientes.
- Si en *Mapa de lugares* quitas uno que alguien ya reservó, al tocar *Guardar* sale «1 reserva usa lugares que quitaste» (o «N reservas usan lugares que quitaste») con el nombre, el lugar y la fecha de cada una (si tu puesto no puede ver reservas, sólo cuántas son). Para no dejarlas sin lugar, toca su nombre (se abre en otra pestaña), dales otro con *Cambiar lugar* y luego guarda. *Volver al mapa* no guarda nada. *Guardar de todas formas* las deja en su clase, pero sin los lugares que quitaste, y Avoqado no les avisa: diles tú.
- Al quitar lugares del mapa, tu página de reservas y los pases ofrecen desde ese momento, a lo más, los lugares que quedan, también en las clases ya programadas. El cupo escrito en cada clase no cambia: tu personal todavía puede anotar gente hasta ese número.
- Si creaste un servicio y no sale en «Crear cita», revisa en *Servicios* que su interruptor esté prendido. Uno creado con *Disponible* apagado no queda elegido en la cita.
- Debajo del campo sale lo que falta: «El nombre es requerido.», «El precio es requerido.» o «Selecciona una categoría.»
- Una clase o cita gratis se reserva sin tarjeta y, al marcar la llegada, no abre cuenta: no hay nada que cobrar. Si la reserva lleva un extra con costo, sí se abre, sólo por el extra. Si la clienta quiere dar una cooperación, cóbrala aparte en la caja.
- Al apagar *Acepta paquetes de créditos* en algo que va solo en su renglón del paquete (o si ninguna otra de ese renglón los acepta), sale «Está en 1 paquete (…): no se vende mientras esto siga apagado.» (o «Está en N paquetes…»): esos paquetes dejan de salir en la caja, en tu página de reservas y en el kiosco mientras siga apagado. Al prenderlo otra vez, revisa en *Paquetes* que ya no diga «No se vende»: si a otro de sus renglones tampoco le queda nada que los acepte, lo sigue frenando. Quien ya compró uno conserva su saldo. El aviso sólo sale si tienes permiso para ver paquetes.
- Al apagar *Acepta paquetes de créditos* en una clase que en el paquete comparte renglón con otras que sí los aceptan (un solo total para varias clases), sale «“8 Clases” ya no servirá para Yin mientras esto siga apagado.»: ese paquete se sigue vendiendo, pero nadie puede reservar esa clase con él mientras siga apagado, tampoco quien ya lo compró. Lo que ya se reservó se respeta.
- Si sale «Error» con «No se pudo completar la operación. Intenta de nuevo.», no hubo respuesta: revisa tu internet. Si el sistema lo rechazó, la razón sale ahí mismo.
- Si al tocar *Crear* sale cualquier «Error», no lo vuelvas a crear: pudo quedar creado en un primer intento. Pide que lo revise una persona del equipo de Avoqado.
