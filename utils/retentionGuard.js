/** Prevent hard deletion of records that form an employee/payroll history. */
export function protectFromDeletion(schema, label) {
  const blocked = () => {
    throw new Error(`${label} records are retained and cannot be permanently deleted.`);
  };
  for (const op of ['deleteOne', 'deleteMany', 'findOneAndDelete']) {
    schema.pre(op, { document: true, query: true }, blocked);
  }
}
