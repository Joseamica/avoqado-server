---
title: Configurar reservaciones avanzadas
description: Revisa comunicaciones, invitaciones a clientes y widget avanzado de reservaciones.
product: dashboard
category: reservaciones
featureCode: AVOQADO_RESERVATIONS
dashboardRoutes:
  - reservations/settings
  - reservations/online-booking
  - reservations/communications
  - reservations/invite-clients
  - reservations/widget-advanced
roles:
  - OWNER
  - ADMIN
  - MANAGER
  - HOST
lastVerified: 2026-12-29
sourceRepo: avoqado-web-dashboard
relatedArticles:
  - gestionar-reservaciones
  - comprar-addons-suscripciones
keywords:
  - mensajes de reservaciones
  - invitar clientes a reservar
  - widget de reservaciones
  - los clientes no reciben mensajes
  - el cliente contestó el recordatorio y no me llegó
  - el widget no muestra horarios
  - la invitación llega con datos incorrectos
  - no encuentro un ajuste de reservaciones
  - quitar el calendario de la caja
  - que el calendario salga en todas las tablets
  - dónde cambio el cobro de las clases
  - cambié la hora de una clase con reservas
  - la coach no llegó y moví la clase
  - la clienta canceló tarde y le regresó su clase
  - cambié la política de cancelación y ya tenía reservas
  - puse que nunca se devuelve y a una clienta sí le regresó su clase
  - pedí más horas para cancelar y una clienta canceló con menos
  - les llega aviso cuando muevo una clase
  - cancelé una clase y no sé si avisa
  - la clienta sin correo no se enteró de que cancelé su clase
  - a mi clienta le salió cambió lo que te devolvemos
  - cancelé la clase y una alumna que ya había llegado no recuperó su clase
  - mi clienta canceló y no le regresó su clase
  - su paquete venció y perdió la clase
  - le sale vence antes al reservar
  - no puede reservar con su paquete una clase lejana
  - no llegan los recordatorios de citas
  - recordatorio una semana antes
  - puse prepago y no cobró nada
  - la lista de espera no avisa
  - mi página dice que no recibe reservas en línea
  - mi página dice no hay servicios disponibles
  - no pueden reservar mesa en línea
  - llegaron más reservas de las que caben
  - canceló tarde y pagó depósito, me lo quedo
  - no llegó y ya había pagado
  - cancelé una cita y no sé si le devolvieron su depósito
  - no me sale quedarme con el depósito
  - perder depósito al cancelar
  - cancelé la clase, se les devuelve a todos
  - el cliente sabe que puede perder su depósito
---

## Antes de empezar

Reservaciones avanzadas cubre piezas que complementan el calendario y la lista de espera: comunicaciones, invitaciones a clientes y widget avanzado. Algunas entradas pueden aparecer como próximamente en el Dashboard; cuando eso ocurra, configura primero reservas online, reglas generales y canales disponibles.

Antes de activar comunicaciones o invitaciones, define tono, responsable y datos de contacto. Un mensaje automático puede afectar experiencia del cliente, por lo que conviene revisarlo como parte de la operación del restaurante, no solo como un ajuste técnico.

## Pasos

1. Abre **Reservaciones > Ajustes** para confirmar reglas base de capacidad, horarios y disponibilidad. La pantalla tiene tres pestañas:

   - **General**: lo que no es sólo de clases ni sólo de citas. Reservaciones en línea; intervalo entre horarios, duración por defecto y máximo por horario; anticipación y aviso mínimo; confirmación automática; **Calendario en la caja**, que muestra *Calendario* en todas las cajas de esa sucursal (si no ves este ajuste, todavía no está en tu panel); porcentaje del cupo en línea (aplica a clases y productos con cupo, no a citas); depósitos; cancelación; créditos que regresan al cancelar; lista de espera; Google Calendar y recordatorios. Si un ajuste aplica sólo a unas reservas, su ayuda (i) lo dice.
   - **Clases**: cómo se cobran las clases por defecto, y un atajo a tus clases y tus paquetes de créditos.
   - **Citas**: capacidad para citas (el ritmo del negocio o el personal disponible), si el cliente elige profesionista, los profesionistas y sus horarios, y cómo se cobran las citas.

   **Guardar Cambios** guarda lo de las tres pestañas a la vez; un punto junto al nombre de una pestaña marca que tiene cambios sin guardar. Los horarios y la asignación de profesionistas se guardan con sus propios botones.

