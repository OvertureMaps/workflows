// Pure planning logic for the org-wide sweep: given in-scope open issues and
// the fetched projects, compute which issues to add to the sweep project and
// which blank Statuses to default to Triage. No IO here, so it's unit-testable.
'use strict';

const TRIAGE = 'triage';

function findTriageOption(project) {
  return project.statusField?.options?.find((o) => o.name.toLowerCase() === TRIAGE) ?? null;
}

// Computes sweep changes.
// - issues: open issues from in-scope repos, [{ id, number, repo }]
// - inScopeRepos: Set of nameWithOwner for in-scope repos
// - sweepProject / triageProjects: project numbers
// Returns { adds, triages, noTriageOption }.
//
// Triage is skipped for any issue that already has a Status in any project, so
// a fresh Triage never outranks a real status in the "newest wins" sync that
// runs after the sweep.
function planSweep({ issues, inScopeRepos, projects, sweepProject, triageProjects }) {
  const adds = [];
  const triages = [];
  const noTriageOption = [];

  const hasStatus = new Set();
  for (const project of projects) {
    for (const item of project.items) {
      if (item.fieldValueByName?.name) hasStatus.add(item.content.id);
    }
  }

  const target = projects.find((p) => p.number === sweepProject);
  if (!target) return { adds, triages, noTriageOption };

  const present = new Set(target.items.map((i) => i.content.id));
  const targetTriage = triageProjects.includes(target.number) ? findTriageOption(target) : null;
  if (triageProjects.includes(target.number) && !targetTriage) noTriageOption.push(target.title);

  for (const issue of issues) {
    if (present.has(issue.id)) continue;
    adds.push({
      ref: `${issue.repo}#${issue.number}`,
      repo: issue.repo,
      number: issue.number,
      isPrivate: issue.isPrivate,
      issueId: issue.id,
      projectId: target.id,
      projectTitle: target.title,
      triage:
        targetTriage && !hasStatus.has(issue.id)
          ? { fieldId: target.statusField.id, optionId: targetTriage.id }
          : null,
    });
  }

  for (const project of projects) {
    if (!triageProjects.includes(project.number)) continue;
    const option = findTriageOption(project);
    if (!option) {
      if (project !== target) noTriageOption.push(project.title);
      continue;
    }
    for (const item of project.items) {
      const { content } = item;
      if (content.__typename !== 'Issue' || content.state !== 'OPEN') continue;
      if (!inScopeRepos.has(content.repository.nameWithOwner)) continue;
      if (hasStatus.has(content.id)) continue;
      triages.push({
        ref: `${content.repository.nameWithOwner}#${content.number}`,
        repo: content.repository.nameWithOwner,
        number: content.number,
        isPrivate: content.repository.isPrivate,
        projectTitle: project.title,
        projectId: project.id,
        itemId: item.id,
        fieldId: project.statusField.id,
        optionId: option.id,
      });
    }
  }

  return { adds, triages, noTriageOption };
}

module.exports = { planSweep, findTriageOption };
