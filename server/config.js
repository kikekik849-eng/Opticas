const path = require('node:path');
// Las variables del panel tienen prioridad sobre el archivo local.
require('dotenv').config({ path: path.join(__dirname, '.env') });
const production = process.env.NODE_ENV === 'production';
const secure = process.env.COOKIE_SECURE === undefined
  ? production : process.env.COOKIE_SECURE === 'true';
const cookieOptions = { path: '/', httpOnly: true, sameSite: 'lax', secure };
const missingDatabaseVariables = ['DB_HOST', 'DB_USER', 'DB_NAME']
  .filter(name => !process.env[name]?.trim());
module.exports = { production, cookieOptions, missingDatabaseVariables };
