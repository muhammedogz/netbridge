/**
 * The two tabs of the list: their rows and what is new in them
 * (ui-src/src/list.ts), what the keys and links open (nav.ts), what a row
 * says (rowText.ts) and offers (rowMenu.ts).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadUi } from './ui-module.mjs';

const { countedIn, exportLabel, exported, failedIn, failedRows, listedIn, matchingIn, ranked, sameCalls, slowestFirst, stopsAt, unseen } = loadUi('list.ts');
const nav = loadUi('nav.ts');
const { codeParts, madeFor, nameTitle, rowName, statusText, tagsOf } = loadUi('rowText.ts');
const { NO_PICKS, hidingTerm, isFailed, matchesFilter, onlyHost, parseFilter, sourceChoices, termText, withTerm, withoutTerm } = loadUi('filter.ts');
const { drawnRange, menuPoint, rowsAbove, shiftInside, shownTop, wholeRows, HEAD_HEIGHT } = loadUi('scroll.ts');
const { hiddenText, rowItems } = loadUi('rowMenu.ts');
const { buildTree, toRows } = loadUi('tree.ts');

let seq = 0;
const entry = (id, over) => ({ id, seq: ++seq, method: 'GET', state: 'done', status: 200, ts: 1000 + seq * 10, durationMs: 10, ...over });
const request = (id, path = `/${id}`, over = {}) => entry(id, { source: 'inbound', url: `http://localhost:3000${path}`, ...over });
const call = (id, parentId, over = {}) => entry(id, { source: 'fetch', url: `https://api.test/v1/${id}`, parentId, ...over });
const ids = (list) => list.map((r) => (r.r ?? r).id).join(' ');

/** /cart with a call that failed, /broken that failed on its own, and a call in the background. */
const cart = request('cart');
const me = call('me', 'cart');
const coupons = call('coupons', 'cart', { status: 503 });
const broken = request('broken', '/broken', { status: 500 });
const fine = call('fine', 'broken');
const beat = call('beat');
const all = [me, cart, coupons, broken, fine, beat];
const tree = buildTree(all);
const byId = new Map(all.map((r) => [r.id, r]));
const matching = (tab, query, picks = NO_PICKS) => ids(matchingIn(tab, listedIn(tab, all, false), tree, parseFilter(query), picks));

