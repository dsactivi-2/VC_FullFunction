// #515: Telefonregel des Dashboards wie im Dispatcher. Alle Nummern fiktiv.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BLOCKED_PHONE_PREFIXES, isDialablePhone } from '../src/airtable.ts';

test('nur deutsche Nummern ohne Sondernummern gelten als wählbar', () => {
  assert.equal(isDialablePhone('+49300000001'), true);
  assert.equal(isDialablePhone('030 0000001'.replace(/^0/, '+49')), true);
  assert.equal(isDialablePhone('+41440000001'), false);
  assert.equal(isDialablePhone('+499000000001'), false);
  assert.equal(isDialablePhone('+491805000001'), false);
  // #533: trunk 0 after +49 ("+49 (0)180 …") is never dialable.
  assert.equal(isDialablePhone('+49 (0)180 5000001'), false);
  assert.equal(isDialablePhone('+49 (0)30 0000001'), true);
  assert.equal(isDialablePhone('+49 030 0000001'), true);
  assert.equal(isDialablePhone(''), false);
});
