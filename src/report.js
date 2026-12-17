// /report: one short message summarising all Armies, calculated live from the
// same scoring rows as /score. No counters, cron, file or export.

import {
  armyAveragePercent,
  getArmyTaskCounts,
  getScoreRows,
  meanPercentLabel,
} from './scoring.js';
import { escapeHtml } from './telegram.js';

export function reportLabel(range) {
  if (range.label.includes('..')) return range.label.replace('..', ' to ');
  return range.label;
}

/**
 * Build the report message and the numbers behind it.
 * Returns { text, tooLong, armies, totalTasks, totalAverage }.
 */
export async function buildReport(db, {
  startDay, endDayExclusive, rangeLabel, settings,
}) {
  const armies = await db.all('SELECT id, name FROM armies ORDER BY id');
  const sections = [];
  const results = [];
  const rowsForTotal = [];
  let totalTasks = 0;

  for (const army of armies) {
    const tasks = await getArmyTaskCounts(db, {
      armyId: army.id, startDay, endDayExclusive,
    });
    const rows = await getScoreRows(db, {
      armyId: army.id, startDay, endDayExclusive, settings,
    });
    const average = armyAveragePercent(rows, settings.army_average);
    totalTasks += tasks.total;
    rowsForTotal.push(...rows);
    results.push({
      id: army.id, name: army.name, tasks: tasks.total, x: tasks.x, chat: tasks.chat,
      members: rows.length, average,
    });
    sections.push([
      `Army: ${escapeHtml(army.name)}`,
      `Tasks: ${tasks.total} (X: ${tasks.x}, Chat: ${tasks.chat})`,
      `Members tracked: ${rows.length}`,
      `Average score: ${average}`,
    ].join('\n'));
  }

  const totalAverage = meanPercentLabel(rowsForTotal);
  const text = `Report: ${escapeHtml(rangeLabel)}
${sections.join('\n\n')}

Total tasks: ${totalTasks}
Total score average: ${totalAverage}`;

  return {
    text,
    tooLong: text.length > 4096,
    armies: results,
    totalTasks,
    totalAverage,
  };
}
