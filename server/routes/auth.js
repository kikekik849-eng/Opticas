const express = require('express');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const pool = require('../db');
const { modulosDelUsuario } = require('../helpers/module-access');

const router = express.Router();

const limitarIntentosLogin = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos. Intenta de nuevo más tarde.' }
});

async function cargarPerfil(usuarioId) {
  const [usuarios] = await pool.execute(
    `SELECT
       u.id,
       u.usuario,
       u.nombre,
       u.acceso_global_sucursales,
       u.activo,
       r.nombre AS rol
     FROM usuarios AS u
     JOIN roles AS r ON r.id = u.rol_id
     WHERE u.id = ? AND u.activo = 1`,
    [usuarioId]
  );

  if (usuarios.length === 0) return null;

  const usuario = usuarios[0];

  const modulos = await modulosDelUsuario(usuarioId);

  let sucursales;

  if (usuario.acceso_global_sucursales) {
    [sucursales] = await pool.execute(
      `SELECT id, clave, nombre, es_matriz, estatus, direccion, telefono,
              encargado, horario, prefijo_nota
       FROM sucursales
       WHERE estatus = 'Activa'
       ORDER BY es_matriz DESC, nombre`
    );
  } else {
    [sucursales] = await pool.execute(
      `SELECT s.id, s.clave, s.nombre, s.es_matriz, s.estatus, s.direccion,
              s.telefono, s.encargado, s.horario, s.prefijo_nota
       FROM usuarios_sucursales AS us
       JOIN sucursales AS s ON s.id = us.sucursal_id
       WHERE us.usuario_id = ? AND s.estatus = 'Activa'
       ORDER BY s.es_matriz DESC, s.nombre`,
      [usuarioId]
    );
  }

  const global = Boolean(usuario.acceso_global_sucursales);

  return {
    id: Number(usuario.id),
    user: usuario.usuario,
    nombre: usuario.nombre,
    role: usuario.rol,
    accesoGlobalSucursales: global,
    sucursalId: global ? 'ALL' : (sucursales[0]?.id || null),
    sucursalNombre: global
      ? 'Todas las Sucursales'
      : (sucursales[0]?.nombre || null),
    sucursales: sucursales.map((sucursal) => ({
      id: sucursal.id,
      clave: sucursal.clave,
      nombre: sucursal.nombre,
      esMatriz: Boolean(sucursal.es_matriz),
      estatus: sucursal.estatus,
      direccion: sucursal.direccion || '',
      telefono: sucursal.telefono || '',
      encargado: sucursal.encargado || '',
      horario: sucursal.horario || '',
      prefijoNota: sucursal.prefijo_nota || 'NOTA'
    })),
    modulos
  };
}

function regenerarSesion(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((error) => {
      if (error) return reject(error);
      resolve();
    });
  });
}

function guardarSesion(req) {
  return new Promise((resolve, reject) => {
    req.session.save((error) => {
      if (error) return reject(error);
      resolve();
    });
  });
}

router.post('/login', limitarIntentosLogin, async (req, res, next) => {
  try {
    const username =
      typeof req.body?.username === 'string' ? req.body.username.trim() : '';

    const password =
      typeof req.body?.password === 'string' ? req.body.password : '';

    if (
      !username ||
      !password ||
      username.length > 80 ||
      Buffer.byteLength(password, 'utf8') > 72
    ) {
      return res.status(400).json({ error: 'Revisa el usuario y la contraseña.' });
    }

    const [usuarios] = await pool.execute(
      `SELECT id, password_hash
       FROM usuarios
       WHERE usuario = ? AND activo = 1
       LIMIT 1`,
      [username]
    );

    if (usuarios.length === 0) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
    }

    const cuenta = usuarios[0];
    const contraseñaValida = await bcrypt.compare(password, cuenta.password_hash);

    if (!contraseñaValida) {
      return res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
    }

    const perfil = await cargarPerfil(cuenta.id);

    if (!perfil) {
      return res.status(401).json({ error: 'La cuenta está desactivada.' });
    }
    if (!perfil.modulos.length) {
      return res.status(403).json({ error: 'Tu usuario no tiene módulos disponibles. Pide al administrador que revise tus permisos.' });
    }

    await regenerarSesion(req);
    req.session.userId = Number(cuenta.id);
    await guardarSesion(req);

    const solicitado = typeof req.body?.modulo === 'string' ? req.body.modulo.toLowerCase() : '';
    const moduloInicio = perfil.modulos.includes(solicitado) ? solicitado : perfil.modulos[0];
    res.json({ ok: true, user: perfil, moduloInicio });
  } catch (error) {
    next(error);
  }
});

router.get('/me', async (req, res, next) => {
  try {
    if (!req.session.userId) {
      return res.status(401).json({ error: 'Inicia sesión para continuar.' });
    }

    const perfil = await cargarPerfil(req.session.userId);

    if (!perfil) {
      req.session.destroy(() => {});
      res.clearCookie('opticas.sid', {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: false
      });

      return res.status(401).json({ error: 'La cuenta ya no está activa.' });
    }

    res.json({ ok: true, user: perfil });
  } catch (error) {
    next(error);
  }
});

router.post('/logout', (req, res, next) => {
  req.session.destroy((error) => {
    if (error) return next(error);

    res.clearCookie('opticas.sid', {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: false
    });

    res.json({ ok: true });
  });
});

module.exports = router;
