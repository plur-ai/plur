/**
 * The page behind `plur graph`, as text: style, markup and browser script.
 * Plain strings, so no build step or file read is needed. The script avoids
 * template literals so that it can be written here as it is (backslashes doubled).
 *
 * @module
 */

/** Nothing may be fetched: the fonts and the data are in the file. */
export const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; media-src blob:"

export const STYLE = `  :root {
    /* Defaults only; the real values are set from tokens.json (BRAND) at start-up. */
    --bg: #0e0f14; --surface: #15171d; --hairline: rgba(255,255,255,0.08); --text: #f0f0f2;
    --mid: rgba(255,255,255,0.62); --dim: rgba(255,255,255,0.55); --dot-rest: rgba(255,255,255,0.38);
    --accent: #22d3ee;
    --font-display: 'Outfit', system-ui, sans-serif; --font-mono: 'JetBrains Mono', ui-monospace, monospace;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); overflow: hidden;
    font: 300 14px/1.65 var(--font-display); -webkit-font-smoothing: antialiased; }
  .micro { font-weight: 400; font-size: 10.5px; letter-spacing: 2px; text-transform: uppercase; color: var(--dim); line-height: 1.4; }
  .mono { font-family: var(--font-mono); font-weight: 300; font-variant-numeric: tabular-nums; }
  #stage { position: fixed; inset: 0 0 96px 0; }
  #graph { width: 100%; height: 100%; display: block; cursor: grab; }
  #graph.dragging { cursor: grabbing; }
  .panel { position: fixed; background: var(--surface); border: 1px solid var(--hairline); border-radius: 3px; }
  #head { top: 16px; left: 16px; padding: 16px 20px 18px; min-width: 272px; }
  #head .lockup { height: 26px; display: block; margin-bottom: 14px; }
  #head .lockup svg { height: 100%; width: auto; display: block; }
  #date { font-weight: 200; font-size: 38px; line-height: 1.1; letter-spacing: -0.02em; margin: 6px 0 2px; }
  #day { color: var(--mid); font-size: 13px; margin-bottom: 14px; }
  .stats { display: grid; grid-template-columns: 1fr auto; margin: 0; }
  .stats dt, .stats dd { margin: 0; padding: 5px 0; border-top: 1px solid var(--hairline); }
  .stats dt { color: var(--mid); }
  .stats dd { text-align: right; font-family: var(--font-mono); font-weight: 300; font-variant-numeric: tabular-nums; }
  #side { top: 16px; right: 16px; width: 308px; max-height: calc(100% - 144px); overflow: auto; padding: 16px 20px; }
  #side section + section { margin-top: 22px; }
  #side .micro { margin-bottom: 8px; display: block; }
  .accents { display: flex; gap: 10px; align-items: center; }
  .accents button { width: 22px; height: 22px; border-radius: 999px; border: 1px solid transparent; padding: 0; cursor: pointer; opacity: 0.38; }
  .accents button[aria-pressed="true"] { opacity: 0.88; outline: 1px solid var(--text); outline-offset: 3px; }
  .accents span { color: var(--mid); margin-left: 4px; font-size: 13px; }
  label.chk { display: flex; gap: 8px; align-items: center; color: var(--mid); margin-top: 6px; cursor: pointer; }
  label.chk input { accent-color: var(--accent); }
  .scale { display: flex; align-items: center; gap: 12px; margin: 6px 0 4px; }
  .scale i { width: 14px; height: 14px; border-radius: 999px; display: block; }
  .scale-ticks { display: flex; justify-content: space-between; color: var(--dim); font-size: 11px; width: 158px; }
  .note { color: var(--mid); font-size: 12px; line-height: 1.55; margin-top: 8px; }
  input[type=search], input[type=text], select { width: 100%; background: var(--bg); border: 1px solid var(--hairline); color: var(--text);
    border-radius: 3px; padding: 7px 9px; font: 300 13px var(--font-display); outline: none; }
  input[type=search]:focus, input[type=text]:focus, select:focus { border-color: var(--accent); }
  #searchInfo { color: var(--dim); font-size: 11px; margin-top: 4px; min-height: 16px; }
  table.rows { width: 100%; border-collapse: collapse; }
  table.rows th { font-weight: 400; font-size: 10.5px; letter-spacing: 1.6px; text-transform: uppercase; color: var(--dim); text-align: left; padding: 0 0 6px; }
  table.rows th:last-child, table.rows td:last-child { text-align: right; }
  table.rows td { border-top: 1px solid var(--hairline); padding: 7px 0; vertical-align: top; }
  table.rows tr[data-i] { cursor: pointer; }
  table.rows tr[data-i]:hover td { color: var(--accent); }
  table.rows .sid { font-family: var(--font-mono); font-size: 11px; color: var(--mid); }
  table.rows .stx { display: block; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 200px; color: var(--text); }
  #detail .sid { font-family: var(--font-mono); font-size: 12px; }
  #detail .meta { color: var(--dim); font-size: 12px; margin: 2px 0 8px; }
  #detail p { margin: 0 0 10px; }
  .btn { font: 400 13px var(--font-display); letter-spacing: 0.5px; border-radius: 3px; padding: 7px 12px; cursor: pointer; white-space: nowrap; }
  .btn.primary { background: var(--accent); color: var(--bg); border: 1px solid var(--accent); opacity: 0.88; }
  .btn.primary:hover { opacity: 1; }
  .btn.secondary { background: transparent; color: var(--text); border: 1px solid var(--hairline); }
  .btn.secondary:hover { background: var(--bg); }
  .btn.rec { background: var(--text); color: var(--bg); border-color: var(--text); }
  .btn.ghost { background: none; border: 0; color: var(--dim); padding: 0 4px; font-size: 16px; float: right; }
  #bar { left: 16px; right: 16px; bottom: 14px; height: 68px; display: flex; gap: 12px; align-items: center; padding: 10px 14px; }
  #play { width: 40px; height: 40px; border-radius: 999px; border: 0; background: var(--accent); opacity: 0.88; cursor: pointer; flex: none; position: relative; }
  #play:hover { opacity: 1; }
  #play::before { content: ""; position: absolute; left: 15px; top: 12px; border-left: 13px solid var(--bg); border-top: 8px solid transparent; border-bottom: 8px solid transparent; }
  #play.on::before { left: 14px; top: 13px; width: 4px; height: 14px; border: 0; background: var(--bg); box-shadow: 8px 0 0 var(--bg); }
  #bar select { width: auto; }
  #histWrap { flex: 1; height: 100%; }
  #hist { width: 100%; height: 100%; display: block; cursor: pointer; }
  #tip { position: fixed; pointer-events: none; max-width: 340px; padding: 9px 11px; font-size: 12.5px; line-height: 1.5; display: none; z-index: 5; }
  #tip .sid { font-family: var(--font-mono); color: var(--dim); font-size: 11px; }
  #foot { position: fixed; left: 16px; bottom: 96px; color: var(--dim); opacity: 0.7; font-size: 11px; max-width: 660px; pointer-events: none; line-height: 1.5; }
  /* New Year card */
  #card { position: fixed; inset: 0; background: rgba(14,15,20,0.96); display: none; z-index: 10; }
  #card.open { display: flex; }
  #cardStage { flex: 1; display: flex; align-items: center; justify-content: center; padding: 32px; min-width: 0; }
  #cardCanvas { max-width: 100%; max-height: calc(100vh - 64px); border: 1px solid var(--hairline); background: var(--bg); }
  #cardForm { width: 340px; flex: none; background: var(--surface); border-left: 1px solid var(--hairline); padding: 22px 22px; overflow: auto; }
  #cardForm h2 { font-weight: 200; font-size: 26px; letter-spacing: -0.01em; margin: 0 0 4px; }
  #cardForm .field { margin-top: 16px; }
  #cardForm .field > .micro { display: block; margin-bottom: 6px; }
  .seg { display: flex; flex-wrap: wrap; gap: 6px; }
  .seg button { background: none; border: 1px solid var(--hairline); color: var(--mid); border-radius: 999px; padding: 4px 11px; font: 400 12px var(--font-display); cursor: pointer; }
  .seg button[aria-pressed="true"] { border-color: var(--accent); color: var(--text); }
  #cardScrub { width: 100%; accent-color: var(--accent); margin: 6px 0 0; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 18px; }
  #cardStatus { color: var(--mid); font-size: 12px; margin-top: 10px; min-height: 18px; }
`

