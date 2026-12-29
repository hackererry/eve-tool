/**
 * 小型线性规划求解器（纯 JS，两阶段单纯形法，Bland 规则防循环）。
 *
 * 求解标准形式：
 *   最小化  c · x
 *   满足    constraints 中每行的 a · x (>= | <= | =) b，且 x >= 0
 *
 * @param {object} args
 * @param {number} args.n 变量个数
 * @param {number[]} args.c 目标函数系数（长度 n）
 * @param {{coefs:number[], sense:'<='|'>='|'=', rhs:number}[]} args.constraints
 * @returns {{status:'optimal'|'infeasible'|'unbounded', x:number[]|null, value:number|null}}
 */
export function solveLP({ n, c, constraints }) {
  const EPS = 1e-9;
  const MAX_PIVOTS = 20000;
  const m = constraints.length;
  // 每行一个松弛/剩余变量；>= 与 = 行再加一个人工变量
  let extra = n;
  const rowsInfo = constraints.map((con) => {
    const sense = con.sense;
    const slackCol = extra++;
    const artCol = sense === '<=' ? -1 : extra++;
    return { sense, slackCol, artCol };
  });
  const totalCols = extra;
  const rhsCol = totalCols;
  const width = totalCols + 1;

  /** @type {number[][]} */
  const rows = [];
  const basis = [];
  for (let i = 0; i < m; i++) {
    const con = constraints[i];
    const info = rowsInfo[i];
    // 统一把 RHS 变成非负
    let sign = 1;
    let sense = con.sense;
    let rhs = Number(con.rhs);
    if (rhs < 0) {
      sign = -1;
      rhs = -rhs;
      if (sense === '>=') sense = '<=';
      else if (sense === '<=') sense = '>=';
    }
    const row = new Array(width).fill(0);
    for (let j = 0; j < n; j++) row[j] = sign * (Number(con.coefs[j]) || 0);
    if (sense === '<=') {
      row[info.slackCol] = 1;
      basis.push(info.slackCol);
    } else {
      // 标准化后的 sense 可能与原始不同（RHS 为负时翻转）；按翻转后的含义决定松弛/人工符号
      if (con.sense === '<=' && sign === 1) {
        row[info.slackCol] = 1;
        basis.push(info.slackCol);
      } else if (con.sense === '<=' && sign === -1) {
        // 原 <= 翻转为 >=
        row[info.slackCol] = -1;
        row[info.artCol] = 1;
        basis.push(info.artCol);
      } else if (con.sense === '>=' && sign === 1) {
        row[info.slackCol] = -1;
        row[info.artCol] = 1;
        basis.push(info.artCol);
      } else if (con.sense === '>=' && sign === -1) {
        // 原 >= 翻转为 <=
        row[info.slackCol] = 1;
        basis.push(info.slackCol);
      } else {
        // 等式
        row[info.artCol] = 1;
        basis.push(info.artCol);
      }
    }
    row[rhsCol] = rhs;
    rows.push(row);
  }

  // 把某一行作为主元行做消元：该行出基，enterCol 入基
  const pivot = (rowIdx, col) => {
    const prow = rows[rowIdx];
    const p = prow[col];
    for (let j = 0; j <= width - 1; j++) prow[j] /= p;
    for (let i = 0; i < rows.length; i++) {
      if (i === rowIdx) continue;
      const factor = rows[i][col];
      if (Math.abs(factor) <= EPS) continue;
      const r = rows[i];
      for (let j = 0; j <= width - 1; j++) r[j] -= factor * prow[j];
    }
    basis[rowIdx] = col;
  };

  // 在给定目标行 objectRow（z + Σ r_j x_j = rhs）下迭代求最大化
  const runSimplex = (objRow, allowedCols) => {
    for (let iter = 0; iter < MAX_PIVOTS; iter++) {
      // 选入基变量：Bland 规则，取最小下标且检验数 < 0
      let enter = -1;
      for (const col of allowedCols) {
        if (objRow[col] < -EPS) {
          enter = col;
          break;
        }
      }
      if (enter < 0) return 'optimal';
      // 比值检验，平局用最小基变量下标
      let leave = -1;
      let bestRatio = Infinity;
      for (let i = 0; i < rows.length; i++) {
        const a = rows[i][enter];
        if (a <= EPS) continue;
        const ratio = rows[i][rhsCol] / a;
        if (ratio < bestRatio - EPS || (Math.abs(ratio - bestRatio) <= EPS && (leave < 0 || basis[i] < basis[leave]))) {
          bestRatio = ratio;
          leave = i;
        }
      }
      if (leave < 0) return 'unbounded';
      pivot(leave, enter);
      // 消去 objective row 中入基列
      const prow = rows[leave];
      const factor = objRow[enter];
      if (Math.abs(factor) > EPS) {
        for (let j = 0; j <= width - 1; j++) objRow[j] -= factor * prow[j];
      }
    }
    return 'unbounded'; // 超过迭代上限，保守视为失败
  };

  // ---- 阶段一：最小化人工变量之和（等价于最大化其相反数） -----------------------------
  const hasArtificial = rowsInfo.some((info) => info.artCol >= 0);
  if (hasArtificial) {
    const phase1 = new Array(width).fill(0);
    for (let i = 0; i < m; i++) {
      const art = rowsInfo[i].artCol;
      if (art >= 0) phase1[art] = 1; // z + Σ a = 0（最大化 -Σa）
    }
    for (let i = 0; i < m; i++) {
      if (basis[i] === rowsInfo[i]?.artCol && rowsInfo[i].artCol >= 0) {
        const r = rows[i];
        for (let j = 0; j <= width - 1; j++) phase1[j] -= r[j];
      }
    }
    const allowed = [];
    for (let j = 0; j < totalCols; j++) allowed.push(j);
    const res1 = runSimplex(phase1, allowed);
    if (res1 !== 'optimal' || phase1[rhsCol] < -1e-7) return { status: 'infeasible', x: null, value: null };
    // 把仍在基里的（值为 0 的）人工变量换出；换不出去的行是冗余约束，删掉
    for (let i = rows.length - 1; i >= 0; i--) {
      const info = rowsInfo.find((x) => x.artCol === basis[i]);
      if (!info || info.artCol !== basis[i]) continue;
      let enter = -1;
      for (let j = 0; j < n; j++) {
        if (Math.abs(rows[i][j]) > 1e-7) {
          enter = j;
          break;
        }
      }
      if (enter >= 0) {
        const prow = rows[i];
        const p = prow[enter];
        for (let j = 0; j <= width - 1; j++) prow[j] /= p;
        for (let r = 0; r < rows.length; r++) {
          if (r === i) continue;
          const factor = rows[r][enter];
          if (Math.abs(factor) <= EPS) continue;
          for (let j = 0; j <= width - 1; j++) rows[r][j] -= factor * prow[j];
        }
        basis[i] = enter;
      } else {
        // 该行只有人工变量，是冗余约束
        rows.splice(i, 1);
        basis.splice(i, 1);
      }
    }
  }

  // ---- 阶段二：原始目标 ---------------------------------------------------------------
  const p = c.map((v) => -Number(v) || 0); // 最大化 -c
  const objRow = new Array(width).fill(0);
  for (let j = 0; j < n; j++) objRow[j] = -p[j];
  for (let i = 0; i < rows.length; i++) {
    const b = basis[i];
    if (b >= n) continue;
    const pb = p[b];
    if (Math.abs(pb) <= EPS) continue;
    const r = rows[i];
    for (let j = 0; j <= width - 1; j++) objRow[j] += pb * r[j];
  }
  const allowedCols = [];
  for (let j = 0; j < totalCols; j++) {
    // 人工变量不参与阶段二（若仍留在表里也不能再次入基）
    if (rowsInfo.some((info) => info.artCol === j)) continue;
    allowedCols.push(j);
  }
  const res2 = runSimplex(objRow, allowedCols);
  if (res2 === 'unbounded') return { status: 'unbounded', x: null, value: null };
  if (res2 !== 'optimal') return { status: 'infeasible', x: null, value: null };
  const x = new Array(n).fill(0);
  for (let i = 0; i < rows.length; i++) {
    const b = basis[i];
    if (b < n) x[b] = Math.max(0, rows[i][rhsCol]);
  }
  let value = 0;
  for (let j = 0; j < n; j++) value += (Number(c[j]) || 0) * x[j];
  return { status: 'optimal', x, value };
}
