const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireModule('ventas.html'));
let gastoAnulacionDisponible;

async function hasExpenseCancellationSchema() {
  if (gastoAnulacionDisponible !== undefined) return gastoAnulacionDisponible;
  const [rows] = await pool.execute(
    `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='gastos' AND COLUMN_NAME='estado'`
  );
  gastoAnulacionDisponible = Number(rows[0].total) > 0;
  return gastoAnulacionDisponible;
}

async function authorizedBranch(connection, user, branchId) {
  const [rows] = user.acceso_global_sucursales
    ? await connection.execute("SELECT id,nombre FROM sucursales WHERE id=? AND estatus='Activa'", [branchId])
    : await connection.execute(
      `SELECT s.id,s.nombre FROM sucursales s JOIN usuarios_sucursales us ON us.sucursal_id=s.id
       WHERE us.usuario_id=? AND s.id=? AND s.estatus='Activa'`, [user.id, branchId]
    );
  return rows[0] || null;
}

async function ensureCashBox(connection, branchId) {
  const [rows] = await connection.execute(
    'SELECT id FROM cajas WHERE sucursal_id=? AND activa=1 ORDER BY id LIMIT 1 FOR UPDATE', [branchId]
  );
  if (rows[0]) return rows[0].id;
  const [created] = await connection.execute(
    "INSERT INTO cajas (sucursal_id,codigo,nombre,activa) VALUES (?,'CAJA-01','Caja general',1)", [branchId]
  );
  return created.insertId;
}

async function ensureOpenClose(connection, cashId) {
  const [rows] = await connection.execute(
    "SELECT id FROM caja_cierres WHERE caja_id=? AND estado='ABIERTO' ORDER BY id DESC LIMIT 1 FOR UPDATE", [cashId]
  );
  if (rows[0]) return rows[0].id;
  const [created] = await connection.execute(
    "INSERT INTO caja_cierres (caja_id,inicio,efectivo_esperado,estado) VALUES (?,NOW(),0,'ABIERTO')", [cashId]
  );
  return created.insertId;
}

async function cashAvailable(connection, closeId) {
  const [rows] = await connection.execute(
    `SELECT COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%efectivo%' THEN monto
                              WHEN tipo='SALIDA' THEN -monto ELSE 0 END),0) AS disponible
     FROM caja_movimientos WHERE cierre_id=?`, [closeId]
  );
  return Number(rows[0].disponible || 0);
}

async function insertMovement(connection, { cashId, closeId, type, concept, method, amount, refType, refId, userId, notes }) {
  const [result] = await connection.execute(
    `INSERT INTO caja_movimientos
     (caja_id,cierre_id,tipo,concepto,metodo_pago,monto,referencia_tipo,referencia_id,usuario_id,observaciones,fecha)
     VALUES (?,?,?,?,?,?,?,?,?,?,NOW())`,
    [cashId, closeId, type, concept, method || 'Efectivo', amount, refType, refId || null, userId, notes || null]
  );
  return result.insertId;
}

