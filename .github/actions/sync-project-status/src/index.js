// Entry point: sweep org issues into the projects (add + default Triage),
// then fetch projects, plan the status sync, apply (or log, in dry-run).
'use strict';

const { fetchProject, applyChange, addItem, isStatusBlank } = require('./projects.js');
const { fetchInScopeRepos, fetchOpenIssues } = require('./org.js');
const { buildPlan } = require('./plan.js');
const { planSweep } = require('./sweep.js');
const { logger, buildSummary, colorStatus } = require('./report.js');

async function loadProjects(github, org, projectNumbers) {
  return Promise.all(projectNumbers.map((n) => fetchProject(github, org, n)));
}

// Adds missing issues to the sweep project and defaults blank Statuses to
// Triage. Failures are logged per item so one bad issue doesn't stop the run.
// Returns { written, outcomes } for the follow-up sync and the job summary.
async function runSweep({ github, core, org, projects, excludeProperty, sweepProject, triageProjects, dryRun }) {
  const log = logger(core);
  const outcomes = [];
  const record = (item, action, result) =>
    outcomes.push({ repo: item.repo, isPrivate: item.isPrivate, action, result });
  const pending = dryRun ? 'would apply' : 'applied';

  const repos = await fetchInScopeRepos(github, org, excludeProperty);
  const issues = [];
  for (const repo of repos.filter((r) => r.hasOpenIssues)) {
    try {
      issues.push(...(await fetchOpenIssues(github, org, repo)));
    } catch (err) {
      core.warning(
        `${repo.isPrivate ? 'A private repo' : repo.nameWithOwner}: failed to list open issues: ${err.message}`
      );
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

  for (const add of adds) {
    log.info(add, `${dryRun ? 'would add' : 'adding'} to "${add.projectTitle}"${add.triage ? ` as ${colorStatus('Triage')}` : ''}`);
    if (dryRun) {
      record(add, 'add to project', pending);
      continue;
    }
    let added = false;
    try {
      const itemId = await addItem(github, add.projectId, add.issueId);
      added = true;
      written++;
      record(add, 'add to project', pending);
      if (add.triage) {
        await applyChange(github, { projectId: add.projectId, itemId, ...add.triage });
        record(add, 'set Triage', pending);
      }
    } catch (err) {
      record(add, added ? 'set Triage' : 'add to project', 'failed');
      log.warning(add, `failed to ${added ? 'set Triage for' : 'add'} "${add.projectTitle}": ${err.message}`);
    }
  }

  for (const t of triages) {
    log.info(t, `${dryRun ? 'would set' : 'setting'} "${t.projectTitle}" status ${colorStatus(null)} -> ${colorStatus('Triage')}`);
    if (dryRun) {
      record(t, 'set Triage', pending);
      continue;
    }
    try {
      if (!(await isStatusBlank(github, t.itemId))) {
        log.info(t, 'Status set since fetch, leaving unchanged.');
        record(t, 'set Triage', 'unchanged');
        continue;
      }
      await applyChange(github, t);
      written++;
      record(t, 'set Triage', pending);
    } catch (err) {
      record(t, 'set Triage', 'failed');
      log.warning(t, `failed to set Triage in "${t.projectTitle}": ${err.message}`);
    }
  }

  const failed = outcomes.filter((o) => o.result === 'failed').length;
  core.notice(
    `Sweep: ${adds.length} to add, ${triages.length} to set Triage` +
      `${dryRun ? ' (dry run, nothing applied)' : `, ${written} written, ${failed} failed`}.`
  );
  return { written, outcomes };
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

  const { written, outcomes } = await runSweep({
    github,
    core,
    org,
    projects,
    excludeProperty,
    sweepProject,
    triageProjects,
    dryRun,
  });
  if (written > 0) projects = await loadProjects(github, org, projectNumbers);

  const log = logger(core);
  const { changes, skipped } = buildPlan(projects);

  for (const s of skipped) {
    log.warning(s, `project "${s.projectTitle}" has no Status option matching "${s.sourceStatus}", skipping.`);
    outcomes.push({ repo: s.repo, isPrivate: s.isPrivate, action: 'sync Status', result: 'skipped (no matching option)' });
  }

  for (const change of changes) {
    const action = dryRun ? 'would set' : 'setting';
    log.info(
      change,
      `${action} "${change.projectTitle}" status ` +
        `${colorStatus(change.currentStatus)} -> ${colorStatus(change.newStatus)} ` +
        `(source: "${change.sourceTitle}")`
    );
    if (!dryRun) {
      await applyChange(github, change);
    }
    outcomes.push({
      repo: change.repo,
      isPrivate: change.isPrivate,
      action: 'sync Status',
      result: dryRun ? 'would apply' : 'applied',
    });
  }

  core.notice(
    `Done: ${changes.length + skipped.length} mismatches found, ` +
      `${changes.length} ${dryRun ? 'would be ' : ''}synced, ` +
      `${skipped.length} skipped (no matching option).`
  );

  await core.summary.addRaw(buildSummary(outcomes, { dryRun })).write();
};
