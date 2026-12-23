---
title: Importar clientes con su paquete desde Excel en el panel
description: Trae de tu sistema anterior a tus clientes con el paquete que ya tenían, su fecha de compra y las clases que les quedan, subiendo un Excel desde Clientes.
product: dashboard
category: clientes
task: importar-clientes
requiredPermissions:
  - customers:read
  - customers:create
sourceRepo: avoqado-web-dashboard
sourceRef: 7d407adffccfccdff2864ba45c39053d73f1a623
browserTested: 2026-12-22
keywords:
  - importar clientes
  - importar alumnas
  - subir clientes en excel
  - pasar mis clientes de otro sistema
  - cambiarme a avoqado con mis alumnas
  - cargar paquetes activos
  - subir muchos clientes de una vez
  - traído de otro sistema
  - no existe el paquete
  - formato de excel
---

## Antes de empezar

Necesitas permiso para ver y crear clientes. Si tu archivo trae paquetes, también necesitas permiso para vender y para editar paquetes. Funciona en todos los planes.

Primero crea en Avoqado los paquetes que vas a asignar, en *Paquetes de Créditos*: el Excel sólo usa los que ya existen.

## Pasos

1. En *Clientes* › *Todos los Clientes*, toca *Importar* y luego *Descargar formato*.
2. Llena un renglón por paquete: nombre, apellidos, teléfono, paquete (elige de la lista), fecha de compra y clases que le quedan. Sin paquete, deja vacías esas columnas: entra sólo el cliente.
3. Toca *Elegir archivo* y sube tu Excel. Todavía no se guarda nada: ves cada renglón en *Con error*, *Por revisar*, *Sin su paquete* o *Listos*.
4. En *Por revisar*, lee el aviso de cada persona y pon la palomita sólo si es correcto. Sin palomita, ese renglón no entra.
5. Toca *Importar*. Al terminar dice cuántos se importaron; toca *Listo*.
6. Si algunos no entraron, toca *Descargar los que faltan*: baja un Excel sólo con esos y su motivo. Corrígelo ahí y súbelo con *Subir otro archivo*.

## Cómo funciona

- El vencimiento se cuenta desde la fecha de compra que escribiste, con los días de ese paquete. Si le diste otra fecha, escríbela en *Vence el*.
- No se cobra nada, no cuenta como venta y a tus clientes no les llega ningún correo ni WhatsApp.
- Si el cliente ya existe con ese teléfono, se le agrega el paquete a su ficha; no se crea otra ni se cambian sus datos.
- Si alguien tiene dos paquetes, va en dos renglones.
- Un paquete que ya venció o sin clases no se agrega: el cliente sí entra y sale en *Sin su paquete*. Si le diste más días, escribe la fecha en *Vence el* y vuelve a subirlo.
- En la ficha del cliente y en *Compras*, el paquete dice «Traído de otro sistema».
- Caben hasta 1,000 renglones por archivo. Si tienes más, súbelo en partes.

## Problemas frecuentes

- «No existe el paquete «…»»: escríbelo igual que en *Paquetes de Créditos*, o créalo primero y toca *Revisar otra vez*.
- «Este paquete lleva cuentas separadas por clase»: el paquete tiene más de un renglón (por ejemplo, uno por clase) y por ahora esos no se importan, salvo que todos sean *Ilimitado*. Si en realidad es un total para varias clases (8 en cualquiera), en *Paquetes de Créditos* edítalo: borra los demás renglones y, en el que queda, marca todas las clases y escribe la cantidad total; luego toca *Revisar otra vez*. Si no, deja vacías las columnas del paquete para traer sólo a la persona.
- «No encontramos las columnas Nombre y Teléfono»: usa el formato que se descarga ahí, sin cambiar los títulos.
- «Se cortó la conexión»: toca *Seguir donde se quedó*. Lo que ya había entrado no se repite.
- «Ya hay otra «…», con el teléfono …. ¿Es otra persona?»: si de verdad es otra, pon la palomita. Si es la misma, no la pongas: el teléfono debe ser igual en los dos lados. Si el bueno es el de tu Excel, cámbialo en su ficha y toca *Revisar otra vez*; si el bueno es el de la ficha, corrígelo en tu Excel.
- «El correo … está en otra ficha de Clientes»: borra el correo de ese renglón y vuelve a subir el archivo. Su paquete queda en la ficha de su teléfono: para verlo en la página de reservas, que entre con su WhatsApp, no con su correo.
- «Hay otra ficha de «…»… Acéptalo sólo si este paquete no está ya en ésa»: esa persona aparece dos veces en *Clientes*, o hay dos con el mismo nombre. Abre la otra ficha; si no tiene este paquete, pon la palomita.
- «Ese teléfono ya es de «…»»: ese número está en la ficha de otra persona; corrige el teléfono en tu Excel o en esa ficha.
- «¿Salir sin importar?»: cerraste con palomitas puestas. Lo ya importado se queda; lo demás no se guarda.
- Subiste el mismo archivo dos veces: lo que ya estaba sale en *Ya estaban* y no se duplica. Tampoco se entrega otra vez, aunque esa compra ya esté en 0: si de verdad le toca otra, pon la fecha de compra del día anterior y, si vence, escribe su fecha en *Vence el* (si no, vence un día antes).
- «Para importar paquetes necesitas permiso para venderlos y para editarlos»: pídeselo al dueño, o sube el archivo sin la columna de paquete.
