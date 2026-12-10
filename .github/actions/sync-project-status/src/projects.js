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

// Returns the errors for items the app can't read, or null when the failure
// is not limited to item nodes. GraphQL still returns the rest of the page
// in that case, with the unreadable node set to null.
function unreadableItemErrors(err) {
  const items = err.data?.organization?.projectV2?.items;
  if (!items?.pageInfo || !Array.isArray(items.nodes) || !Array.isArray(err.errors) || err.errors.length === 0) {
    return null;
  }
  const onNullItemNode = (e) =>
    e.type === 'INTERNAL' &&
    e.path?.length >= 5 &&
    e.path[0] === 'organization' &&
    e.path[1] === 'projectV2' &&
    e.path[2] === 'items' &&
    e.path[3] === 'nodes' &&
    typeof e.path[4] === 'number' &&
    items.nodes[e.path[4]] === null;
  return err.errors.every(onNullItemNode) ? err.errors : null;
}

// Reads one page. An item-level failure keeps the page's other items and
// reports the skipped ones; any other failure is thrown.
async function readPage(github, org, number, cursor) {
  try {
    return { page: await graphqlWithRetry(github, PROJECT_QUERY, { org, number, cursor }), skipped: [] };
  } catch (err) {
    const errors = unreadableItemErrors(err);
    if (!errors) throw err;
    return { page: err.data, skipped: errors };
  }
}

// Fetches a project's Status field and all non-archived issue/PR items with
// their current Status value and when it was last set. PR items are fetched
// for membership checks only; their Status is never written. Items from repos
// outside the org are dropped so the sync never writes to them. Archived
// items are excluded from the sync but their content IDs are kept in
// archivedContentIds so membership checks don't re-add them. Items the app
// can't read are left out and listed in skipped.
async function fetchProject(github, org, number) {
  const prefix = `${org.toLowerCase()}/`;
  const inOrg = (n) => n.content.repository.nameWithOwner.toLowerCase().startsWith(prefix);
  const project = { number, items: [], archivedContentIds: new Set(), skipped: [] };
  let cursor = null;
  do {
    const { page, skipped } = await readPage(github, org, number, cursor);
    const p = page.organization.projectV2;
    project.id = p.id;
    project.title = p.title;
    project.statusField = p.field;
    project.skipped.push(...skipped);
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
