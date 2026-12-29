---
title: Gestionar reservaciones
description: Revisa reservas, calendario, lista de espera y ajustes de reservaciones.
product: dashboard
category: reservaciones
featureCode: AVOQADO_RESERVATIONS
dashboardRoutes:
  - reservations
  - reservations/calendar
  - reservations/waitlist
  - reservations/settings
  - reservations/online-booking
roles:
  - OWNER
  - ADMIN
  - MANAGER
  - HOST
lastVerified: 2026-12-25
sourceRepo: avoqado-web-dashboard
popular: true
relatedArticles:
  - configurar-reservaciones-avanzadas
  - comprar-addons-suscripciones
keywords:
  - reservaciones
  - calendario de reservas
  - lista de espera
  - no aparece una reservación
  - el cliente no puede reservar en línea
  - sobrecupo
  - pedir anticipo de una cita
  - no llegó y ya había pagado al reservar
  - qué hacemos con sus $300
  - me avisan cuando reservan una mesa
  - no me llegó aviso de una reserva
  - avisos de reservas de mesa en línea
---

## Antes de empezar

Reservaciones combina operación diaria y configuración. Antes de mover una reserva, confirma fecha, hora, cliente, número de personas y canal de origen. Si vas a cambiar ajustes, revisa primero el impacto en disponibilidad futura y en enlaces de reserva en línea.

Los roles HOST, MANAGER, ADMIN y OWNER pueden tener responsabilidades distintas. Define internamente quién puede crear, modificar, cancelar o confirmar reservaciones.

## Pasos

1. Abre **Reservaciones**.
2. Usa la lista para revisar reservas del día o cambia a **Calendario** para ver disponibilidad.
3. Abre una reservación para validar cliente, hora, cantidad de personas y estado.
4. Usa **Lista de espera** para dar seguimiento a clientes sin mesa confirmada.
5. Revisa **Canales** u **Online booking** si quieres validar enlaces de reserva.
6. Entra a **Ajustes** solo si necesitas cambiar reglas operativas.

## Problemas frecuentes

Si una reservación no aparece, revisa fecha, sucursal, estado y canal. Si un cliente no puede reservar en línea, valida disponibilidad, horarios y enlace publicado. Si hay sobrecupo, revisa reglas de capacidad. Si no puedes cambiar ajustes, tu rol probablemente no tiene permisos administrativos.

## Pedir un anticipo de una cita

Si no ves **Pedir anticipo**, todavía no está disponible en tu panel: sale en una de las próximas actualizaciones.

Tu equipo puede pedirle un anticipo a un cliente que agendó por teléfono o en persona, o que reservó en línea sin depósito. Necesitas tener conectados tus cobros en línea.

- Al crear la cita, elige el servicio y prende **Pedir anticipo**. Si la cita ya existe, ábrela y toca **Pedir anticipo**. Escribe el importe y manda la liga por WhatsApp, o cópiala.
- Cuando el cliente lo paga, se descuenta de su cuenta al tocar **Marcar llegada**. Esa cuenta se cobra en la tablet o en Windows; si sólo tienes terminal, cobra ahí lo que falta y, en la cita, contesta «Le cobramos sólo lo que faltaba». Si no lo paga, la cita sigue en pie: nadie la cancela sola.
- En la misma cita están **Quitar anticipo** (si no lo ha pagado) y **Devolver anticipo** (si ya lo pagó en línea). Si lo deja en efectivo o por transferencia, se recibe y se devuelve en el punto de venta, desde su cita.

## Si el cliente ya pagó en línea

- Si arriba de la cita dice «… sin usar · ¿Qué pasó en la caja?», todavía no se le descuenta. Contesta si falta cobrarle, si le cobraste sólo lo que faltaba, si le cobraste todo (se le regresa) o si no vino.
- Al tocar **Cancelar** o **No se presentó**, el panel dice si se le devuelve o te pregunta «¿Qué hacemos con sus $300?». El detalle está en **Configurar reservaciones avanzadas**.

## Aviso cuando reservan, cambian o cancelan una mesa en línea

Aplica a restaurantes, bares, cafeterías y otros negocios que reservan mesas.

- Cuando un cliente reserva mesa en tu página, cambia la hora o la cancela desde su liga, te llega a la campana del panel con cuántas personas son, el día y la hora. En la tablet sale en **Notificaciones** al abrirla. Si es para las próximas 24 horas, también llega por correo.
- Les llega al dueño, administradores, gerentes, recepción y cajeros que pueden ver y cambiar reservaciones.
- Si pides depósito, el aviso sale cuando el cliente ya lo pagó.
- Las citas, las clases y lo que hace tu propio equipo no mandan este aviso.
- Cada persona lo cambia en **Configuración** > **Notificaciones** > **Reservaciones** > **Reservas de mesa en línea**: puede apagarlo completo o sólo el correo.

## Operación diaria recomendada

Al inicio del día, revisa calendario, lista de reservas y lista de espera. Durante servicio, confirma cambios de estado para evitar duplicados o mesas apartadas sin seguimiento. Al cierre, revisa cancelaciones y reservas en «No se presentó» para detectar patrones de horario o canal.

Si modificas ajustes, valida inmediatamente una reserva de prueba o revisa la disponibilidad pública. Cambios en horarios, capacidad o canales online pueden afectar reservas futuras sin que el equipo lo note de inmediato.

## Cuándo pedir ayuda

Pide soporte si reservas online no muestran disponibilidad correcta, si una reserva desaparece sin cambio de estado o si el calendario muestra sobrecupo después de revisar ajustes. Incluye fecha, hora, número de personas, sucursal y canal de origen.
