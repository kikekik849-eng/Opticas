const pool = require('../db');

async function requireAuth(req, res, next) {
  try {
    const userId = req.session?.userId;

    if (!userId) {
      return res.status(401).json({ error: 'Inicia sesión para continuar.' });
    }

    const [users] = await pool.execute(
      `SELECT id, usuario, rol_id, acceso_global_sucursales, activo
       FROM usuarios
       WHERE id = ? AND activo = 1`,
      [userId]
    );

    if (users.length === 0) {
      req.session.destroy(() => {});
      res.clearCookie('opticas.sid', {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: false
      });

      return res.status(401).json({ error: 'La sesión ya no es válida.' });
    }

    req.authUser = users[0];
    return next();
  } catch (error) {
    return next(error);
  }
}

function requireModule(archivo) {
  return async function (req, res, next) {
    try {
      const [permissions] = await pool.execute(
        `SELECT 1
         FROM usuarios_modulos AS um
         JOIN modulos AS m ON m.id = um.modulo_id
         WHERE um.usuario_id = ? AND m.archivo = ?
         LIMIT 1`,
        [req.authUser.id, archivo]
      );

      if (permissions.length === 0) {
        return res.status(403).json({
          error: 'No tienes permiso para este módulo.'
        });
      }

      return next();
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = { requireAuth, requireModule };