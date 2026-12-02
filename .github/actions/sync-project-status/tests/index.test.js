'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const run = require('../src/index.js');

const TRIAGE = { id: 'opt-triage', name: 'Triage' };
const BACKLOG = { id: 'opt-backlog', name: 'Backlog' };

function content(id, repo = 'o/in-scope') {
  return { __typename: 'Issue', id, number: 1, state: 'OPEN', repository: { nameWithOwner: repo } };
}

// In-memory org: projects keyed by number, each with items; records mutations.
function fakeOrg({ projects, repos, issuesByRepo, liveStatus = {}, failAdd = [] }) {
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
        if (failAdd.includes(vars.contentId)) throw new Error('add failed');
        mutations.push({ type: 'add', ...vars });
        return { addProjectV2ItemById: { item: { id: `new-${vars.contentId}` } } };
      }
      if (query.includes('updateProjectV2ItemFieldValue')) {
        mutations.push({ type: 'status', ...vars });
        return {};
      }
      if (query.includes('node(id: $itemId)')) {
        return { node: { fieldValueByName: liveStatus[vars.itemId] ?? null } };
      }
      if (query.includes('issues(states: OPEN')) {
        return {
          repository: {
            issues: { pageInfo: { hasNextPage: false }, nodes: issuesByRepo[vars.name] ?? [] },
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
  const log = { info: [], warning: [], notice: [], failed: [] };
  return {
    log,
    info: (m) => log.info.push(m),
    warning: (m) => log.warning.push(m),
    notice: (m) => log.notice.push(m),
    setFailed: (m) => log.failed.push(m),
  };
}

const field = (id, options = [TRIAGE, BACKLOG]) => ({ id, options });
const repo = (name) => ({
  name,
  full_name: `o/${name}`,
  archived: false,
  disabled: false,
  has_issues: true,
  open_issues_count: 1,
});
const blankItem = (id) => ({
  id: `item-${id}`,
  isArchived: false,
  content: content(id),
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
  const org = baseOrg({ liveStatus: { 'item-I-blank': { name: 'Backlog' } } });
  const core = fakeCore();
  await run(args(org, core));
  assert.ok(!org.mutations.some((m) => m.itemId === 'item-I-blank'));
  assert.ok(core.log.info.some((m) => m.includes('Status set since fetch')));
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

test('run warns about triage projects without a Triage option', async () => {
  const org = baseOrg({
    projects: { 84: { field: field('F84', [BACKLOG]), items: [] }, 78: { field: field('F78', [BACKLOG]), items: [] } },
    issuesByRepo: {},
  });
  const core = fakeCore();
  await run(args(org, core));
  assert.ok(core.log.warning.some((m) => m.includes('no Triage Status option')));
});
