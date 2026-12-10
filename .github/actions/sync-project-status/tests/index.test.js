'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const run = require('../src/index.js');
const { RETRY } = require('../src/projects.js');

RETRY.baseDelayMs = 0;

const READY = { id: 'opt-ready', name: 'Ready' };
const TRIAGE = { id: 'opt-triage', name: 'Triage' };
const BACKLOG = { id: 'opt-backlog', name: 'Backlog' };

function content(id, repo = 'o/in-scope', isPrivate = false) {
  return {
    __typename: 'Issue',
    id,
    number: 1,
    state: 'OPEN',
    repository: { nameWithOwner: repo, isPrivate },
  };
}

// In-memory org: projects keyed by number, each with items; records mutations.
function fakeOrg({ projects, repos, issuesByRepo, prsByRepo = {}, liveStatus = {}, failAdd = [], failStatus = [] }) {
  const mutations = [];
  let fetches = 0;
  const github = {
    async request() {
      return {};
    },
    async paginate(route) {
      if (route.includes('properties/values')) return [];
      return repos;
    },
    async graphql(query, vars) {
      if (query.includes('addProjectV2ItemById')) {
        if (failAdd.includes(vars.contentId)) throw new Error(`Could not resolve to a Repository with the name 'o/secret-repo'`);
        mutations.push({ type: 'add', ...vars });
        return { addProjectV2ItemById: { item: { id: `new-${vars.contentId}` } } };
      }
      if (query.includes('updateProjectV2ItemFieldValue')) {
        if (failStatus.includes(vars.itemId)) throw new Error(`Could not update item in 'o/secret-repo'`);
        mutations.push({ type: 'status', ...vars });
        return {};
      }
      if (query.includes('projectItems')) {
        return { node: { projectItems: { nodes: liveStatus[vars.contentId] ?? [] } } };
      }
      if (query.includes('issues(states: OPEN')) {
        return {
          repository: {
            issues: { pageInfo: { hasNextPage: false }, nodes: issuesByRepo[vars.name] ?? [] },
          },
        };
      }
      if (query.includes('pullRequests(states: OPEN')) {
        return {
          repository: {
            pullRequests: { pageInfo: { hasNextPage: false }, nodes: prsByRepo[vars.name] ?? [] },
          },
        };
      }
      fetches++;
      const p = projects[vars.number];
      return {
        organization: {
          projectV2: {
            id: `P${vars.number}`,
            title: `Project ${vars.number}`,
            field: p.field,
            items: { pageInfo: { hasNextPage: false }, nodes: p.items },
          },
        },
      };
    },
  };
  return { github, mutations, fetchCount: () => fetches };
}

function fakeCore() {
  const log = { info: [], warning: [], error: [], notice: [], failed: [], debug: [], summary: [] };
  return {
    log,
    info: (m) => log.info.push(m),
    warning: (m) => log.warning.push(m),
    error: (m) => log.error.push(m),
    notice: (m) => log.notice.push(m),
    debug: (m) => log.debug.push(m),
    setFailed: (m) => log.failed.push(m),
    summary: {
      addRaw(text) {
        log.summary.push(text);
        return this;
      },
      async write() {},
    },
  };
}

const field = (id, options = [TRIAGE, BACKLOG]) => ({ id, options });
const repo = (name, isPrivate = false) => ({
  name,
  full_name: `o/${name}`,
  archived: false,
  disabled: false,
  has_issues: true,
  open_issues_count: 1,
  private: isPrivate,
});
const blankItem = (id, repoName, isPrivate) => ({
  id: `item-${id}`,
  isArchived: false,
  content: content(id, repoName, isPrivate),
  fieldValueByName: null,
});

function baseOrg(overrides = {}) {
  return fakeOrg({
    projects: {
      84: { field: field('F84'), items: [blankItem('I-blank')] },
      78: { field: field('F78', [BACKLOG]), items: [] },
    },
    repos: [repo('in-scope')],
    issuesByRepo: { 'in-scope': [{ id: 'I-new', number: 2 }] },
    ...overrides,
  });
}

