const crypto = require('node:crypto');
const express = require('express');
const pool = require('../db');
const { requireAuth, requireModule } = require('../middleware/auth');

const router = express.Router();
router.use(requireAuth, requireModule('auditoria_operativa.html'));
router.use(async (_req,res,next)=>{
  try{
    const [columns]=await pool.execute(`SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA=DATABASE() AND ((TABLE_NAME='auditorias_operativas' AND COLUMN_NAME IN ('observaciones_generales','creado_en','responsable_snapshot'))
        OR (TABLE_NAME='auditoria_secciones' AND COLUMN_NAME='observaciones_generales'))`);
    if(columns.length<4)return res.status(503).json({error:'Falta aplicar server/migrations/008_auditorias_operativas.sql para habilitar la persistencia relacional de auditorías.'});
    next();
  }catch(error){next(error);}
});

async function branchAccess(connection, user, branchId) {
  const [rows] = user.acceso_global_sucursales
    ? await connection.execute('SELECT id,clave,nombre,es_matriz FROM sucursales WHERE id=? AND estatus=\'Activa\'', [branchId])
    : await connection.execute(
      `SELECT s.id,s.clave,s.nombre,s.es_matriz FROM sucursales s
       JOIN usuarios_sucursales us ON us.sucursal_id=s.id
       WHERE us.usuario_id=? AND s.id=? AND s.estatus='Activa'`, [user.id,branchId]
    );
  return rows[0] || null;
}

async function canReview(connection, user) {
  const [rows] = await connection.execute(
    `SELECT 1 FROM usuarios u JOIN roles r ON r.id=u.rol_id
     LEFT JOIN usuarios_sucursales us ON us.usuario_id=u.id
     LEFT JOIN sucursales s ON s.id=us.sucursal_id
     WHERE u.id=? AND (
       LOWER(u.usuario)='admin' OR LOWER(r.nombre) LIKE '%administrador general%'
       OR (s.es_matriz=1 AND (LOWER(r.nombre) LIKE '%encargado%'
        OR LOWER(r.nombre) LIKE '%administrador%'))
     ) LIMIT 1`, [user.id]
  );
  return rows.length > 0;
}

router.get('/branches', async (req,res,next)=>{
  try {
    const allBranches=await canReview(pool,req.authUser);
    const [branches]=allBranches || req.authUser.acceso_global_sucursales
      ? await pool.execute("SELECT id,clave,nombre,es_matriz,estatus FROM sucursales WHERE estatus='Activa' ORDER BY es_matriz DESC,nombre")
      : await pool.execute(`SELECT s.id,s.clave,s.nombre,s.es_matriz,s.estatus FROM sucursales s
          JOIN usuarios_sucursales us ON us.sucursal_id=s.id WHERE us.usuario_id=? AND s.estatus='Activa'
          ORDER BY s.es_matriz DESC,s.nombre`,[req.authUser.id]);
    res.json({ok:true,sucursales:branches.map(s=>({id:String(s.id),clave:s.clave,nombre:s.nombre,esMatriz:Boolean(s.es_matriz),estatus:s.estatus}))});
  } catch(error){next(error);}
});

function mapAudit(row, sections) {
  let revisados=0, bien=0, obs=0, falla=0;
  for (const section of sections) for (const item of section.items) {
    if (item.revisado) revisados++;
    if (item.estado==='BIEN') bien++; else if (item.estado==='OBS') obs++; else if (item.estado==='FALLA') falla++;
  }
  return { id:String(row.id), folio:row.folio, sucursalId:row.sucursal_id, sucursalClave:row.sucursal_clave,
    sucursalNombre:row.sucursal_nombre, fecha:row.fecha, horaRegistro:row.hora,
    turno:row.turno || '', responsable:row.responsable || '', notasGenerales:row.observaciones_generales || '',
    revisionEstado:row.estado_revision==='REVISADA'?'REVISADO':'PENDIENTE', revisadoPor:row.revisado_por_usuario || '', fechaRevision:row.fecha_revision || '',
    resumen:{revisados,bien,obs,falla}, secciones:sections };
}