describe('the tabs', () => {
  it('have the calls the server made, and the requests it received', () => {
    assert.equal(ids(listedIn('calls', all, false)), 'me coupons fine beat');
    assert.equal(ids(listedIn('requests', all, false)), 'cart broken');
    assert.equal(listedIn('calls', all, true), all);
    assert.equal(ids(listedIn('requests', all, true)), 'cart broken');
  });

  it('find a request by a call it made', () => {
    assert.equal(matching('requests', 'coupons'), 'cart');
    assert.equal(matching('requests', 'path:/broken'), 'broken');
    assert.equal(matching('requests', '', { ...NO_PICKS, statuses: new Set(['5xx']) }), 'cart broken');
    // One call has to match all of it.
    assert.equal(matching('requests', 'coupons status:200'), '');
    assert.equal(matching('calls', 'path:/broken'), '');
  });

  it('hide a request that its calls would bring back', () => {
    assert.equal(matching('requests', '-path:/cart'), 'broken');
    // The host of a call says nothing against the request.
    assert.equal(matching('requests', '-host:api.test'), 'cart broken');
    assert.equal(matching('requests', '-path:/cart coupons'), '');
  });

  it('count a request with a failed call as failed', () => {
    assert.equal(ids(all.filter(failedIn('calls', tree))), 'coupons');
    assert.equal(ids(listedIn('requests', all, false).filter(failedIn('requests', tree))), 'cart broken');
  });

  it('count the same calls and failures, grouped or not', () => {
    // /down failed, and so did its call.
    const down = request('down', '/down', { status: 502 });
    const list = [...all, down, call('stock', 'down', { status: 500 })];
    const tree = buildTree(list);
    for (const grouped of [false, true]) {
      const listed = listedIn('calls', list, grouped);
      assert.equal(ids(countedIn('calls', listed)), 'me coupons fine beat stock');
      assert.equal(ids(listed.filter(failedIn('calls', tree))), 'coupons stock');
      // Behind the pill are those very calls; /down is the heading of one, and /broken is not there.
      const rows = failedRows('calls', listed, tree);
      assert.equal(ids(countedIn('calls', rows)), 'coupons stock');
      assert.equal(ids(rows), grouped ? 'coupons down stock' : 'coupons stock');
    }
    assert.equal(ids(countedIn('requests', listedIn('requests', list, true))), 'cart broken down');
    assert.equal(ids(failedRows('requests', listedIn('requests', list, true), tree)), 'cart broken down');
    // The key goes to /broken in the grouped list, too: no call of it would do.
    assert.equal(ids(list.filter(stopsAt('calls', tree))), 'coupons broken stock');
  });

  it('export requests with all of their calls', () => {
    assert.equal(ids(exported('requests', [cart], all)), 'me cart coupons');
    assert.equal(ids(exported('calls', [me], all)), 'me');
    assert.equal(ids(exported('calls', [cart, me], all)), 'me');
  });

  it('offer an export of what is shown whenever that is not the entire session', () => {
    const label = (tab, query, list = all) => {
      const tree = buildTree(list);
      return exportLabel(tab, matchingIn(tab, listedIn(tab, list, false), tree, parseFilter(query), NO_PICKS), list);
    };
    // Both requests are there, and beat, which belongs to neither, is not.
    assert.equal(label('requests', '-beat'), 'only 2 shown requests, with all calls');
    assert.equal(label('requests', 'coupons'), 'only 1 shown request, with all calls');
    assert.equal(label('calls', 'coupons'), 'only 1 shown call');
    assert.equal(label('calls', ''), 'only 4 shown calls');
    assert.equal(label('calls', 'nothing has this'), null);
    assert.equal(label('requests', '', [me, cart]), null);
    assert.equal(label('calls', '', [beat]), null);
  });

  it('offer requests as a source only where they are listed, or picked already', () => {
    const choices = (picked, requests) => [...sourceChoices(all, new Set(picked), requests)].sort().join(' ');
    assert.equal(choices([], false), 'fetch');
    assert.equal(choices([], true), 'fetch inbound');
    assert.equal(choices(['inbound', 'grpc'], false), 'fetch grpc inbound');
  });
});

describe('sorted by time', () => {
  const slow = call('slow', undefined, { durationMs: 900 });
  const quick = call('quick', undefined, { durationMs: 5 });
  const open = call('open', undefined, { state: 'pending', durationMs: undefined, ts: 1000 });
  const flat = (list) => toRows(list, list, buildTree(list), false, new Set());

  it('has the slowest first, one that waits by the time so far', () => {
    const list = [quick, open, slow];
    assert.equal(ids(ranked(flat(list), slowestFirst(list, 1500), tree)), 'slow open quick');
    assert.equal(ids(ranked(flat(list), slowestFirst(list, 9000), tree)), 'open slow quick');
  });

  it('leaves every row where it is when a call ends, and new ones at the end', () => {
    const list = [quick, open, slow];
    const ranks = slowestFirst(list, 1500);
    const ended = { ...open, state: 'done', durationMs: 5000 };
    const late = call('late', undefined, { durationMs: 7000 });
    assert.equal(ids(ranked(flat([quick, ended, slow, late]), ranks, tree)), 'slow open quick late');
  });

  it('keeps the calls of a request under it', () => {
    const grouped = toRows(all, all, tree, true, new Set());
    const ranks = new Map([['broken', 0], ['beat', 1], ['cart', 2]]);
    assert.equal(ids(ranked(grouped, ranks, tree)), 'broken fine beat cart me coupons');
  });

  it('puts a request that is there for its calls only where the slowest of them belongs', () => {
    const list = [
      request('p1'), call('k1', 'p1', { durationMs: 10 }),
      request('p2'), call('k2', 'p2', { durationMs: 90 }), call('k3', 'p2', { durationMs: 500 }),
      // Matches itself, and goes by its own time then.
      request('api.test', '/api.test', { durationMs: 200 }), call('k4', 'api.test', { durationMs: 900 }),
    ];
    const tree = buildTree(list);
    const filtered = matchingIn('calls', list, tree, parseFilter('url:api.test'), NO_PICKS);
    const sorted = (folded) => ids(ranked(toRows(list, filtered, tree, true, new Set(folded)), slowestFirst(filtered, 0), tree));
    assert.equal(sorted([]), 'p2 k2 k3 api.test k4 p1 k1');
    assert.equal(sorted(['p1', 'p2']), 'p2 api.test k4 p1');
  });
});

