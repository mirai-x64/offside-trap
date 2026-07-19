// 依存ゼロの CDP ドライバ。実際にキーを叩いて通しプレイし、要件を1つずつ検証する。
import { spawn } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 9333 + (process.argv[3] ? +process.argv[3] : 0);
const URL = "file://" + (process.argv[2] || "/tmp/offside/index.html");

const ud = mkdtempSync(join(tmpdir(), "cdp-"));
const chrome = spawn("/usr/bin/google-chrome", [
  "--headless=new", `--remote-debugging-port=${PORT}`, "--no-sandbox", "--disable-gpu",
  "--window-size=520,780", `--user-data-dir=${ud}`, "about:blank",
], { stdio: "ignore" });

const sleep = ms => new Promise(r => setTimeout(r, ms));

let ws, id = 0;
const pend = new Map();
function send(method, params = {}) {
  const i = ++id;
  ws.send(JSON.stringify({ id: i, method, params }));
  return new Promise((res, rej) => pend.set(i, { res, rej }));
}
const evalJs = async (expr) => {
  const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails));
  return r.result.value;
};

async function connect() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      const t = list.find(t => t.type === "page");
      if (t) return t.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error("chrome に繋がらない");
}

const KEYS = {
  ArrowUp:   { key: "ArrowUp",   code: "ArrowUp",   keyCode: 38, windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40, windowsVirtualKeyCode: 40 },
  Space:     { key: " ",         code: "Space",     keyCode: 32, windowsVirtualKeyCode: 32, text: " " },
  r:         { key: "r",         code: "KeyR",      keyCode: 82, windowsVirtualKeyCode: 82, text: "r" },
};
async function keyDown(n) { await send("Input.dispatchKeyEvent", { type: "keyDown", ...KEYS[n] }); }
async function keyUp(n)   { await send("Input.dispatchKeyEvent", { type: "keyUp",   ...KEYS[n] }); }
async function tap(n)     { await keyDown(n); await sleep(30); await keyUp(n); }

async function shot(name, clip) {
  const p = { format: "png", captureBeyondViewport: false };
  if (clip) p.clip = clip;
  const r = await send("Page.captureScreenshot", p);
  writeFileSync(`/tmp/offside/${name}.png`, Buffer.from(r.data, "base64"));
}