const args = (org, core, overrides = {}) => ({
  github: org.github,
  core,
  org: 'o',
  projectNumbers: [84, 78],
  dryRun: false,
  excludeProperty: 'exclude_from_project_management',
  sweepProject: 84,
  triageProjects: [84],
  ...overrides,
});

test('run never names private repos in logs, warnings, or the summary', async () => {
  const org = baseOrg({
    projects: {
      84: { field: field('F84'), items: [blankItem('I-secret', 'o/secret-repo', true)] },
      78: { field: field('F78', [BACKLOG]), items: [] },
    },
    repos: [repo('secret-repo', true), repo('in-scope')],
    issuesByRepo: { 'secret-repo': [{ id: 'I-s2', number: 7 }], 'in-scope': [{ id: 'I-new', number: 2 }] },
    failAdd: ['I-s2'],
  });
  const core = fakeCore();
  await run(args(org, core, { triageProjects: [84] }));

  const visible = [...core.log.info, ...core.log.warning, ...core.log.notice, ...core.log.summary, ...core.log.debug].join('\n');
  assert.ok(!visible.includes('secret-repo'));
  assert.ok(visible.includes('(private repos)'));
  assert.ok(visible.includes('o/in-scope#2'));
  assert.ok(core.log.warning.some((m) => m.includes('details withheld for private repos')));
});

test('run writes a job summary counted by repo, action, and result', async () => {
  const core = fakeCore();
  await run(args(baseOrg(), core));
  assert.equal(core.log.summary.length, 1);
  assert.match(core.log.summary[0], /\| o\/in-scope \| add issue to project \| applied \| 1 \|/);
  assert.match(core.log.summary[0], /\| o\/in-scope \| set Triage \| applied \| 2 \|/);
});

test('run labels summary results as would apply in dry-run mode', async () => {
  const core = fakeCore();
  await run(args(baseOrg(), core, { dryRun: true }));
  assert.match(core.log.summary[0], /dry run, nothing applied/);
  assert.match(core.log.summary[0], /would apply/);
});

test('run adds Triage for an issue added to the project and counts a failed add', async () => {
  const core = fakeCore();
  await run(args(baseOrg({ failAdd: ['I-new'] }), core));
  assert.match(core.log.summary[0], /\| add issue to project \| failed \| 1 \|/);
});

test('run adds open PRs without Status and counts them separately from issues', async () => {
  const org = baseOrg({ prsByRepo: { 'in-scope': [{ id: 'PR-new', number: 3 }] } });
  const core = fakeCore();
  await run(args(org, core));
  assert.ok(org.mutations.some((m) => m.type === 'add' && m.contentId === 'PR-new'));
  assert.ok(!org.mutations.some((m) => m.type === 'status' && m.itemId === 'new-PR-new'));
  assert.match(core.log.summary[0], /\| o\/in-scope \| add PR to project \| applied \| 1 \|/);
  assert.match(core.log.summary[0], /\| o\/in-scope \| add issue to project \| applied \| 1 \|/);
  assert.ok(core.log.notice.some((m) => m.includes('1 issues and 1 PRs to add')));
});

test('run sweeps PRs from repos with no open issues', async () => {
  const org = baseOrg({
    repos: [{ ...repo('prs-only'), has_issues: false }],
    issuesByRepo: {},
    prsByRepo: { 'prs-only': [{ id: 'PR-only', number: 4 }] },
  });
  await run(args(org, fakeCore()));
  assert.ok(org.mutations.some((m) => m.type === 'add' && m.contentId === 'PR-only'));
});

test('run sweeps issues only when sweepPullRequests is false', async () => {
  const org = baseOrg({ prsByRepo: { 'in-scope': [{ id: 'PR-new', number: 3 }] } });
  await run(args(org, fakeCore(), { sweepPullRequests: false }));
  assert.ok(!org.mutations.some((m) => m.contentId === 'PR-new'));
  assert.ok(org.mutations.some((m) => m.contentId === 'I-new'));
});

test('run never names private repos when adding PRs', async () => {
  const org = baseOrg({
    repos: [repo('secret-repo', true)],
    issuesByRepo: {},
    prsByRepo: { 'secret-repo': [{ id: 'PR-s', number: 9 }] },
  });
  const core = fakeCore();
  await run(args(org, core));
  const visible = [...core.log.info, ...core.log.notice, ...core.log.summary].join('\n');
  assert.ok(!visible.includes('secret-repo'));
  assert.match(core.log.summary[0], /\| \(private repos\) \| add PR to project \| applied \| 1 \|/);
});

