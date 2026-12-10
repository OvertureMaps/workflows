'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { label, repoName, buildSummary, colorStatus, errorDetail, errorKind } = require('../src/report.js');

test('errorKind reports status, error types, and request ID without the message', () => {
  const requestId = 'REQ-9';
  assert.equal(
    errorKind(Object.assign(new Error("secret 'o/x'"), { status: 502, response: { headers: { 'x-github-request-id': requestId } } })),
    `HTTP 502 (request ${requestId})`
  );
  assert.equal(
    errorKind(Object.assign(new Error("secret 'o/x'"), { errors: [{ type: 'INTERNAL' }], headers: { 'x-github-request-id': requestId } })),
    `INTERNAL (request ${requestId})`
  );
  assert.equal(errorKind(new Error('plain')), 'Error');
});

test('label names public repos and hides private ones', () => {
  assert.equal(label({ repo: 'o/pub', number: 3, isPrivate: false }), 'o/pub#3');
  assert.equal(label({ repo: 'o/priv', number: 3, isPrivate: true }), '(private repos) #3');
});

test('unknown visibility is treated as private', () => {
  assert.equal(repoName({ repo: 'o/x', isPrivate: undefined }), '(private repos)');
  assert.equal(label({ repo: 'o/x', number: 1 }), '(private repos) #1');
});

test('buildSummary aggregates private repos into one row', () => {
  const md = buildSummary(
    [
      { repo: 'o/a', isPrivate: true, action: 'add to project', result: 'applied' },
      { repo: 'o/b', isPrivate: true, action: 'add to project', result: 'applied' },
      { repo: 'o/pub', isPrivate: false, action: 'set Triage', result: 'applied' },
    ],
    { dryRun: false }
  );
  assert.ok(!md.includes('o/a') && !md.includes('o/b'));
  assert.match(md, /\| \(private repos\) \| add to project \| applied \| 2 \|/);
  assert.match(md, /\| o\/pub \| set Triage \| applied \| 1 \|/);
  assert.match(md, /Total: 3/);
});

test('colorStatus colors known statuses, dims unset, and leaves unknown plain', () => {
  assert.equal(colorStatus('Triage'), '\u001b[33mTriage\u001b[0m');
  assert.equal(colorStatus('in progress'), '\u001b[34min progress\u001b[0m');
  assert.equal(colorStatus('Blocked'), colorStatus('Needs Input').replace('Needs Input', 'Blocked'));
  assert.equal(colorStatus(null), '\u001b[90m(unset)\u001b[0m');
  assert.equal(colorStatus('Custom'), 'Custom');
});

test('errorDetail withholds error text for private and unknown-visibility repos', () => {
  const err = new Error("Could not resolve to a Repository with the name 'o/priv'");
  assert.equal(errorDetail(err, false), err.message);
  assert.match(errorDetail(err, true), /withheld/);
  assert.match(errorDetail(err, undefined), /withheld/);
});

test('buildSummary reports when nothing changed', () => {
  assert.match(buildSummary([], { dryRun: false }), /No changes needed/);
  assert.match(buildSummary([], { dryRun: true }), /dry run/);
});