export const MARKUP = `<div id="stage"><canvas id="graph" aria-label="Engram graph: engrams as dots, associations as lines; stronger associations are brighter and take the accent colour"></canvas></div>

<section id="head" class="panel">
  <div class="lockup" aria-label="PLUR"><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 611.80 200.00" role="img" aria-label="PLUR — plur.ai">

<defs><linearGradient id="lk0" gradientUnits="userSpaceOnUse" x1="40" y1="40" x2="100" y2="100"><stop offset="0%" stop-color="#22d3ee"/><stop offset="100%" stop-color="#f0a050"/></linearGradient><linearGradient id="lk1" gradientUnits="userSpaceOnUse" x1="100" y1="100" x2="160" y2="100"><stop offset="0%" stop-color="#f0a050"/><stop offset="100%" stop-color="#a78bfa"/></linearGradient><linearGradient id="lk2" gradientUnits="userSpaceOnUse" x1="160" y1="100" x2="160" y2="160"><stop offset="0%" stop-color="#a78bfa"/><stop offset="100%" stop-color="#34d399"/></linearGradient></defs>
<line x1="40" y1="40" x2="100" y2="100" stroke="url(#lk0)" stroke-width="11" stroke-linecap="round" opacity="0.72"/>
<line x1="100" y1="100" x2="160" y2="100" stroke="url(#lk1)" stroke-width="11" stroke-linecap="round" opacity="0.72"/>
<line x1="160" y1="100" x2="160" y2="160" stroke="url(#lk2)" stroke-width="11" stroke-linecap="round" opacity="0.72"/>
<circle cx="100" cy="40" r="7" fill="rgba(255,255,255,0.38)" opacity="0.7"/>
<circle cx="160" cy="40" r="7" fill="rgba(255,255,255,0.38)" opacity="0.7"/>
<circle cx="40" cy="100" r="7" fill="rgba(255,255,255,0.38)" opacity="0.7"/>
<circle cx="40" cy="160" r="7" fill="rgba(255,255,255,0.38)" opacity="0.7"/>
<circle cx="100" cy="160" r="7" fill="rgba(255,255,255,0.38)" opacity="0.7"/>
<circle cx="40" cy="40" r="21" fill="#22d3ee" opacity="0.88"/>
<circle cx="100" cy="100" r="21" fill="#f0a050" opacity="0.88"/>
<circle cx="160" cy="100" r="21" fill="#a78bfa" opacity="0.88"/>
<circle cx="160" cy="160" r="21" fill="#34d399" opacity="0.88"/>

<g transform="translate(260.00 147.88) scale(1.42487)">
<g transform="translate(0.000 0) scale(0.10000 -0.10000)"><path d="M125 282V328.75H341.25Q387.6372832369942 328.75 423.8193641618497 347.32575757575756Q460.0014450867052 365.9015151515151 480.8757225433526 400.26666666666665Q501.75 434.6318181818182 501.75 482Q501.75 529.3681818181818 480.8757225433526 563.7333333333333Q460.0014450867052 598.0984848484849 423.8193641618497 616.6742424242425Q387.6372832369942 635.25 341.25 635.25H125V682H346.5Q406.5 682 453.375 657.25Q500.25 632.5 527.75 587.6737804878048Q555.25 542.8475609756098 555.25 482.0487804878049Q555.25 421.25 527.75 376.375Q500.25 331.5 453.375 306.75Q406.5 282 346.5 282ZM93.25 0V682H146V0Z" fill="#f0f0f2"/></g>
<g transform="translate(60.900 0) scale(0.10000 -0.10000)"><path d="M93.25 0V682H146V0ZM126.5 0V48H512V0Z" fill="#f0f0f2"/></g>
<g transform="translate(116.500 0) scale(0.10000 -0.10000)"><path d="M334.8290322580645 -10Q263.15806451612906 -10 206.5483870967742 22.23739495798319Q149.93870967741935 54.47478991596638 117.21935483870968 110.63025210084032Q84.5 166.78571428571428 84.5 237.5V682H137.25V242.25Q137.25 180.7593896713615 163.2421003717472 135.35093896713616Q189.23420074349443 89.9424882629108 234.12964684014872 65.34624413145539Q279.025092936803 40.75 334.7899628252788 40.75Q391.5 40.75 435.739932885906 65.33962264150944Q479.97986577181206 89.92924528301887 505.864932885906 135.3254716981132Q531.75 180.72169811320754 531.75 241.25V682H584.5V236.5Q584.5 165.77426160337552 551.9011627906978 110.12974683544303Q519.3023255813954 54.48523206751055 462.9011627906977 22.242616033755276Q406.5 -10 334.8290322580645 -10Z" fill="#f0f0f2"/></g>
<g transform="translate(183.400 0) scale(0.10000 -0.10000)"><path d="M125 312.75V358.25H335.75Q411.25 358.25 450.875 396.25Q490.5 434.25 490.5 496.75Q490.5 558.75 451.0 597.0Q411.5 635.25 336 635.25H125V682H333.5Q400.25 682 447.25 658.5Q494.25 635 519.125 593.25Q544 551.5 544 497.25Q544 442.25 519.125 400.625Q494.25 359 447.25 335.875Q400.25 312.75 333.5 312.75ZM93.25 0V682H146V0ZM525.25 0 260.75 325 313.75 339.25 593.75 0Z" fill="#f0f0f2"/></g>
</g>
</svg></div>
  <span class="micro">Engram graph</span>
  <div id="date">—</div>
  <div id="day">—</div>
  <dl class="stats">
    <dt>Engrams</dt><dd id="sNodes">0</dd>
    <dt>Associations</dt><dd id="sLinks">0</dd>
    <dt>Strong, 0.5 and above</dt><dd id="sStrong">0</dd>
    <dt>Mean strength</dt><dd id="sMean">—</dd>
    <dt>Linked engrams</dt><dd id="sLinked">0</dd>
  </dl>
</section>

<aside id="side" class="panel">
  <section>
    <span class="micro">Accent for this view</span>
    <div class="accents" id="accents"></div>
    <label class="chk"><input type="checkbox" id="showRing" checked> Unlinked engrams (outer ring)</label>
  </section>
  <section>
    <span class="micro">Association strength</span>
    <div class="scale" id="scaleDots"></div>
    <div class="scale-ticks"><span>0.1</span><span>0.5</span><span>0.95</span></div>
    <div class="note">Weak associations rest as faint white lines. As an association strengthens it brightens and takes the accent. An engram takes the colour of its strongest association. New engrams fire, then settle.</div>
  </section>
  <section id="findWrap">
    <span class="micro">Find</span>
    <input id="search" type="search" placeholder="id or words in the statement" autocomplete="off">
    <div id="searchInfo"></div>
  </section>
  <section id="detailWrap" hidden><span class="micro">Selected</span><div id="detail"></div></section>
  <section>
    <table class="rows"><thead><tr><th>Strongest hubs now</th><th>Links</th></tr></thead><tbody id="hubs"></tbody></table>
  </section>
</aside>

<div id="foot"></div>

<section id="bar" class="panel">
  <button id="play" title="Play / pause (space)" aria-label="Play"></button>
  <select id="speed" title="Playback speed" aria-label="Playback speed">
    <option value="2">2 days/s</option><option value="5">5 days/s</option>
    <option value="10" selected>10 days/s</option><option value="20">20 days/s</option><option value="40">40 days/s</option>
  </select>
  <div id="histWrap"><canvas id="hist" aria-label="Engrams created per day; click or drag to move through time"></canvas></div>
  <button class="btn secondary" id="fit" title="Fit the graph to the window">Fit</button>
  <button class="btn secondary" id="rec" title="Record the timeline as a video">Timeline video</button>
  <button class="btn primary" id="openCard">New Year card</button>
</section>

<div id="tip" class="panel"></div>

<div id="card" role="dialog" aria-modal="true" aria-labelledby="cardTitle">
  <div id="cardStage"><canvas id="cardCanvas" width="1080" height="1080"></canvas></div>
  <form id="cardForm" onsubmit="return false">
    <span class="micro">Export</span>
    <h2 id="cardTitle">New Year card</h2>
    <div class="note">Your memory plays out, the network condenses into the grid, the mark fires, and your greeting holds. Only dots and lines are shown. No statements or ids are in the card.</div>
    <div class="field"><span class="micro">Format</span>
      <div class="seg" id="cardFormat">
        <button data-f="1080x1080" aria-pressed="true">Square</button>
        <button data-f="1080x1350" aria-pressed="false">Portrait</button>
        <button data-f="1080x1920" aria-pressed="false">Story</button>
        <button data-f="1920x1080" aria-pressed="false">Landscape</button>
      </div>
    </div>
    <div class="field"><span class="micro">Opening line</span><input type="text" id="cIntro"></div>
    <div class="field"><span class="micro">Greeting</span><input type="text" id="cHead"></div>
    <div class="field"><span class="micro">Line under the greeting</span><input type="text" id="cSub"></div>
    <div class="field"><span class="micro">Closing line</span><input type="text" id="cNums"></div>
    <label class="chk"><input type="checkbox" id="cShowNums" checked> Show the numbers</label>
    <label class="chk"><input type="checkbox" id="cDomain" checked> End with plur.ai</label>
    <div class="field"><span class="micro">Preview position</span><input type="range" id="cardScrub" min="0" max="1000" value="1000"></div>
    <div class="row">
      <button class="btn secondary" id="cPlay">Play preview</button>
      <button class="btn secondary" id="cStill">Save still (PNG)</button>
      <button class="btn primary" id="cExport">Export video</button>
    </div>
    <div id="cardStatus"></div>
    <div class="row"><button class="btn secondary" id="cClose">Close</button></div>
  </form>
</div>
`

