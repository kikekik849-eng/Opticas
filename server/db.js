const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const mysql = require('mysql2');
const { sqlTimeZone } = require('./helpers/operation-time');

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  allowPublicKeyRetrieval: true,
  database: process.env.DB_NAME,
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  timezone: sqlTimeZone,
  charset: 'utf8mb4'
});

pool.on('connection', connection => {
  connection.query('SET SESSION time_zone = ?', [sqlTimeZone], error => {
    if (!error) return;
    console.error('No se pudo configurar la zona horaria de la conexión SQL:', error.code);
    connection.destroy();
  });
});

module.exports = pool.promise();
