const { readdirSync } = require('node:fs');
const path = require('node:path');
const pool = require('../db');

const publicDir = path.resolve(__dirname, '../../public');
const modulePages = new Set(readdirSync(publicDir).filter(file => /^[a-z_]+\.html$/.test(file)));

async function modulosDelUsuario(userId) {
  const [rows] = await pool.execute(`
    SELECT m.archivo
    FROM usuarios u
    JOIN usuarios_modulos um ON um.usuario_id = u.id
    JOIN modulos m ON m.id = um.modulo_id
    WHERE u.id = ? AND u.activo = 1
      AND (m.archivo <> 'loggin.html' OR u.acceso_global_sucursales = 1)
    ORDER BY m.id
  `, [userId]);
  return rows.map(row => row.archivo).filter(file => modulePages.has(file));
}

async function validarPaginaModulo(req, res, next) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  let page;
  try {
    page = decodeURIComponent(req.path).slice(1).toLowerCase();
  } catch {
    return next();
  }
  if (!modulePages.has(page)) return next();
  res.set('Cache-Control', 'private, no-store');
  if (!req.session?.userId) return next();

  try {
    const allowed = await modulosDelUsuario(req.session.userId);
    if (allowed.includes(page)) return next();
    if (allowed.length) return res.redirect('/' + allowed[0]);
    if (page !== 'loggin.html') return res.redirect('/loggin.html');
    return next();
  } catch (error) {
    return next(error);
  }
}

module.exports = { modulosDelUsuario, validarPaginaModulo };