2. Revisa **Comunicaciones** cuando la pantalla esté disponible para controlar mensajes relacionados con reservas.
3. Entra a **Reservaciones > Reservas en línea > Invitar clientes** si el local tiene habilitado el flujo de invitaciones.
4. Usa **Widget avanzado** para revisar opciones de personalización o instalación cuando esté habilitado.
5. Valida cualquier cambio con una reservación de prueba antes de publicarlo.
6. Avisa al equipo de host o gerencia si cambia un mensaje, canal o forma de reservar.

## Problemas frecuentes

Si una entrada avanzada no abre, puede seguir marcada como próximamente. Si los clientes no reciben mensajes, revisa primero datos de contacto, canal, consentimiento y estado de la reserva. Si no encuentras un ajuste, revisa las otras pestañas de **Reservaciones > Ajustes**: lo que aplica a clases y citas está en **General**, y lo que sólo usa un tipo, en **Clases** o en **Citas**. Si el widget no muestra horarios, revisa en **General** que las reservaciones en línea estén prendidas, el intervalo, la anticipación y el aviso mínimo, y en **Citas** la capacidad y los horarios de los profesionistas. Si una invitación llega con información incorrecta, revisa nombre del local, dirección y datos de contacto.

## Recordatorios, lista de espera y depósitos

Los tres están en **Reservaciones > Ajustes > General**.

- **Recordatorios:** salen por Email, WhatsApp o los dos, con la anticipación que elijas, desde 30 minutos hasta 1 semana antes. Puedes elegir varias. A la reserva que se hizo con menos anticipación que ésa ya no le toca ese recordatorio. Si la reserva cambia de fecha u hora después de que salió su recordatorio, sale otro para la fecha nueva, siempre que todavía falte esa anticipación; si sólo se movió unos 10 minutos, no se repite. **SMS (muy pronto)** todavía no se puede elegir. Si a alguien no le llegó, revisa que su reserva esté confirmada y que la reserva o la ficha del cliente tenga correo (para Email) o teléfono (para WhatsApp). Si tu cliente contesta ese WhatsApp, su respuesta no te llega: Avoqado le dice que nadie lee ese número y le da el teléfono que tengas en los datos de tu negocio. Para cambiar o cancelar, tu cliente usa el botón **Gestionar mi cita** de ese mismo mensaje.
- **Lista de espera:** la lleva tu equipo. Avoqado todavía no le avisa solo a la gente cuando se libera un lugar: llámale o escríbele a quien sigue.
- **Depósitos:** si eliges **Depósito parcial** o **Prepago total**, pon también un **Monto fijo** o un **Porcentaje** (100 % cobra el precio completo del servicio). Sin eso no se cobra nada al reservar, y al guardar sale «Elige un monto fijo o un porcentaje». Una reserva sin servicio no tiene precio: para ésas usa un monto fijo. Esto aplica a las reservas que el cliente hace en línea: a una cita que agenda tu equipo se le pide aparte, en la misma cita, con **Pedir anticipo**. Si no ves **Pedir anticipo**, todavía no está disponible en tu panel: sale en una de las próximas actualizaciones.

## Reservas de mesa en línea

Aplica a restaurantes, bares y cafeterías que no ofrecen servicios, clases ni eventos en su página de reservas y que no agendan por personal.

- **Con qué se topan:** con tus mesas y con **Máximo por horario** (**Reservaciones > Ajustes > General**). Una hora sale en línea sólo si queda una mesa donde quepa el grupo y no se ha llegado al máximo.
- **Qué mesas cuentan:** las que están dadas de alta en **Configuración > Mesas y plano** y dicen para cuántas **Personas** son. Una con **Sin dato** no cuenta.
- **Sin mesas y sin un máximo:** tu página no recibe reservas de mesa y al cliente le sale «Este negocio no recibe reservas en línea por ahora.» (o «No hay servicios disponibles»). Da de alta tus mesas o elige un **Máximo por horario**.
- **Cuánto dura una mesa:** 2 horas hasta 4 personas, 2 horas y media hasta 6 y 3 horas de 7 en adelante. Si prefieres un tiempo fijo, elígelo en **Duración de la mesa** (**Reservaciones > Ajustes > General**); si no la ves, todavía no está disponible en tu panel: sale en una de las próximas actualizaciones. Con tu página prendida, las mesas libres que ve tu equipo se cuentan igual.
- **Hasta qué hora se puede llegar:** hasta una hora antes de que cierres ese día.
- **Quien llega sin reservar:** tu página y la lista de mesas libres de tu calendario saben que esa mesa está ocupada si abres su cuenta en el punto de venta en cuanto se siente. Si no abres cuentas por mesa, sube **Aviso mínimo** a 2 horas.
- **Grupos grandes:** en línea sólo caben grupos hasta tu mesa más grande. Si juntas mesas, apúntalos tú desde el Dashboard o el punto de venta.
- **Tu equipo sí puede apuntar de más:** al crear la reservación en el Dashboard, escribe la hora aunque no salga en **Horarios disponibles** y toca **Guardar así**.

