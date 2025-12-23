/**
 * The table search of the first rule lists: a row is shown when any of its cells contains the search text,
 * whatever the case.
 *
 * @param {string[][]} rows each row's cell texts
 * @param {string} value the search text
 * @returns {boolean[]} whether each row is shown
 */
export function searchColumns(rows, value) {
  const wanted = value.toLowerCase();
  return rows.map((cells) => cells.some((cell) => cell.toLowerCase().includes(wanted)));
}
