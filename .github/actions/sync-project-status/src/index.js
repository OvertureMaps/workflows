// Entry point: sweep org issues into the projects (add + default Triage),
// then fetch projects, plan the status sync, apply (or log, in dry-run).
'use strict';

const { fetchProject, applyChange, addItem, hasAnyStatus } = require('./projects.js');
const { fetchInScopeRepos, fetchOpenIssues } = require('./org.js');
const { buildPlan } = require('./plan.js');
const { planSweep, applyPlanToSnapshot } = require('./sweep.js');
const { logger, errorDetail, buildSummary, colorStatus } = require('./report.js');

async function loadProjects(github, org, projectNumbers) {
  return Promise.all(projectNumbers.map((n) => fetchProject(github, org, n)));
}

// Adds missing issues to the sweep project and defaults blank Statuses to
// Triage. Failures are logged per item so one bad issue doesn't stop the run.
// Returns { written, outcomes, snapshot } for the follow-up sync and the job
// summary. In dry-run mode, snapshot is the projects with the planned changes
// applied in memory, so the sync preview matches what a live run would see.
async function runSweep({
  github,
  core,
  org,
  projects,
  projectNumbers,
  excludeProperty,
  sweepProject,
  triageProjects,
  maxIssueAgeHours,
  dryRun,
}) {
  const log = logger(core);
  const outcomes = [];
  const record = (item, action, result) =>
    outcomes.push({ repo: item.repo, isPrivate: item.isPrivate, action, result });
  const pending = dryRun ? 'would apply' : 'applied';

  const repos = await fetchInScopeRepos(github, org, excludeProperty);
  const issues = [];
  for (const repo of repos.filter((r) => r.hasOpenIssues)) {
    try {
      issues.push(...(await fetchOpenIssues(github, org, repo, { maxAgeHours: maxIssueAgeHours })));
    } catch (err) {
      core.warning(
        `${repo.isPrivate ? 'A private repo' : repo.nameWithOwner}: failed to list open issues: ` +
          errorDetail(err, repo.isPrivate)
      );
    }
  }
  core.info(`Sweep: ${repos.length} in-scope repos, ${issues.length} open issues`);

  const plan = planSweep({
    issues,
    inScopeRepos: new Set(repos.map((r) => r.nameWithOwner)),
    projects,
    sweepProject,
    triageProjects,
  });
  const { adds, triages, noTriageOption } = plan;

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
        if (await hasAnyStatus(github, add.issueId, projectNumbers)) {
          log.info(add, 'Status set since fetch, leaving unchanged.');
          record(add, 'set Triage', 'unchanged');
        } else {
          await applyChange(github, { projectId: add.projectId, itemId, ...add.triage });
          record(add, 'set Triage', pending);
        }
      }
    } catch (err) {
      record(add, added ? 'set Triage' : 'add to project', 'failed');
      log.warning(
        add,
        `failed to ${added ? 'set Triage for' : 'add'} "${add.projectTitle}": ${errorDetail(err, add.isPrivate)}`
      );
    }
  }

  for (const t of triages) {
    log.info(t, `${dryRun ? 'would set' : 'setting'} "${t.projectTitle}" status ${colorStatus(null)} -> ${colorStatus('Triage')}`);
    if (dryRun) {
      record(t, 'set Triage', pending);
      continue;
    }
    try {
      if (await hasAnyStatus(github, t.contentId, projectNumbers)) {
        log.info(t, 'Status set since fetch, leaving unchanged.');
        record(t, 'set Triage', 'unchanged');
        continue;
      }
      await applyChange(github, t);
      written++;
      record(t, 'set Triage', pending);
    } catch (err) {
      record(t, 'set Triage', 'failed');
      log.warning(t, `failed to set Triage in "${t.projectTitle}": ${errorDetail(err, t.isPrivate)}`);
    }
  }

  const failed = outcomes.filter((o) => o.result === 'failed').length;
  core.notice(
    `Sweep: ${adds.length} to add, ${triages.length} to set Triage` +
      `${dryRun ? ' (dry run, nothing applied)' : `, ${written} written, ${failed} failed`}.`
  );
  return { written, outcomes, snapshot: dryRun ? applyPlanToSnapshot(projects, plan) : null };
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
  maxIssueAgeHours = 0,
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

  const { written, outcomes, snapshot } = await runSweep({
    github,
    core,
    org,
    projects,
    projectNumbers,
    excludeProperty,
    sweepProject,
    triageProjects,
    maxIssueAgeHours,
    dryRun,
  });
  if (written > 0) projects = await loadProjects(github, org, projectNumbers);
  else if (snapshot) projects = snapshot;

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