router.get('/', async (req, res, next) => {
  const branchId = typeof req.query.sucursalId === 'string' ? req.query.sucursalId.trim() : '';
  try {
    const branch = await authorizedBranch(pool, req.authUser, branchId);
    if (!branch) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    const hasState = await hasExpenseCancellationSchema();
    const [[expenses], [withdrawals], [closures]] = await Promise.all([
      pool.execute(
        `SELECT g.id,g.sucursal_id,DATE_FORMAT(g.fecha,'%Y-%m-%d') fecha, TIME_FORMAT(g.fecha,'%H:%i') hora,
                u.usuario,g.concepto,g.monto,g.observaciones
         FROM gastos g LEFT JOIN usuarios u ON u.id=g.usuario_id WHERE g.sucursal_id=? ${hasState ? "AND g.estado='ACTIVO'" : ''} ORDER BY g.fecha DESC LIMIT 1000`, [branchId]
      ),
      pool.execute(
        `SELECT r.id,r.sucursal_id,r.folio,DATE_FORMAT(r.fecha,'%Y-%m-%d') fecha,TIME_FORMAT(r.fecha,'%H:%i') hora,
                r.monto,r.realizado_por,r.autorizado_por,r.observaciones
         FROM retiros_caja r WHERE r.sucursal_id=? ORDER BY r.fecha DESC LIMIT 1000`, [branchId]
      ),
      pool.execute(
        `SELECT cc.id,DATE_FORMAT(cc.inicio,'%Y-%m-%d') fecha,TIME_FORMAT(cc.inicio,'%H:%i') hora,
                u.usuario,cc.efectivo_esperado,cc.efectivo_contado,cc.diferencia,cc.estado,cc.observaciones,
                COALESCE(SUM(CASE WHEN cm.tipo='ENTRADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%efectivo%' THEN cm.monto
                                  WHEN cm.tipo='SALIDA' THEN -cm.monto ELSE 0 END),0) efectivo_movimientos,
                COALESCE(SUM(CASE WHEN cm.tipo='ENTRADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%tarjeta%' THEN cm.monto ELSE 0 END),0) tarjeta,
                COALESCE(SUM(CASE WHEN cm.tipo='ENTRADA' AND LOWER(COALESCE(cm.metodo_pago,'')) LIKE '%transfer%' THEN cm.monto ELSE 0 END),0) transferencia,
                COALESCE(SUM(CASE WHEN cm.tipo='SALIDA' AND cm.referencia_tipo='GASTO' THEN cm.monto ELSE 0 END),0) gastos_total,
                COUNT(DISTINCT CASE WHEN cm.referencia_tipo='VENTA' THEN cm.referencia_id END) ventas_total
         FROM caja_cierres cc JOIN cajas c ON c.id=cc.caja_id LEFT JOIN usuarios u ON u.id=cc.usuario_id
         LEFT JOIN caja_movimientos cm ON cm.cierre_id=cc.id
         WHERE c.sucursal_id=? GROUP BY cc.id,u.usuario ORDER BY cc.inicio DESC LIMIT 500`, [branchId]
      )
    ]);
    const closureIds = closures.map(row => row.id);
    const expensesByClosure = new Map();
    if (closureIds.length) {
      const [rows] = await pool.execute(
        `SELECT cm.cierre_id,g.id,g.concepto,g.monto,g.observaciones
         FROM gastos g JOIN caja_movimientos cm ON cm.id=g.caja_movimiento_id
         WHERE cm.cierre_id IN (${closureIds.map(() => '?').join(',')}) ${hasState ? "AND g.estado='ACTIVO'" : ''}
         ORDER BY g.id`, closureIds
      );
      for (const row of rows) {
        const list = expensesByClosure.get(String(row.cierre_id)) || [];
        list.push({ id: String(row.id), concepto: row.concepto, monto: Number(row.monto), observaciones: row.observaciones || '' });
        expensesByClosure.set(String(row.cierre_id), list);
      }
    }
    res.json({ ok: true, sucursal: branch,
      gastos: expenses.map(row => ({ id: String(row.id), sucursalId: row.sucursal_id, sucursalNombre: branch.nombre,
        fecha: row.fecha, hora: row.hora, usuario: row.usuario || '', concepto: row.concepto,
        monto: Number(row.monto), observaciones: row.observaciones || '' })),
      retiros: withdrawals.map(row => ({ id: String(row.id), sucursalId: row.sucursal_id, sucursalNombre: branch.nombre,
        folio: row.folio || `RET-${row.id}`, fecha: row.fecha, hora: row.hora, metodo: 'Efectivo',
        monto: Number(row.monto), realizadoPor: row.realizado_por || '', autorizadoPor: row.autorizado_por || '',
        motivo: row.observaciones || '' })),
      cierres: closures.map(row => ({ id: String(row.id), sucursalId: branchId, sucursalNombre: branch.nombre,
        fecha: String(row.observaciones || '').startsWith('CIERRE_SISTEMA:') ? row.observaciones.split(':')[1] : row.fecha,
        hora: String(row.observaciones || '').startsWith('CIERRE_SISTEMA:') ? '23:59' : row.hora,
        usuario: row.usuario || '', tipoRegistro: String(row.observaciones || '').startsWith('CIERRE_SISTEMA:') ? 'SISTEMA' : (row.estado === 'CERRADO' ? 'MANUAL' : 'ABIERTO'),
        efectivo: Number(row.efectivo_movimientos), efectivoEnCaja: Number(row.efectivo_esperado),
        diferencia: row.diferencia == null ? null : Number(row.diferencia), estado: row.estado,
        totalNeto: Number(row.efectivo_movimientos) + Number(row.tarjeta) + Number(row.transferencia),
        totalGastosHoy: Number(row.gastos_total), gastosDetalle: expensesByClosure.get(String(row.id)) || [],
        tarjeta: Number(row.tarjeta), transferencia: Number(row.transferencia),
        countVigentes: Number(row.ventas_total), countCanceladas: 0, montoCancelado: 0 }))
    });
  } catch (error) { next(error); }
});