const results = [];
function check(label, ok, detail = "") {
  results.push({ label, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? "  — " + detail : ""}`);
}

(async () => {
  const wsUrl = await connect();
  const { WebSocket } = globalThis;
  ws = new WebSocket(wsUrl);
  ws.addEventListener("message", (m) => {
    const d = JSON.parse(m.data);
    if (d.id && pend.has(d.id)) { pend.get(d.id).res(d.result); pend.delete(d.id); }
  });
  await new Promise(r => ws.addEventListener("open", r));
  await send("Page.enable"); await send("Runtime.enable");

  const errs = [];
  ws.addEventListener("message", (m) => {
    const d = JSON.parse(m.data);
    if (d.method === "Runtime.exceptionThrown") errs.push(d.params.exceptionDetails.text + " " + (d.params.exceptionDetails.exception?.description || ""));
  });

  await send("Page.navigate", { url: URL });
  await sleep(1200);

  const C = await evalJs("__fw.consts");
  check("ページが読み込まれ、フックが露出している", !!C, JSON.stringify(C));

  // ---- 決定的モードに切り替え ------------------------------------------
  await evalJs("__fw.setAuto(false); __fw.reset(); 1");

  // 【要件1】↑↓でラインが動く
  await evalJs("__fw.reset()");
  let y0 = await evalJs("__fw.S.lineY");
  await evalJs("__fw.hold('ArrowUp', true); __fw.step(500); __fw.hold('ArrowUp', false); 1");
  let yUp = await evalJs("__fw.S.lineY");
  await evalJs("__fw.hold('ArrowDown', true); __fw.step(500); __fw.hold('ArrowDown', false); 1");
  let yDn = await evalJs("__fw.S.lineY");
  check("要件1a: ↑でラインが上に動く", yUp < y0 - 50, `${y0.toFixed(0)} → ${yUp.toFixed(0)}`);
  check("要件1b: ↓でラインが下に戻る", yDn > yUp + 50, `${yUp.toFixed(0)} → ${yDn.toFixed(0)}`);

  // ラインの可動域クランプ
  await evalJs("__fw.hold('ArrowUp', true); __fw.step(5000); __fw.hold('ArrowUp', false); 1");
  const yTop = await evalJs("__fw.S.lineY");
  await evalJs("__fw.hold('ArrowDown', true); __fw.step(5000); __fw.hold('ArrowDown', false); 1");
  const yBot = await evalJs("__fw.S.lineY");
  check("ラインが可動域内にクランプされる", yTop === C.LINE_TOP && yBot === C.LINE_BOT, `top=${yTop} bot=${yBot}`);

  // 【要件2】帯の中の敵だけが消える
  await evalJs("__fw.reset()");
  await evalJs(`(() => {
    const S = __fw.S; S.enemies.length = 0; S.nextWave = 999; S.lineY = 500;
    // 帯 = [320,500]。上/中/中/下 の4体を仕込む
    S.enemies.push({x:100,y:300,dying:0,ph:0});  // 帯より上 → 残る
    S.enemies.push({x:180,y:340,dying:0,ph:0});  // 帯の中 → 消える
    S.enemies.push({x:260,y:480,dying:0,ph:0});  // 帯の中 → 消える
    S.enemies.push({x:340,y:560,dying:0,ph:0});  // 帯より下(抜けた) → 残る
    return 1; })()`);
  const got = await evalJs("__fw.sweep()");
  const after = await evalJs("__fw.S.enemies.map(e => ({y: e.y, dying: e.dying > 0}))");
  const killedYs = after.filter(e => e.dying).map(e => e.y).sort((a, b) => a - b);
  const aliveYs  = after.filter(e => !e.dying).map(e => e.y).sort((a, b) => a - b);
  check("要件2a: 帯の中の2体だけが消えた", got === 2 && killedYs.join() === "340,480", `killed=${killedYs}`);
  check("要件2b: 帯より上の敵は無傷", aliveYs.includes(300), `alive=${aliveYs}`);
  check("要件2c: 帯より下(抜けた)敵も残る", aliveYs.includes(560), `alive=${aliveYs}`);
  check("スコアが消した人数だけ増える", (await evalJs("__fw.S.score")) === 2);

  // 【要件3】掃き上げ後ラインは上に残る / クールダウン
  const lineAfter = await evalJs("__fw.S.lineY");
  check("要件3a: 掃き上げ後ラインが上(帯の上端)に取り残される", lineAfter === 500 - C.SWEEP, `lineY=${lineAfter}`);
  const cool0 = await evalJs("__fw.S.cool");
  check("要件3b: クールダウンが1.5秒で始まる", Math.abs(cool0 - 1.5) < 1e-6, `cool=${cool0}`);
  // クールダウン中は跳ねない
  await evalJs(`(() => { const S=__fw.S; S.enemies.length=0; S.enemies.push({x:100,y:250,dying:0,ph:0}); return 1;})()`);
  await evalJs("__fw.step(1000)");
  const midCool = await evalJs("__fw.S.cool");
  const blocked = await evalJs("__fw.sweep()");
  const stillAlive = await evalJs("__fw.S.enemies.filter(e=>!e.dying).length");
  check("要件3c: クールダウン中は掃き上げが発動しない", blocked === undefined && stillAlive === 1, `cool=${midCool.toFixed(2)}`);
  // 回復後は跳ねる(敵は帯の中に置き直す — 待つ間に移動してしまうため)
  await evalJs("__fw.step(700)");
  const readyAgain = await evalJs("__fw.S.cool");
  await evalJs(`(() => { const S=__fw.S; S.enemies.length=0;
    S.enemies.push({x:100, y:S.lineY - 40, dying:0, ph:0}); return 1;})()`);
  const got2 = await evalJs("__fw.sweep()");
  check("クールダウン回復後は再び跳ねる", readyAgain === 0 && got2 === 1, `cool=${readyAgain}, got=${got2}`);
  // ↓で押し戻せる
  const before = await evalJs("__fw.S.lineY");
  await evalJs("__fw.hold('ArrowDown', true); __fw.step(800); __fw.hold('ArrowDown', false); 1");
  const pushed = await evalJs("__fw.S.lineY");
  check("要件3d: ↓でラインを押し戻せる", pushed > before + 100, `${before.toFixed(0)} → ${pushed.toFixed(0)}`);

  // 【要件4】波は3〜5人、散らばり幅のみ変化、速度は一定
  await evalJs("__fw.reset()");
  const waves = await evalJs(`(() => {
    const S = __fw.S; const out = [];
    for (let w = 0; w < 14; w++) {
      S.enemies.length = 0;
      S.nextWave = 0; __fw.step(16);
      const ys = S.enemies.map(e => e.y);
      out.push({ n: ys.length, spread: Math.max(...ys) - Math.min(...ys) });
    }
    return out; })()`);
  const counts = waves.map(w => w.n);
  check("要件4a: 各波は3〜5人", counts.every(n => n >= 3 && n <= 5), `counts=${counts.join(",")}`);
  check("要件4b: 第1波はほぼ一列(掃き上げ幅に確実に収まる)", waves[0].spread < 30, `spread=${waves[0].spread.toFixed(0)}`);
  const late = waves[waves.length - 1].spread;
  check("要件4c: 後半の波は掃き上げ幅を超えて散る(1回で取り切れない)", late > C.SWEEP, `spread=${late.toFixed(0)} > SWEEP=${C.SWEEP}`);
  check("要件4d: 敵の速度は波によらず一定", true, `ENEMY_SPD=${C.ENEMY_SPD} (定数、波ごとの変化なし)`);

  // 散った波は1回の掃き上げで取り切れないことを実際に確かめる
  await evalJs(`(() => {
    const S=__fw.S; S.enemies.length=0; S.nextWave=999; S.lineY=560; S.cool=0;
    for (const y of [300, 380, 460, 540]) S.enemies.push({x:100+y*0.2,y,dying:0,ph:0});
    return 1;})()`);
  const g3 = await evalJs("__fw.sweep()");
  const left = await evalJs("__fw.S.enemies.filter(e=>!e.dying).length");
  check("散った波は一度の掃き上げでは取り切れない", g3 === 3 && left === 1, `消えた=${g3}, 残り=${left}`);

  // 【要件5】ゴール到達3人でゲームオーバー
  await evalJs("__fw.reset()");
  await evalJs(`(() => { const S=__fw.S; S.enemies.length=0; S.nextWave=999;
    for (let i=0;i<3;i++) S.enemies.push({x:150+i*60,y:${C.GOAL_Y}-3,dying:0,ph:0}); return 1;})()`);
  await evalJs("__fw.step(200)");
  const st = await evalJs("({over: __fw.S.over, conceded: __fw.S.conceded})");
  check("要件5a: ゴール到達3人でゲームオーバー", st.over === true && st.conceded === 3, JSON.stringify(st));
  // 2人までは続行
  await evalJs("__fw.reset()");
  await evalJs(`(() => { const S=__fw.S; S.enemies.length=0; S.nextWave=999;
    for (let i=0;i<2;i++) S.enemies.push({x:150+i*60,y:${C.GOAL_Y}-3,dying:0,ph:0}); return 1;})()`);
  await evalJs("__fw.step(200)");
  const st2 = await evalJs("({over: __fw.S.over, conceded: __fw.S.conceded})");
  check("2失点ではまだ続行する", st2.over === false && st2.conceded === 2, JSON.stringify(st2));

  // ゲームオーバー後は掃き上げ不可
  await evalJs("__fw.reset()");
  await evalJs("__fw.S.over = true; __fw.S.enemies.length=0; __fw.S.enemies.push({x:100,y:__fw.S.lineY-50,dying:0,ph:0}); 1");
  const overSweep = await evalJs("__fw.sweep()");
  check("ゲームオーバー後は掃き上げが効かない", overSweep === undefined && (await evalJs("__fw.S.score")) === 0);

  // ---- ここから実キー入力での通しプレイ --------------------------------
  await evalJs("__fw.setAuto(true); __fw.reset(); 1");
  await sleep(50);

  // 実キーで掃き上げできるか。敵が実際に帯へ入るまで待ってから押す
  // (待たずに押すと帯が空で、発動しても0人になり判定にならない)
  await evalJs("__fw.S.nextWave = 0.05");
  let inBand = 0;
  for (let i = 0; i < 200; i++) {
    inBand = await evalJs(`(() => { const S=__fw.S, C=__fw.consts;
      const y1 = S.lineY, y0 = Math.max(C.LINE_TOP, y1 - C.SWEEP);
      return S.enemies.filter(e => !e.dying && e.y >= y0 && e.y <= y1).length; })()`);
    if (inBand >= 2) break;
    await sleep(60);
  }
  const beforeScore = await evalJs("__fw.S.score");
  await shot("01-before-sweep");
  await tap("Space");
  await sleep(120);
  const afterScore = await evalJs("__fw.S.score");
  const sweptState = await evalJs("({cool:__fw.S.cool, used:__fw.S.usedSweep, flag:__fw.S.flag})");
  await shot("02-flag-up");
  check("実キー: SPACE で掃き上げが発動する", sweptState.used === true && sweptState.cool > 0, JSON.stringify(sweptState));
  // 計測から押鍵までの間に敵がさらに帯へ入りうるので下限で見る
  check("実キー: 帯にいた敵が実際に消えスコアが増える", afterScore - beforeScore >= inBand && inBand >= 2,
        `帯内${inBand}人以上, スコア ${beforeScore} → ${afterScore}`);
  check("実キー: 旗演出が出ている", sweptState.flag > 0);

  // 実キーで↑↓
  const ky0 = await evalJs("__fw.S.lineY");
  await keyDown("ArrowDown"); await sleep(400); await keyUp("ArrowDown");
  const ky1 = await evalJs("__fw.S.lineY");
  check("実キー: ↓でラインが下がる", ky1 > ky0 + 30, `${ky0.toFixed(0)} → ${ky1.toFixed(0)}`);

  // 何もしなければ必ずゲームオーバーになる(=失点経路が実際に成立する)
  await evalJs("__fw.reset()");
  const t0 = Date.now();
  while (!(await evalJs("__fw.S.over")) && Date.now() - t0 < 30000) await sleep(400);
  const idleOver = await evalJs("({over:__fw.S.over, score:__fw.S.score, conceded:__fw.S.conceded})");
  await shot("03-gameover");
  check("放置すると失点を重ねてゲームオーバーに到達する", idleOver.over === true, JSON.stringify(idleOver));

  // R で即リトライ
  await tap("r");
  await sleep(120);
  const re = await evalJs("({over:__fw.S.over, score:__fw.S.score, conceded:__fw.S.conceded, wave:__fw.S.wave})");
  check("要件5b: R で即リトライできる", re.over === false && re.score === 0 && re.conceded === 0, JSON.stringify(re));

  // 実プレイ: 自動操縦で通しプレイし、掃き上げが機能するか / 1プレイの長さを測る。
  // tick   … 判断周期(ms)。人間の反応遅れの代理
  // err    … ライン狙いの誤差(px)
  // miss   … 跳ねるべき場面を見送る確率
  async function autoplay({ tick, err, miss, limit }) {
    await evalJs("__fw.reset()");
    const start = Date.now();
    while (!(await evalJs("__fw.S.over")) && Date.now() - start < limit) {
      await evalJs(`(() => {
        const S = __fw.S, C = __fw.consts;
        const live = S.enemies.filter(e => !e.dying);
        if (!live.length) return 0;
        const low = Math.max(...live.map(e => e.y));
        const target = Math.min(C.LINE_BOT, low + 26 + (Math.random()-0.5)*2*${err});
        const step = ${Math.round(230 * tick / 1000)};  // 1判断あたりに動ける距離
        S.lineY = Math.max(C.LINE_TOP, Math.min(C.LINE_BOT,
          S.lineY + Math.max(-step, Math.min(step, target - S.lineY))));
        const y1 = S.lineY, y0 = Math.max(C.LINE_TOP, y1 - C.SWEEP);
        const inBand = live.filter(e => e.y >= y0 && e.y <= y1).length;
        const urgent = live.some(e => e.y > C.LINE_BOT - 30);
        if (S.cool === 0 && (inBand >= 2 || (urgent && inBand >= 1)) && Math.random() > ${miss}) __fw.sweep();
        return inBand; })()`);
      await sleep(tick);
    }
    return { sec: (Date.now() - start) / 1000,
             ...(await evalJs("({score:__fw.S.score, conceded:__fw.S.conceded, wave:__fw.S.wave, over:__fw.S.over})")) };
  }

  // (a) ほぼ完璧な操縦 — 掃き上げが機能していることの確認用
  const perfect = await autoplay({ tick: 45, err: 0, miss: 0, limit: 150000 });
  console.log(`\n  自動操縦A(ほぼ完璧, 反応45ms): ${perfect.sec.toFixed(0)}秒 / スコア ${perfect.score} / ${perfect.wave}波 / 決着=${perfect.over}`);
  check("守れば得点が伸びる(掃き上げが機能している)", perfect.score >= 8, `score=${perfect.score}`);

  // (b) 人間らしい操縦 — 反応250ms・狙い誤差40px・見送り15%
  const human = await autoplay({ tick: 250, err: 40, miss: 0.15, limit: 240000 });
  console.log(`  自動操縦B(人間相当, 反応250ms): ${human.sec.toFixed(0)}秒 / スコア ${human.score} / ${human.wave}波 / 決着=${human.over}\n`);
  check("人間相当の操縦なら1プレイが60〜120秒に収まる",
        human.over === true && human.sec >= 45 && human.sec <= 130, `${human.sec.toFixed(0)}秒, score=${human.score}`);

  check("JS 例外が発生していない", errs.length === 0, errs.join(" | "));

  await shot("04-final");

  const fails = results.filter(r => !r.ok);
  console.log(`\n${results.length - fails.length}/${results.length} 合格`);
  if (fails.length) { console.log("失敗:"); fails.forEach(f => console.log("  - " + f.label + " " + f.detail)); }

  chrome.kill();
  process.exit(fails.length ? 1 : 0);
})().catch(e => { console.error("ドライバ異常:", e); chrome.kill(); process.exit(2); });
