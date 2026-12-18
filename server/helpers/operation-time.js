const timeZone = 'America/Mexico_City';
// MySQL and MariaDB accept an offset even when their named time-zone tables are empty.
const sqlTimeZone = '-06:00';
const dateTimeFormat = new Intl.DateTimeFormat('sv-SE', {
  timeZone, dateStyle: 'short', timeStyle: 'medium'
});

function operationDateTime(instant = new Date()) {
  const dateTime = dateTimeFormat.format(instant);
  const [date, time] = dateTime.split(' ');
  return { dateTime, date, time: time.slice(0, 5) };
}

module.exports = { timeZone, sqlTimeZone, operationDateTime };
