'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchInScopeRepos, fetchOpenIssues, fetchOpenPullRequests } = require('../src/org.js');
const { fetchProject, applyChange, addItem, hasAnyStatus, RETRY } = require('../src/projects.js');

RETRY.baseDelayMs = 0;

const internalError = () =>
  Object.assign(new Error('Something went wrong while executing your query'), {
    errors: [{ type: 'INTERNAL', message: 'Something went wrong' }],
  });

function fakeGithub({ schemaError, values = [], repos = [], graphql } = {}) {
  const calls = { request: [], paginate: [], graphql: [] };
  return {
    calls,
    async request(route, params) {
      calls.request.push({ route, params });
      if (schemaError) throw schemaError;
      return { data: {} };
    },
    async paginate(route, params) {
      calls.paginate.push({ route, params });
      return route.includes('properties/values') ? values : repos;
    },
    async graphql(query, vars) {
      calls.graphql.push({ query, vars });
      return graphql(query, vars);
    },
  };
}

const repo = (name, overrides = {}) => ({
  name,
  full_name: `o/${name}`,
  archived: false,
  disabled: false,
  has_issues: true,
  open_issues_count: 2,
  ...overrides,
});
const prop = (name, value, property = 'exclude_from_project_management') => ({
  repository_name: name,
  properties: [{ property_name: property, value }],
});

test('fetchInScopeRepos throws when the property is not defined', async () => {
  const github = fakeGithub({ schemaError: Object.assign(new Error('nf'), { status: 404 }) });
  await assert.rejects(
    fetchInScopeRepos(github, 'o', 'exclude_from_project_management'),
    /"exclude_from_project_management" is not defined/
  );
  assert.equal(github.calls.paginate.length, 0);
});

test('fetchInScopeRepos rethrows non-404 errors', async () => {
  const github = fakeGithub({ schemaError: Object.assign(new Error('boom'), { status: 500 }) });
  await assert.rejects(fetchInScopeRepos(github, 'o', 'p'), /boom/);
});

test('fetchInScopeRepos drops archived, disabled, and excluded repos', async () => {
  const github = fakeGithub({
    values: [
      prop('excluded', 'true'),
      prop('included', 'false'),
      prop('other-property', 'true', 'something_else'),
    ],
    repos: [
      repo('excluded'),
      repo('included'),
      repo('other-property'),
      repo('archived', { archived: true }),
      repo('disabled', { disabled: true }),
      repo('unset'),
    ],
  });
  const result = await fetchInScopeRepos(github, 'o', 'exclude_from_project_management');
  assert.deepEqual(
    result.map((r) => r.name),
    ['included', 'other-property', 'unset']
  );
  assert.equal(result[0].nameWithOwner, 'o/included');
});

test('fetchInScopeRepos marks repos without open issues or with issues disabled', async () => {
  const github = fakeGithub({
    repos: [
      repo('busy'),
      repo('quiet', { open_issues_count: 0 }),
      repo('no-issues', { has_issues: false }),
    ],
  });
  const result = await fetchInScopeRepos(github, 'o', 'p');
  assert.deepEqual(
    result.map((r) => [r.name, r.hasOpenIssues, r.hasOpenIssuesOrPullRequests]),
    [
      ['busy', true, true],
      ['quiet', false, false],
      ['no-issues', false, true],
    ]
  );
});

test('fetchOpenPullRequests pages newest first and stops at the age cutoff', async () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  const pages = [
    {
      pageInfo: { hasNextPage: true, endCursor: 'c1' },
      nodes: [{ id: 'PR1', number: 1, createdAt: '2026-12-03T11:30:00Z' }],
    },
    {
      pageInfo: { hasNextPage: true, endCursor: 'c2' },
      nodes: [
        { id: 'PR2', number: 2, createdAt: '2026-12-03T11:00:00Z' },
        { id: 'PR3', number: 3, createdAt: '2026-12-01T11:00:00Z' },
      ],
    },
    { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
  ];
  const github = fakeGithub({
    graphql: () => ({ repository: { pullRequests: pages.shift() } }),
  });
  const repo = { name: 'r', nameWithOwner: 'o/r', isPrivate: true };
  const prs = await fetchOpenPullRequests(github, 'o', repo, { maxAgeHours: 2, now });
  assert.deepEqual(prs, [
    { id: 'PR1', number: 1, repo: 'o/r', isPrivate: true },
    { id: 'PR2', number: 2, repo: 'o/r', isPrivate: true },
  ]);
  assert.deepEqual(
    github.calls.graphql.map((c) => c.vars.cursor),
    [null, 'c1']
  );
  const { query } = github.calls.graphql[0];
  assert.match(query, /pullRequests\(states: OPEN, first: 100, after: \$cursor,/);
  assert.match(query, /orderBy: \{ field: CREATED_AT, direction: DESC \}/);
});

test('fetchOpenIssues pages until hasNextPage is false', async () => {
  const pages = [
    { pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [{ id: 'I1', number: 1 }] },
    { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: 'I2', number: 2 }] },
  ];
  const github = fakeGithub({
    graphql: () => ({ repository: { issues: pages.shift() } }),
  });
  const issues = await fetchOpenIssues(github, 'o', { name: 'r', nameWithOwner: 'o/r', isPrivate: false });
  assert.deepEqual(issues, [
    { id: 'I1', number: 1, repo: 'o/r', isPrivate: false },
    { id: 'I2', number: 2, repo: 'o/r', isPrivate: false },
  ]);
  assert.deepEqual(
    github.calls.graphql.map((c) => c.vars.cursor),
    [null, 'c1']
  );
});