## Si cancela o no llega alguien que pagó al reservar

**Lo que ves tú, en la reservación:**

- **La cancelas a tiempo:** la ventana dice «Se le devuelven $300 a su tarjeta.» y se le devuelve todo.
- **La cancelas tarde:** si faltan menos horas que tus **Horas mínimas antes** y **Perder depósito al cancelar** está prendido (**Ajustes > General**), pregunta «¿Qué hacemos con sus $300?»: **Se le devuelven** o **El negocio se los queda**. Con ese ajuste apagado, se le devuelve siempre que canceles antes de la hora de la cita.
- **La cancelas ya empezada:** siempre pregunta, y agrega **Sí vino: ya se los descontamos**, por si en la caja ya le restaste ese dinero.
- **No llegó:** al tocar **No se presentó** eliges si se le devuelve o te lo quedas, esté como esté ese ajuste. Avoqado no se queda con nada solo: mientras nadie conteste, queda sin decidir y la pregunta sigue arriba de la reservación. Si ya había pagado todo al reservar, no pregunta y sigue «Pagado».
- **No te deja decidir:** hace falta el permiso para cancelar reservaciones. Sin él dice «Pide a un gerente que conteste». En la tablet y en Windows no se pregunta: contéstalo en el panel.
- **«La cita cambió de hora. Revísala antes de decir qué hacemos con su dinero.»:** alguien la movió mientras contestabas y no se guardó nada. Vuelve a abrirla y contesta con la hora nueva.
- **Te lo quedaste y se lo quieres regresar:** en **Depósito**, toca **Devolver depósito**. Una devolución no se puede deshacer.
- **Sí vino, pero la marcaste «No se presentó»:** si la pregunta sigue arriba, toca **Sí vino** y di qué pasó en la caja. Si no, toca **Sí llegó**.
- **¿Ya se le devolvió?** En **Depósito**, «En proceso: se termina sola» quiere decir que ya se pidió, y «Reembolsado», que ya quedó.

**Lo que ve el cliente, en tu página de reservas:**

- Antes de pagar lee, con tus horas y su importe, «Si cancelas con menos de 2 h o no asistes, el negocio puede quedarse con los $300.». Con **Perder depósito al cancelar** apagado, sólo dice «Si no asistes, el negocio puede quedarse con los $300.». Ya pagado, la misma línea sale en «Tu Reservación» sin la cifra: «…el negocio puede quedarse con tu pago.».
- Pasado tu plazo, ya no puede cancelar desde ahí: te lo pide y la cancelas tú.
- Al final lee qué pasó: «El negocio se quedó con tu depósito.», «Devolución del depósito en proceso» o «El negocio todavía no decide qué pasa con tu depósito.». Si se lo devuelves o te lo quedas, también le llega un correo; si no dejó correo, avísale tú.

## Si cambias tu política de cancelación y ya tienes reservas

Lo que cambies en **Ajustes > General**, en **Cancelación** y en **Reembolso de créditos al cancelar**, vale para las reservas que se hagan desde ese momento.

- **Quien ya había reservado conserva la política que tenías ese día:** hasta cuándo puede cancelar o cambiar su reserva, si su clase regresa al paquete, si puede perder su depósito y qué pasa si no llega. Por ejemplo, si reservó cuando su clase regresaba cancelando 12 horas antes y luego pusiste **Nunca devolver**, si cancela a tiempo sí le regresa. Es igual si cancela ella o la cancelas tú, y también si la cambian de clase. Si la inscribiste tú en los últimos 15 minutos y la cancelas, su clase regresa siempre: se toma como corregir un error.
- **Si la política nueva le conviene igual o más en todo,** le aplica la nueva. Si mejora una cosa y empeora otra, conserva la suya completa.
- Su liga le dice si todavía puede cancelar o cambiar, y cuántas clases recupera si cancela en ese momento, con la política que le toca a ella.
- Cuenta para los cambios que hagas desde enero de 2027. Los de antes no quedaron guardados: a esas reservas les aplica la que tenías puesta en ese momento.

## Si mueves o cancelas una clase que ya tiene reservas

Una clase se cambia o se cancela en **Reservaciones > Calendario**: abre la clase y cambia su hora, o toca **Cancelar clase**.

