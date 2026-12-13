const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireModule('sucursales.html'));

router.post('/', async (req, res, next) => {
  const action = typeof req.body?.accion === 'string' ? req.body.accion.trim() : '';
  const detail = typeof req.body?.detalle === 'string' ? req.body.detalle.trim() : '';
  const branchId = typeof req.body?.sucursalId === 'string' ? req.body.sucursalId.trim() : '';
  if (!action || action.length > 120 || !detail || detail.length > 4000 || !branchId)
    return res.status(400).json({ error: 'Acción, detalle y sucursal son obligatorios.' });
  try {
    const [branches] = req.authUser.acceso_global_sucursales
      ? await pool.execute("SELECT id FROM sucursales WHERE id=? AND estatus='Activa'", [branchId])
      : await pool.execute(
        `SELECT s.id FROM sucursales s JOIN usuarios_sucursales us ON us.sucursal_id=s.id
         WHERE us.usuario_id=? AND s.id=? AND s.estatus='Activa'`, [req.authUser.id,branchId]
      );
    if (!branches.length) return res.status(403).json({ error: 'No tienes acceso a esa sucursal.' });
    await pool.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branchId,req.authUser.id,action,detail]);
    res.status(201).json({ ok: true });
  } catch (error) { next(error); }
});

module.exports = router;
