'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { label, repoName, buildSummary } = require('../src/report.js');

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

test('buildSummary reports when nothing changed', () => {
  assert.match(buildSummary([], { dryRun: false }), /No changes needed/);
  assert.match(buildSummary([], { dryRun: true }), /dry run/);
});