test('fetchOpenIssues stops paging at the first issue older than maxAgeHours', async () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  const pages = [
    {
      pageInfo: { hasNextPage: true, endCursor: 'c1' },
      nodes: [
        { id: 'I1', number: 1, createdAt: '2026-12-03T11:00:00Z' },
        { id: 'I2', number: 2, createdAt: '2026-12-01T11:00:00Z' },
      ],
    },
    { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
  ];
  const github = fakeGithub({
    graphql: () => ({ repository: { issues: pages.shift() } }),
  });
  const repo = { name: 'r', nameWithOwner: 'o/r', isPrivate: false };
  const issues = await fetchOpenIssues(github, 'o', repo, { maxAgeHours: 24, now });
  assert.deepEqual(issues.map((i) => i.id), ['I1']);
  assert.equal(github.calls.graphql.length, 1);
});

test('fetchProject pages items and drops archived, content-less, and out-of-org items', async () => {
  const repoOf = (name) => ({ nameWithOwner: name });
  const node = (id, extra = {}) => ({
    id,
    isArchived: false,
    content: { id: `C-${id}`, repository: repoOf('o/r') },
    ...extra,
  });
  const pages = [
    {
      pageInfo: { hasNextPage: true, endCursor: 'c1' },
      nodes: [node('a'), node('b', { isArchived: true }), null],
    },
    {
      pageInfo: { hasNextPage: false },
      nodes: [
        node('c'),
        node('d', { content: {} }),
        node('e', { content: { id: 'C-e', repository: repoOf('other/r') } }),
      ],
    },
  ];
  const github = fakeGithub({
    graphql: () => ({
      organization: {
        projectV2: {
          id: 'P',
          title: 'T',
          field: { id: 'F', options: [] },
          items: pages.shift(),
        },
      },
    }),
  });
  const project = await fetchProject(github, 'o', 84);
  assert.equal(project.number, 84);
  assert.equal(project.id, 'P');
  assert.equal(project.statusField.id, 'F');
  assert.deepEqual(
    project.items.map((i) => i.id),
    ['a', 'c']
  );
  assert.deepEqual([...project.archivedContentIds], ['C-b']);
});

test('fetchProject requests content type and state for the sweep', async () => {
  const github = fakeGithub({
    graphql: () => ({
      organization: {
        projectV2: { id: 'P', title: 'T', field: null, items: { pageInfo: {}, nodes: [] } },
      },
    }),
  });
  await fetchProject(github, 'o', 84);
  const { query } = github.calls.graphql[0];
  assert.match(query, /__typename/);
  assert.match(query, /state/);
});

test('fetchProject keeps the rest of a page when one item is unreadable', async () => {
  const item = (id) => ({ id, isArchived: false, content: { id: `C-${id}`, repository: { nameWithOwner: 'o/r' } } });
  const partial = (nodes) =>
    Object.assign(new Error('Something went wrong'), {
      errors: [{ type: 'INTERNAL', path: ['organization', 'projectV2', 'items', 'nodes', 1, 'content'] }],
      data: {
        organization: {
          projectV2: {
            id: 'P',
            title: 'T',
            field: { id: 'F', options: [] },
            items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes },
          },
        },
      },
    });
  const github = fakeGithub({ graphql: () => { throw partial([item('a'), null, item('c')]); } });
  const project = await fetchProject(github, 'o', 84);
  assert.deepEqual(project.items.map((i) => i.id), ['a', 'c']);
  assert.equal(project.skipped.length, 1);
  assert.equal(project.id, 'P');
});

test('fetchProject still fails when an item node is intact and only its Status failed', async () => {
  const github = fakeGithub({
    graphql: () => {
      throw Object.assign(new Error('Something went wrong'), {
        errors: [{ type: 'INTERNAL', path: ['organization', 'projectV2', 'items', 'nodes', 1, 'fieldValueByName'] }],
        data: {
          organization: {
            projectV2: {
              id: 'P',
              title: 'T',
              field: { id: 'F', options: [] },
              items: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  { id: 'a', isArchived: false, content: { id: 'C-a', repository: { nameWithOwner: 'o/r' } }, fieldValueByName: null },
                  { id: 'b', isArchived: false, content: { id: 'C-b', repository: { nameWithOwner: 'o/r' } }, fieldValueByName: null },
                ],
              },
            },
          },
        },
      });
    },
  });
  await assert.rejects(fetchProject(github, 'o', 84), /Something went wrong/);
});