/** Expects `DATA`, the output of `buildGraph` as `renderGraph` writes it. */
export const CLIENT = `// Brand values: colour, mark and motion (PLUR brand system 2.2.0).
const BRAND = {"version":"2.2.0","bg":"#0e0f14","surface":"#15171d","hairline":"rgba(255,255,255,0.08)","text":"#f0f0f2","mid":"rgba(255,255,255,0.62)","dim":"rgba(255,255,255,0.55)","dotRest":"rgba(255,255,255,0.38)","accents":["#22d3ee","#f0a050","#a78bfa","#34d399"],"accentNames":["cyan","amber","violet","emerald"],"grid":[40,100,160],"home":[0,4,5,8],"nodeR":{"resting":7,"fired":21},"nodeOpacity":{"resting_min":0.04,"resting_max":0.7,"fired":0.88},"bar":{"stroke_width":11,"linecap":"round","opacity":0.72},"letters":[{"dx":-11.088000000000001,"dy":12.671999999999997,"sx":0.032,"sy":-0.032,"d":"M221 250V394H350Q373 394 392.5 403.5Q412 413 424.0 432.5Q436 452 436 481Q436 510 424.0 529.5Q412 549 392.5 558.5Q373 568 350 568H221V712H389Q458 712 513.5 684.5Q569 657 601.5 605.5Q634 554 634 481Q634 409 601.5 357.0Q569 305 513.5 277.5Q458 250 389 250ZM59 0V712H259V0Z"},{"dx":-9.823999999999998,"dy":9.727999999999994,"sx":0.032,"sy":-0.032,"d":"M59 0V712H259V0ZM222 0V170H555V0Z"},{"dx":-11.424000000000007,"dy":11.200000000000003,"sx":0.032,"sy":-0.032,"d":"M358 -12Q264 -12 194.0 26.5Q124 65 85.0 133.0Q46 201 46 289V712H246V271Q246 237 261.0 213.0Q276 189 301.5 176.5Q327 164 358 164Q390 164 414.5 176.5Q439 189 453.0 212.5Q467 236 467 270V712H668V288Q668 200 629.5 132.5Q591 65 521.5 26.5Q452 -12 358 -12Z"},{"dx":-11.663999999999987,"dy":11.647999999999996,"sx":0.032,"sy":-0.032,"d":"M221 284V422H342Q383 422 404.5 442.0Q426 462 426 495Q426 528 404.5 548.0Q383 568 342 568H221V712H374Q448 712 504.0 685.0Q560 658 592.0 610.0Q624 562 624 498Q624 434 591.5 386.0Q559 338 501.0 311.0Q443 284 364 284ZM59 0V712H259V0ZM443 0 249 304 429 343 670 0Z"}],"fireMs":[0.0,535.7,1339.3,1607.1],"nodeGrowMs":420,"barDrawMs":420,"letterOffsetMs":160,"barOffsetMs":260,"afterimage":{"enabled":true,"mode":"negative","$modes":{"positive":"Same hue as the stimulus, dimmer and blurred. Perceptually the short-lived afterimage (~0.5s). Brand-safe: introduces no new colour.","negative":"Complementary hue. Perceptually the long afterimage (1-5min), and the truthful one \\u2014 but it puts off-palette colour on screen."},"duration_ms":1993,"peak_opacity":0.38,"blur":10,"expand":1.2,"stagger_ms":50,"complements":{"cyan":"#d75a47","amber":"#71a8df","violet":"#d0e986","emerald":"#c3527b"},"$rationale":"An afterimage IS a memory trace: photoreceptor fatigue leaves an image persisting after the stimulus is gone, which is exactly Semon's 1904 engram \\u2014 'the physical trace an experience leaves'. The mark demonstrates the brand's core concept in the viewer's own visual system rather than illustrating it. Duration is tuned to the ~0.5s positive afterimage, so it reads as perception rather than as a fade effect.","$tuned":"Converged by eye in mark-tuner.html on 2026-08-18. Previous first-pass values were {\\"mode\\": \\"positive\\", \\"duration_ms\\": 620, \\"peak_opacity\\": 0.5, \\"blur\\": 4.5, \\"expand\\": 1.28, \\"stagger_ms\\": 90} \\u2014 reference-only, never shipped.","$derivation":"duration_ms is set by the beat, not chosen freely: the last node's trace starts latest (3 x stagger_ms after the first) and must be gone by trace_end_step. build_motion_css.py --check asserts this still holds.","present_opacity":0.3,"rise_fraction":0.18,"$envelope":"A real afterimage is ALREADY present when the stimulus is removed \\u2014 retinal fatigue accumulates during exposure, so it does not start at zero. It sits at present_opacity x peak_opacity as the node shrinks, rises to peak over the first rise_fraction of its life as the eye adapts, then decays. Rising from zero reads as a light switching on, which is the one thing an afterimage is not."},"tailSeconds":[1.5,2]};
(() => {
  "use strict";
  const B = BRAND, $ = id => document.getElementById(id);
  const root = document.documentElement.style;
  [["--bg", B.bg], ["--surface", B.surface], ["--hairline", B.hairline], ["--text", B.text], ["--mid", B.mid], ["--dim", B.dim], ["--dot-rest", B.dotRest]]
    .forEach(([k, v]) => root.setProperty(k, v));

  // ---- data -------------------------------------------------------------
  const N = DATA.nodes.length, L = DATA.links.length;
  const X = new Float32Array(N), Y = new Float32Array(N), T = new Float32Array(N), HASH = new Float32Array(N);
  DATA.nodes.forEach((n, i) => {
    X[i] = DATA.xy[i][0]; Y[i] = DATA.xy[i][1]; T[i] = n.t;
    const h = Math.sin(i * 12.9898 + 78.233) * 43758.5453; HASH[i] = h - Math.floor(h);
  });
  const LA = new Int32Array(L), LB = new Int32Array(L), LS = new Float32Array(L), LT = new Float32Array(L), LF = new Float32Array(L);
  DATA.links.forEach((l, i) => { LA[i] = l[0]; LB[i] = l[1]; LS[i] = l[2]; LT[i] = l[3]; LF[i] = l[4]; });
  // Links with recorded strengths: [strength before the record, [time, strength, ...]].
  const STEPS = DATA.links.map(l => l[6] ? { was: l[5], at: l[6] } : null);
  const ringNode = new Uint8Array(N).fill(1);
  for (let i = 0; i < L; i++) { ringNode[LA[i]] = 0; ringNode[LB[i]] = 0; }
  const adj = Array.from({ length: N }, () => []);
  for (let i = 0; i < L; i++) { adj[LA[i]].push(i); adj[LB[i]].push(i); }
  let TMAX = T[N - 1]; for (let i = 0; i < L; i++) TMAX = Math.max(TMAX, LF[i]);
  const first = new Date(DATA.first + "T00:00:00Z");
  const dayDate = d => new Date(first.getTime() + Math.floor(d) * 864e5);
  const fmtDate = d => dayDate(d).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const fmtShort = d => dayDate(d).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const fmt = n => n.toLocaleString("en-GB");
  const YEAR = dayDate(TMAX).getUTCFullYear();

  // ---- brand colour: state by opacity, colour arrives with strength --------
  const hex = h => [1, 3, 5].map(o => parseInt(h.slice(o, o + 2), 16));
  const rgba = (c, a) => "rgba(" + (c[0] | 0) + "," + (c[1] | 0) + "," + (c[2] | 0) + "," + a.toFixed(3) + ")";
  const mix = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  const WHITE = [255, 255, 255], ACC = B.accents.map(hex);
  const NB = 10, SMIN = 0.1, SMAX = 0.95, SNEW = 0.3, OP_FIRED = B.nodeOpacity.fired;
  const bin = s => Math.max(0, Math.min(NB - 1, Math.floor((s - SMIN) / (SMAX - SMIN) * NB)));
  let accentIdx = 0, LINK = [], NODE = [], RESTING = "";
  function palette() {
    const a = ACC[accentIdx], f = b => b / (NB - 1);
    LINK = Array.from({ length: NB }, (_, b) => ({ c: rgba(mix(WHITE, a, f(b) ** 0.8), 0.06 + (OP_FIRED - 0.06) * f(b) ** 1.3), w: 0.4 + 1.3 * f(b) }));
    NODE = Array.from({ length: NB }, (_, b) => rgba(mix(WHITE, a, f(b) ** 0.8), 0.38 + (OP_FIRED - 0.38) * f(b)));
    RESTING = "rgba(255,255,255,0.26)";
    root.setProperty("--accent", B.accents[accentIdx]);
    $("scaleDots").innerHTML = [0, 2, 5, 7, 9].map(b => '<i style="background:' + NODE[b] + '"></i>').join("");
  }

  // ---- easing (brand curves) ----------------------------------------------
  function bezier(x1, y1, x2, y2) {
    const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx, cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
    const sx = t => ((ax * t + bx) * t + cx) * t, sy = t => ((ay * t + by) * t + cy) * t, dx = t => (3 * ax * t + 2 * bx) * t + cx;
    return x => { if (x <= 0) return 0; if (x >= 1) return 1; let t = x; for (let i = 0; i < 8; i++) { const d = dx(t); if (Math.abs(d) < 1e-6) break; t -= (sx(t) - x) / d; } return sy(Math.max(0, Math.min(1, t))); };
  }
  const EASE_NODE = bezier(0.4, 0, 0.2, 1), EASE_BAR = bezier(0.23, 1, 0.32, 1), EASE_IO = bezier(0.42, 0, 0.58, 1);
  const clamp01 = v => v < 0 ? 0 : v > 1 ? 1 : v;

  // ---- state ------------------------------------------------------------
  let t = TMAX, playing = false, speed = 10, showRing = true, selected = -1, hover = -1, matches = null;
  let k = 1, tx = 0, ty = 0, W = 0, H = 0, dpr = 1, dirty = true, cardOpen = false, recording = null;
  const nodeStr = new Float32Array(N), nodeDeg = new Uint16Array(N), nodeSum = new Float32Array(N);
  const binIdx = Array.from({ length: NB }, () => new Int32Array(L)), binLen = new Int32Array(NB);
  const cv = $("graph"), ctx = cv.getContext("2d"), hc = $("hist"), hctx = hc.getContext("2d");
  const upper = (arr, v, n) => { let lo = 0, hi = n; while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] <= v) lo = m + 1; else hi = m; } return lo; };
  // A strength nobody recorded is drawn rising from what core gives a new link to the value known.
  const rise = (from, to, s, tt) => tt >= to || to <= from ? s : Math.min(SNEW, s) + (s - Math.min(SNEW, s)) * Math.max(0, (tt - from) / (to - from));
  function strengthAt(i, tt) {
    const r = STEPS[i];
    if (!r) return rise(LT[i], LF[i], LS[i], tt);
    if (tt < r.at[0]) return rise(LT[i], r.at[0], r.was, tt);
    let j = r.at.length - 2;
    while (j > 0 && r.at[j] > tt) j -= 2;
    return r.at[j + 1];
  }
  const nodeVisible = i => showRing || !ringNode[i];

  // ---- per-time computation ------------------------------------------------
  const S = { nVis: 0, lVis: 0, strong: 0, mean: 0, linked: 0, alive: 0 };
  function compute(tt) {
    S.nVis = upper(T, tt, N); S.lVis = upper(LT, tt, L);
    nodeStr.fill(0); nodeDeg.fill(0); nodeSum.fill(0); binLen.fill(0);
    let sum = 0, strong = 0;
    for (let i = 0; i < S.lVis; i++) {
      const a = LA[i], b = LB[i];
      if (!nodeVisible(a) || !nodeVisible(b)) continue;
      const s = strengthAt(i, tt); sum += s; if (s >= 0.5) strong++;
      const bi = bin(s); binIdx[bi][binLen[bi]++] = i;
      if (s > nodeStr[a]) nodeStr[a] = s; if (s > nodeStr[b]) nodeStr[b] = s;
      nodeDeg[a]++; nodeDeg[b]++; nodeSum[a] += s; nodeSum[b] += s;
    }
    S.strong = strong; S.mean = S.lVis ? sum / S.lVis : 0;
    let linked = 0, alive = 0;
    for (let i = 0; i < S.nVis; i++) { if (nodeDeg[i]) linked++; if (nodeVisible(i)) alive++; }
    S.linked = linked; S.alive = alive;
  }
  const DAYS = Math.floor(TMAX) + 1, perDay = new Uint16Array(DAYS);
  for (let i = 0; i < N; i++) perDay[Math.min(DAYS - 1, Math.floor(T[i]))]++;
  const FIRE_DAYS = 3;

  // Draws the graph at time tt into context c. view: {s (device px per css px), w, h, k, ox, oy}
  // where a world point (x, y) lands at css (ox + x*k, oy + y*k). Optional mover(i) -> [x, y, sizeF, alphaF]
  // replaces positions in world units (used by the card's condense).
  function paintGraph(c, v, tt, o = {}) {
    const focus = o.focus >= 0 ? o.focus : -1;
    c.setTransform(v.s * v.k, 0, 0, v.s * v.k, v.s * v.ox, v.s * v.oy);
    const lw = 1 / v.k, lf = o.linkAlpha == null ? 1 : o.linkAlpha, nf = Math.min(1.6, Math.max(0.75, Math.sqrt(v.k / 320)));
    const PX = o.PX || X, PY = o.PY || Y;
    c.lineCap = "round";
    if (lf > 0.002) for (let b = 0; b < NB; b++) {
      const n = binLen[b]; if (!n) continue;
      const idx = binIdx[b];
      c.strokeStyle = LINK[b].c; c.globalAlpha = lf * (focus >= 0 ? 0.2 : 1); c.lineWidth = LINK[b].w * lw * (o.linkW || 1);
      c.beginPath();
      for (let j = 0; j < n; j++) { const i = idx[j]; c.moveTo(PX[LA[i]], PY[LA[i]]); c.lineTo(PX[LB[i]], PY[LB[i]]); }
      c.stroke();
    }
    if (focus >= 0) {
      for (const i of adj[focus]) {
        if (LT[i] > tt) continue;
        const b = bin(strengthAt(i, tt));
        c.strokeStyle = rgba(ACC[accentIdx], OP_FIRED * (0.45 + 0.55 * b / (NB - 1))); c.globalAlpha = 1; c.lineWidth = (LINK[b].w + 0.6) * lw;
        c.beginPath(); c.moveTo(X[LA[i]], Y[LA[i]]); c.lineTo(X[LB[i]], Y[LB[i]]); c.stroke();
      }
    }
    // nodes, grouped by colour (strength bin, resting, retired)
    const groups = new Map(), fireStart = Math.max(0, upper(T, tt - FIRE_DAYS, N));
    for (let i = 0; i < S.nVis; i++) {
      if (!nodeVisible(i) || (i >= fireStart && !o.noFire)) continue;
      const key = nodeDeg[i] ? bin(nodeStr[i]) : -1;
      let g = groups.get(key); if (!g) groups.set(key, g = []); g.push(i);
    }
    const sizeF = o.sizeF || null, alphaF = o.alphaF || null;
    for (const [b, g] of groups) {
      c.fillStyle = b < 0 ? RESTING : NODE[b];
      c.globalAlpha = (focus >= 0 ? 0.35 : 1) * (o.nodeAlpha == null ? 1 : o.nodeAlpha);
      c.beginPath();
      for (const i of g) {
        let r = (1.0 + 0.3 * Math.sqrt(nodeDeg[i])) * lw * nf;
        if (sizeF) { r *= sizeF[i]; if (r <= 0) continue; }
        if (alphaF && alphaF[i] <= 0.01) continue;
        c.moveTo(PX[i] + r, PY[i]); c.arc(PX[i], PY[i], r, 0, 6.2832);
      }
      c.fill();
    }
    // Newly created engrams fire: accent, fired size (3x the resting radius), settling over FIRE_DAYS.
    if (!o.noFire) {
      c.fillStyle = B.accents[accentIdx];
      for (let i = fireStart; i < S.nVis; i++) {
        if (!nodeVisible(i)) continue;
        const age = tt - T[i], p = clamp01(age / FIRE_DAYS), grow = clamp01(age / 0.25);
        const damp = Math.min(1, 30 / perDay[Math.min(DAYS - 1, Math.floor(T[i]))]);
        const base = (1.0 + 0.3 * Math.sqrt(nodeDeg[i])) * lw * nf;
        const r = base * (1 + 2 * (1 - EASE_NODE(p)) * (0.4 + 0.6 * damp)) * EASE_NODE(grow);
        c.globalAlpha = OP_FIRED * (1 - 0.55 * p) * (focus >= 0 ? 0.35 : 1);
        c.beginPath(); c.arc(X[i], Y[i], r, 0, 6.2832); c.fill();
      }
    }
    c.globalAlpha = 1;
  }

  // ---- main view ----------------------------------------------------------
  function resize() {
    dpr = window.devicePixelRatio || 1;
    const r = cv.getBoundingClientRect(); W = r.width; H = r.height;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    const hr = hc.getBoundingClientRect(); hc.width = Math.round(hr.width * dpr); hc.height = Math.round(hr.height * dpr);
    dirty = true; drawHist();
  }
  function extent() { let e = 0; for (let i = 0; i < N; i++) if (nodeVisible(i)) e = Math.max(e, Math.abs(X[i]), Math.abs(Y[i])); return e || 1; }
  function fit() { k = Math.min(W, H) / (2 * extent() * 1.04); tx = 0; ty = 0; dirty = true; }
  const toScreen = (x, y) => [W / 2 + tx + x * k, H / 2 + ty + y * k];
  const toWorld = (sx, sy) => [(sx - W / 2 - tx) / k, (sy - H / 2 - ty) / k];

  function draw() {
    compute(t);
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.fillStyle = B.bg; ctx.fillRect(0, 0, cv.width, cv.height);
    paintGraph(ctx, { s: dpr, k, ox: W / 2 + tx, oy: H / 2 + ty }, t, { focus: selected });
    const lw = 1 / k;
    if (matches) {
      ctx.strokeStyle = B.text; ctx.globalAlpha = 0.88; ctx.lineWidth = 1.2 * lw; ctx.beginPath();
      for (const i of matches) if (T[i] <= t && nodeVisible(i)) { ctx.moveTo(X[i] + 4.5 * lw, Y[i]); ctx.arc(X[i], Y[i], 4.5 * lw, 0, 6.2832); }
      ctx.stroke();
    }
    if (selected >= 0) {
      ctx.fillStyle = B.accents[accentIdx]; ctx.globalAlpha = OP_FIRED; ctx.beginPath();
      for (const i of adj[selected]) { if (LT[i] > t) continue; const o = LA[i] === selected ? LB[i] : LA[i]; ctx.moveTo(X[o] + 2.6 * lw, Y[o]); ctx.arc(X[o], Y[o], 2.6 * lw, 0, 6.2832); }
      ctx.fill();
      ctx.beginPath(); ctx.arc(X[selected], Y[selected], 7 * lw, 0, 6.2832); ctx.fill();  // fired size
    }
    if (hover >= 0 && hover !== selected) {
      ctx.strokeStyle = B.text; ctx.globalAlpha = 0.62; ctx.lineWidth = 1.2 * lw;
      ctx.beginPath(); ctx.arc(X[hover], Y[hover], 6 * lw, 0, 6.2832); ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (recording) stamp();
    drawHistCursor();
    $("date").textContent = fmtDate(t);
    $("day").textContent = "Day " + fmt(Math.floor(t) + 1) + " since the first engram · " + Math.round(100 * t / TMAX) + "%";
    $("sNodes").textContent = fmt(S.alive); $("sLinks").textContent = fmt(S.lVis); $("sStrong").textContent = fmt(S.strong);
    $("sMean").textContent = S.lVis ? S.mean.toFixed(2) : "—"; $("sLinked").textContent = fmt(S.linked);
  }

  // Lockup as an image, for frames burned into videos.
  const lockupImg = new Image();
  lockupImg.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(document.querySelector("#head .lockup svg").outerHTML);
  function stamp() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.globalAlpha = 1;
    if (lockupImg.complete) ctx.drawImage(lockupImg, 28, 26, 26 * 611.8 / 200, 26);
    ctx.fillStyle = B.text; ctx.font = "200 34px Outfit"; ctx.fillText(fmtDate(t), 28, 96);
    ctx.fillStyle = B.mid; ctx.font = "300 13px 'JetBrains Mono'";
    ctx.fillText(fmt(S.alive) + " engrams · " + fmt(S.lVis) + " associations · " + fmt(S.strong) + " strong", 28, 120);
  }

  // ---- timeline histogram -------------------------------------------------
  const maxDay = perDay.reduce((m, v) => Math.max(m, v), 1);
  let histImg = null;
  const barH = (d, base, top) => Math.max(1 * dpr, (base - top) * Math.sqrt(perDay[d] / maxDay));
  function drawHist() {
    const w = hc.width, h = hc.height; if (!w) return;
    hctx.setTransform(1, 0, 0, 1, 0, 0); hctx.clearRect(0, 0, w, h);
    const top = 4 * dpr, base = h - 16 * dpr, bw = w / DAYS;
    hctx.fillStyle = B.hairline; hctx.fillRect(0, base, w, 1 * dpr);
    hctx.fillStyle = "rgba(255,255,255,0.14)";
    for (let d = 0; d < DAYS; d++) if (perDay[d]) hctx.fillRect(d * bw, base - barH(d, base, top), Math.max(1, bw - 0.6 * dpr), barH(d, base, top));
    hctx.fillStyle = B.dim; hctx.font = "400 " + (10 * dpr) + "px Outfit"; hctx.letterSpacing = (1.5 * dpr) + "px"; hctx.textBaseline = "bottom";
    for (let d = 0; d < DAYS; d++) {
      const dt = dayDate(d);
      if (dt.getUTCDate() === 1) hctx.fillText(dt.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" }).toUpperCase(), d * bw, h);
    }
    histImg = hctx.getImageData(0, 0, w, h);
  }
  function drawHistCursor() {
    if (!histImg) return;
    const w = hc.width, h = hc.height, bw = w / DAYS, base = h - 16 * dpr, top = 4 * dpr;
    hctx.putImageData(histImg, 0, 0);
    hctx.fillStyle = B.mid;
    for (let d = 0; d <= Math.min(Math.floor(t), DAYS - 1); d++) if (perDay[d]) hctx.fillRect(d * bw, base - barH(d, base, top), Math.max(1, bw - 0.6 * dpr), barH(d, base, top));
    hctx.fillStyle = B.accents[accentIdx]; hctx.fillRect((t / TMAX) * w - 1 * dpr, 0, 2 * dpr, base);
  }
  const histToT = ev => { const r = hc.getBoundingClientRect(); return Math.max(0, Math.min(TMAX, (ev.clientX - r.left) / r.width * TMAX)); };
  let histDrag = false;
  hc.addEventListener("pointerdown", ev => { histDrag = true; hc.setPointerCapture(ev.pointerId); setPlaying(false); t = histToT(ev); dirty = hubsDirty = true; });
  hc.addEventListener("pointermove", ev => {
    const d = Math.min(DAYS - 1, Math.floor(histToT(ev)));
    hc.title = fmtShort(d) + ": " + perDay[d] + " engram" + (perDay[d] === 1 ? "" : "s") + " created";
    if (histDrag) { t = histToT(ev); dirty = hubsDirty = true; }
  });
  hc.addEventListener("pointerup", () => { histDrag = false; });

  // ---- side panel -----------------------------------------------------------
  $("accents").innerHTML = B.accents.map((a, i) => '<button type="button" data-a="' + i + '" style="background:' + a + '" aria-label="' + B.accentNames[i] + '" aria-pressed="' + (i === 0) + '"></button>').join("") + '<span id="accentName">' + B.accentNames[0] + "</span>";
  $("accents").onclick = ev => {
    const b = ev.target.closest("button"); if (!b) return;
    accentIdx = +b.dataset.a; palette();
    for (const x of $("accents").querySelectorAll("button")) x.setAttribute("aria-pressed", x === b);
    $("accentName").textContent = B.accentNames[accentIdx];
    dirty = true; drawHist();
  };
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  let hubsDirty = true, lastHubT = -1, detailDirty = false;
  function hubs() {
    const top = [];
    for (let i = 0; i < S.nVis; i++) {
      if (!nodeSum[i]) continue;
      if (top.length < 8 || nodeSum[i] > nodeSum[top[top.length - 1]]) { top.push(i); top.sort((a, b) => nodeSum[b] - nodeSum[a]); if (top.length > 8) top.pop(); }
    }
    $("hubs").innerHTML = top.map(i => '<tr data-i="' + i + '"><td><span class="sid">' + esc(DATA.nodes[i].id) + '</span><span class="stx">' + esc(DATA.nodes[i].s) + '</span></td><td class="mono">' + nodeDeg[i] + "</td></tr>").join("")
      || '<tr><td colspan="2" style="color:var(--dim)">No associations yet.</td></tr>';
  }
  $("hubs").addEventListener("click", ev => { const r = ev.target.closest("tr[data-i]"); if (r) select(+r.dataset.i, true); });
  function detail() {
    const w = $("detailWrap");
    if (selected < 0) { w.hidden = true; return; }
    const n = DATA.nodes[selected];
    const nb = adj[selected].filter(i => LT[i] <= t).map(i => [LA[i] === selected ? LB[i] : LA[i], strengthAt(i, t)]).sort((a, b) => b[1] - a[1]);
    w.hidden = false;
    $("detail").innerHTML = '<button type="button" class="btn ghost" id="unsel" aria-label="Clear selection">×</button><div class="sid">' + esc(n.id) + '</div><div class="meta">' + esc(n.d) + " · " + esc(n.ty || "untyped") + " · " + esc(n.dom || "no domain") + (n.sc ? " · " + esc(n.sc) : "") + "</div><p>" + esc(n.s) + '</p><table class="rows"><thead><tr><th>Associations on ' + fmtShort(t) + '</th><th>Strength</th></tr></thead><tbody id="nbrs">' + (nb.slice(0, 8).map(([o, s]) => '<tr data-i="' + o + '"><td class="sid">' + esc(DATA.nodes[o].id) + '</td><td class="mono">' + s.toFixed(2) + "</td></tr>").join("") || '<tr><td colspan="2" style="color:var(--dim)">None yet.</td></tr>') + "</tbody></table>";
    $("unsel").onclick = () => select(-1);
    $("nbrs").onclick = ev => { const r = ev.target.closest("tr[data-i]"); if (r) select(+r.dataset.i, true); };
  }
  function select(i, center) {
    selected = i;
    if (i >= 0 && T[i] > t) t = Math.min(TMAX, T[i] + 0.01);
    if (i >= 0 && center) { tx = -X[i] * k; ty = -Y[i] * k; }
    dirty = true; detailDirty = true;
  }
  $("search").addEventListener("input", ev => {
    const q = ev.target.value.trim().toLowerCase();
    if (q.length < 2) { matches = null; $("searchInfo").textContent = ""; dirty = true; return; }
    const m = [];
    for (let i = 0; i < N; i++) { const n = DATA.nodes[i]; if (n.id.toLowerCase().includes(q) || n.s.toLowerCase().includes(q) || n.dom.toLowerCase().includes(q)) m.push(i); }
    matches = m;
    $("searchInfo").textContent = fmt(m.length) + " match" + (m.length === 1 ? "" : "es") + (m.length ? ", ringed. Enter selects the first." : "");
    dirty = true;
  });
  $("search").addEventListener("keydown", ev => { if (ev.key === "Enter" && matches && matches.length) select(matches[0], true); ev.stopPropagation(); });

  // ---- pan, zoom, hover, click ----------------------------------------------
  let drag = null;
  cv.addEventListener("pointerdown", ev => { drag = { x: ev.clientX, y: ev.clientY, tx, ty, moved: false }; cv.setPointerCapture(ev.pointerId); cv.classList.add("dragging"); });
  cv.addEventListener("pointermove", ev => {
    if (drag) { const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y; if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true; tx = drag.tx + dx; ty = drag.ty + dy; dirty = true; return; }
    const h = pick(ev); if (h !== hover) { hover = h; dirty = true; }
    const tip = $("tip");
    if (h < 0) { tip.style.display = "none"; return; }
    const n = DATA.nodes[h];
    tip.innerHTML = '<div class="sid">' + esc(n.id) + " · " + esc(n.d) + "</div><div>" + esc(n.s.slice(0, 160)) + (n.s.length > 160 ? "…" : "") + '</div><div class="sid">' + esc(n.dom || "no domain") + " · " + nodeDeg[h] + " links</div>";
    tip.style.display = "block";
    tip.style.left = Math.min(ev.clientX + 14, innerWidth - tip.offsetWidth - 8) + "px";
    tip.style.top = Math.min(ev.clientY + 14, innerHeight - tip.offsetHeight - 8) + "px";
  });
  cv.addEventListener("pointerup", ev => { cv.classList.remove("dragging"); if (drag && !drag.moved) select(pick(ev), false); drag = null; });
  cv.addEventListener("pointerleave", () => { hover = -1; $("tip").style.display = "none"; dirty = true; });
  cv.addEventListener("wheel", ev => {
    ev.preventDefault();
    const r = cv.getBoundingClientRect(), sx = ev.clientX - r.left, sy = ev.clientY - r.top, [wx, wy] = toWorld(sx, sy);
    k = Math.max(20, Math.min(40000, k * Math.exp(-ev.deltaY * 0.0015))); tx = sx - W / 2 - wx * k; ty = sy - H / 2 - wy * k; dirty = true;
  }, { passive: false });
  function pick(ev) {
    const r = cv.getBoundingClientRect(), sx = ev.clientX - r.left, sy = ev.clientY - r.top;
    let best = -1, bd = 64;
    for (let i = 0; i < S.nVis; i++) { if (!nodeVisible(i)) continue; const [px, py] = toScreen(X[i], Y[i]); const d = (px - sx) ** 2 + (py - sy) ** 2; if (d < bd) { bd = d; best = i; } }
    return best;
  }

  // ---- controls ----------------------------------------------------------
  function setPlaying(p) { playing = p; $("play").classList.toggle("on", p); $("play").setAttribute("aria-label", p ? "Pause" : "Play"); }
  $("play").onclick = () => { if (!playing && t >= TMAX) t = 0; setPlaying(!playing); };
  $("speed").onchange = ev => { speed = +ev.target.value; };
  $("fit").onclick = fit;
  $("showRing").onchange = ev => { showRing = ev.target.checked; dirty = hubsDirty = true; };
  addEventListener("keydown", ev => {
    if (cardOpen) { if (ev.key === "Escape") closeCard(); return; }
    if (["INPUT", "SELECT"].includes(ev.target.tagName)) return;
    if (ev.key === " ") { ev.preventDefault(); $("play").click(); }
    else if (ev.key === "ArrowRight") { t = Math.min(TMAX, Math.floor(t) + 1); dirty = hubsDirty = true; }
    else if (ev.key === "ArrowLeft") { t = Math.max(0, Math.ceil(t) - 1); dirty = hubsDirty = true; }
    else if (ev.key === "Home") { t = 0; dirty = hubsDirty = true; }
    else if (ev.key === "End") { t = TMAX; dirty = hubsDirty = true; }
    else if (ev.key === "Escape") select(-1);
  });
  addEventListener("resize", () => { resize(); });

  // ---- video recording (shared) ----------------------------------------------
  function recorder(canvas, name, onStop) {
    if (!canvas.captureStream || !window.MediaRecorder) return null;
    const mime = ["video/mp4;codecs=avc1.640028", "video/mp4", "video/webm;codecs=vp9", "video/webm"].find(m => MediaRecorder.isTypeSupported(m)) || "";
    const rec = new MediaRecorder(canvas.captureStream(30), mime ? { mimeType: mime, videoBitsPerSecond: 16e6 } : {});
    const chunks = [];
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    rec.onstop = () => {
      const type = (rec.mimeType || "video/webm").split(";")[0], ext = type.includes("mp4") ? "mp4" : "webm";
      download(new Blob(chunks, { type }), name + "." + ext); onStop && onStop(ext);
    };
    return rec;
  }
  function download(blob, name) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); }
  $("rec").onclick = () => {
    if (recording) { recording.stop(); return; }
    const rec = recorder(cv, "plur-engram-graph-" + DATA.today, () => { recording = null; $("rec").classList.remove("rec"); $("rec").textContent = "Timeline video"; setPlaying(false); });
    if (!rec) { $("rec").textContent = "Recording not supported here"; return; }
    recording = rec; rec.start(500); $("rec").classList.add("rec"); $("rec").textContent = "Stop recording";
    t = 0; selected = -1; detailDirty = true; setPlaying(true);
  };

  // ---- New Year card -----------------------------------------------------------
  const cc = $("cardCanvas"), cctx = cc.getContext("2d");
  const CARD = { intro: 0, sweep: 900, sweepMs: 12000, condense: 13700, condenseMs: 3000, fire: 17200 };
  const lastFire = B.fireMs[3] + B.nodeGrowMs;
  CARD.greet = CARD.fire + lastFire + 300;
  CARD.end = CARD.greet + 6000;                         // home hold: 6000 ms
  CARD.total = CARD.end + B.tailSeconds[0] * 1000;      // tail budget from the video rules
  let cardFmt = [1080, 1080], cardT = CARD.end, cardAnim = null, cardRec = null;
  const FIRST_YEAR = first.getUTCFullYear(), ONE_YEAR = FIRST_YEAR === YEAR;
  $("cIntro").value = (ONE_YEAR ? YEAR : (FIRST_YEAR + "–" + YEAR)) + " in memory";
  $("cHead").value = "Happy " + (YEAR + 1);
  $("cSub").value = "Peace · Love · Unity · Respect";
  const cardNumsDefault = () => fmt(S.alive) + " memories and " + fmt(S.lVis) + " connections" + (ONE_YEAR ? ", made this year" : "") + ".";

  const GRID = B.grid, HOME = B.home;
  const letterPaths = B.letters.map(l => ({ ...l, p: new Path2D(l.d) }));
  const PX = new Float32Array(N), PY = new Float32Array(N), SZ = new Float32Array(N), AL = new Float32Array(N);
  const TARGET = new Uint8Array(N);
  function assignTargets(ext) {
    // Each engram condenses into the grid dot of the third of the graph it sits in.
    for (let i = 0; i < N; i++) {
      const col = Math.min(2, Math.max(0, Math.floor((X[i] / ext + 1) * 1.5))), row = Math.min(2, Math.max(0, Math.floor((Y[i] / ext + 1) * 1.5)));
      TARGET[i] = row * 3 + col;
    }
  }

  function cardLayout(Wc, Hc) {
    const Smin = Math.min(Wc, Hc), story = Hc > Wc * 1.6, wide = Wc > Hc * 1.2;
    // the graph, centred with room for the date below it
    const cx = Wc / 2, cy = Hc * (wide ? 0.45 : 0.46);
    const R = Math.min(Wc / 2 * 0.86, cy - Smin * 0.12, Hc - cy - Smin * 0.12);  // the opening line fits above it
    // the end card: mark + one grid unit of clear space + greeting, centred as one block
    const markPx = Smin * (story ? 0.34 : 0.27), ms = markPx / 200, hSize = Math.round(Smin * (story ? 0.09 : 0.078));
    const markH = 2 * (GRID[2] + B.nodeR.fired - 100) * ms;
    const blockH = markH + 60 * ms + hSize * 0.85 + Smin * 0.062 + Smin * 0.05;
    const mx = Wc / 2, my = (Hc - blockH) / 2 + markH / 2 - Smin * 0.02;
    return { Wc, Hc, Smin, cx, cy, R, markPx, ms, mx, my, hSize };
  }

  function text(c, str, x, y, font, color, alpha, spacing = 0, align = "center") {
    if (alpha <= 0.002 || !str) return;
    c.font = font; c.fillStyle = color; c.globalAlpha = alpha; c.letterSpacing = spacing + "px"; c.textAlign = align; c.textBaseline = "alphabetic";
    c.fillText(str, x, y); c.letterSpacing = "0px"; c.globalAlpha = 1;
  }

  // The mark, as in brand/mark.html: latent dots breathing, the home path firing on the beat.
  function drawMark(c, G, ms, restAlpha) {
    const s = G.ms, ox = G.mx - 100 * s, oy = G.my - 100 * s;
    c.setTransform(s, 0, 0, s, ox, oy);
    const fired = HOME.map((_, k2) => ms - B.fireMs[k2]);
    // latent dots (the five, plus the four before they fire)
    for (let i = 0; i < 9; i++) {
      const k2 = HOME.indexOf(i);
      if (k2 >= 0 && fired[k2] >= B.nodeGrowMs) continue;
      const breath = 1 - 0.12 * (0.5 + 0.5 * Math.sin((ms / 1000) * 2 * Math.PI / (2 + (i * 0.37) % 2) + i * 1.7));
      c.globalAlpha = restAlpha * B.nodeOpacity.resting_max * breath;
      c.fillStyle = B.dotRest; c.beginPath(); c.arc(GRID[i % 3], GRID[(i / 3) | 0], B.nodeR.resting, 0, 6.2832); c.fill();
    }
    // bars draw from node k toward node k+1
    c.lineCap = "round"; c.lineWidth = B.bar.stroke_width;
    for (let k2 = 0; k2 < 3; k2++) {
      const p = EASE_BAR(clamp01((ms - B.fireMs[k2] - B.barOffsetMs) / B.barDrawMs)); if (p <= 0) continue;
      const a = HOME[k2], b = HOME[k2 + 1], x1 = GRID[a % 3], y1 = GRID[(a / 3) | 0], x2 = GRID[b % 3], y2 = GRID[(b / 3) | 0];
      const g = c.createLinearGradient(x1, y1, x2, y2); g.addColorStop(0, B.accents[k2]); g.addColorStop(1, B.accents[k2 + 1]);
      c.strokeStyle = g; c.globalAlpha = B.bar.opacity;
      c.beginPath(); c.moveTo(x1, y1); c.lineTo(x1 + (x2 - x1) * p, y1 + (y2 - y1) * p); c.stroke();
    }
    // fired nodes
    for (let k2 = 0; k2 < 4; k2++) {
      const p = EASE_NODE(clamp01(fired[k2] / B.nodeGrowMs)); if (fired[k2] < 0) continue;
      const i = HOME[k2];
      c.globalAlpha = B.nodeOpacity.resting_max * 0.38 + (OP_FIRED - B.nodeOpacity.resting_max * 0.38) * p;
      c.fillStyle = B.accents[k2]; c.beginPath();
      c.arc(GRID[i % 3], GRID[(i / 3) | 0], B.nodeR.resting + (B.nodeR.fired - B.nodeR.resting) * p, 0, 6.2832); c.fill();
    }
    // letters, named 160 ms after their node arrives
    for (let k2 = 0; k2 < 4; k2++) {
      const a = EASE_IO(clamp01((fired[k2] - B.letterOffsetMs) / 200)); if (a <= 0) continue;
      const L2 = letterPaths[k2], i = HOME[k2];
      c.save(); c.globalAlpha = a; c.fillStyle = B.bg;
      c.translate(GRID[i % 3] + L2.dx, GRID[(i / 3) | 0] + L2.dy); c.scale(L2.sx, L2.sy); c.fill(L2.p); c.restore();
    }
    c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 1;
  }

  function renderCard(ms) {
    const [Wc, Hc] = cardFmt, G = cardLayout(Wc, Hc), c = cctx;
    c.setTransform(1, 0, 0, 1, 0, 0); c.globalAlpha = 1; c.fillStyle = B.bg; c.fillRect(0, 0, Wc, Hc);
    const ext = cardExt, kc = G.R / ext;
    const sweepP = clamp01((ms - CARD.sweep) / CARD.sweepMs), tt = sweepP * TMAX;
    const cond = clamp01((ms - CARD.condense) / CARD.condenseMs);
    compute(tt);
    const view = { s: 1, k: kc, ox: G.cx, oy: G.cy };
    const graphIn = EASE_IO(clamp01((ms - CARD.sweep + 300) / 600));
    if (cond <= 0) {
      paintGraph(c, view, tt, { nodeAlpha: graphIn, linkAlpha: graphIn });
    } else {
      // Condense: each engram travels to its grid dot; links retract with it and fade.
      for (let i = 0; i < S.nVis; i++) {
        const tg = TARGET[i], gx = (G.mx - G.cx + (GRID[tg % 3] - 100) * G.ms) / kc, gy = (G.my - G.cy + (GRID[(tg / 3) | 0] - 100) * G.ms) / kc;
        const p = EASE_NODE(clamp01((cond - HASH[i] * 0.45) / 0.55));
        PX[i] = X[i] + (gx - X[i]) * p; PY[i] = Y[i] + (gy - Y[i]) * p;
        SZ[i] = 1 - 0.7 * p; AL[i] = 1 - p;
      }
      paintGraph(c, view, tt, { PX, PY, sizeF: SZ, alphaF: AL, linkAlpha: Math.max(0, 1 - cond * 1.7), noFire: true, nodeAlpha: 1 - EASE_IO(clamp01((cond - 0.75) / 0.25)) });
    }
    c.setTransform(1, 0, 0, 1, 0, 0);
    // the grid comes to rest as the network arrives, then fires
    const restAlpha = EASE_IO(clamp01((cond - 0.55) / 0.45));
    if (restAlpha > 0) drawMark(c, G, ms - CARD.fire, restAlpha);

    const S0 = G.Smin, fadeOut = 1 - EASE_IO(clamp01((ms - CARD.condense) / 600));
    // opening line and date, during the year
    const introA = EASE_IO(clamp01((ms - CARD.intro) / 600)) * fadeOut;
    const topY = Math.max(S0 * 0.085, G.cy - G.R - S0 * 0.06);
    text(c, $("cIntro").value.toUpperCase(), Wc / 2, topY, "400 " + Math.round(S0 * 0.022) + "px Outfit", B.dim, introA, S0 * 0.0045);
    const botY = Math.min(Hc - S0 * 0.06, G.cy + G.R + S0 * 0.085);
    const dateA = EASE_IO(clamp01((ms - CARD.sweep) / 400)) * fadeOut;
    text(c, fmtDate(tt), Wc / 2, botY - ($("cShowNums").checked ? S0 * 0.038 : 0), "200 " + Math.round(S0 * 0.042) + "px Outfit", B.text, dateA, -S0 * 0.0004);
    if ($("cShowNums").checked)
      text(c, fmt(S.alive) + " memories · " + fmt(S.lVis) + " connections", Wc / 2, botY + S0 * 0.004, "300 " + Math.round(S0 * 0.019) + "px 'JetBrains Mono'", B.mid, dateA);

    // greeting, below the mark with one grid unit of clear space
    // bounding box of the mark ends at the fired node's edge: 160 + 21 in viewBox units
    const markBottom = G.my + (GRID[2] + B.nodeR.fired - 100) * G.ms, clear = 60 * G.ms;
    const hSize = G.hSize;
    let y = markBottom + clear + hSize * 0.85;
    const g1 = EASE_IO(clamp01((ms - CARD.greet) / 450)), g2 = EASE_IO(clamp01((ms - CARD.greet - 150) / 450)), g3 = EASE_IO(clamp01((ms - CARD.greet - 300) / 450));
    text(c, $("cHead").value, Wc / 2, y, "200 " + hSize + "px Outfit", B.text, g1, -hSize * 0.015);
    y += S0 * 0.062;
    text(c, $("cSub").value.toUpperCase(), Wc / 2, y, "400 " + Math.round(S0 * 0.02) + "px Outfit", B.mid, g2, S0 * 0.0042);
    if ($("cShowNums").checked && $("cNums").value) { y += S0 * 0.05; text(c, $("cNums").value, Wc / 2, y, "300 " + Math.round(S0 * 0.022) + "px Outfit", B.dim, g3); }
    if ($("cDomain").checked) text(c, "plur.ai", Wc / 2, Hc - S0 * 0.055, "300 " + Math.round(S0 * 0.021) + "px Outfit", B.dim, g3, S0 * 0.002);
  }

  let cardExt = 1;
  function cardPrepare() {
    cc.width = cardFmt[0]; cc.height = cardFmt[1];
    cardExt = extent() * 1.02; assignTargets(cardExt);
    compute(TMAX); if (!$("cNums").dataset.touched) $("cNums").value = cardNumsDefault();
  }
  function cardStop() { if (cardAnim) cancelAnimationFrame(cardAnim); cardAnim = null; $("cPlay").textContent = "Play preview"; }
  function cardPlay(onDone) {
    cardStop();
    const start = performance.now();
    $("cPlay").textContent = "Stop preview";
    const step = now => {
      cardT = Math.min(CARD.total, now - start);
      renderCard(cardT); $("cardScrub").value = Math.round(1000 * cardT / CARD.total);
      if (cardT < CARD.total) cardAnim = requestAnimationFrame(step); else { cardAnim = null; $("cPlay").textContent = "Play preview"; onDone && onDone(); }
    };
    cardAnim = requestAnimationFrame(step);
  }
  async function openCard() {
    cardOpen = true; setPlaying(false); $("card").classList.add("open");
    $("cardStatus").textContent = "Loading the brand fonts…";
    await Promise.all(["200", "300", "400"].map(w => document.fonts.load(w + " 40px Outfit")).concat(document.fonts.load("300 20px 'JetBrains Mono'")));
    $("cardStatus").textContent = "";
    cardPrepare(); cardT = CARD.end; renderCard(cardT); $("cardScrub").value = Math.round(1000 * cardT / CARD.total);
  }
  function closeCard() { if (cardRec) return; cardStop(); cardOpen = false; $("card").classList.remove("open"); dirty = true; }
  $("openCard").onclick = openCard;
  $("cClose").onclick = closeCard;
  $("cardFormat").onclick = ev => {
    const b = ev.target.closest("button"); if (!b || cardRec) return;
    for (const x of $("cardFormat").children) x.setAttribute("aria-pressed", x === b);
    cardFmt = b.dataset.f.split("x").map(Number); cardPrepare(); renderCard(cardT);
  };
  ["cIntro", "cHead", "cSub", "cNums", "cShowNums", "cDomain"].forEach(id => $(id).addEventListener("input", () => { if (id === "cNums") $("cNums").dataset.touched = "1"; if (!cardAnim) renderCard(cardT); }));
  $("cardScrub").addEventListener("input", ev => { cardStop(); cardT = CARD.total * ev.target.value / 1000; renderCard(cardT); });
  $("cPlay").onclick = () => { if (cardAnim) cardStop(); else cardPlay(); };
  $("cStill").onclick = () => {
    cardStop(); cardT = CARD.end; renderCard(cardT); $("cardScrub").value = Math.round(1000 * cardT / CARD.total);
    cc.toBlob(b => download(b, "plur-new-year-" + (YEAR + 1) + "-" + cardFmt.join("x") + ".png"), "image/png");
    $("cardStatus").textContent = "Still saved (the final frame).";
  };
  $("cExport").onclick = () => {
    if (cardRec) return;
    const rec = recorder(cc, "plur-new-year-" + (YEAR + 1) + "-" + cardFmt.join("x"), ext => { cardRec = null; $("cExport").disabled = false; $("cardStatus").textContent = "Video saved (" + ext.toUpperCase() + ")."; });
    if (!rec) { $("cardStatus").textContent = "This browser cannot record a canvas. Use Chrome or Edge."; return; }
    cardRec = rec; $("cExport").disabled = true;
    $("cardStatus").textContent = "Recording " + Math.round(CARD.total / 1000) + " s in real time. Keep this tab in front.";
    renderCard(0); rec.start(250);
    cardPlay(() => setTimeout(() => rec.stop(), 250));
  };

  // ---- loop ----------------------------------------------------------------
  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    if (!cardOpen) {
      if (playing) { t += dt * speed; dirty = true; if (t >= TMAX) { t = TMAX; setPlaying(false); if (recording) setTimeout(() => recording && recording.stop(), 1500); } }
      if (dirty) {
        draw(); dirty = false;
        if (hubsDirty || Math.abs(t - lastHubT) > 0.5) { hubs(); lastHubT = t; hubsDirty = false; if (selected >= 0) detailDirty = true; }
        if (detailDirty) { detail(); detailDirty = false; }
      }
    }
    requestAnimationFrame(frame);
  }

  $("foot").textContent = fmt(N) + " active engrams" + (DATA.where ? (" from " + DATA.where) : "") + ", " + DATA.today + ". "
    + (DATA.anonymised ? "Anonymised: no statements, ids, scopes or domains are in this file. " : "This file holds memory text: share it only with people who may read your store. ")
    + "An engram's date is its creation date, or the date in its id. "
    + (DATA.recorded ? ("The strengths of " + fmt(DATA.recorded) + " of " + fmt(L) + " associations are as recorded; the rise of the others is interpolated. ")
                     : "The store keeps only each association's latest strength, so its rise to that value is interpolated. ")
    + (DATA.outside ? (fmt(DATA.outside) + " associations lead to engrams that are not shown here.") : "");

  const hp = new URLSearchParams(location.hash.slice(1));
  if (hp.get("date")) { const d = (new Date(hp.get("date") + "T00:00:00Z") - first) / 864e5; if (!isNaN(d)) t = Math.max(0, Math.min(TMAX, d + 0.99)); }
  if (hp.get("accent")) { const a = B.accentNames.indexOf(hp.get("accent")); if (a >= 0) accentIdx = a; }
  $("findWrap").hidden = DATA.anonymised;
  palette();
  for (const x of $("accents").querySelectorAll("button")) x.setAttribute("aria-pressed", +x.dataset.a === accentIdx);
  $("accentName").textContent = B.accentNames[accentIdx];
  document.fonts.ready.then(() => { drawHist(); dirty = true; });
  resize(); fit();
  if (hp.has("play")) { t = 0; setPlaying(true); }
  if (hp.get("card") != null) {  // #card=1080x1350&at=19000 opens the card at a moment (for review)
    const f = hp.get("card"); if (/^\\d+x\\d+$/.test(f)) { cardFmt = f.split("x").map(Number); for (const x of $("cardFormat").children) x.setAttribute("aria-pressed", x.dataset.f === f); }
    openCard().then(() => { if (hp.get("at")) { cardT = +hp.get("at"); renderCard(cardT); $("cardScrub").value = Math.round(1000 * cardT / CARD.total); } });
  }
  requestAnimationFrame(frame);
})();
`
