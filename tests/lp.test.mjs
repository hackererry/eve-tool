import assert from 'node:assert/strict';
import test from 'node:test';
import { solveLP } from '../web/lp.js';

test('线性规划：单变量、>= 约束', () => {
  const res = solveLP({ n: 1, c: [100], constraints: [{ coefs: [5], sense: '>=', rhs: 10 }] });
  assert.equal(res.status, 'optimal');
  assert.ok(Math.abs(res.x[0] - 2) < 1e-9);
  assert.ok(Math.abs(res.value - 200) < 1e-6);
});

test('线性规划：多变量组合求解（Rifter 的三种矿石）', () => {
  const res = solveLP({
    n: 3,
    c: [1100, 1700, 3200],
    constraints: [
      { coefs: [280, 105, 122], sense: '>=', rhs: 28800 },
      { coefs: [0, 77, 0], sense: '>=', rhs: 5400 },
      { coefs: [0, 0, 49], sense: '>=', rhs: 2250 },
    ],
  });
  assert.equal(res.status, 'optimal');
  assert.ok(Math.abs(res.x[0] - (28800 - (5400 / 77) * 105 - (2250 / 49) * 122) / 280) < 1e-5);
  assert.ok(Math.abs(res.x[1] - 5400 / 77) < 1e-5);
  assert.ok(Math.abs(res.x[2] - 2250 / 49) < 1e-5);
  assert.ok(Math.abs(res.value - 1100 * res.x[0] - 1700 * res.x[1] - 3200 * res.x[2]) < 1e-4);
});

test('线性规划：等式、<= 约束与负右端项', () => {
  const eq = solveLP({
    n: 2,
    c: [2, 3],
    constraints: [
      { coefs: [1, 1], sense: '=', rhs: 10 },
      { coefs: [1, -1], sense: '>=', rhs: 2 },
    ],
  });
  assert.equal(eq.status, 'optimal');
  assert.ok(Math.abs(eq.x[0] - 10) < 1e-7 && Math.abs(eq.x[1]) < 1e-7);
  assert.ok(Math.abs(eq.value - 20) < 1e-6);

  const upper = solveLP({
    n: 2,
    c: [1, 1],
    constraints: [
      { coefs: [1, 1], sense: '>=', rhs: 10 },
      { coefs: [1, 0], sense: '<=', rhs: 4 },
    ],
  });
  assert.equal(upper.status, 'optimal');
  assert.ok(Math.abs(upper.x[0] - 4) < 1e-7 && Math.abs(upper.x[1] - 6) < 1e-7);

  const negRhs = solveLP({
    n: 2,
    c: [1, 1],
    constraints: [
      { coefs: [1, -1], sense: '>=', rhs: -1 },
      { coefs: [1, 1], sense: '>=', rhs: 2 },
    ],
  });
  assert.equal(negRhs.status, 'optimal');
  assert.ok(Math.abs(negRhs.value - 2) < 1e-6);
});

test('线性规划：无解与无界', () => {
  const infeasible = solveLP({
    n: 1,
    c: [1],
    constraints: [
      { coefs: [1], sense: '>=', rhs: 10 },
      { coefs: [1], sense: '<=', rhs: 5 },
    ],
  });
  assert.equal(infeasible.status, 'infeasible');
  const unbounded = solveLP({
    n: 1,
    c: [-1],
    constraints: [{ coefs: [1], sense: '>=', rhs: 1 }],
  });
  assert.equal(unbounded.status, 'unbounded');
});
