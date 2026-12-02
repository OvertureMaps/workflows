// REST/GraphQL access for the org-wide sweep: which repos are in scope and
// what open issues they hold. Planning logic is in sweep.js.
'use strict';

const ISSUES_QUERY = `
  query($owner: String!, $name: String!, $cursor: String) {
    repository(owner: $owner, name: $name) {
      issues(states: OPEN, first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes { id number }
      }
    }
  }`;

// Returns non-archived repos that are not marked excluded by the org custom
// property. Throws when the property definition is missing, so a typo or an
// unapplied definition can't silently put excluded repos in scope.
async function fetchInScopeRepos(github, org, excludeProperty) {
  try {
    await github.request('GET /orgs/{org}/properties/schema/{custom_property_name}', {
      org,
      custom_property_name: excludeProperty,
    });
  } catch (err) {
    if (err.status === 404) {
      throw new Error(`Org custom property "${excludeProperty}" is not defined.`);
    }
    throw err;
  }

  const values = await github.paginate('GET /orgs/{org}/properties/values', {
    org,
    per_page: 100,
  });
  const excluded = new Set(
    values
      .filter((r) => r.properties.some((p) => p.property_name === excludeProperty && p.value === 'true'))
      .map((r) => r.repository_name)
  );

  const repos = await github.paginate('GET /orgs/{org}/repos', { org, type: 'all', per_page: 100 });
  return repos
    .filter((r) => !r.archived && !r.disabled && !excluded.has(r.name))
    .map((r) => ({
      name: r.name,
      nameWithOwner: r.full_name,
      isPrivate: r.private !== false,
      // open_issues_count includes PRs, so 0 safely means no open issues.
      hasOpenIssues: r.has_issues && r.open_issues_count > 0,
    }));
}

// Fetches open issues for one repo, paging so the org-wide search cap never applies.
async function fetchOpenIssues(github, org, repo) {
  const issues = [];
  let cursor = null;
  do {
    const result = await github.graphql(ISSUES_QUERY, { owner: org, name: repo.name, cursor });
    const page = result.repository.issues;
    issues.push(
      ...page.nodes.map((n) => ({
        id: n.id,
        number: n.number,
        repo: repo.nameWithOwner,
        isPrivate: repo.isPrivate,
      }))
    );
    cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return issues;
}

module.exports = { fetchInScopeRepos, fetchOpenIssues };
