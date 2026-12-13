const express = require('express');
const bcrypt = require('bcryptjs');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');
const { findExistingReferences } = require('../helpers/references');

const router = express.Router();

router.use(requireAuth, requireModule('loggin.html'));

router.use((req, res, next) => {
  if (!req.authUser.acceso_global_sucursales) {
    return res.status(403).json({
      error: 'Por ahora solo un administrador global puede gestionar usuarios.'
    });
  }

  return next();
});

async function prepararUsuario(body, actorId, actorGlobal, requierePassword) {
  const user = typeof body.user === 'string' ? body.user.trim() : '';
  const nombre = typeof body.nombre === 'string' ? body.nombre.trim() : '';
  const role = typeof body.role === 'string' ? body.role.trim() : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (!user || user.length > 80) {
    return { error: 'El usuario debe tener entre 1 y 80 caracteres.', status: 400 };
  }

  if (!role || role.length > 100) {
    return { error: 'Selecciona un rol válido.', status: 400 };
  }

  if (nombre.length > 160) {
    return { error: 'El nombre no puede superar 160 caracteres.', status: 400 };
  }

  if (requierePassword && !password) {
    return { error: 'La contraseña es obligatoria.', status: 400 };
  }

  if (password && (
    password.length < 12 ||
    Buffer.byteLength(password, 'utf8') > 72
  )) {
    return {
      error: 'La contraseña debe tener al menos 12 caracteres y máximo 72 bytes.',
      status: 400
    };
  }

  if (!Array.isArray(body.modulos) ||
      body.modulos.some((item) => typeof item !== 'string')) {
    return { error: 'La lista de módulos no es válida.', status: 400 };
  }

  const modulos = [...new Set(body.modulos.map((item) => item.trim()).filter(Boolean))];

  if (modulos.length !== body.modulos.length) {
    return { error: 'La lista de módulos contiene valores inválidos o repetidos.', status: 400 };
  }

  const [roles] = await pool.execute(
    'SELECT id, nombre FROM roles WHERE nombre = ? LIMIT 1',
    [role]
  );

  if (roles.length === 0) {
    return { error: 'El rol seleccionado no existe.', status: 400 };
  }

  const sucursalSolicitada =
    typeof body.sucursalId === 'string' ? body.sucursalId.trim() : '';

  const global =
    sucursalSolicitada.toUpperCase() === 'ALL' ||
    roles[0].nombre === 'Administrador General';

  if (global && !actorGlobal) {
    return {
      error: 'No puedes asignar acceso global a sucursales.',
      status: 403
    };
  }

  let sucursalId = null;

  if (!global) {
    const [branches] = await pool.execute(
      `SELECT id
       FROM sucursales
       WHERE id = ? AND estatus = 'Activa'
       LIMIT 1`,
      [sucursalSolicitada]
    );

    if (branches.length === 0) {
      return { error: 'La sucursal seleccionada no existe o está inactiva.', status: 400 };
    }

    sucursalId = branches[0].id;
  }

  let modulosValidos = [];

  if (modulos.length > 0) {
    const placeholders = modulos.map(() => '?').join(',');

    const [foundModules] = await pool.execute(
      `SELECT id, archivo
       FROM modulos
       WHERE archivo IN (${placeholders})`,
      modulos
    );

    if (foundModules.length !== modulos.length) {
      return { error: 'Uno o más módulos no existen.', status: 400 };
    }

    const [actorModules] = await pool.execute(
      `SELECT m.archivo
       FROM usuarios_modulos AS um
       JOIN modulos AS m ON m.id = um.modulo_id
       WHERE um.usuario_id = ?`,
      [actorId]
    );

    const allowedModules = new Set(actorModules.map((item) => item.archivo));

    if (modulos.some((archivo) => !allowedModules.has(archivo))) {
      return {
        error: 'No puedes asignar módulos que no tienes permitidos.',
        status: 403
      };
    }

    modulosValidos = foundModules;
  }

  const passwordHash = password ? await bcrypt.hash(password, 12) : null;

  return {
    user,
    nombre: nombre || null,
    roleId: roles[0].id,
    global,
    sucursalId,
    modulos: modulosValidos,
    passwordHash
  };
}

