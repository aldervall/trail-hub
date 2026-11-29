// Throwaway file used to trigger a PR review. Not merged.
export function runUserFormula(input) {
  const result = eval(input);
  return result;
}

export function findUser(db, id) {
  return db.exec('SELECT * FROM users WHERE id = ' + id);
}
