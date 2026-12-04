'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planSweep, applyPlanToSnapshot } = require('../src/sweep.js');
const { buildPlan, pickSource } = require('../src/plan.js');

const TRIAGE = { id: 'opt-triage', name: 'Triage' };
const BACKLOG = { id: 'opt-backlog', name: 'Backlog' };

function project(number, items, options = [TRIAGE, BACKLOG]) {
  return {
    number,
    id: `P${number}`,
    title: `Project ${number}`,
    statusField: { id: `F${number}`, options },
    items,
  };
}

function item(id, status, content = {}) {
  return {
    id: `item-${id}`,
    content: {
      id,
      number: 1,
      __typename: 'Issue',
      state: 'OPEN',
      repository: { nameWithOwner: 'o/in-scope' },
      ...content,
    },
    fieldValueByName: status ? { name: status, updatedAt: '2026-01-01T00:00:00Z' } : null,
  };
}

const issue = (id, repo = 'o/in-scope') => ({ id, number: 1, repo });
const sweep = (overrides) =>
  planSweep({
    issues: [],
    inScopeRepos: new Set(['o/in-scope']),
    projects: [],
    sweepProject: 84,
    triageProjects: [84, 54, 85],
    ...overrides,
  });

test('sweep adds issues missing from the sweep project with Triage', () => {
  const { adds } = sweep({
    issues: [issue('I1'), issue('I2')],
    projects: [project(84, [item('I1', 'Backlog')])],
  });
  assert.equal(adds.length, 1);
  assert.equal(adds[0].contentId, 'I2');
  assert.equal(adds[0].type, 'Issue');
  assert.deepEqual(adds[0].triage, { fieldId: 'F84', optionId: 'opt-triage' });
});

test('sweep adds without Triage when the issue has a Status in another project', () => {
  const { adds } = sweep({
    issues: [issue('I1')],
    projects: [project(84, []), project(78, [item('I1', 'In Progress')], [BACKLOG])],
  });
  assert.equal(adds.length, 1);
  assert.equal(adds[0].triage, null);
});

test('sweep sets Triage on blank open issues in triage projects', () => {
  const { triages } = sweep({
    projects: [project(84, [item('I1', null), item('I2', 'Backlog')])],
  });
  assert.deepEqual(
    triages.map((t) => t.itemId),
    ['item-I1']
  );
});

test('sweep never sets Triage on pull requests, closed issues, or out-of-scope repos', () => {
  const { triages } = sweep({
    projects: [
      project(84, [
        item('PR1', null, { __typename: 'PullRequest' }),
        item('I2', null, { state: 'CLOSED' }),
        item('I3', null, { repository: { nameWithOwner: 'o/excluded' } }),
      ]),
    ],
  });
  assert.equal(triages.length, 0);
});

test('sweep never writes Triage to a project outside triageProjects', () => {
  const { triages } = sweep({
    projects: [project(84, []), project(78, [item('I1', null)])],
  });
  assert.equal(triages.length, 0);
});

test('sweep skips Triage when the item has a Status in another project', () => {
  const { triages } = sweep({
    projects: [project(84, [item('I1', null)]), project(54, [item('I1', 'Backlog')])],
  });
  assert.equal(triages.length, 0);
});

test('sweep does not re-add issues whose project item is archived', () => {
  const target = project(84, []);
  target.archivedContentIds = new Set(['I1']);
  const { adds } = sweep({ issues: [issue('I1')], projects: [target] });
  assert.equal(adds.length, 0);
});

test('applyPlanToSnapshot applies adds and Triage in memory without mutating input', () => {
  const p84 = project(84, [item('I1', null)]);
  const plan = sweep({
    issues: [issue('I2')],
    projects: [p84],
  });
  const [snap] = applyPlanToSnapshot([p84], plan, '2026-03-01T00:00:00Z');
  assert.equal(p84.items.length, 1);
  assert.equal(p84.items[0].fieldValueByName, null);
  assert.equal(snap.items.length, 2);
  assert.equal(snap.items[0].fieldValueByName.name, 'Triage');
  assert.equal(snap.items[1].content.id, 'I2');
  assert.equal(snap.items[1].fieldValueByName.name, 'Triage');
});