async function reemplazarPermisos(connection, userId, data) {
  await connection.execute(
    'DELETE FROM usuarios_modulos WHERE usuario_id = ?',
    [userId]
  );

  await connection.execute(
    'DELETE FROM usuarios_sucursales WHERE usuario_id = ?',
    [userId]
  );

  if (!data.global) {
    await connection.execute(
      `INSERT INTO usuarios_sucursales (usuario_id, sucursal_id)
       VALUES (?, ?)`,
      [userId, data.sucursalId]
    );
  }

  for (const module of data.modulos) {
    await connection.execute(
      `INSERT INTO usuarios_modulos (usuario_id, modulo_id)
       VALUES (?, ?)`,
      [userId, module.id]
    );
  }
}

router.get('/roles', async (req, res, next) => {
  try {
    const [roles] = await pool.execute(
      'SELECT id, nombre, descripcion FROM roles ORDER BY nombre'
    );

    res.json({ ok: true, roles });
  } catch (error) {
    next(error);
  }
});

router.get('/branches', async (req, res, next) => {
  try {
    const [branches] = await pool.execute(
      `SELECT id, clave, nombre
       FROM sucursales
       WHERE estatus = 'Activa'
       ORDER BY es_matriz DESC, nombre`
    );
    res.json({ ok: true, sucursales: branches });
  } catch (error) {
    next(error);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const [users] = await pool.execute(
      `SELECT
         u.id, u.usuario, u.nombre, u.acceso_global_sucursales, u.activo,
         r.nombre AS rol
       FROM usuarios AS u
       JOIN roles AS r ON r.id = u.rol_id
       ORDER BY u.usuario`
    );

    const result = [];

    for (const user of users) {
      const [modules] = await pool.execute(
        `SELECT m.archivo
         FROM usuarios_modulos AS um
         JOIN modulos AS m ON m.id = um.modulo_id
         WHERE um.usuario_id = ?
         ORDER BY m.id`,
        [user.id]
      );

      let branches;

      if (user.acceso_global_sucursales) {
        [branches] = await pool.execute(
          `SELECT id, clave, nombre
           FROM sucursales
           WHERE estatus = 'Activa'
           ORDER BY es_matriz DESC, nombre`
        );
      } else {
        [branches] = await pool.execute(
          `SELECT s.id, s.clave, s.nombre
           FROM usuarios_sucursales AS us
           JOIN sucursales AS s ON s.id = us.sucursal_id
           WHERE us.usuario_id = ? AND s.estatus = 'Activa'
           ORDER BY s.es_matriz DESC, s.nombre`,
          [user.id]
        );
      }

      const global = Boolean(user.acceso_global_sucursales);

      result.push({
        id: Number(user.id),
        user: user.usuario,
        nombre: user.nombre,
        role: user.rol,
        accesoGlobalSucursales: global,
        activo: Boolean(user.activo),
        sucursalId: global ? 'ALL' : (branches[0]?.id || null),
        sucursalNombre: global
          ? 'Todas las Sucursales'
          : (branches[0]?.nombre || null),
        sucursales: branches,
        modulos: modules.map((module) => module.archivo)
      });
    }

    res.json({ ok: true, users: result });
  } catch (error) {
    next(error);
  }
});

router.post('/', async (req, res, next) => {
  let connection;

  try {
    const data = await prepararUsuario(
      req.body || {},
      req.authUser.id,
      Boolean(req.authUser.acceso_global_sucursales),
      true
    );

    if (data.error) {
      return res.status(data.status).json({ error: data.error });
    }

    connection = await pool.getConnection();
    await connection.beginTransaction();

    const [existing] = await connection.execute(
      'SELECT id FROM usuarios WHERE usuario = ?',
      [data.user]
    );

    if (existing.length > 0) {
      await connection.rollback();
      return res.status(409).json({ error: 'Ese nombre de usuario ya existe.' });
    }

    const [created] = await connection.execute(
      `INSERT INTO usuarios
         (usuario, password_hash, nombre, rol_id, acceso_global_sucursales, activo)
       VALUES (?, ?, ?, ?, ?, 1)`,
      [
        data.user,
        data.passwordHash,
        data.nombre,
        data.roleId,
        data.global ? 1 : 0
      ]
    );

    await reemplazarPermisos(connection, created.insertId, data);
    await connection.commit();

    res.status(201).json({
      ok: true,
      id: Number(created.insertId),
      user: data.user
    });
  } catch (error) {
    if (connection) await connection.rollback();

    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Ese nombre de usuario ya existe.' });
    }

    next(error);
  } finally {
    if (connection) connection.release();
  }
});

