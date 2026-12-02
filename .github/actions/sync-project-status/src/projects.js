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

const ITEM_STATUS_QUERY = `
  query($itemId: ID!) {
    node(id: $itemId) {
      ... on ProjectV2Item {
        fieldValueByName(name: "Status") {
          ... on ProjectV2ItemFieldSingleSelectValue { name }
        }
      }
    }
  }`;

// Fetches a project's Status field and all non-archived issue/PR items with
// their current Status value and when it was last set. Items from repos
// outside the org are dropped so the sync never writes to them.
async function fetchProject(github, org, number) {
  const prefix = `${org.toLowerCase()}/`;
  const inOrg = (n) => n.content.repository.nameWithOwner.toLowerCase().startsWith(prefix);
  const project = { number, items: [] };
  let cursor = null;
  do {
    const result = await github.graphql(PROJECT_QUERY, { org, number, cursor });
    const p = result.organization.projectV2;
    project.id = p.id;
    project.title = p.title;
    project.statusField = p.field;
    project.items.push(...p.items.nodes.filter((n) => n && !n.isArchived && n.content?.id && inOrg(n)));
    cursor = p.items.pageInfo.hasNextPage ? p.items.pageInfo.endCursor : null;
  } while (cursor);
  return project;
}

// Applies a single planned status change.
async function applyChange(github, change) {
  await github.graphql(UPDATE_STATUS_MUTATION, {
    projectId: change.projectId,
    itemId: change.itemId,
    fieldId: change.fieldId,
    optionId: change.optionId,
  });
}

// Adds an issue to a project and returns the new item's ID.
async function addItem(github, projectId, contentId) {
  const result = await github.graphql(ADD_ITEM_MUTATION, { projectId, contentId });
  return result.addProjectV2ItemById.item.id;
}

// True when the item has no Status. Re-read right before a write so a Status
// set since the project was fetched is never overwritten.
async function isStatusBlank(github, itemId) {
  const result = await github.graphql(ITEM_STATUS_QUERY, { itemId });
  return !result.node?.fieldValueByName?.name;
}

module.exports = { fetchProject, applyChange, addItem, isStatusBlank };