test('run adds missing issues as Triage and defaults blank Status', async () => {
  const org = baseOrg();
  await run(args(org, fakeCore()));
  assert.deepEqual(
    org.mutations.map((m) => [m.type, m.contentId ?? m.itemId, m.optionId]),
    [
      ['add', 'I-new', undefined],
      ['status', 'new-I-new', 'opt-triage'],
      ['status', 'item-I-blank', 'opt-triage'],
    ]
  );
});

test('run refetches projects after the sweep writes', async () => {
  const org = baseOrg();
  await run(args(org, fakeCore()));
  assert.equal(org.fetchCount(), 4);
});

test('run does not refetch when the sweep writes nothing', async () => {
  const org = baseOrg({ issuesByRepo: {}, projects: { 84: { field: field('F84'), items: [] }, 78: { field: field('F78', [BACKLOG]), items: [] } } });
  await run(args(org, fakeCore()));
  assert.equal(org.mutations.length, 0);
  assert.equal(org.fetchCount(), 2);
});

test('run in dry-run mode applies no mutations', async () => {
  const org = baseOrg();
  const core = fakeCore();
  await run(args(org, core, { dryRun: true }));
  assert.equal(org.mutations.length, 0);
  assert.ok(core.log.info.some((m) => m.includes('would add')));
  assert.ok(core.log.info.some((m) => m.includes('would set')));
});

test('run leaves an item unchanged when its Status was set since the fetch', async () => {
  const org = baseOrg({
    liveStatus: { 'I-blank': [{ project: { number: 84 }, fieldValueByName: { name: 'Backlog' } }] },
  });
  const core = fakeCore();
  await run(args(org, core));
  assert.ok(!org.mutations.some((m) => m.itemId === 'item-I-blank'));
  assert.ok(core.log.info.some((m) => m.includes('Status set since fetch')));
});

test('run does not default Triage when another project gained a Status since the fetch', async () => {
  const org = baseOrg({
    liveStatus: { 'I-blank': [{ project: { number: 78 }, fieldValueByName: { name: 'In Progress' } }] },
  });
  await run(args(org, fakeCore()));
  assert.ok(!org.mutations.some((m) => m.itemId === 'item-I-blank'));
});

test('run ignores Statuses in projects outside projectNumbers when guarding Triage', async () => {
  const org = baseOrg({
    liveStatus: { 'I-blank': [{ project: { number: 999 }, fieldValueByName: { name: 'Done' } }] },
  });
  await run(args(org, fakeCore()));
  assert.ok(org.mutations.some((m) => m.itemId === 'item-I-blank'));
});

test('run skips the Triage write on a newly added issue that already has a Status', async () => {
  const org = baseOrg({
    liveStatus: { 'I-new': [{ project: { number: 78 }, fieldValueByName: { name: 'Ready' } }] },
  });
  const core = fakeCore();
  await run(args(org, core));
  assert.ok(org.mutations.some((m) => m.type === 'add' && m.contentId === 'I-new'));
  assert.ok(!org.mutations.some((m) => m.itemId === 'new-I-new'));
  assert.match(core.log.summary[0], /set Triage \| unchanged/);
});

test('dry run plans the sync as if the sweep writes had landed', async () => {
  const backlogIn54 = { id: 'item-54', isArchived: false, content: content('I-new'), fieldValueByName: { name: 'Backlog', updatedAt: '2026-01-01T00:00:00Z' } };
  const org = baseOrg({
    projects: {
      84: { field: field('F84'), items: [] },
      54: { field: field('F54'), items: [backlogIn54] },
    },
  });
  const core = fakeCore();
  await run(args(org, core, { projectNumbers: [84, 54], triageProjects: [84], dryRun: true }));
  assert.equal(org.mutations.length, 0);
  assert.ok(core.log.info.some((m) => m.includes('would set "Project 84"') && m.includes('Backlog')));
});