router.get('/', async (req,res,next)=>{
  const branchId=typeof req.query.sucursalId==='string'?req.query.sucursalId.trim():'';
  try {
    let audits;
    if (branchId) {
      if (!(await branchAccess(pool,req.authUser,branchId)) && !(await canReview(pool,req.authUser))) return res.status(403).json({error:'No tienes acceso a esa sucursal.'});
      [audits]=await pool.execute(
        `SELECT a.*,s.clave AS sucursal_clave,s.nombre AS sucursal_nombre,
                DATE_FORMAT(a.fecha,'%Y-%m-%d') fecha, TIME_FORMAT(a.creado_en,'%H:%i') hora,
                COALESCE(a.responsable_snapshot,uc.usuario) AS responsable, ur.usuario AS revisado_por_usuario,
                DATE_FORMAT(a.fecha_revision,'%Y-%m-%d %H:%i') fecha_revision
         FROM auditorias_operativas a JOIN sucursales s ON s.id=a.sucursal_id
         LEFT JOIN usuarios uc ON uc.id=a.creado_por LEFT JOIN usuarios ur ON ur.id=a.revisado_por
         WHERE a.sucursal_id=? ORDER BY a.fecha DESC,a.id DESC LIMIT 1000`,[branchId]
      );
    } else if (req.authUser.acceso_global_sucursales || await canReview(pool,req.authUser)) {
      [audits]=await pool.execute(
        `SELECT a.*,s.clave AS sucursal_clave,s.nombre AS sucursal_nombre,
                DATE_FORMAT(a.fecha,'%Y-%m-%d') fecha, TIME_FORMAT(a.creado_en,'%H:%i') hora,
                COALESCE(a.responsable_snapshot,uc.usuario) AS responsable, ur.usuario AS revisado_por_usuario,
                DATE_FORMAT(a.fecha_revision,'%Y-%m-%d %H:%i') fecha_revision
         FROM auditorias_operativas a JOIN sucursales s ON s.id=a.sucursal_id
         LEFT JOIN usuarios uc ON uc.id=a.creado_por LEFT JOIN usuarios ur ON ur.id=a.revisado_por
         WHERE s.estatus='Activa' ORDER BY a.fecha DESC,a.id DESC LIMIT 1000`
      );
    } else {
      const [assigned]=await pool.execute('SELECT sucursal_id FROM usuarios_sucursales WHERE usuario_id=?',[req.authUser.id]);
      const ids=assigned.map(row=>row.sucursal_id);
      if (!ids.length) return res.json({ok:true,reportes:[]});
      [audits]=await pool.execute(
        `SELECT a.*,s.clave AS sucursal_clave,s.nombre AS sucursal_nombre,
                DATE_FORMAT(a.fecha,'%Y-%m-%d') fecha, TIME_FORMAT(a.creado_en,'%H:%i') hora,
                COALESCE(a.responsable_snapshot,uc.usuario) AS responsable, ur.usuario AS revisado_por_usuario,
                DATE_FORMAT(a.fecha_revision,'%Y-%m-%d %H:%i') fecha_revision
         FROM auditorias_operativas a JOIN sucursales s ON s.id=a.sucursal_id
         LEFT JOIN usuarios uc ON uc.id=a.creado_por LEFT JOIN usuarios ur ON ur.id=a.revisado_por
         WHERE a.sucursal_id IN (${ids.map(()=>'?').join(',')}) ORDER BY a.fecha DESC,a.id DESC LIMIT 1000`,ids
      );
    }
    const ids=audits.map(row=>row.id);
    const sectionsByAudit=new Map();
    if (ids.length) {
      const marks=ids.map(()=>'?').join(',');
      const [sections]=await pool.execute(
        `SELECT id,auditoria_id,nombre,orden,observaciones_generales FROM auditoria_secciones
         WHERE auditoria_id IN (${marks}) ORDER BY auditoria_id,orden,id`,ids
      );
      const sectionIds=sections.map(row=>row.id);
      let responses=[];
      if (sectionIds.length) [responses]=await pool.execute(
        `SELECT seccion_id,codigo_item,titulo_item,revisado,estado,nota FROM auditoria_respuestas
         WHERE seccion_id IN (${sectionIds.map(()=>'?').join(',')}) ORDER BY id`,sectionIds
      );
      const responsesBySection=new Map();
      for (const response of responses) {
        const list=responsesBySection.get(String(response.seccion_id))||[];
        list.push({id:response.codigo_item||'',titulo:response.titulo_item,revisado:Boolean(response.revisado),estado:response.estado||'BIEN',nota:response.nota||''});
        responsesBySection.set(String(response.seccion_id),list);
      }
      for (const section of sections) {
        const list=sectionsByAudit.get(String(section.auditoria_id))||[];
        list.push({id:String(section.id),codigo:section.orden,titulo:section.nombre,observacionesGenerales:section.observaciones_generales||'',items:responsesBySection.get(String(section.id))||[]});
        sectionsByAudit.set(String(section.auditoria_id),list);
      }
    }
    res.json({ok:true,reportes:audits.map(row=>mapAudit(row,sectionsByAudit.get(String(row.id))||[]))});
  } catch(error){next(error);}
});

