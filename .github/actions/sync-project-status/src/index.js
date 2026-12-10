// Entry point: sweep org issues and PRs into the sweep project (add, and
// default issue Triage), then fetch projects, plan the status sync, apply (or
// log, in dry-run).
'use strict';

const { fetchProject, applyChange, addItem, hasAnyStatus } = require('./projects.js');
const { fetchInScopeRepos, fetchOpenIssues, fetchOpenPullRequests } = require('./org.js');
const { buildPlan } = require('./plan.js');
const { planSweep, applyPlanToSnapshot } = require('./sweep.js');
const { logger, errorDetail, errorKind, buildSummary, colorStatus } = require('./report.js');

// Returns the projects, or null when any one can't be read. A partial read
// would plan from incomplete items, so the caller stops instead of writing.
async function loadProjects(github, core, org, projectNumbers) {
  const loaded = await Promise.all(
    projectNumbers.map((n) =>
      fetchProject(github, org, n).catch((err) => {
        core.error(`Project #${n}: could not read items (${errorKind(err)}).`);
        return null;
      })
    )
  );
  if (loaded.includes(null)) {
    core.setFailed('Could not read every project. Skipped the rest of this run.');
    return null;
  }
  for (const p of loaded) {
    if (p.skipped.length > 0) {
      core.warning(
        `Project #${p.number}: skipped ${p.skipped.length} item(s) the app could not read. ` +
          `Their Status is not synced this run.`
      );
    }
  }
  return loaded;
}

// Adds missing issues (and PRs, when sweepPullRequests) to the sweep project
// and defaults blank issue Statuses to Triage. PRs are never given a Status.
// Failures are logged per item so one bad item doesn't stop the run.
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
  sweepPullRequests,
  dryRun,
}) {
  const log = logger(core);
  const outcomes = [];
  const record = (item, action, result) =>
    outcomes.push({ repo: item.repo, isPrivate: item.isPrivate, action, result });
  const pending = dryRun ? 'would apply' : 'applied';
  const addAction = (add) => (add.type === 'PullRequest' ? 'add PR to project' : 'add issue to project');

  const repos = await fetchInScopeRepos(github, org, excludeProperty);
  const issues = [];
  const pullRequests = [];
  const listings = [
    { kind: 'issues', into: issues, fetch: fetchOpenIssues, applies: (r) => r.hasOpenIssues },
    {
      kind: 'PRs',
      into: pullRequests,
      fetch: fetchOpenPullRequests,
      applies: (r) => sweepPullRequests && r.hasOpenIssuesOrPullRequests,
    },
  ];
  for (const repo of repos) {
    for (const { kind, into, fetch, applies } of listings) {
      if (!applies(repo)) continue;
      try {
        into.push(...(await fetch(github, org, repo, { maxAgeHours: maxIssueAgeHours })));
      } catch (err) {
        core.warning(
          `${repo.isPrivate ? 'A private repo' : repo.nameWithOwner}: failed to list open ${kind}: ` +
            errorDetail(err, repo.isPrivate)
        );
      }
    }
  }
  core.info(
    `Sweep: ${repos.length} in-scope repos, ${issues.length} open issues` +
      `${sweepPullRequests ? `, ${pullRequests.length} open PRs` : ''}`
  );

  const plan = planSweep({
    issues,
    pullRequests,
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
      record(add, addAction(add), pending);
      continue;
    }
    let added = false;
    try {
      const itemId = await addItem(github, add.projectId, add.contentId);
      added = true;
      written++;
      record(add, addAction(add), pending);
      if (add.triage) {
        if (await hasAnyStatus(github, add.contentId, projectNumbers)) {
          log.info(add, 'Status set since fetch, leaving unchanged.');
          record(add, 'set Triage', 'unchanged');
        } else {
          await applyChange(github, { projectId: add.projectId, itemId, ...add.triage }, { retry: false });
          record(add, 'set Triage', pending);
        }
      }
    } catch (err) {
      record(add, added ? 'set Triage' : addAction(add), 'failed');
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
      await applyChange(github, t, { retry: false });
      written++;
      record(t, 'set Triage', pending);
    } catch (err) {
      record(t, 'set Triage', 'failed');
      log.warning(t, `failed to set Triage in "${t.projectTitle}": ${errorDetail(err, t.isPrivate)}`);
    }
  }

  const failed = outcomes.filter((o) => o.result === 'failed').length;
  const prAdds = adds.filter((a) => a.type === 'PullRequest').length;
  core.notice(
    `Sweep: ${adds.length - prAdds} issues and ${prAdds} PRs to add, ${triages.length} to set Triage` +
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
  sweepPullRequests = true,
}) {
  if (!projectNumbers.includes(sweepProject) || triageProjects.some((n) => !projectNumbers.includes(n))) {
    core.setFailed('sweepProject and triageProjects must be listed in projectNumbers.');
    return;
  }

  let projects = await loadProjects(github, core, org, projectNumbers);
  if (!projects) return;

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
    sweepPullRequests,
    dryRun,
  });
  if (written > 0) projects = await loadProjects(github, core, org, projectNumbers);
  else if (snapshot) projects = snapshot;
  if (!projects) return;

  const log = logger(core);
  const { changes, skipped } = buildPlan(projects);

  for (const s of skipped) {
    log.warning(s, `project "${s.projectTitle}" has no Status option matching "${s.sourceStatus}", skipping.`);
    outcomes.push({ repo: s.repo, isPrivate: s.isPrivate, action: 'sync Status', result: 'skipped (no matching option)' });
  }

  let syncFailed = 0;
  for (const change of changes) {
    const action = dryRun ? 'would set' : 'setting';
    log.info(
      change,
      `${action} "${change.projectTitle}" status ` +
        `${colorStatus(change.currentStatus)} -> ${colorStatus(change.newStatus)} ` +
        `(source: "${change.sourceTitle}")`
    );
    let result = dryRun ? 'would apply' : 'applied';
    if (!dryRun) {
      try {
        await applyChange(github, change);
      } catch (err) {
        result = 'failed';
        syncFailed++;
        log.warning(change, `failed to set "${change.projectTitle}" status: ${errorKind(err)}`);
      }
    }
    outcomes.push({ repo: change.repo, isPrivate: change.isPrivate, action: 'sync Status', result });
  }

  const synced = changes.length - syncFailed;
  core.notice(
    `Done: ${changes.length + skipped.length} mismatches found, ` +
      `${synced} ${dryRun ? 'would be ' : ''}synced, ` +
      `${skipped.length} skipped (no matching option), ${syncFailed} failed.`
  );

  await core.summary.addRaw(buildSummary(outcomes, { dryRun })).write();
  if (syncFailed > 0) core.setFailed(`${syncFailed} status changes failed. See the warnings above.`);
};