router.delete('/expenses/:id', async (req, res, next) => {
  const expenseId = Number(req.params.id);
  if (!Number.isSafeInteger(expenseId) || expenseId <= 0) return res.status(400).json({ error: 'El identificador del gasto no es válido.' });
  const connection = await pool.getConnection();
  try {
    if (!(await hasExpenseCancellationSchema())) {
      return res.status(503).json({ error: 'Aplica server/migrations/006_gastos_anulacion.sql para poder anular gastos manteniendo su historial contable.' });
    }
    await connection.beginTransaction();
    const [rows] = await connection.execute(
      `SELECT g.id,g.sucursal_id,g.caja_movimiento_id,g.concepto,g.monto,g.estado
       FROM gastos g WHERE g.id=? FOR UPDATE`, [expenseId]
    );
    const expense = rows[0];
    if (!expense || expense.estado !== 'ACTIVO' || !(await authorizedBranch(connection, req.authUser, expense.sucursal_id))) {
      await connection.rollback(); return res.status(404).json({ error: 'No se encontró un gasto activo en una sucursal autorizada.' });
    }
    const cashId = await ensureCashBox(connection, expense.sucursal_id);
    const closeId = await ensureOpenClose(connection, cashId);
    await insertMovement(connection, { cashId, closeId, type: 'ENTRADA', concept: `Anulación de gasto: ${expense.concepto}`,
      method: 'Efectivo', amount: Number(expense.monto), refType: 'ANULACION_GASTO', refId: expense.id,
      userId: req.authUser.id, notes: `Reversión del movimiento de caja ${expense.caja_movimiento_id || 'sin referencia'}.` });
    await connection.execute("UPDATE gastos SET estado='ANULADO',anulado_en=NOW(),anulado_por=? WHERE id=?", [req.authUser.id, expense.id]);
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [expense.sucursal_id,req.authUser.id,'Gasto anulado',`Anuló gasto ${expense.concepto} por $${Number(expense.monto).toFixed(2)}; se registró la reversión en caja.`]);
    await connection.commit();
    res.json({ ok: true });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

router.post('/expenses', async (req, res, next) => {
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  const concept = typeof req.body?.concepto === 'string' ? req.body.concepto.trim() : '';
  const amount = Number(req.body?.monto);
  const notes = typeof req.body?.observaciones === 'string' ? req.body.observaciones.trim() : '';
  if (!concept || concept.length > 180 || !Number.isFinite(amount) || amount <= 0 || amount > 10000000)
    return res.status(400).json({ error: 'Concepto o monto de gasto no válido.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await authorizedBranch(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const cashId = await ensureCashBox(connection, branchId);
    const closeId = await ensureOpenClose(connection, cashId);
    const available = await cashAvailable(connection, closeId);
    const rounded = Number(amount.toFixed(2));
    if (rounded > available + 0.009) {
      await connection.rollback(); return res.status(409).json({ error: 'El gasto supera el efectivo disponible en caja.' });
    }
    const movementId = await insertMovement(connection, { cashId, closeId, type: 'SALIDA', concept: `Gasto: ${concept}`,
      method: 'Efectivo', amount: rounded, refType: 'GASTO', userId: req.authUser.id, notes });
    const [inserted] = await connection.execute(
      'INSERT INTO gastos (sucursal_id,caja_movimiento_id,usuario_id,fecha,concepto,monto,observaciones) VALUES (?,?,?,NOW(),?,?,?)',
      [branchId, movementId, req.authUser.id, concept, rounded, notes || null]
    );
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branchId, req.authUser.id, 'Gasto registrado', `Registró gasto ${concept} por $${rounded.toFixed(2)}.`]);
    await connection.commit();
    res.status(201).json({ ok: true, gasto: { id: String(inserted.insertId), sucursalId: branchId, sucursalNombre: branch.nombre,
      fecha: new Date().toISOString().slice(0, 10), hora: new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }),
      usuario: req.authUser.usuario, concepto, monto: rounded, observaciones: notes } });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

router.post('/withdrawals', async (req, res, next) => {
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  const amount = Number(req.body?.monto);
  const doneBy = typeof req.body?.realizadoPor === 'string' ? req.body.realizadoPor.trim() : '';
  const approvedBy = typeof req.body?.autorizadoPor === 'string' ? req.body.autorizadoPor.trim() : '';
  const reason = typeof req.body?.motivo === 'string' ? req.body.motivo.trim() : '';
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000 || !doneBy || !approvedBy || !reason)
    return res.status(400).json({ error: 'Monto, responsable, autorización y motivo del retiro son obligatorios.' });
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await authorizedBranch(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const cashId = await ensureCashBox(connection, branchId);
    const closeId = await ensureOpenClose(connection, cashId);
    const available = await cashAvailable(connection, closeId);
    const rounded = Number(amount.toFixed(2));
    if (rounded > available + 0.009) {
      await connection.rollback(); return res.status(409).json({ error: 'El retiro supera el efectivo disponible en caja.' });
    }
    const movementId = await insertMovement(connection, { cashId, closeId, type: 'SALIDA', concept: 'Retiro de efectivo',
      method: 'Efectivo', amount: rounded, refType: 'RETIRO', userId: req.authUser.id, notes: reason });
    const [inserted] = await connection.execute(
      'INSERT INTO retiros_caja (sucursal_id,caja_movimiento_id,fecha,monto,realizado_por,autorizado_por,observaciones) VALUES (?,?,NOW(),?,?,?,?)',
      [branchId, movementId, rounded, doneBy, approvedBy, reason]
    );
    const folio = `RET-${String(inserted.insertId).padStart(5, '0')}`;
    await connection.execute('UPDATE retiros_caja SET folio=? WHERE id=?', [folio, inserted.insertId]);
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branchId, req.authUser.id, 'Retiro de caja registrado', `Registró retiro ${folio} por $${rounded.toFixed(2)}.`]);
    await connection.commit();
    res.status(201).json({ ok: true, retiro: { id: String(inserted.insertId), folio, sucursalId: branchId,
      sucursalNombre: branch.nombre, fecha: new Date().toISOString().slice(0, 10),
      hora: new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }), metodo: 'Efectivo',
      monto: rounded, realizadoPor: doneBy, autorizadoPor: approvedBy, motivo: reason, registradoPorUsuario: req.authUser.usuario } });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