router.post('/',async(req,res,next)=>{
  const branchId=typeof req.body?.sucursalId==='string'?req.body.sucursalId.trim():'';
  const date=typeof req.body?.fecha==='string'?req.body.fecha:'';
  const turn=typeof req.body?.turno==='string'?req.body.turno.trim():'';
  const responsible=typeof req.body?.responsable==='string'?req.body.responsable.trim():'';
  const generalNotes=typeof req.body?.notasGenerales==='string'?req.body.notasGenerales.trim():'';
  const sections=Array.isArray(req.body?.secciones)?req.body.secciones:[];
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!sections.length||sections.length>100||generalNotes.length>10000||responsible.length>120)
    return res.status(400).json({error:'Fecha, secciones u observaciones del reporte no válidas.'});
  const connection=await pool.getConnection();
  try{
    await connection.beginTransaction();
    const branch=await branchAccess(connection,req.authUser,branchId);
    if(!branch){await connection.rollback();return res.status(403).json({error:'No tienes acceso a esa sucursal.'});}
    const folio=`REV-${date.replace(/-/g,'')}-${Date.now()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const [created]=await connection.execute(
      `INSERT INTO auditorias_operativas (folio,sucursal_id,fecha,turno,estado_revision,creado_por,observaciones_generales,creado_en,responsable_snapshot)
       VALUES (?,?,?,?,'PENDIENTE',?,?,NOW(),?)`,[folio,branchId,date,turn||null,req.authUser.id,generalNotes||null,responsible||req.authUser.usuario]
    );
    const cleanSections=[];
    for(let i=0;i<sections.length;i++){
      const source=sections[i];
      const name=typeof source.titulo==='string'?source.titulo.trim():'';
      const items=Array.isArray(source.items)?source.items:[];
      if(!name||name.length>160||items.length>300)throw Object.assign(new Error('Una sección del reporte no es válida.'),{statusCode:400});
      const [section]=await connection.execute(
        'INSERT INTO auditoria_secciones (auditoria_id,nombre,orden,observaciones_generales) VALUES (?,?,?,?)',
        [created.insertId,name,i+1,String(source.observacionesGenerales||'').trim()||null]
      );
      const cleanItems=[];
      for(const item of items){
        const title=typeof item.titulo==='string'?item.titulo.trim():'';
        const code=typeof item.id==='string'?item.id.trim():'';
        const status=['BIEN','OBS','FALLA'].includes(item.estado)?item.estado:'BIEN';
        if(!title||title.length>255||code.length>80)throw Object.assign(new Error('Una respuesta del checklist no es válida.'),{statusCode:400});
        const note=String(item.nota||'').trim();
        const checked=Boolean(item.revisado);
        await connection.execute(
          'INSERT INTO auditoria_respuestas (seccion_id,codigo_item,titulo_item,revisado,estado,nota) VALUES (?,?,?,?,?,?)',
          [section.insertId,code||null,title,checked?1:0,status,note||null]
        );
        cleanItems.push({id:code,titulo:title,revisado:checked,estado:status,nota:note});
      }
      cleanSections.push({id:String(section.insertId),codigo:i+1,titulo:name,observacionesGenerales:String(source.observacionesGenerales||'').trim(),items:cleanItems});
    }
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [branchId,req.authUser.id,'Auditoría operativa registrada',`Registró el reporte ${folio} (${turn||'sin turno'}).`]);
    await connection.commit();
    const report={id:String(created.insertId),folio,sucursalId:branchId,sucursalClave:branch.clave,sucursalNombre:branch.nombre,
      fecha:date,horaRegistro:new Date().toLocaleTimeString('es-MX',{hour:'2-digit',minute:'2-digit'}),turno:turn,
      responsable:responsible||req.authUser.usuario,notasGenerales:generalNotes,revisionEstado:'PENDIENTE',revisadoPor:'',fechaRevision:'',
      resumen:cleanSections.reduce((sum,section)=>{for(const item of section.items){if(item.revisado)sum.revisados++;if(item.estado==='BIEN')sum.bien++;else if(item.estado==='OBS')sum.obs++;else if(item.estado==='FALLA')sum.falla++;}return sum;},{revisados:0,bien:0,obs:0,falla:0}),secciones:cleanSections};
    res.status(201).json({ok:true,reporte:report});
  }catch(error){await connection.rollback();if(error.statusCode)return res.status(error.statusCode).json({error:error.message});next(error);}finally{connection.release();}
});

router.patch('/:id/review',async(req,res,next)=>{
  const auditId=Number(req.params.id);
  if(!Number.isSafeInteger(auditId)||auditId<=0)return res.status(400).json({error:'El identificador del reporte no es válido.'});
  const connection=await pool.getConnection();
  try{
    await connection.beginTransaction();
    const [rows]=await connection.execute('SELECT id,sucursal_id,folio,estado_revision FROM auditorias_operativas WHERE id=? FOR UPDATE',[auditId]);
    const report=rows[0];
    if(!report){await connection.rollback();return res.status(404).json({error:'No se encontró el reporte.'});}
    const reviewer=await canReview(connection,req.authUser);
    if(!reviewer&&!(await branchAccess(connection,req.authUser,report.sucursal_id))){await connection.rollback();return res.status(404).json({error:'No se encontró el reporte en una sucursal autorizada.'});}
    if(!reviewer){await connection.rollback();return res.status(403).json({error:'No tienes permiso para validar reportes de auditoría.'});}
    if(report.estado_revision==='REVISADA'){await connection.rollback();return res.status(409).json({error:'El reporte ya fue revisado.'});}
    await connection.execute("UPDATE auditorias_operativas SET estado_revision='REVISADA',revisado_por=?,fecha_revision=NOW() WHERE id=?",[req.authUser.id,auditId]);
    await connection.execute('INSERT INTO auditoria_eventos (sucursal_id,usuario_id,accion,detalle) VALUES (?,?,?,?)',
      [report.sucursal_id,req.authUser.id,'Reporte de auditoría validado',`Validó el reporte ${report.folio}.`]);
    await connection.commit();res.json({ok:true});
  }catch(error){await connection.rollback();next(error);}finally{connection.release();}
});

module.exports=router;
