// Entry point: sweep org issues into the projects (add + default Triage),
// then fetch projects, plan the status sync, apply (or log, in dry-run).
'use strict';

const { fetchProject, applyChange, addItem, isStatusBlank } = require('./projects.js');
const { fetchInScopeRepos, fetchOpenIssues } = require('./org.js');
const { buildPlan } = require('./plan.js');
const { planSweep } = require('./sweep.js');

async function loadProjects(github, org, projectNumbers) {
  return Promise.all(projectNumbers.map((n) => fetchProject(github, org, n)));
}

// Adds missing issues to the sweep project and defaults blank Statuses to
// Triage. Failures are logged per item so one bad issue doesn't stop the run.
// Returns true when anything was written.
async function runSweep({ github, core, org, projects, excludeProperty, sweepProject, triageProjects, dryRun }) {
  const repos = await fetchInScopeRepos(github, org, excludeProperty);
  const issues = [];
  for (const repo of repos.filter((r) => r.hasOpenIssues)) {
    try {
      issues.push(...(await fetchOpenIssues(github, org, repo)));
    } catch (err) {
      core.warning(`${repo.nameWithOwner}: failed to list open issues: ${err.message}`);
    }
  }
  core.info(`Sweep: ${repos.length} in-scope repos, ${issues.length} open issues`);

  const { adds, triages, noTriageOption } = planSweep({
    issues,
    inScopeRepos: new Set(repos.map((r) => r.nameWithOwner)),
    projects,
    sweepProject,
    triageProjects,
  });

  for (const title of noTriageOption) {
    core.warning(`Project "${title}" has no Triage Status option, skipping Triage defaults.`);
  }

  let written = 0;
  let failed = 0;

  for (const add of adds) {
    core.info(`${add.ref}: ${dryRun ? 'would add' : 'adding'} to "${add.projectTitle}"${add.triage ? ' as Triage' : ''}`);
    if (dryRun) continue;
    try {
      const itemId = await addItem(github, add.projectId, add.issueId);
      written++;
      if (add.triage) {
        await applyChange(github, { projectId: add.projectId, itemId, ...add.triage });
      }
    } catch (err) {
      failed++;
      core.warning(`${add.ref}: failed to add to "${add.projectTitle}": ${err.message}`);
    }
  }

  for (const t of triages) {
    core.info(`${t.ref}: ${dryRun ? 'would set' : 'setting'} "${t.projectTitle}" status "(unset)" -> "Triage"`);
    if (dryRun) continue;
    try {
      if (!(await isStatusBlank(github, t.itemId))) {
        core.info(`${t.ref}: Status set since fetch, leaving unchanged.`);
        continue;
      }
      await applyChange(github, t);
      written++;
    } catch (err) {
      failed++;
      core.warning(`${t.ref}: failed to set Triage in "${t.projectTitle}": ${err.message}`);
    }
  }

  core.notice(
    `Sweep: ${adds.length} to add, ${triages.length} to set Triage` +
      `${dryRun ? ' (dry run, nothing applied)' : `, ${written} written, ${failed} failed`}.`
  );
  return written > 0;
}

module.exports = async function run({
  github,
  core,
  org,
  projectNumbers,
  dryRun,
  excludeProperty,
  sweepProject,
  triageProjects,
}) {
  if (!projectNumbers.includes(sweepProject) || triageProjects.some((n) => !projectNumbers.includes(n))) {
    core.setFailed('sweepProject and triageProjects must be listed in projectNumbers.');
    return;
  }

  let projects = await loadProjects(github, org, projectNumbers);

  for (const p of projects) {
    if (!p.statusField?.options?.length) {
      core.setFailed(`Project "${p.title}" (#${p.number}) has no Status single-select field.`);
      return;
    }
    core.info(`Project "${p.title}" (#${p.number}): ${p.items.length} items`);
  }

  const swept = await runSweep({
    github,
    core,
    org,
    projects,
    excludeProperty,
    sweepProject,
    triageProjects,
    dryRun,
  });
  if (swept) projects = await loadProjects(github, org, projectNumbers);

  const { changes, skipped } = buildPlan(projects);

  for (const s of skipped) {
    core.warning(
      `${s.ref}: project "${s.projectTitle}" has no Status option matching "${s.sourceStatus}", skipping.`
    );
  }

  for (const change of changes) {
    const action = dryRun ? 'would set' : 'setting';
    core.info(
      `${change.ref}: ${action} "${change.projectTitle}" status ` +
        `"${change.currentStatus ?? '(unset)'}" -> "${change.newStatus}" ` +
        `(source: "${change.sourceTitle}")`
    );
    if (!dryRun) {
      await applyChange(github, change);
    }
  }

  core.notice(
    `Done: ${changes.length + skipped.length} mismatches found, ` +
      `${changes.length} ${dryRun ? 'would be ' : ''}synced, ` +
      `${skipped.length} skipped (no matching option).`
  );
};