test('run does not re-add an issue whose project item is archived', async () => {
  const archived = { id: 'item-arch', isArchived: true, content: content('I-new'), fieldValueByName: null };
  const org = baseOrg({
    projects: {
      84: { field: field('F84'), items: [archived] },
      78: { field: field('F78', [BACKLOG]), items: [] },
    },
  });
  await run(args(org, fakeCore()));
  assert.ok(!org.mutations.some((m) => m.type === 'add'));
});

test('run logs a failed add and continues with the rest', async () => {
  const org = baseOrg({ failAdd: ['I-new'] });
  const core = fakeCore();
  await run(args(org, core));
  assert.ok(core.log.warning.some((m) => m.includes('failed to add')));
  assert.ok(org.mutations.some((m) => m.itemId === 'item-I-blank'));
  assert.deepEqual(core.log.failed, []);
});

test('run skips repos whose issue listing fails and warns', async () => {
  const org = baseOrg();
  const original = org.github.graphql;
  org.github.graphql = async (query, vars) => {
    if (query.includes('issues(states: OPEN')) throw new Error('listing failed');
    return original(query, vars);
  };
  const core = fakeCore();
  await run(args(org, core));
  assert.ok(core.log.warning.some((m) => m.includes('failed to list open issues')));
  assert.ok(org.mutations.some((m) => m.itemId === 'item-I-blank'));
});

test('run rejects a sweepProject or triageProjects outside projectNumbers', async () => {
  const core = fakeCore();
  await run(args(baseOrg(), core, { sweepProject: 99 }));
  await run(args(baseOrg(), core, { triageProjects: [84, 99] }));
  assert.equal(core.log.failed.length, 2);
});

test('run fails when a project has no Status options', async () => {
  const org = baseOrg({
    projects: { 84: { field: field('F84', []), items: [] }, 78: { field: field('F78'), items: [] } },
  });
  const core = fakeCore();
  await run(args(org, core));
  assert.equal(core.log.failed.length, 1);
  assert.equal(org.mutations.length, 0);
});

test('run stops without writing when a project cannot be read after retries', async () => {
  const org = baseOrg();
  const original = org.github.graphql;
  org.github.graphql = async (query, vars) => {
    if (query.includes('projectV2(number') && vars.number === 78) {
      throw Object.assign(new Error('Something went wrong'), { errors: [{ type: 'INTERNAL' }], headers: { 'x-github-request-id': 'REQ-1' } });
    }
    return original(query, vars);
  };
  const core = fakeCore();
  await run(args(org, core));
  assert.equal(org.mutations.length, 0);
  assert.equal(core.log.failed.length, 1);
  assert.ok(core.log.error.some((m) => m.includes('Project #78') && m.includes('INTERNAL (request REQ-1)')));
  assert.equal(core.log.summary.length, 0);
});

test('run logs a failed status change, keeps going, and fails the run at the end', async () => {
  const shared = (id, name, updatedAt) => ({
    id: `item-${id}`,
    isArchived: false,
    content: content('I-shared'),
    fieldValueByName: { name, updatedAt },
  });
  const org = baseOrg({
    projects: {
      84: { field: field('F84', [TRIAGE, BACKLOG, READY]), items: [shared('84', 'Ready', '2026-02-01T00:00:00Z')] },
      78: { field: field('F78', [BACKLOG, READY]), items: [shared('78', 'Backlog', '2026-01-01T00:00:00Z')] },
    },
    issuesByRepo: {},
    failStatus: ['item-78'],
  });
  const core = fakeCore();
  await run(args(org, core));
  assert.ok(core.log.warning.some((m) => m.includes('failed to set "Project 78" status')));
  assert.match(core.log.summary[0], /\| o\/in-scope \| sync Status \| failed \| 1 \|/);
  assert.equal(core.log.failed.length, 1);
  assert.match(core.log.failed[0], /1 status changes failed/);
});

test('run warns about triage projects without a Triage option', async () => {
  const org = baseOrg({
    projects: { 84: { field: field('F84', [BACKLOG]), items: [] }, 78: { field: field('F78', [BACKLOG]), items: [] } },
    issuesByRepo: {},
  });
  const core = fakeCore();
  await run(args(org, core));
  assert.ok(core.log.warning.some((m) => m.includes('no Triage Status option')));
});
