---
title: Cambiar de usuario con PIN en el POS Windows
description: Pasa el POS Windows a otra persona con su PIN, para que venda con su nombre y sus permisos, o cierra la sesión.
product: windows
category: personal
task: cambiar-de-usuario
requiredPermissions: []
sourceRepo: avoqado-android
sourceRef: b3d0fe4c33bdd8d543f4a2f337b198ba0219dff3
keywords:
  - cambiar usuario
  - cambiar de cajero
  - PIN
  - otro mesero
  - cerrar sesión
  - le cambié el rol
  - se cerró la sesión
---

## Antes de empezar

Lo que se ve y se puede hacer en la computadora depende de quién entró. Cambiar de usuario necesita internet.

## Pasos

1. En *Más*, toca *Cambiar usuario*.
2. Que la persona que va a usar la computadora teclee su PIN y toque *Cambiar*. Si entra, la computadora queda con su nombre, su rol y sus permisos, y las ventas salen a su nombre.
3. Si cambiaste el rol de alguien en el panel, que vuelva a entrar con *Cambiar usuario* y su PIN para que la computadora tome el rol nuevo.
4. Para salir del todo, toca *Cerrar sesión*.

## Problemas frecuentes

- Si aparece «PIN incorrecto», vuelve a teclearlo.
- Si aparece «Demasiados intentos. Espera unos minutos o inicia sesión con tu contraseña.», espera o entra con correo y contraseña.
- Si aparece «Esta sesión ya se cerró (por ejemplo, desde el panel). Vuelve a iniciar sesión.», el aparato se cerró desde el panel o en otro lado: entra con tu correo y tu contraseña.
- Desde la versión 2.25.74, si al dar clic en *Cerrar sesión* hay cambios de reservas sin subir, la app primero los manda («Subiendo cambios de reservas…», hasta 8 segundos). Si no pudo, sale «Sincronización pendiente» con «Sin conexión: hay 1 cambio de reservas por subir…» («Todavía se está subiendo…» si sigue en camino, o «No se pudo subir…» si el servidor no lo aceptó todavía; mientras sube, la pantalla de bloqueo no acepta PIN; si a los 8 segundos sigue subiendo, quien cerró la sesión sí puede volver a entrar, pero otra persona ve «Por ahora sólo entra …: hay 1 operación sin enviar» y *Cambiar usuario* dice «Hay 1 operación sin enviar…» hasta que suban): da clic en *Reintentar* cuando vuelva el internet y, si ya subieron, se cierra la sesión. En una versión anterior sale «Hay 1 operación offline pendiente…» sólo con *Entendido*: se destraba al volver a conectar el aparato a la red o al reiniciar la app.
- Desde la versión 2.25.74, mientras haya cambios de reservas guardados sin internet que todavía no se mandan (confirmar, llegada, cancelar…), sólo puede entrar la persona que tiene la sesión, igual que con una venta sin enviar: otra persona ve «Por ahora sólo entra …: hay 1 operación sin enviar» en la pantalla de bloqueo y *Cambiar usuario* dice «Hay 1 operación sin enviar…». Se destraba sola cuando suben; lo que pasa a *Operaciones por revisar* ya no frena.
- Si aparece «Hay 1 operación sin enviar…» o «… operaciones sin enviar…», todavía no se puede cambiar de usuario. Ese número también cuenta operaciones que el servidor rechazó: ésas no se mandan solas, salen en *Operaciones por revisar* y las resuelve un gerente; no las repitas.

## Sin internet

- Si aparece «Sin conexión. Para cambiar de usuario necesitas internet.», vuelve a intentarlo cuando haya conexión.
