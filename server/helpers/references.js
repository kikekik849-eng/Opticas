function quoteIdentifier(value) {
  return '`' + String(value).replace(/`/g, '``') + '`';
}

async function findExistingReferences(connection, parentTable, parentId, ignoredTables = []) {
  const ignored = new Set(ignoredTables);
  const [references] = await connection.execute(
    `SELECT TABLE_NAME, COLUMN_NAME
     FROM information_schema.KEY_COLUMN_USAGE
     WHERE CONSTRAINT_SCHEMA = DATABASE()
       AND REFERENCED_TABLE_NAME = ?`,
    [parentTable]
  );

  for (const reference of references) {
    if (ignored.has(reference.TABLE_NAME)) continue;

    const table = quoteIdentifier(reference.TABLE_NAME);
    const column = quoteIdentifier(reference.COLUMN_NAME);
    const [rows] = await connection.execute(
      `SELECT 1 AS related FROM ${table} WHERE ${column} = ? LIMIT 1`,
      [parentId]
    );

    if (rows.length > 0) return reference.TABLE_NAME;
  }

  return null;
}

module.exports = { findExistingReferences };
