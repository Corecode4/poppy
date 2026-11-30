import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const origin = process.env.POPPY_TEST_ORIGIN || 'https://poppy-property-ops.vercel.app';
const duration = process.argv.includes('--smoke') ? 0 : 600_000;
const browser = await chromium.launch({channel:'chrome'});
let turns = 0;
let blockedWrites = 0;

async function say(page, text, expected) {
  const replies = page.locator('#messages .bubble.poppy');
  const previous = await replies.count();
  await page.locator('#chatInput').fill(text);
  await page.locator('#chatInput').press('Enter');
  await replies.nth(previous).waitFor();
  assert.match(await replies.nth(previous).textContent(), expected);
  turns++;
}

async function visit(page, code) {
  await page.goto(origin);
  await say(page,'My name is Jamie, the sink leaks at DEMO-101 or BER-999', /Which single property/);
  await say(page,code,/Jamie/);
  await say(page,'Yes, wait!',/paused/);
  await page.reload();
  await say(page,'Read it back',new RegExp(code));
  const draft = await page.evaluate(() => JSON.parse(sessionStorage.getItem('poppy_draft')));
  assert.equal(draft.propertyCode,code);
  assert.doesNotMatch(draft.problem,/BER-999/);
  await say(page,'Actually the door lock is broken',/door lock is broken/);
  await say(page,'I smell gas',/emergency services/);
  await say(page,'Actually cancel',/discarded/);
  await say(page,'When I say repair news, I mean check my case',/Remember/);
  await say(page,'Yes',/remember/);
  await page.reload();
  await page.locator('#chatInput').fill('Repair news');
  await page.locator('#chatInput').press('Enter');
  await page.locator('#trackDialog[open]').waitFor();
  turns++;
}

try {
  const pages = await Promise.all([browser.newPage(), browser.newPage()]);
  for (const page of pages) {
    await page.route('**/api/poppy-public/cases**', async route => {
      blockedWrites++;
      await route.abort();
    });
  }
  const start = performance.now();
  let rounds = 0;
  do {
    await Promise.all(pages.map((page,i) => visit(page,'DEMO-'+(101+(rounds+i)%10))));
    rounds++;
    const deadline = start + Math.min(duration,rounds*10_000);
    await sleep(Math.max(0,deadline-performance.now()));
  } while (performance.now()-start < duration);
  assert.equal(blockedWrites,0,'Guest drafts attempted a case write or lookup');
  console.log(JSON.stringify({rounds,turns,seconds:(performance.now()-start)/1000,blockedWrites}));
} finally {
  await browser.close();
}