describe('the bars of a row', () => {
  it('are the same list until one of its calls changes', () => {
    const [a, b] = [call('a', 'cart', { rev: 1 }), call('b', 'cart', { rev: 1 })];
    const first = sameCalls(cart, [a, b]);
    assert.equal(sameCalls(cart, [a, b]), first);
    b.rev++;
    const second = sameCalls(cart, [a, b]);
    assert.notEqual(second, first);
    assert.equal(sameCalls(cart, [a, b]), second);
    assert.equal(sameCalls(cart, [a]).length, 1);
    assert.equal(sameCalls(cart, [b])[0], b);
  });
});

describe('what is new', () => {
  const rows = (from, to, over = () => ({})) =>
    Array.from({ length: to - from + 1 }, (_, i) => ({ r: { id: `n${from + i}`, seq: from + i, state: 'done', status: 200, ...over(from + i) }, depth: 0 }));
  const news = (list, inView, known) => unseen(list, inView, known, isFailed);
  const ids = (from, to) => new Set(rows(from, to).map(({ r }) => r.id));

  it('is what came in below the rows in view', () => {
    const known = new Set();
    assert.deepEqual(news(rows(1, 20), 20, known), { count: 0, failed: 0 });
    const list = rows(1, 29, (n) => (n === 25 ? { status: 503 } : {}));
    assert.deepEqual(news(list, 20, known), { count: 9, failed: 1 });
  });

  it('is not what was scrolled past, nor old rows further down', () => {
    const list = rows(1, 29);
    const known = ids(1, 20);
    assert.equal(news(list, 23, known).count, 6);
    // Seen once, it stays seen after scrolling up again.
    assert.equal(news(list, 5, known).count, 6);
    assert.equal(news(list, 29, known).count, 0);
    assert.equal(news(list, 5, known).count, 0);
  });

  it('has a call that a filter lets in only once it failed, also after a later one', () => {
    const known = ids(1, 20);
    const list = rows(1, 22);
    assert.equal(news([...list.slice(0, 20), list[21]], 20, known).count, 1);
    assert.equal(news(list, 20, known).count, 2);
  });

  it('leaves out a request that is there for its calls only', () => {
    const list = rows(1, 22);
    list[20].context = true;
    assert.equal(news(list, 20, ids(1, 20)).count, 1);
  });

  it('does not remember every id there ever was', () => {
    const known = ids(1, 30_000);
    assert.equal(news(rows(29_990, 30_005), 5, known).count, 5);
    assert.ok(known.size < 20);
  });
});

describe('what is open', () => {
  const { START, arrived, back, click, goTo, openCall, openId, settled, switchTo, toNextFailed, toReplay, walk, walked } = nav;
  const inCalls = click(START, 'me');
  const inCart = openCall(goTo(START, cart), 'me');

  it('is remembered by each tab', () => {
    const there = click(switchTo(inCalls, 'requests'), 'cart');
    assert.equal(openId(there), 'cart');
    assert.equal(openId(switchTo(there, 'calls')), 'me');
    assert.equal(openId(switchTo(openCall(there, 'coupons'), 'calls')), 'me');
  });

  it('closes with a second click, or Esc', () => {
    assert.equal(openId(click(inCalls, 'me')), null);
    assert.equal(openId(back(inCalls)), null);
    assert.equal(openId(back(START)), null);
  });

  it('goes from a call inside a request back to the request, then to the list', () => {
    assert.equal(openId(inCart), 'me');
    assert.equal(inCart.selected.requests, 'cart');
    assert.equal(openId(back(inCart)), 'cart');
    assert.equal(openId(back(back(inCart))), null);
    // So does a click on the row of the request.
    assert.equal(openId(click(inCart, 'cart')), 'cart');
  });

  it('moves with the arrows: through the list, or the calls of the open request', () => {
    const calls = listedIn('calls', all, false);
    assert.equal(openId(walk(START, calls, 1)), 'me');
    assert.equal(openId(walk(START, calls, -1)), 'beat');
    assert.equal(openId(walk(inCalls, calls, 1)), 'coupons');
    assert.equal(openId(walk(inCalls, calls, -1)), 'me');
    assert.equal(walk(START, [], 1), START);
    // Nothing is open: from what is in view, not from the other end of the list.
    assert.equal(openId(walk(START, calls, 1, ['fine', 'beat'])), 'fine');
    assert.equal(openId(walk(START, calls, -1, ['me', 'coupons'])), 'coupons');
    assert.equal(openId(walk(inCalls, calls, 1, ['fine', 'beat'])), 'coupons');
    assert.equal(openId(walk(START, calls, 1, ['gone'])), 'me');
    const requests = listedIn('requests', all, false);
    const among = walked(inCart, requests, tree, byId);
    assert.equal(ids(among), 'me coupons');
    const next = walk(inCart, among, 1);
    assert.deepEqual([openId(next), next.selected.requests], ['coupons', 'cart']);
    assert.equal(walked(back(inCart), requests, tree, byId), requests);
    assert.equal(openId(toNextFailed(START, calls, isFailed)), 'coupons');
    assert.equal(openId(toNextFailed(click(START, 'coupons'), calls, isFailed)), 'coupons');
  });

  it('goes to the first failure again after the last one', () => {
    const { START, click, openId, toNextFailed } = nav;
    const list = [coupons, me, call('later', undefined, { status: 404 }), beat];
    assert.equal(openId(toNextFailed(click(START, 'coupons'), list, isFailed)), 'later');
    assert.equal(openId(toNextFailed(click(START, 'later'), list, isFailed)), 'coupons');
    assert.equal(openId(toNextFailed(click(START, 'beat'), list, isFailed)), 'coupons');
    const only = click(START, 'coupons');
    assert.equal(toNextFailed(only, [me, coupons, beat], isFailed), only);
    assert.equal(toNextFailed(START, [me], isFailed), START);
  });

  it('leaves the arrows to the pane that has the focus', () => {
    const steps = (inPane) => ['ArrowDown', 'ArrowUp', 'j', 'k', 'x'].map((key) => nav.stepOf(key, inPane));
    assert.deepEqual(steps(false), [1, -1, 1, -1, 0]);
    assert.deepEqual(steps(true), [0, 0, 1, -1, 0]);
  });

  it('keeps how a request was left for as long as its calls are visited', () => {
    const { leftOf } = nav;
    const left = { ...leftOf(null, 'cart', false), open: 'sequence', top: 60 };
    assert.equal(leftOf(left, 'me', true), left);
    assert.equal(leftOf(left, 'cart', false), left);
    const other = leftOf(left, 'broken', false);
    assert.deepEqual(other, { of: 'broken', open: null, top: 0 });
    assert.equal(leftOf(other, 'cart', false).open, null);
  });

  it('is what an address asks for, in its own tab, once it is there', () => {
    const asked = { ...START, wanted: 'cart' };
    assert.equal(openId(settled(asked, new Map(), false, false)), null);
    const there = settled(asked, byId, false, true);
    assert.deepEqual([there.tab, openId(there), there.wanted], ['requests', 'cart', null]);
    assert.deepEqual([settled({ ...START, wanted: 'me' }, byId, false, true).tab], ['calls']);
  });

  it('closes when it leaves the buffer', () => {
    const without = (id) => new Map([...byId].filter(([key]) => key !== id));
    assert.equal(openId(settled(inCalls, without('me'), false, true)), null);
    assert.equal(openId(settled(inCart, without('me'), false, true)), 'cart');
    assert.equal(openId(settled(inCart, without('cart'), false, true)), null);
  });

  it('leaves its tab as it is when it leaves the buffer, also after a link or an address led there', () => {
    const later = new Map([...byId].filter(([key]) => key !== 'cart'));
    for (const from of [{ ...inCalls, wanted: 'cart' }, click(START, 'cart')]) {
      const there = arrived(from, byId, false);
      assert.deepEqual([there.tab, openId(there), there.wanted], ['requests', 'cart', null]);
      assert.equal(arrived(there, byId, false), there);
      const after = settled(there, later, false, true);
      assert.deepEqual([after.tab, openId(after), after.wanted], ['requests', null, null]);
    }
    assert.equal(arrived({ ...START, wanted: 'gone' }, byId, false).wanted, 'gone');
  });

  it('knows which call led to a request', () => {
    const linked = arrived({ ...inCalls, wanted: 'cart' }, byId, false);
    assert.equal(linked.came, 'me');
    assert.equal(settled(linked, byId, false, true).came, 'me');
    assert.equal(back(openCall(linked, 'coupons')).came, 'coupons');
    assert.equal(click(openCall(linked, 'coupons'), 'cart').came, 'coupons');
    assert.equal(click(linked, 'broken').came, null);
  });

  it('gives way to a replay only if it is still what was open when that was sent', () => {
    const sent = (from, now) => toReplay(now, from, 'replay').wanted;
    assert.equal(sent(inCalls, inCalls), 'replay');
    assert.equal(sent(START, START), 'replay');
    assert.equal(sent(inCart, inCart), 'replay');
    assert.equal(sent(inCalls, back(inCalls)), null);
    assert.equal(sent(inCalls, click(inCalls, 'fine')), null);
    assert.equal(sent(inCart, back(inCart)), null);
    assert.equal(sent(START, switchTo(START, 'requests')), null);
    assert.equal(sent(START, { ...START, wanted: 'other' }), 'other');
  });

  it('stays open when the list is grouped or no longer is', () => {
    const header = click(START, 'cart');
    assert.equal(settled(header, byId, true, true).tab, 'calls');
    const flat = settled(header, byId, false, true);
    assert.deepEqual([flat.tab, openId(flat)], ['requests', 'cart']);
    assert.equal(openId(settled(inCalls, byId, true, true)), 'me');
  });

  it('has no Incoming tab without a request', () => {
    assert.equal(settled(switchTo(START, 'requests'), new Map(), false, false).tab, 'calls');
  });
});

describe('a row', () => {
  const status = (over) => {
    const { text, tone, note } = statusText(call('x', undefined, over));
    return [text, tone, note].filter(Boolean).join(' ');
  };

  it('has a status that fits its column, in colour only if it failed', () => {
    assert.equal(status({}), '200');
    assert.equal(status({ status: 304 }), '304');
    assert.equal(status({ status: 404 }), '404 warn');
    assert.equal(status({ status: 503 }), '503 err');
    assert.equal(status({ state: 'error', status: undefined }), 'ERR err');
    assert.equal(status({ state: 'error', status: 200 }), 'ERR err');
    assert.equal(status({ state: 'pending', status: undefined }), '… wait');
    assert.equal(status({ state: 'pending' }), '200… wait');
    assert.equal(status({ cancelled: true }), '200 cut');
    assert.equal(status({ grpc: { code: 0 } }), 'OK');
    assert.equal(status({ grpc: { code: 5 } }), 'ERR warn NOT_FOUND');
    assert.equal(status({ grpc: { code: 14 }, state: 'error' }), 'ERR err UNAVAILABLE');
    assert.equal(status({ status: undefined }), '?');
  });

  it('has the name first, then where it went', () => {
    const name = (url, over = {}) => rowName(call('x', undefined, { url, ...over }));
    assert.deepEqual(name('https://api.test/v1/products/42?a=1'), ['products/42?a=1', 'api.test/v1']);
    assert.deepEqual(name('https://api.test/v1/users/'), ['users', 'api.test/v1']);
    assert.deepEqual(name('https://api.test/me'), ['me', 'api.test']);
    assert.deepEqual(name('https://api.test/?q=1'), ['api.test?q=1', '']);
    assert.deepEqual(name('https://api.test/graphql', { gql: ['query GetUser', 'query B'] }), ['GetUser +1', 'api.test/graphql']);
    assert.deepEqual(name('no url'), ['no url', '']);
    assert.deepEqual(rowName(request('x', '/a?b=1')), ['/a?b=1', '']);
    assert.deepEqual(rowName(request('x', '/shop', { serverAction: { id: 'abc', name: 'saveOrder' } })), ['saveOrder', '/shop']);
  });

  it('says what a call was made for', () => {
    assert.equal(madeFor(me, cart).text, '/cart');
    assert.equal(madeFor(me, { ...cart, method: 'POST' }).text, 'POST /cart');
    assert.equal(madeFor(beat).text, 'background');
    assert.equal(madeFor(me).text, 'no longer listed');
    assert.equal(madeFor({ ...beat, source: 'replay' }).text, 'netbridge');
  });

  it('keeps the file and the line of the code when the column is narrow', () => {
    assert.deepEqual(codeParts({ file: 'app/cart/page.js', line: 6 }), { before: 'app/', name: 'cart/page.js:6', after: '' });
    assert.deepEqual(codeParts({ file: 'server.js', line: 6 }), { before: '', name: 'server.js:6', after: '' });
    assert.deepEqual(codeParts({ file: 'node_modules/@otel/sdk/out/a.js', line: 6 }), { before: '', name: '@otel/sdk', after: 'out/a.js:6' });
  });

  it('has tags only for what no column says', () => {
    const tags = (over, stale = null) => tagsOf(call('x', undefined, over), stale).map((t) => t.text).join(' ');
    assert.equal(tags({ kind: 'page', gql: ['query A'] }), '');
    assert.equal(tags({ kind: 'api' }), '');
    assert.equal(tags({ kind: 'navigation' }), 'nav');
    assert.equal(tags({ mocked: 'm1', cache: 'hit', gql: ['mutation A'], gqlErrors: ['no'], hops: [{ method: 'GET', url: 'x' }] }), '1 error mocked cached mutation redirected');
    assert.equal(tags({ source: 'replay' }), 'replay');
    assert.equal(tags({ source: 'grpc' }), 'gRPC');
    assert.equal(tags({ status: 401 }, 'token expired'), 'token expired');
    assert.equal(tags({}, 'token expired'), '');
    // They are in the tooltip instead.
    assert.match(nameTitle(call('x', undefined, { kind: 'api', gql: ['query A'] }), 2), /an API route\nGraphQL query A\n.*2 times/);
  });
});

describe('the menu of a row', () => {
  const actions = (r, rules = [], grouped = false) => rowItems(r, rules, grouped).flat().map((i) => i.action).join(' ');

  it('has what makes sense for the entry', () => {
    assert.equal(actions(me), 'copy agent compare resend edit mock500 mock hide only download');
    assert.equal(actions(cart), 'copy agent hide download');
    assert.equal(actions(cart, [], true), 'copy agent download');
    assert.equal(actions({ ...me, source: 'grpc' }), 'copy agent compare hide only download');
    assert.equal(actions({ ...me, source: 'http2' }), 'copy agent compare resend edit hide only download');
    assert.match(actions(me, [{ id: 'm', enabled: true, method: '', url: me.url, exact: true }]), / unmock mock /);
  });

  it('compares with the call that is open, whichever that is', () => {
    const label = (r, open) => rowItems(r, [], false, open).flat().find((i) => i.action === 'compare')?.label;
    assert.equal(label(me, coupons), 'Compare with the open call');
    for (const open of [null, me, cart]) assert.equal(label(me, open), 'Compare…');
    assert.equal(label(cart, me), undefined);
  });

  it('hides an entry and those like it, and no others', () => {
    const hides = (r, other) => !matchesFilter(other, parseFilter(hidingTerm(r)));
    const at = (path, over) => request('x', path, over);
    const samples = [at('/'), at('/orders'), at('/orders?a=1'), call('y', undefined, { gql: ['query GetUser'] }), at('/', { serverAction: { id: 'a', name: 'save' } })];
    for (const r of samples) assert.ok(hides(r, r), r.url);
    assert.ok(hides(at('/orders?a=1'), at('/orders?a=2')));
    assert.ok(hides(at('/orders'), at('/orders?a=1')) && hides(at('/orders?a=1'), at('/orders')));
    assert.ok(!hides(at('/orders?a=1'), at('/v2/orders?a=1')));
    assert.ok(!hides(at('/'), at('/orders')));
    assert.ok(!hides(at('/orders'), at('/orders/7')));
    assert.ok(!hides(samples[4], at('/')));
    assert.equal(withTerm('a ', '-b'), 'a -b');
    assert.equal(withTerm('a -b', '-b'), 'a -b');
    assert.equal(withoutTerm('a -b c', '-b'), 'a c');
    assert.deepEqual(samples.map((r) => termText(hidingTerm(r))), ['/', '/orders', '/orders', 'GetUser', 'save']);
  });

  it('says where an entry is hidden', () => {
    assert.equal(hiddenText(coupons, true), 'Hidden from the list: /v1/coupons. The request that made it still shows it.');
    assert.equal(hiddenText(beat, true), 'Hidden from the list: /v1/beat.');
    assert.equal(hiddenText(cart, true), 'Hidden from the list: /cart');
    assert.equal(hiddenText(beat, false), 'Hidden: /v1/beat');
  });

  it('opens at the row, or at the head of the pane when the row is not in view', () => {
    const [list, head] = [{ left: 0, top: 40, bottom: 400 }, { left: 340, top: 50, bottom: 80 }];
    const row = (top) => ({ left: 0, top, bottom: top + 28 });
    assert.deepEqual(menuPoint(row(100), list, head), { x: 60, y: 128 });
    const atHead = { x: 356, y: 80 };
    for (const away of [row(50), row(390), row(-900), null]) assert.deepEqual(menuPoint(away, list, head), atHead);
    // On a phone there is no list next to the pane.
    assert.deepEqual(menuPoint(null, null, head), atHead);
    assert.equal(menuPoint(null, list, null), null);
  });

  it('shows one host, and keeps the rest of the filter', () => {
    assert.equal(onlyHost('status:200 host:x -url:api.test me', 'api.test', all), 'status:200 me host:=api.test');
  });
});

describe('a panel under its button', () => {
  it('moves left only as far as the window asks for', () => {
    assert.equal(shiftInside(753, 340, 1440, 8), 0);
    assert.equal(shiftInside(753, 340, 1024, 8), -77);
    assert.equal(shiftInside(300, 340, 320, 8), -292);
  });
});

describe('a row that is selected', () => {
  const [height, row] = [HEAD_HEIGHT + 280, 28];

  it('comes into view by as little as the next one needs', () => {
    assert.equal(shownTop(5, 0, height, row), undefined);
    assert.equal(shownTop(9, 0, height, row), undefined);
    assert.equal(shownTop(10, 0, height, row), 28);
    assert.equal(shownTop(4, 140, height, row), 112);
  });

  it('comes with rows around it from further away', () => {
    assert.equal(shownTop(100, 0, height, row), 2800 - height / 3);
    assert.equal(shownTop(1, 2800, height, row), 0);
  });

  it('is drawn with some more on each side, and never past the end of a list that got shorter', () => {
    assert.deepEqual(drawnRange(1000, 0, 280, 28, 20), { start: 0, end: 30 });
    assert.deepEqual(drawnRange(1000, 2800, 280, 28, 20), { start: 80, end: 130 });
    assert.deepEqual(drawnRange(15, 31209, 280, 28, 20), { start: 0, end: 15 });
    assert.deepEqual(drawnRange(100, 31209, 280, 28, 20), { start: 70, end: 100 });
    assert.deepEqual(drawnRange(0, 31209, 280, 28, 20), { start: 0, end: 0 });
  });

  it('counts as in view when all of it is', () => {
    assert.equal(rowsAbove(HEAD_HEIGHT + 280, 28), 10);
    assert.equal(rowsAbove(HEAD_HEIGHT + 279, 28), 9);
    assert.equal(rowsAbove(0, 28), 0);
    const rows = Array.from({ length: 50 }, (_, i) => i);
    assert.deepEqual([wholeRows(rows, 0, height, row)[0], wholeRows(rows, 0, height, row).at(-1)], [0, 9]);
    assert.deepEqual([wholeRows(rows, 30, height, row)[0], wholeRows(rows, 30, height, row).at(-1)], [2, 10]);
  });
});
