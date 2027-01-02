---
title: Entender las ventas de Inicio y del Resumen de Ventas en el panel
description: Las ventas netas, brutas, descuentos y reembolsos de Inicio son las del Resumen de Ventas; la gráfica y la venta media cuentan lo cobrado ese día.
product: dashboard
category: reportes
task: comparar-inicio-y-resumen-de-ventas
requiredPermissions:
  - home:read
  - analytics:read
  - reports:read
sourceRepo: avoqado-web-dashboard
sourceRef: 5fd3f9d8f3ac29034d2d3a9abdd03f04fb7533a7
keywords:
  - no me cuadra
  - el panel y la app no cuadran
  - las ventas no coinciden
  - ventas netas
  - ventas brutas
  - ventas netas igual a ventas brutas
  - descuentos en cero
  - devoluciones
  - reembolso con propina
  - sin cobrar
  - ventas diferidas
  - cuenta abierta
  - desapareció de sin cobrar
  - se canceló sola
  - mesa abierta
  - cargos por servicio
  - comisión de uber
  - uber quitó un producto
  - se cobró dos veces
  - reembolsé un cobro doble
  - comisiones de terceros
  - hasta la misma hora
  - hasta 12:00 p.m.
  - no se actualiza
  - tengo que recargar
  - no aparece el cobro en el inicio
  - la flecha dice que bajé
  - comparación con ayer
  - en comparación con
  - el neto cobrado no cuadra con las ventas
  - el total cobrado no cuadra con las ventas
  - pagado en línea
  - mi neto es menor que mis ventas
  - ya lo habías recibido
  - me restan el anticipo
  - el excel trae renglones nuevos
  - el archivo del resumen de ventas
  - venta media
  - ticket promedio
  - el promedio no cuadra con las transacciones
---

## Antes de empezar

Para *Inicio* necesitas permiso para ver el inicio y las analíticas; para *Reportes* › *Resumen de Ventas*, permiso para ver reportes. En los dos, cada día va de 4:00 a. m. a 4:00 a. m. del día siguiente. Con el plan Gratis, el *Resumen de Ventas* sólo muestra el día de hoy y no trae *Métricas*. Los pasos 2 a 4 son sin filtros: con un *Comercio* elegido o una forma de pago en *Filtrar por*, sólo cuentan los pagos de ese comercio o forma de pago, *Ventas brutas*, *Ventas netas* y *Sin cobrar* no salen y *Neto cobrado* sale de esos pagos.

## Pasos

1. En *Inicio*, *Ventas netas* es *Ventas brutas* menos *Productos de cortesía y descuentos* y menos *Reembolsos*: los cuatro son los del *Resumen de Ventas* del mismo periodo, sin filtros.
2. En *Reportes* › *Resumen de Ventas*, *Ventas brutas* suma las cuentas ya cobradas (productos y *Cargos por servicio*) el día en que se abrieron. *Ventas netas* les resta *Descuentos* y *Reembolsos*.
3. Las cuentas abiertas o pagadas a medias no son venta: salen en *Sin cobrar* (en *Resumen*, abajo, en *Aparte*), con cuántas son y lo que deben sin propina. Si no sale, toca *Métricas*, marca *Sin cobrar* y *Aplicar*.
4. El número grande, *Neto cobrado*, es *Ventas netas* más propinas, menos *Comisiones de plataforma*, *Comisiones de terceros* (Rappi, Uber Eats, DiDi o formas de pago con comisión) y, si sale, *Ya lo habías recibido*.

## Problemas frecuentes