test('sweep adds missing PRs with a blank Status and never triages them', () => {
  const { adds, triages } = sweep({
    issues: [issue('I1')],
    pullRequests: [issue('PR1'), issue('PR2')],
    projects: [project(84, [item('PR2', null, { __typename: 'PullRequest' })])],
  });
  assert.deepEqual(
    adds.map((a) => [a.contentId, a.type, a.triage]),
    [
      ['I1', 'Issue', { fieldId: 'F84', optionId: 'opt-triage' }],
      ['PR1', 'PullRequest', null],
    ]
  );
  assert.equal(triages.length, 0);
});

test('sweep does not re-add PRs whose project item is archived', () => {
  const target = project(84, []);
  target.archivedContentIds = new Set(['PR1']);
  const { adds } = sweep({ pullRequests: [issue('PR1')], projects: [target] });
  assert.equal(adds.length, 0);
});

test('applyPlanToSnapshot keeps the PR type and leaves its Status blank', () => {
  const p84 = project(84, []);
  const plan = sweep({ pullRequests: [issue('PR1')], projects: [p84] });
  const [snap] = applyPlanToSnapshot([p84], plan);
  assert.equal(snap.items[0].content.__typename, 'PullRequest');
  assert.equal(snap.items[0].fieldValueByName, null);
});

test('sync never writes Status on a pull request in multiple projects', () => {
  const pr = (status, updatedAt) => {
    const i = item('PR1', status, { __typename: 'PullRequest' });
    i.fieldValueByName.updatedAt = updatedAt;
    return i;
  };
  const { changes, skipped } = buildPlan([
    project(84, [pr('Backlog', '2026-01-01T00:00:00Z')]),
    project(54, [pr('Triage', '2026-02-01T00:00:00Z')]),
  ]);
  assert.equal(changes.length + skipped.length, 0);
});

test('sweep reports triage projects with no Triage option', () => {
  const { triages, noTriageOption } = sweep({
    projects: [project(84, [item('I1', null)], [BACKLOG])],
  });
  assert.equal(triages.length, 0);
  assert.deepEqual(noTriageOption, ['Project 84']);
});

test('sync copies the newest Status and matches option names case-insensitively', () => {
  const older = item('I1', 'Backlog');
  const newer = item('I1', 'in progress');
  newer.fieldValueByName.updatedAt = '2026-02-01T00:00:00Z';
  const projects = [
    project(84, [older], [BACKLOG, { id: 'opt-ip', name: 'In Progress' }]),
    project(78, [newer], [BACKLOG]),
  ];

  assert.equal(pickSource([{ item: older }, { item: newer }]).item, newer);
  const { changes } = buildPlan(projects);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].projectTitle, 'Project 84');
  assert.equal(changes[0].optionId, 'opt-ip');
});

test('sync treats Blocked and Needs Input as the same Status in both directions', () => {
  const NEEDS_INPUT = { id: 'opt-ni', name: 'Needs Input' };
  const BLOCKED = { id: 'opt-bl', name: 'Blocked' };
  const newer = (status) => {
    const i = item('I1', status);
    i.fieldValueByName.updatedAt = '2026-02-01T00:00:00Z';
    return i;
  };

  // Blocked in 78 reaches 84 as Needs Input.
  let { changes, skipped } = buildPlan([
    project(84, [item('I1', 'Backlog')], [BACKLOG, NEEDS_INPUT]),
    project(78, [newer('Blocked')], [BACKLOG, BLOCKED]),
  ]);
  assert.equal(skipped.length, 0);
  assert.equal(changes[0].optionId, 'opt-ni');

  // Needs Input in 84 reaches 78 as Blocked.
  ({ changes, skipped } = buildPlan([
    project(84, [newer('Needs Input')], [BACKLOG, NEEDS_INPUT]),
    project(78, [item('I1', 'Backlog')], [BACKLOG, BLOCKED]),
  ]));
  assert.equal(skipped.length, 0);
  assert.equal(changes[0].optionId, 'opt-bl');

  // Already equivalent: no change.
  ({ changes, skipped } = buildPlan([
    project(84, [newer('Needs Input')], [BACKLOG, NEEDS_INPUT]),
    project(78, [item('I1', 'Blocked')], [BACKLOG, BLOCKED]),
  ]));
  assert.equal(changes.length + skipped.length, 0);
});

test('sync skips a mismatch with no matching option in the target project', () => {
  const older = item('I1', 'Backlog');
  const newer = item('I1', 'Blocked');
  newer.fieldValueByName.updatedAt = '2026-02-01T00:00:00Z';
  const { changes, skipped } = buildPlan([project(84, [older]), project(78, [newer], [BACKLOG])]);
  assert.equal(changes.length, 0);
  assert.equal(skipped.length, 1);
});
