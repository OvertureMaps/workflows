// GraphQL access for org ProjectsV2: fetching projects/items and applying
// status changes. All IO lives here; planning logic is in plan.js.
'use strict';

const PROJECT_QUERY = `
  query($org: String!, $number: Int!, $cursor: String) {
    organization(login: $org) {
      projectV2(number: $number) {
        id
        title
        field(name: "Status") {
          ... on ProjectV2SingleSelectField {
            id
            options { id name }
          }
        }
        items(first: 100, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            isArchived
            content {
              __typename
              ... on Issue { id number state repository { nameWithOwner isPrivate } }
              ... on PullRequest { id number repository { nameWithOwner isPrivate } }
            }
            fieldValueByName(name: "Status") {
              ... on ProjectV2ItemFieldSingleSelectValue {
                name
                optionId
                updatedAt
              }
            }
          }
        }
      }
    }
  }`;

const UPDATE_STATUS_MUTATION = `
  mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
    updateProjectV2ItemFieldValue(input: {
      projectId: $projectId
      itemId: $itemId
      fieldId: $fieldId
      value: { singleSelectOptionId: $optionId }
    }) { clientMutationId }
  }`;

const ADD_ITEM_MUTATION = `
  mutation($projectId: ID!, $contentId: ID!) {
    addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
      item { id }
    }
  }`;

const ISSUE_STATUSES_QUERY = `
  query($contentId: ID!) {
    node(id: $contentId) {
      ... on Issue {
        projectItems(first: 20) {
          nodes {
            project { number }
            fieldValueByName(name: "Status") {
              ... on ProjectV2ItemFieldSingleSelectValue { name }
            }
          }
        }
      }
    }
  }`;

const RETRY = { attempts: 4, baseDelayMs: 1000 };

// True for failures that can succeed on a later try: GitHub 5xx and 429, and
// GraphQL INTERNAL errors, which GitHub returns during its own outages.
function isTransient(err) {
  if (err.status === 429 || err.status >= 500) return true;
  return (err.errors ?? []).some((e) => e.type === 'INTERNAL');
}

// Runs a GraphQL call, retrying transient failures with exponential backoff.
// Every call here is safe to repeat: reads are pure, and the writes set a
// field to a fixed value.
async function graphqlWithRetry(github, query, variables, attempts = RETRY.attempts) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await github.graphql(query, variables);
    } catch (err) {
      if (attempt >= attempts || !isTransient(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, RETRY.baseDelayMs * 2 ** (attempt - 1)));
    }
  }
}

// Fetches a project's Status field and all non-archived issue/PR items with
// their current Status value and when it was last set. PR items are fetched
// for membership checks only; their Status is never written. Items from repos
// outside the org are dropped so the sync never writes to them. Archived
// items are excluded from the sync but their content IDs are kept in
// archivedContentIds so membership checks don't re-add them.
async function fetchProject(github, org, number) {
  const prefix = `${org.toLowerCase()}/`;
  const inOrg = (n) => n.content.repository.nameWithOwner.toLowerCase().startsWith(prefix);
  const project = { number, items: [], archivedContentIds: new Set() };
  let cursor = null;
  do {
    const result = await graphqlWithRetry(github, PROJECT_QUERY, { org, number, cursor });
    const p = result.organization.projectV2;
    project.id = p.id;
    project.title = p.title;
    project.statusField = p.field;
    for (const n of p.items.nodes) {
      if (!n || !n.content?.id || !inOrg(n)) continue;
      if (n.isArchived) project.archivedContentIds.add(n.content.id);
      else project.items.push(n);
    }
    cursor = p.items.pageInfo.hasNextPage ? p.items.pageInfo.endCursor : null;
  } while (cursor);
  return project;
}

// Applies a single planned status change. Pass retry: false for a write the
// caller guards with a read: a retry runs after a backoff and would skip that
// check. The next run plans the write again instead.
async function applyChange(github, change, { retry = true } = {}) {
  await graphqlWithRetry(
    github,
    UPDATE_STATUS_MUTATION,
    {
      projectId: change.projectId,
      itemId: change.itemId,
      fieldId: change.fieldId,
      optionId: change.optionId,
    },
    retry ? RETRY.attempts : 1
  );
}

// Adds an issue or PR to a project and returns the new item's ID.
async function addItem(github, projectId, contentId) {
  const result = await graphqlWithRetry(github, ADD_ITEM_MUTATION, { projectId, contentId });
  return result.addProjectV2ItemById.item.id;
}

// True when the issue has a Status in any of the given projects. Re-read right
// before a Triage write so a Status set since the projects were fetched, in
// this project or another, is never overwritten or outranked by Triage.
async function hasAnyStatus(github, contentId, projectNumbers) {
  const result = await graphqlWithRetry(github, ISSUE_STATUSES_QUERY, { contentId });
  const nodes = result.node?.projectItems?.nodes ?? [];
  return nodes.some((n) => projectNumbers.includes(n.project.number) && n.fieldValueByName?.name);
}

module.exports = { fetchProject, applyChange, addItem, hasAnyStatus, RETRY };