- La gráfica de *Inicio*, *Transacciones*, *Venta media* y *Propinas* cuentan los cobros del periodo el día del cobro y no restan reembolsos, así que pueden no cuadrar con las *Ventas netas* ni con el *Resumen de Ventas*. Una cuenta abierta ayer y cobrada hoy sale ayer en *Ventas netas* y hoy en la gráfica.
- *Venta media* es lo cobrado entre el número de ventas, no entre el número de cobros: una venta de $1,000 pagada con $300 en efectivo y $700 con tarjeta cuenta 2 en *Transacciones* y 1 para *Venta media*, que dice $1,000. Por eso, si divides lo cobrado entre *Transacciones*, puede no darte *Venta media*.
- Una cuenta abierta o pagada a medias (también una mesa) no cuenta como venta hasta que se termina de pagar: su abono no sale en *Propinas*, en *Neto cobrado* ni en los cobros que cuenta el *Resumen de Ventas*. En la gráfica de *Inicio* sí sale, el día del abono.
- Si una cuenta de *Sin cobrar* desaparece al día siguiente: una venta que el punto de venta mandó a cobrar con tarjeta, cuyo cobro no pasó (rechazo, terminal ocupada o cancelado) y que nadie volvió a cobrar, se cancela sola después de 24 horas sin moverse y deja de contar en *Sin cobrar*. Si después llega su cobro (por ejemplo, un efectivo que se cobró sin internet), se vuelve a abrir sola.
- *¿Por qué mi neto es menor que mis ventas?* Por las comisiones y, si sale el renglón *Ya lo habías recibido* (justo antes de *Neto cobrado*), por lo que tus clientes ya habían pagado de esas ventas, al reservar o como anticipo («Pagado en línea» en su cuenta). Ese dinero sí es venta y ya está en *Ventas brutas* y *Ventas netas*, pero entró antes: sale en *Depósitos de reservas* el día en que se pagó. Por eso no se cuenta otra vez en *Neto cobrado*, en el número de *cobros*, en la gráfica de *Inicio*, en *Transacciones* ni en *Venta media*. Una cita de $800 con $300 de anticipo dice $800 en *Ventas netas* y -$300 en ese renglón.
- *Ya lo habías recibido* sale sólo si hubo, sin filtros y con *Neto cobrado* marcado en *Métricas*. En las tablas por días u horas y en *Ventas por canal* no hay renglón: lo dice una nota debajo.
- *El archivo de «Exportar» (Excel, CSV o PDF) trae renglones que antes no traía.* Sin filtros, en la sección *Totales* ahora también salen *Ya lo habías recibido*, *Paquetes vendidos en línea (no es venta)* y *Depósitos de reservas (no es venta)*. Sólo les salen a los negocios que en esas fechas vendieron paquetes en línea o recibieron, devolvieron o usaron anticipos o depósitos de citas. No es dinero nuevo: son los mismos importes que enseña la pantalla. Los dos que dicen «no es venta» van aparte y no entran a *Neto cobrado*. Con el plan Gratis no hay *Exportar*.
- Si reembolsaste una venta con propina, sin filtros *Reembolsos* trae sólo la venta; la propina se resta en *Propinas* del *Resumen de Ventas* (devolviste $1,050: $1,000 y $50).
- Si Uber Eats le quitó un producto a un pedido ya cobrado (por ejemplo, porque la cocina no lo tenía), la venta ya sale sin ese producto en *Ventas brutas*. Por eso, sin filtros, no aparece también en *Reembolsos*: un pedido de $100 que quedó en $80 dice $80 de ventas y $0 de reembolsos. El reembolso de $20 sí lo ves en *Pagos*, en el día en que quedó registrado: casi siempre el mismo en que Uber quitó el producto, y a veces después. Si tu plan tiene *Filtrar por*, con la forma de pago *Otro* también sale en *Reembolsos* si el periodo incluye ese día, porque ahí se cuentan los cobros completos.
- Si una venta quedó cobrada dos veces y reembolsaste un cobro, sin filtros ese reembolso no sale en *Reembolsos*: la venta de $100 sigue en *Ventas netas*, porque sólo regresaste lo que se cobró de más. Si después reembolsas también el otro cobro, ése sí sale. Los dos los ves en *Pagos* y, si tu plan tiene *Filtrar por*, al elegir su forma de pago.
- El número de *cobros* del *Resumen de Ventas* no cuenta los reembolsos: van en su renglón, con su número (sin filtros, si devolviste sólo la propina no suma ahí: baja *Propinas*). Una cuenta pagada en tres pagos cuenta tres cobros.
- Si en *Inicio* *Ventas netas* y sus renglones dicen «—» con el aviso «No pudimos calcular las ventas netas y brutas», toca *Reintentar*. Si sigue, revisa el *Resumen de Ventas* del mismo periodo.
- En *Inicio*, la flecha de cada cifra compara contra el periodo de *en comparación con*. *Hoy* empieza a las 4:00 a. m. (a la 1:00 a. m. todavía es el día anterior). Si el periodo que elegiste todavía no termina (*Hoy*, la semana o el mes en curso), el anterior se cuenta sólo hasta la misma hora y la leyenda de la gráfica lo dice: «· hasta 12:00 p.m.». Así, a mediodía *Hoy* no se compara contra todo el día de ayer. Si la leyenda no dice «hasta», la comparación es contra el periodo anterior completo. Con *Inicio* abierto las cifras se ponen al día solas, sin recargar: unos segundos después de cada cobro y, además, cada 5 minutos.
- Si en *Inicio* sale «No pudimos calcular las ventas del periodo anterior», las cifras del periodo que elegiste sí están bien: sólo no se comparan contra el anterior. Toca *Reintentar*.
- *Liquidación de hoy*, en *Inicio*, no es lo que vendiste hoy: es lo que se estima que cae hoy en tu banco por cobros con tarjeta, sin el efectivo, y va por día de calendario (no de 4:00 a. m. a 4:00 a. m.).
