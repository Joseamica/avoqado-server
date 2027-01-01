---
title: Imprimir y reimprimir el recibo en la terminal
description: Imprime el recibo al terminar un cobro y reimprime después uno o varios pagos desde el historial de pagos de la terminal.
product: tpv
category: recibos
task: imprimir-recibo
requiredPermissions:
  - payments:read
versionMin: 2.12.2
sourceRepo: avoqado-tpv
sourceRef: cb62f4208915c9dc88c00924cc3c95457542f871
keywords:
  - imprimir ticket
  - reimprimir ticket
  - imprimir recibo
  - copia del ticket
  - no sale el ticket
  - no imprime la nexgo
  - sin papel
  - dice ticket impreso y no sale
  - se perdió el ticket
  - no salieron todos los tickets
  - ticket de venta
  - el ticket sólo dice descuento
  - nombre del descuento en el ticket
---

## Antes de empezar

En la Nexgo sólo imprime el modelo N86. En la PAX, *Imprimir* sale en el recibo si la terminal tiene impresora y encendida *Opciones de ticket* (en versiones anteriores, *Opciones de Recibo*) en *Configuración de Pago*.

## Pasos

1. Al terminar un cobro, en la pantalla del recibo toca *Imprimir*.
2. Para reimprimir después, en el inicio toca *Pagos*.
3. En *Historial de Pagos*, toca el ícono de la impresora de arriba y luego los pagos que quieres (máximo 20).
4. Toca el botón de la impresora de abajo, que muestra cuántos pagos elegiste.
5. En *Imprimir pagos*, elige *Individual* (un recibo por pago) o *Resumen* (todos en un recibo) y toca *Imprimir*.

## Problemas frecuentes

- En la PAX, si al terminar un cobro sale *No se pudo imprimir*, el cobro sí quedó aprobado: toca *Volver al ticket* (en versiones anteriores, *Volver al recibo*) e imprime otra vez.
- En la Nexgo, «Esta terminal no tiene impresora»: ese modelo no imprime.
- En la Nexgo N86, si al terminar un cobro tocas *Imprimir* y no sale nada, el cobro sí quedó. Desde la versión siguiente a la 2.25.0 lo dice: «No salió el ticket. Revisa que la impresora tenga papel y que la tapa esté bien cerrada.» Pon el rollo, cierra la tapa y toca *Imprimir* otra vez. En versiones anteriores no avisa: revisa primero el papel.
- En la Nexgo N86, *Imprimir ticket* de *Mesas* e *Imprimir resumen provisional* de *Caja* dan ese mismo aviso desde la versión siguiente a la 2.25.1. En la 2.25.1 y anteriores, *Mesas* puede decir «Ticket impreso» aunque no haya papel: el cobro sí quedó; pon el rollo y toca *Imprimir ticket* otra vez.
- En la Nexgo N86, si tocas *Imprimir* y el botón se queda en «Imprimiendo…» («...» en versiones anteriores) unos segundos, el ticket va en camino: no toques otra vez. Desde la versión siguiente a la 2.25.0 sale aunque pases a *Nuevo pago*. Si dice «No salió el ticket del cobro anterior. Imprímelo después desde «Pagos».», sigue los pasos 2 a 5. En versiones anteriores, con el internet lento ese ticket se perdía sin avisar al tocar *Nuevo pago*: imprímelo desde *Pagos*.
- En *Imprimir pagos*, desde la versión siguiente a la 2.25.0, si un ticket no sale la ventana se queda abierta, lo dice y deja elegidos sólo los que faltan: revisa el papel y la tapa, y toca *Imprimir* otra vez. *Cancelar* detiene la impresión después del ticket que está saliendo. En versiones anteriores la ventana se cerraba sin avisar: cuenta los tickets y vuelve a elegir los que falten.
- Desde la versión siguiente a la 2.24.1, el recibo del cobro dice el nombre de cada descuento («Martes 2x1»), del premio o «Cortesía», uno por renglón. El motivo que escribe el personal no sale. Si dice sólo «Descuento», ese descuento no tenía un nombre para el cliente, se cobró una parte de la cuenta o no había internet: el total cobrado es el correcto.
