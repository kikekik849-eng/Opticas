const bcrypt = require('bcryptjs');
const pool = require('../db');

async function main() {
  const password = process.env.OPTICAS_ADMIN_PASSWORD;

  if (!password || password.length < 12) {
    throw new Error('La contraseña debe tener al menos 12 caracteres.');
  }

  const [usuariosExistentes] = await pool.execute(
    'SELECT id FROM usuarios WHERE usuario = ?',
    ['Admin']
  );

  if (usuariosExistentes.length > 0) {
    throw new Error('Ya existe el usuario Admin; no se creó otro.');
  }

  const [roles] = await pool.execute(
    'SELECT id FROM roles WHERE nombre = ?',
    ['Administrador General']
  );

  if (roles.length === 0) {
    throw new Error('No existe el rol Administrador General.');
  }

  const [sucursales] = await pool.execute(
    'SELECT id FROM sucursales WHERE id = ?',
    ['SUC-001']
  );

  if (sucursales.length === 0) {
    throw new Error('No existe la sucursal Matriz SUC-001.');
  }

  const hash = await bcrypt.hash(password, 12);

  const [resultado] = await pool.execute(
    `INSERT INTO usuarios
       (usuario, password_hash, nombre, rol_id, acceso_global_sucursales, activo)
     VALUES (?, ?, ?, ?, 1, 1)`,
    ['Admin', hash, 'Administrador principal', roles[0].id]
  );

  await pool.execute(
    'INSERT INTO usuarios_sucursales (usuario_id, sucursal_id) VALUES (?, ?)',
    [resultado.insertId, 'SUC-001']
  );

  console.log('Cuenta Admin creada con contraseña cifrada.');
}

main()
  .catch((error) => {
    console.error('No se pudo crear la cuenta:', error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });