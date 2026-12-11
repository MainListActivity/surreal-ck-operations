import test from 'node:test';
import assert from 'node:assert/strict';
import {queryWindows as q} from '../src/knowledge/query-windows.ts';
test('all distinct bigrams, punctuation boundaries, Unicode scalar pairs',()=>{
 assert.deepEqual(q('知识检索，知识；𠀀河。'), ['知识','识检','检索','𠀀河']);
});
test('bounded, no empty search and no raw query in error',()=>{
 for(const bad of ['甲','；','样例'.repeat(160)]) assert.throws(()=>q(bad),{message:'invalid_query'});
 assert.deepEqual(q('ＡＢＣ １２'),['abc','12']);
});
