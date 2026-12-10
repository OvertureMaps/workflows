// Log labels and the job summary. This action runs in a public repo, so run
// logs and summaries are public: private repos are never named, only counted.
'use strict';

const PRIVATE_REPOS = '(private repos)';

// Name used in logs and the summary. Unknown visibility counts as private.
function repoName({ repo, isPrivate }) {
  return isPrivate === false ? repo : PRIVATE_REPOS;
}

// Short reference for a log line. The full reference goes to debug logs only.
function label({ repo, number, isPrivate }) {
  return isPrivate === false ? `${repo}#${number}` : `${PRIVATE_REPOS} #${number}`;
}

// Logs a message under the redacted label. Private repos are never named, not
// even at debug level, because step debug logging is public in a public repo.
function logger(core) {
  const emit = (level, item, message) => core[level](`${label(item)}: ${message}`);
  return {
    info: (item, message) => emit('info', item, message),
    warning: (item, message) => emit('warning', item, message),
  };
}

// Error text for a log line. API errors can quote repo names, so details are
// withheld for private repos.
function errorDetail(err, isPrivate) {
  return isPrivate === false ? err.message : '(details withheld for private repos)';
}

// Short description of an API error for logs: the HTTP status or GraphQL error
// types, plus the request ID for GitHub support. Never the message text, which
// can quote repo names.
function errorKind(err) {
  const requestId = (err.headers ?? err.response?.headers)?.['x-github-request-id'];
  const suffix = requestId ? ` (request ${requestId})` : '';
  if (err.status) return `HTTP ${err.status}${suffix}`;
  const types = [...new Set((err.errors ?? []).map((e) => e.type).filter(Boolean))];
  return `${types.join(', ') || err.name || 'unknown error'}${suffix}`;
}

const ANSI = { red: 31, green: 32, yellow: 33, blue: 34, cyan: 36, gray: 90 };
const STATUS_COLORS = {
  triage: 'yellow',
  backlog: 'gray',
  ready: 'cyan',
  'in progress': 'blue',
  'needs input': 'red',
  blocked: 'red',
  done: 'green',
};

// Wraps a Status name in an ANSI color for the Actions log. Unknown statuses
// and unset values stay uncolored (unset is dimmed).
function colorStatus(name) {
  if (name == null) return `\u001b[${ANSI.gray}m(unset)\u001b[0m`;
  const color = STATUS_COLORS[name.toLowerCase()];
  return color ? `\u001b[${ANSI[color]}m${name}\u001b[0m` : name;
}

// Builds the job summary markdown. Outcomes are
// { repo, isPrivate, action, result } and are counted per repo, action, and result.
function buildSummary(outcomes, { dryRun }) {
  const title = `## Project sweep and status sync${dryRun ? ' (dry run, nothing applied)' : ''}`;
  if (outcomes.length === 0) return `${title}\n\nNo changes needed.\n`;

  const counts = new Map();
  for (const o of outcomes) {
    const key = [repoName(o), o.action, o.result].join('\u0000');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const rows = [...counts.entries()]
    .map(([key, count]) => [...key.split('\u0000'), count])
    .sort((a, b) => a.slice(0, 3).join().localeCompare(b.slice(0, 3).join()));

  const lines = [title, '', '| Repo | Action | Result | Count |', '| --- | --- | --- | ---: |'];
  for (const [repo, action, result, count] of rows) {
    lines.push(`| ${repo} | ${action} | ${result} | ${count} |`);
  }
  lines.push('', `Total: ${outcomes.length}`);
  return `${lines.join('\n')}\n`;
}

module.exports = { repoName, label, logger, errorDetail, errorKind, buildSummary, colorStatus };
