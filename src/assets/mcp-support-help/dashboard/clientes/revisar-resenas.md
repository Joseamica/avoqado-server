---
title: Revisar reseñas
description: Consulta las calificaciones y los comentarios de tus clientes, y escribe la pregunta que ven al terminar de pagar.
product: dashboard
category: clientes
featureCode: AVOQADO_REVIEWS
dashboardRoutes:
  - reviews
roles:
  - OWNER
  - ADMIN
  - MANAGER
lastVerified: 2026-12-25
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - gestionar-clientes
keywords:
  - reseñas
  - calificaciones de clientes
  - comentarios de clientes
  - no aparecen las reseñas
  - falta una reseña
  - no puedo responder una reseña
  - sólo salen las reseñas de la última semana
  - reseñas de otro mes
  - cambiar la pregunta de las estrellas
  - no salen las estrellas
  - ya no pide la calificación antes de cobrar
  - calificación en la pantalla del cliente
  - mandar a mis clientes a google
  - reseñas en google con 5 estrellas
---

## Antes de empezar

Reseñas sirve para dar seguimiento a comentarios y calificaciones de clientes. Antes de escalar un caso, revisa el contexto: fecha, fuente, calificación, comentario y si hay una visita o pedido relacionado.

Si las reseñas vienen de una integración externa, como Google, la sincronización puede depender de que la integración esté conectada en configuración.

## Pasos

1. Abre **Clientes > Reseñas**.
2. Toca las fechas de arriba y elige el período. Los atajos, como **Últimos 7 días**, se aplican solos; si marcas los días a mano, toca **Aplicar**. Al entrar enseña el último año, y los días son completos, de medianoche a medianoche.
3. Revisa **Total de Reseñas**, **Calificación Promedio**, **Distribución** y **Sentimiento**: cuentan todas las reseñas del período, no sólo las que ves en la página.
4. Para encontrar las que necesitan seguimiento, filtra por estrellas o por sentimiento, busca una palabra del comentario o cambia **Ordenar por**. Los totales también cambian con los filtros.
5. La lista va de 20 en 20: toca **Siguiente** para ver las demás. Cada tarjeta ya trae la fecha, la fuente, las estrellas y el comentario.
6. Si corresponde, coordina la acción con el equipo y usa lo que se repite para detectar problemas de servicio, tiempos o producto.

## Dónde califica tu cliente

Las estrellas salen cuando tu cliente ya pagó, nunca antes de cobrar, y no detienen el siguiente cobro:

- **En la terminal**, junto al QR del ticket.
- **En la pantalla del cliente** de la caja, si tu caja tiene una segunda pantalla que el cliente puede tocar.
- **En su ticket digital**, cuando lo abre en su celular. Necesita el plan Pro o uno mayor.

Con 1 a 3 estrellas se le pregunta qué puedes mejorar. Con 5, si ya pusiste tu liga de Google, se le lleva a dejarte una reseña ahí. Cada cobro se califica una sola vez.

Esto aplica desde la versión 2.25.4 de la terminal y la 2.25.88 del punto de venta. En una versión anterior, las estrellas salen antes de cobrar.

## Cambiar la pregunta

1. En **Reseñas**, toca **Configuración**.
2. Escribe en **Tu pregunta** (hasta 60 caracteres) y toca **Guardar**. Si la dejas vacía, sale «¿Cómo te atendimos?».
3. Si ahí mismo ves **Poner mi liga de Google**, tócalo y pega la liga de tu negocio para que las 5 estrellas lleguen a Google.

Tu pregunta sale en la pantalla del cliente y en el ticket digital; la terminal siempre dice «¿Cómo te atendimos?». Escribir la tuya necesita el plan Pro o uno mayor. Por ahora es una sola pregunta.

## Problemas frecuentes

Si no salen las estrellas, revisa en este orden:

- Que ese aparato tenga prendido **Pedir calificación** (en la caja: **Más > Ajustes > Cobro > Propinas**). Los aparatos nuevos de tiendas, cafeterías y otros giros de mostrador nacen sin preguntar: préndelo en cada uno.
- En la caja, que tenga pantalla para el cliente y que en **Más > Pantalla del cliente** esté prendido **El cliente elige propina y calificación**. Con una sola pantalla no se pregunta.
- Que hubiera internet al cobrar: una venta guardada sin conexión no pide estrellas.
- En el ticket digital, que tu plan sea Pro o mayor.

Si no aparecen reseñas o faltan algunas, revisa primero las fechas de arriba, los filtros (**Resetear** los quita) y la sucursal. Si la que falta viene de una fuente externa, espera la sincronización o revísala ahí. Por ahora el panel no tiene botón para responder reseñas: contesta al cliente por otro canal. Si una reseña negativa se repite, documenta el patrón y revisa operación antes de responder de forma genérica.

Para seguimiento, registra quién tomó el caso, qué acción se hará y si se necesita contactar al cliente por otro canal.

## Flujo recomendado de seguimiento

Clasifica las reseñas en tres grupos: informativas, urgentes y recurrentes. Las informativas ayudan a entender percepción general; las urgentes requieren contacto; las recurrentes indican un problema operativo que conviene revisar con gerencia.

Antes de responder, evita prometer compensaciones o cambios que el equipo no pueda cumplir. Si la reseña menciona fecha, mesa, producto o empleado, busca contexto en pedidos o reservaciones antes de contestar.

## Cuándo pedir ayuda

Escala si una integración deja de sincronizar o si una reseña contiene información sensible que requiere manejo cuidadoso. Incluye fuente, sucursal, fecha y captura del comentario.