test('fetchProject still fails when the error is not limited to items', async () => {
  const github = fakeGithub({
    graphql: () => {
      throw Object.assign(new Error('Something went wrong'), {
        errors: [{ type: 'INTERNAL', path: ['organization', 'projectV2', 'field'] }],
        data: { organization: { projectV2: { id: 'P', items: { pageInfo: {}, nodes: [] } } } },
      });
    },
  });
  await assert.rejects(fetchProject(github, 'o', 84), /Something went wrong/);
});

test('applyChange passes the planned ids to the mutation', async () => {
  const github = fakeGithub({ graphql: () => ({}) });
  await applyChange(github, { projectId: 'P', itemId: 'I', fieldId: 'F', optionId: 'O', ref: 'x' });
  assert.deepEqual(github.calls.graphql[0].vars, {
    projectId: 'P',
    itemId: 'I',
    fieldId: 'F',
    optionId: 'O',
  });
  assert.match(github.calls.graphql[0].query, /updateProjectV2ItemFieldValue/);
});

test('applyChange retries an INTERNAL GraphQL error until it succeeds', async () => {
  let calls = 0;
  const github = fakeGithub({
    graphql: () => {
      calls++;
      if (calls < 3) throw internalError();
      return {};
    },
  });
  await applyChange(github, { projectId: 'P', itemId: 'I', fieldId: 'F', optionId: 'O' });
  assert.equal(calls, 3);
});

test('fetchProject retries a failing page at the same cursor', async () => {
  let calls = 0;
  const page = (cursor, hasNextPage, endCursor) => ({
    organization: {
      projectV2: {
        id: 'P',
        title: 'T',
        field: { id: 'F', options: [] },
        items: { pageInfo: { hasNextPage, endCursor }, nodes: [] },
      },
    },
  });
  const github = fakeGithub({
    graphql: (query, vars) => {
      calls++;
      if (vars.cursor === null) return page(null, true, 'c1');
      if (calls === 2) throw Object.assign(new Error('bad gateway'), { status: 502 });
      return page('c1', false, null);
    },
  });
  await fetchProject(github, 'o', 84);
  assert.deepEqual(
    github.calls.graphql.map((c) => c.vars.cursor),
    [null, 'c1', 'c1']
  );
});

test('graphql gives up after RETRY.attempts transient failures', async () => {
  const github = fakeGithub({ graphql: () => { throw internalError(); } });
  await assert.rejects(hasAnyStatus(github, 'C', [84]), /Something went wrong/);
  assert.equal(github.calls.graphql.length, RETRY.attempts);
});

test('applyChange with retry false makes one attempt', async () => {
  const github = fakeGithub({ graphql: () => { throw internalError(); } });
  await assert.rejects(
    applyChange(github, { projectId: 'P', itemId: 'I', fieldId: 'F', optionId: 'O' }, { retry: false }),
    /Something went wrong/
  );
  assert.equal(github.calls.graphql.length, 1);
});

test('graphql does not retry failures that will not succeed on retry', async () => {
  const github = fakeGithub({
    graphql: () => {
      throw Object.assign(new Error('Bad credentials'), { status: 401 });
    },
  });
  await assert.rejects(addItem(github, 'P', 'C'), /Bad credentials/);
  assert.equal(github.calls.graphql.length, 1);
});

test('addItem returns the new item id', async () => {
  const github = fakeGithub({ graphql: () => ({ addProjectV2ItemById: { item: { id: 'NEW' } } }) });
  assert.equal(await addItem(github, 'P', 'C'), 'NEW');
  assert.deepEqual(github.calls.graphql[0].vars, { projectId: 'P', contentId: 'C' });
});

test('hasAnyStatus checks only the given projects', async () => {
  const nodes = [
    { project: { number: 84 }, fieldValueByName: null },
    { project: { number: 999 }, fieldValueByName: { name: 'Done' } },
  ];
  const github = fakeGithub({ graphql: () => ({ node: { projectItems: { nodes } } }) });
  assert.equal(await hasAnyStatus(github, 'C', [84, 54]), false);
  nodes.push({ project: { number: 54 }, fieldValueByName: { name: 'Backlog' } });
  assert.equal(await hasAnyStatus(github, 'C', [84, 54]), true);
  const gone = fakeGithub({ graphql: () => ({ node: null }) });
  assert.equal(await hasAnyStatus(gone, 'C', [84]), false);
});
