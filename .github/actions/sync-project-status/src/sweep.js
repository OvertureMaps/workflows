// Pure planning logic for the org-wide sweep: given in-scope open issues and
// PRs and the fetched projects, compute which to add to the sweep project and
// which blank issue Statuses to default to Triage. No IO here, so it's
// unit-testable.
'use strict';

const TRIAGE = 'triage';

function findTriageOption(project) {
  return project.statusField?.options?.find((o) => o.name.toLowerCase() === TRIAGE) ?? null;
}

// Computes sweep changes.
// - issues / pullRequests: open issues and PRs from in-scope repos,
//   [{ id, number, repo, isPrivate }]
// - inScopeRepos: Set of nameWithOwner for in-scope repos
// - sweepProject / triageProjects: project numbers
// Returns { adds, triages, noTriageOption }. Each add has a type of 'Issue'
// or 'PullRequest'.
//
// Triage is skipped for any issue that already has a Status in any project, so
// a fresh Triage never outranks a real status in the "newest wins" sync that
// runs after the sweep. PRs are added with a blank Status and never triaged.
function planSweep({ issues, pullRequests = [], inScopeRepos, projects, sweepProject, triageProjects }) {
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

  const present = new Set([
    ...target.items.map((i) => i.content.id),
    ...(target.archivedContentIds ?? []),
  ]);
  const targetTriage = triageProjects.includes(target.number) ? findTriageOption(target) : null;
  if (triageProjects.includes(target.number) && !targetTriage) noTriageOption.push(target.title);

  const candidates = [
    ...issues.map((c) => ({ ...c, type: 'Issue' })),
    ...pullRequests.map((c) => ({ ...c, type: 'PullRequest' })),
  ];
  for (const c of candidates) {
    if (present.has(c.id)) continue;
    present.add(c.id);
    adds.push({
      ref: `${c.repo}#${c.number}`,
      repo: c.repo,
      number: c.number,
      isPrivate: c.isPrivate,
      type: c.type,
      contentId: c.id,
      projectId: target.id,
      projectTitle: target.title,
      triage:
        c.type === 'Issue' && targetTriage && !hasStatus.has(c.id)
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
        contentId: content.id,
        fieldId: project.statusField.id,
        optionId: option.id,
      });
    }
  }

  return { adds, triages, noTriageOption };
}

// Returns copies of the projects with the planned sweep changes applied, so a
// dry run can plan the cross-project sync as the live run would see it.
function applyPlanToSnapshot(projects, { adds, triages }, now = new Date().toISOString()) {
  const triaged = (name) => ({ name, updatedAt: now });
  return projects.map((project) => {
    const items = project.items.map((item) =>
      triages.some((t) => t.projectId === project.id && t.itemId === item.id)
        ? { ...item, fieldValueByName: triaged('Triage') }
        : item
    );
    for (const add of adds.filter((a) => a.projectId === project.id)) {
      items.push({
        id: `dry-run-${add.contentId}`,
        content: {
          id: add.contentId,
          number: add.number,
          __typename: add.type,
          state: 'OPEN',
          repository: { nameWithOwner: add.repo, isPrivate: add.isPrivate },
        },
        fieldValueByName: add.triage ? triaged('Triage') : null,
      });
    }
    return { ...project, items };
  });
}

module.exports = { planSweep, findTriageOption, applyPlanToSnapshot };
