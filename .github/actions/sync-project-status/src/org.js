// REST/GraphQL access for the org-wide sweep: which repos are in scope and
// what open issues and PRs they hold. Planning logic is in sweep.js.
'use strict';

const openQuery = (connection) => `
  query($owner: String!, $name: String!, $cursor: String) {
    repository(owner: $owner, name: $name) {
      ${connection}(states: OPEN, first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) {
        pageInfo { hasNextPage endCursor }
        nodes { id number createdAt }
      }
    }
  }`;
const ISSUES_QUERY = openQuery('issues');
const PULL_REQUESTS_QUERY = openQuery('pullRequests');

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
      // open_issues_count includes PRs, so 0 safely means no open issues
      // and no open PRs.
      hasOpenIssues: r.has_issues && r.open_issues_count > 0,
      hasOpenIssuesOrPullRequests: r.open_issues_count > 0,
    }));
}

// Pages one repo's open issues or PRs, newest first, so the org-wide search
// cap never applies. A positive maxAgeHours stops paging at the first node
// created before the cutoff. 0 means no age limit.
async function fetchOpen(github, org, repo, query, connection, { maxAgeHours = 0, now = Date.now() } = {}) {
  const cutoff = maxAgeHours > 0 ? now - maxAgeHours * 3600 * 1000 : null;
  const nodes = [];
  let cursor = null;
  do {
    const result = await github.graphql(query, { owner: org, name: repo.name, cursor });
    const page = result.repository[connection];
    let reachedCutoff = false;
    for (const n of page.nodes) {
      if (cutoff !== null && Date.parse(n.createdAt) < cutoff) {
        reachedCutoff = true;
        break;
      }
      nodes.push({
        id: n.id,
        number: n.number,
        repo: repo.nameWithOwner,
        isPrivate: repo.isPrivate,
      });
    }
    cursor = !reachedCutoff && page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null;
  } while (cursor);
  return nodes;
}

// Fetches open issues for one repo. See fetchOpen for options.
function fetchOpenIssues(github, org, repo, options) {
  return fetchOpen(github, org, repo, ISSUES_QUERY, 'issues', options);
}

// Fetches open PRs (drafts and bot-authored included) for one repo. See
// fetchOpen for options; the age limit applies to PR creation time.
function fetchOpenPullRequests(github, org, repo, options) {
  return fetchOpen(github, org, repo, PULL_REQUESTS_QUERY, 'pullRequests', options);
}

module.exports = { fetchInScopeRepos, fetchOpenIssues, fetchOpenPullRequests };