router.post('/closures', async (req, res, next) => {
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  const notes = typeof req.body?.observaciones === 'string' ? req.body.observaciones.trim() : '';
  const automatic = req.body?.tipoRegistro === 'SISTEMA';
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(req.body?.fechaOperacion || '')
    ? req.body.fechaOperacion : new Date().toISOString().slice(0, 10);
  const closureMarker = automatic ? `CIERRE_SISTEMA:${targetDate}` : null;
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const branch = await authorizedBranch(connection, req.authUser, branchId);
    if (!branch) { await connection.rollback(); return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' }); }
    const cashId = await ensureCashBox(connection, branchId);
    if (automatic) {
      const [prior] = await connection.execute(
        'SELECT id FROM caja_cierres WHERE caja_id=? AND observaciones=? LIMIT 1 FOR UPDATE', [cashId, closureMarker]
      );
      if (prior[0]) { await connection.commit(); return res.json({ ok: true, alreadyClosed: true }); }
    }
    const closeId = await ensureOpenClose(connection, cashId);
    const [summaryRows] = await connection.execute(
      `SELECT COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%efectivo%' THEN monto
                                WHEN tipo='SALIDA' THEN -monto ELSE 0 END),0) efectivo,
              COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%tarjeta%' THEN monto ELSE 0 END),0) tarjeta,
              COALESCE(SUM(CASE WHEN tipo='ENTRADA' AND LOWER(COALESCE(metodo_pago,'')) LIKE '%transfer%' THEN monto ELSE 0 END),0) transferencia
       FROM caja_movimientos WHERE cierre_id=?`, [closeId]
    );
    const summary = summaryRows[0];
    const expected = Number(Number(summary.efectivo).toFixed(2));
    const [details] = await connection.execute(
      `SELECT g.id,g.concepto,g.monto,g.observaciones FROM gastos g
       WHERE g.caja_movimiento_id IN (SELECT id FROM caja_movimientos WHERE cierre_id=?) ORDER BY g.id`, [closeId]
    );
    const [updated] = await connection.execute(
      `UPDATE caja_cierres SET fin=NOW(),efectivo_esperado=?,efectivo_contado=?,diferencia=0,estado='CERRADO',
       usuario_id=?,observaciones=? WHERE id=? AND estado='ABIERTO'`,
      [expected, expected, req.authUser.id, closureMarker || notes || null, closeId]
    );
    if (!updated.affectedRows) { await connection.rollback(); return res.status(409).json({ error: 'La caja ya se cerró. Actualiza la pantalla.' }); }
    const [saleCounts] = await connection.execute(
      `SELECT COUNT(DISTINCT v.id) total,
              SUM(CASE WHEN v.estado='CANCELADA' THEN 1 ELSE 0 END) canceladas,
              SUM(CASE WHEN v.estado='CANCELADA' THEN v.total ELSE 0 END) monto_cancelado
       FROM caja_movimientos cm LEFT JOIN ventas v ON cm.referencia_tipo='VENTA' AND cm.referencia_id=v.id
       WHERE cm.cierre_id=?`, [closeId]
    );
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branchId, req.authUser.id, 'Cierre de caja', `Cerró la caja ${branch.nombre}; efectivo esperado $${expected.toFixed(2)}.`]);
    await connection.commit();
    res.status(201).json({ ok: true, cierre: { id: String(closeId), sucursalId: branchId, sucursalNombre: branch.nombre,
      fecha: targetDate, hora: automatic ? '23:59' : new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' }),
      fechaHoraRegistro: new Date().toISOString(), usuario: automatic ? 'Registro por Sistema' : req.authUser.usuario, tipoRegistro: automatic ? 'SISTEMA' : 'MANUAL',
      efectivo: expected, tarjeta: Number(summary.tarjeta), transferencia: Number(summary.transferencia),
      totalNeto: Number(summary.efectivo) + Number(summary.tarjeta) + Number(summary.transferencia),
      totalGastosHoy: details.reduce((sum, row) => sum + Number(row.monto), 0), efectivoEnCaja: expected,
      gastosDetalle: details.map(row => ({ id: String(row.id), concepto: row.concepto, monto: Number(row.monto), observaciones: row.observaciones || '' })),
      countVigentes: Number(saleCounts[0].total || 0), countCanceladas: Number(saleCounts[0].canceladas || 0),
      montoCancelado: Number(saleCounts[0].monto_cancelado || 0), estado: 'CERRADO' } });
  } catch (error) { await connection.rollback(); next(error); } finally { connection.release(); }
});

module.exports = router;