router.put('/:id', async (req, res, next) => {
  let connection;

  try {
    const userId = Number(req.params.id);

    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: 'El identificador no es válido.' });
    }

    const [targets] = await pool.execute(
      'SELECT id, usuario FROM usuarios WHERE id = ?',
      [userId]
    );

    if (targets.length === 0) {
      return res.status(404).json({ error: 'No se encontró el usuario.' });
    }

    if (targets[0].usuario.toLowerCase() === 'admin') {
      return res.status(403).json({
        error: 'La cuenta principal Admin no se modifica desde esta pantalla.'
      });
    }

    const data = await prepararUsuario(
      req.body || {},
      req.authUser.id,
      Boolean(req.authUser.acceso_global_sucursales),
      false
    );

    if (data.error) {
      return res.status(data.status).json({ error: data.error });
    }

    const [duplicates] = await pool.execute(
      'SELECT id FROM usuarios WHERE usuario = ? AND id <> ?',
      [data.user, userId]
    );

    if (duplicates.length > 0) {
      return res.status(409).json({ error: 'Ese nombre de usuario ya existe.' });
    }

    const activo = req.body?.activo === false ? 0 : 1;

    connection = await pool.getConnection();
    await connection.beginTransaction();

    if (data.passwordHash) {
      await connection.execute(
        `UPDATE usuarios
         SET usuario = ?, nombre = ?, rol_id = ?,
             acceso_global_sucursales = ?, activo = ?, password_hash = ?
         WHERE id = ?`,
        [
          data.user, data.nombre, data.roleId, data.global ? 1 : 0,
          activo, data.passwordHash, userId
        ]
      );
    } else {
      await connection.execute(
        `UPDATE usuarios
         SET usuario = ?, nombre = ?, rol_id = ?,
             acceso_global_sucursales = ?, activo = ?
         WHERE id = ?`,
        [
          data.user, data.nombre, data.roleId, data.global ? 1 : 0,
          activo, userId
        ]
      );
    }

    await reemplazarPermisos(connection, userId, data);
    await connection.commit();

    res.json({ ok: true, id: userId, user: data.user });
  } catch (error) {
    if (connection) await connection.rollback();

    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ error: 'Ese nombre de usuario ya existe.' });
    }

    next(error);
  } finally {
    if (connection) connection.release();
  }
});

router.delete('/:id', async (req, res, next) => {
  let connection;

  try {
    const userId = Number(req.params.id);

    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return res.status(400).json({ error: 'El identificador no es válido.' });
    }

    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [targets] = await connection.execute(
      'SELECT id, usuario FROM usuarios WHERE id = ? FOR UPDATE',
      [userId]
    );

    if (targets.length === 0) {
      await connection.rollback();
      return res.status(404).json({ error: 'No se encontró el usuario.' });
    }

    if (
      targets[0].usuario.toLowerCase() === 'admin' ||
      userId === Number(req.authUser.id)
    ) {
      await connection.rollback();
      return res.status(403).json({
        error: 'No puedes eliminar ni desactivar la cuenta Admin ni tu propia cuenta.'
      });
    }

    const relatedTable = await findExistingReferences(
      connection,
      'usuarios',
      userId,
      ['usuarios_modulos', 'usuarios_sucursales']
    );

    if (relatedTable) {
      await connection.execute(
        'UPDATE usuarios SET activo = 0 WHERE id = ?',
        [userId]
      );
      await connection.commit();
      return res.json({
        ok: true,
        id: userId,
        deleted: false,
        activo: false,
        motivo: 'El usuario tiene registros relacionados y se conservó inactivo.'
      });
    }

    await connection.execute('DELETE FROM usuarios WHERE id = ?', [userId]);
    await connection.commit();

    res.json({ ok: true, id: userId, deleted: true, activo: false });
  } catch (error) {
    if (connection) await connection.rollback();
    next(error);
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;
