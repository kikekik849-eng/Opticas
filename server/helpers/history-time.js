const { operationDateTime } = require('./operation-time');

function routeHistoryTimes(route) {
  const created = route.fecha_creacion_iso;
  const dispatched = route.fecha_despacho_iso;
  const received = route.fecha_recepcion_iso;
  // El folio guarda la hora UTC en que se creó la ruta, incluso en registros anteriores al cambio de zona SQL.
  const stamp = route.folio.match(/^RUT-(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-/);
  if (!stamp || !created) return { created, dispatched, received };

  const [, year, month, day, hour, minute, second] = stamp;
  const folioTime = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
  const storedTime = Date.parse(created + 'Z');
  // Una fecha de creación muy próxima al folio en UTC indica que se guardó con la zona anterior.
  if (!Number.isFinite(folioTime) || !Number.isFinite(storedTime) || Math.abs(storedTime - folioTime) > 60_000)
    return { created, dispatched, received };

  const dispatchTime = Date.parse(dispatched + 'Z');
  const initialDispatch = dispatchTime >= storedTime && dispatchTime - storedTime <= 60_000;
  const receiptTime = Date.parse(received + 'Z');
  const localCreated = operationDateTime(new Date(storedTime)).dateTime.replace(' ', 'T');
  const localCreatedTime = Date.parse(localCreated + 'Z');
  const correctedDispatch = dispatchTime - (storedTime - localCreatedTime);
  const invertedReceipt = receiptTime < dispatchTime && correctedDispatch >= localCreatedTime && correctedDispatch <= receiptTime;
  // Una inversión comprobable también permite reconocer un despacho posterior guardado en UTC.
  return {
    created: localCreated,
    dispatched: initialDispatch || invertedReceipt ? new Date(correctedDispatch).toISOString().slice(0, 19) : dispatched,
    received
  };
}

module.exports = { routeHistoryTimes };