- **Cambias la hora de inicio y la nueva hora todavía no llega** (también si la clase ya había empezado y la corres porque la coach no llegó): cada clienta con reserva confirmada recibe un correo y un WhatsApp con la hora de antes, la nueva y la liga de su reserva. Desde ese momento y hasta que empiece la clase, cancelar o cambiarse a otra clase no le cuesta a la clienta, aunque tu regla de cancelación diga otra cosa: la clase regresa a su paquete (si su paquete sigue vigente; ver abajo) y su depósito no se retiene, porque el cambio lo hiciste tú. Si no dejas que la clienta cancele o cambie desde su liga (**Ajustes > General**), el aviso le pide comunicarse con el negocio.
- **Cambias sólo la hora de fin o el cupo, o pasas la clase a una hora que ya pasó:** no se manda aviso y sigue tu regla normal de cancelación.
- **Cancelas la clase completa:** cada clienta recibe el aviso de cancelación por correo y por WhatsApp, por el medio que tenga (si sólo dejó su teléfono, le llega por WhatsApp), con un botón para reservar otro horario, y sus clases regresan a su paquete si sigue vigente. A quien pagó en línea se le devuelve solo a su tarjeta, también a quien no se presentó si tú no te habías quedado con su pago; antes de confirmar, la ventana dice cuánto y de cuántas reservas, y al terminar sale «Se pidió devolver $500 en total de 2 reservas pagadas en línea.». Si dice «En esta cancelación no se pidió ninguna devolución: revisa cómo quedó cada reserva.», otra persona pudo cancelarla antes: abre cada reserva y mira **Depósito**. Las que ya registraron su llegada no se cancelan: su asistencia se queda, no recuperan su clase ni su pago y no reciben el aviso.
- **Cancelas o quitas a una sola clienta de su reservación** (en **Reservaciones**, o quitándola de la clase): ella también recibe el aviso de cancelación por correo y por WhatsApp, por el medio que tenga. Si cancela ella desde su liga, no se le manda otro aviso. Si pagó en línea y te quedas con ese dinero, el aviso sólo le llega por correo.
- **Si el paquete de la clienta ya venció** (por ejemplo, pospusiste la clase a una fecha después de su vencimiento), la clase no regresa a ese paquete: un paquete vencido ya no sirve. En su liga, antes de cancelar, le sale «Tu paquete ya venció: si cancelas, pierdes el crédito de esta reserva.» con «Cámbiala a otra fecha.»: cambiarse a otra clase sí lo puede hacer sin costo. Si no dejas cambiar desde la liga, le pide escribirle al estudio. Si cancelaste tú la clase completa y su paquete ya venció, resérvale otra clase desde **Reservaciones > Calendario** sin cobrarle.
- **Ningún paquete paga una clase o cita que empieza cuando él ya venció** (el Ilimitado ya funcionaba así). Al reservar, el paquete sale con «Vence antes» y no se puede elegir; si los paquetes a la venta tampoco alcanzan esa fecha, le sale «Los paquetes a la venta vencen antes de este horario. Elige uno más cercano.».
- Las socias que reservaron con TotalPass o Wellhub no reciben estos avisos de Avoqado.
- Si la clienta no cancela y no llega, aplica tu regla de «No se presentó» como siempre. Lo que pagó en línea lo decide una persona.
- Si la clienta abre «Cancelar Reservación» en su liga y, antes de confirmar, empieza la clase o pasa tu plazo de devolución, no se cancela con menos de lo que le prometía: le sale «Cambió lo que te devolvemos si cancelas ahora… Revisa y vuelve a intentarlo.» y su liga le enseña lo que se devolvería ahora. Si vuelve a confirmar, se cancela con eso.

## Checklist antes de publicar

Confirma horario de reservación, capacidad, reglas de cancelación, tolerancia, mensajes de confirmación y datos visibles al cliente. Si instalas un widget en un sitio externo, prueba desde escritorio y teléfono, usando una fecha real y un número de personas válido.

Cuando uses invitaciones, segmenta con cuidado. No envíes una campaña masiva sin confirmar que el enlace, disponibilidad y mensaje final están listos. El objetivo es traer clientes al flujo correcto, no saturar al equipo con dudas.

## Cuándo pedir ayuda

Pide soporte si una comunicación automática se envía con datos incorrectos, si el widget avanzado no aparece después de activarlo o si las invitaciones fallan para varios clientes. Incluye venue, canal, fecha de prueba, captura del ajuste y ejemplo del mensaje recibido.
