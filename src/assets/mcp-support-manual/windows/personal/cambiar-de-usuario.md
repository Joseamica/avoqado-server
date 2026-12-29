---
title: Cambiar de usuario con PIN en el POS Windows
description: Pasa el POS Windows a otra persona con su PIN, para que venda con su nombre y sus permisos, o cierra la sesión.
product: windows
category: personal
task: cambiar-de-usuario
requiredPermissions: []
sourceRepo: avoqado-android
sourceRef: 76abed4a13263bba5b9baad0bcb0ef46e64fba27
keywords:
  - cambiar usuario
  - cambiar de cajero
  - círculo con iniciales
  - iniciales junto al reloj
  - PIN
  - otro mesero
  - cerrar sesión
  - le cambié el rol
  - se cerró la sesión
  - cambiar de usuario con la huella
  - pon tu dedo o escribe tu PIN
  - mi propio PIN
  - cambiar de usuario sin internet
  - no conoce mi PIN
  - no me deja cerrar sesión
  - operación offline pendiente o en conciliación
  - se borró mi venta al cambiar usuario
  - venta a medias al cambiar de usuario
  - carrito guardado que nadie guardó
  - venta a medias
---

## Antes de empezar

Lo que se ve y se puede hacer en la computadora depende de quién entró. Desde la versión 2.25.88, *Cambiar usuario* también funciona sin internet. Con la ventana muy angosta no sale el círculo con iniciales: entra por *Más*.

## Pasos

1. En *Más*, toca *Cambiar usuario*. Desde la versión 2.25.86 también puedes tocar el círculo con tus iniciales, abajo a la izquierda junto al reloj, sin salir de la pantalla.
2. Que la persona que va a usar la computadora teclee su PIN y toque *Cambiar*. Si entra, la computadora queda con su nombre, su rol y sus permisos, y las ventas salen a su nombre.
3. Si arriba del teclado dice «Pon tu dedo o escribe tu PIN», la persona también puede poner su dedo registrado en el lector: entra sola, sin teclear ni tocar *Cambiar*.
4. Si cambiaste el rol de alguien en el panel, que vuelva a entrar con *Cambiar usuario* y su PIN para que la computadora tome el rol nuevo.
5. Para salir del todo, toca *Cerrar sesión*.

## Problemas frecuentes

- Si aparece «PIN incorrecto», vuelve a teclearlo.
- Desde la versión 2.25.81, si tecleas tu propio PIN (eres la misma persona que ya estaba) con una venta a medias en pantalla, la venta no se borra: se queda con el vendedor que ya tenía. La siguiente venta ya sale a nombre de quien entró. En una versión anterior la venta sí se borra: cóbrala o toca *Guardar carrito* antes de cambiar de usuario, y actualiza la app.
- Desde la versión 2.25.82, si entra OTRA persona con su PIN y había una venta a medias en *Cobrar*, la venta no se pierde: queda en *Carritos guardados* y sale «La venta de $X que estaba en «Cobrar» quedó en «Carritos guardados».». Para seguirla, en *Cobrar* abre *Atajos* › *Carritos guardados* y toca *Restaurar*.
- Desde la versión 2.25.87, si tecleas tu propio PIN y justo te cambiaron los permisos o le cambiaron el plan al negocio, la venta a medias tampoco se pierde: sale ese mismo aviso y queda en *Carritos guardados*. Toca *Restaurar* para seguirla. En una versión anterior, en ese caso la venta sí se borra: actualiza la app.
- Si al tocar *Cambiar usuario* sale «Venta a medias · Esta venta ya tiene un cobro parcial: cobra primero su saldo pendiente…», la venta ya tiene una parte cobrada: cobra el saldo pendiente en *Cobrar* y luego cambia de usuario. Sale lo mismo al tocar *Cerrar sesión* o al cambiar de sucursal; en la versión 2.25.87 y anteriores ahí no avisaba y la venta quedaba debiendo en *Más* › *Cuentas*.
- Si aparece «Demasiados intentos. Espera unos minutos o inicia sesión con tu contraseña.», espera o entra con correo y contraseña.
- Si aparece «Esta sesión ya se cerró (por ejemplo, desde el panel). Vuelve a iniciar sesión.», el aparato se cerró desde el panel o en otro lado: entra con tu correo y tu contraseña.
- Si con el dedo sale «Hola, {nombre}. Primera vez con tu huella en esta caja: escribe tu PIN», teclea tu PIN una vez y toca *Cambiar*: desde ahí tu dedo entra solo en esta computadora.
- Si aparece «No pude usar tu huella: escribe tu PIN», cambiaron tu PIN o quitaron tu huella: teclea tu PIN de ahora.
- Si aparece «Hay 1 operación sin enviar…» o «… operaciones sin enviar…», todavía no se puede cambiar de usuario. Espera a que se manden solas. Desde la versión 2.25.88 aquí casi no sale: lo de quien se va sube solo, a su nombre. Al *Cerrar sesión* o cambiar de sucursal sí hay que esperar (en versiones anteriores dice «operación offline pendiente o en conciliación»). Lo que el servidor rechazó no cuenta en ese número ni impide cambiar de usuario: sale en *Operaciones por revisar* y lo resuelve un gerente; no lo repitas.

## Sin internet

- Desde la versión 2.25.88, *Cambiar usuario* también funciona sin internet, con el PIN o con el dedo: entra quien ya había entrado con su PIN en esa computadora, con sus permisos de la última vez con internet. Lo que vende o cobra cada quien sube solo, a su nombre, cuando vuelve la red.
- «Este aparato todavía no conoce tu PIN: la primera vez necesita internet»: esa persona no había entrado con su PIN en esa computadora, o se lo cambiaron. Sigue quien estaba, o entra cuando vuelva la red.
- «Espera 30 segundos y vuelve a intentar»: se escribieron varios PIN que la computadora no conoce.
- Para dejarle la computadora a otra persona usa *Cambiar usuario*, no *Cerrar sesión*: al cerrar sesión se olvidan los PIN y cada quien tiene que entrar otra vez con internet.
- Si al volver la red se cierra la sesión y dice «el PIN con que entraste ya no sirve», le cambiaron el PIN o ya no tiene acceso: inicia sesión con correo y contraseña, o que entre otra persona. Lo que hizo no se pierde.
- En una versión anterior sale «Sin conexión. Para cambiar de usuario necesitas internet.»: vuelve a intentarlo cuando haya conexión.
