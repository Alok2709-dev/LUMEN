export const meta = {
  name: 'lumen-v41-themes-icon',
  description: 'Five new LUMEN lyric themes (worktree build -> skeptical design/engineering review -> fix) plus a polish pass on the chosen app icon with an adversarial re-judge',
  phases: [
    { title: 'Build', detail: 'one builder per lyric theme, isolated git worktree' },
    { title: 'Review', detail: 'skeptical design + engineering critic runs the theme lab' },
    { title: 'Fix', detail: 'apply confirmed findings, commit' },
    { title: 'Icon', detail: 'polish Sound Sun per judge notes, re-judge, second pass if needed' },
  ],
}

const SCRATCH = '/tmp/claude-0/-home-user/096ea4c9-5708-5131-b786-8fcd3caab52f/scratchpad'
const LAB = `${SCRATCH}/themes-int/harness`
const BASE = '0b5c781'

const COMMON = `Project: LUMEN by Alok Shukla, an Electron 39 desktop music companion (Windows + macOS) that shows big animated synced lyrics for the song playing in Spotify / Apple Music / any media app, with glowing edge lighting, four window modes (desktop = dark glass app window; everywhere = full-screen TRANSPARENT overlay over the user's other apps; ambient-lock = black full-screen screensaver; pill = Dynamic Pill mini player) and four built-in lyric styles (Instagram Reel 3D, Cinematic Smooth, Minimalist Gold, Constellation = luminous serif type over a starfield whose stars wire themselves to the sung word with lines).
You are adding ONE new lyric theme for LUMEN 4.1. The user asked (in Hinglish) for more lyric themes that look "pyara pyara" (lovely, adorable, beautiful), like Constellation but not the same. Make it genuinely beautiful, calm and premium, never cheesy or noisy, and clearly different from Constellation and from the other new themes (Sakura Bloom, Aurora Veil, Firefly Meadow, Bubble Pop, Rainy Window).

You work in your own git worktree (your current directory; check with \`git rev-parse --show-toplevel\` and \`git log --oneline -3\`). It is a checkout of branch claude/lumen-v4.1-themes at commit ${BASE}. NEVER edit /home/user/lumen (the lead works there). Never push.

THE THEME CONTRACT (read src/lyric-themes.js fully first; it documents everything):
- Create src/themes/<id>.js: a plain browser IIFE with "use strict" that calls window.LumenLyricThemes.register({ id, name, tagline, wordClass, anchors, createScene(env) }). Header comment in the style of src/constellation.js ("LUMEN 4.1 — <Name> Lyrics Theme", "LUMEN by Alok Shukla", what it draws, its performance contract). No modules, no bundler, no npm dependencies.
- Create src/themes/<id>.css: EVERY selector scoped to .cinematic-lyrics-engine.style-<id> (lyric typography), body[data-lyric-theme="<id>"] (anything outside the lyrics engine, only while your scene runs), or .style-choice-btn .style-preview.preview-<id> (the picker card's preview strip). Nothing may leak into other styles or the rest of the UI.
- Wire it into src/index.html with exactly two lines: <link rel="stylesheet" href="themes/<id>.css"> directly after the line <link rel="stylesheet" href="pill.css">, and <script src="themes/<id>.js"></script> directly after the line <!-- LUMEN 4.1 lyric themes: one script + one stylesheet each (themes register themselves) -->. main.js already accepts your id (LYRIC_STYLES); do not edit main.js, renderer.js, lyric-themes.js or style.css (if you believe the host needs a change, explain it in your result instead).
- Words of the current line are <span class="lw <wordClass>" style="--i:N">; .lw.active = sung so far (i <= sung word), .lw.current = the word being sung now; #lyricCurrent gets .line-enter restarted on every new line (entrance animation hook). #lyricPrev / #lyricNext (.lyric-line.lyric-prev / .lyric-next) are plain text lines you may restyle; they are clickable for tap-to-seek (body.lyrics-seekable .lyric-line.seekable with a ::before highlight): keep them clickable and keep the hover affordance visible. Base styles live in src/style.css (search for .cinematic-lyrics-engine, .lyric-prev, .style-constellation, prefers-reduced-motion) — study how Constellation does its typography (.style-constellation rules) and its scene (src/constellation.js) and match that level of craft.
- Scene: env = { canvas, ctx, width, height, dpr, reducedMotion, mode }; ctx is pre-scaled by dpr, draw in CSS px, ALWAYS clear to transparent each frame (Everywhere mode is see-through). width/height can be 0 at createScene(): build size-dependent state in resize(env). frame(dtMs, audio {bass, mid, treble, beat in 0..1}, playing) runs at the display's native rate (60..240 Hz): every motion must be scaled by dt. setColors(primaryHex, secondaryHex) follows the user's colors and Chameleon (album-art colors), so blend your signature palette with them and re-tint when they change (rebuild sprites only when colors really change). setQuality("high" | "battery"): battery = about half the cost. setMode(mode): in "everywhere" the scene floats over the user's apps, so keep it lighter (fewer elements, lower alpha, leave the area behind the lyrics calmer) and the lyrics must stay readable over any wallpaper/app; "ambient-lock" is pure black full screen, the place to be most magical. setAnchors([{x,y,w,h,strength}]) gives the sung word's box (and the two before it, weaker) about 4 times a second when anchors:true: ease toward it, never snap. onLine({text,index,wordCount}) / onWord(i): hooks for small, tasteful moments. playing=false: calm down. env.reducedMotion: a near-static, gentle composition (slow fades only, no drifting particles); CSS must also honour @media (prefers-reduced-motion: reduce).
- Performance contract (LUMEN's 120 FPS engine): no shadowBlur and no ctx.filter in frame(); pre-render glows/shapes to offscreen canvases (sprites) and drawImage them; "lighter" compositing for light; no per-frame allocations in the hot path (preallocate particle arrays / typed arrays; no closures, arrays or objects created per frame); particle counts scale with canvas area and quality, with hard caps; target: average scene frame cost below 1 ms at 1920x1080 on "high" (the lab fails above 2 ms average or 4 ms p95), and about half on "battery". CSS: animate transform and opacity; avoid animating filter/text-shadow/background-position on many elements every frame; static text-shadows per state are fine.
- Typography: you may @import ONE Google Font family at the very top of your CSS (https://fonts.googleapis.com/css2?family=...&display=swap; the app's CSP allows fonts.googleapis.com and fonts.gstatic.com) or use the fonts the app already loads (DM Sans, Manrope, Syne, Playfair Display italic, Cormorant Garamond). Always end the font stack with system fallbacks and a generic family: users may be offline, and Hindi (Devanagari) lyrics are common for LUMEN's users, so the stack must fall back to a system Devanagari font (prefer a family that supports Devanagari if it fits the mood). Size the current line from var(--lyric-size) like the other styles; long lines must wrap nicely (test them); one-word lines must look intentional.
- Picker preview: .style-choice-btn .style-preview.preview-<id> is a 38 px tall strip at the top of your style card in Settings > Lyrics: give it a tiny CSS-only scene (gradient + one or two pseudo-elements, gentle animation, static under reduced motion) that makes people want to click it.
- Readability and accessibility: the current line must have strong contrast in all three modes (dark glass desktop, black ambient, and over a bright busy desktop in Everywhere); never put moving particles in front of the text in a way that hurts reading (the scene canvas is behind the lyrics in z-order).

TOOLS (Electron cannot run here; Playwright + Chromium are preinstalled: require("playwright") works; do not install anything). The lab loads the REAL src/index.html with a mocked preload bridge and main.js's real settings validator:
- Theme lab: \`node ${LAB}/theme-lab.js <your worktree> <id> <outDir> [--real-fonts]\` renders your theme in desktop (1x and 2x), with a Hindi line, a very long line, a one-word line, a blue/violet palette, ambient-lock, Everywhere over a bright busy fake desktop, reduced motion, and the Dynamic Pill (scene must be off); it measures scene frame cost on high and battery at 1920x1080 and JS heap growth (compare with the app baseline it prints), takes a crop of your picker card, and writes PNGs + summary.json to outDir. Use --real-fonts to load Google Fonts (the network to fonts.googleapis.com works). LOOK AT EVERY SCREENSHOT (Read the PNG files) and iterate on the visuals until they are genuinely lovely; numbers alone are not enough. You can also write your own Playwright scripts (copy ${LAB}/lab-common.js) for close-ups or animation frame sequences.
- Host integration checks: \`node ${LAB}/theme-int.js <your worktree> <outDir>\` (25 checks; uses a probe theme registered as "sakura", so run it on a copy of your worktree without your theme if your id is sakura, or just confirm the other checks).
- Full app e2e (120 checks): \`node ${LAB}/run.js <your worktree> <outDir>\` must still pass.
Put all your own scripts and screenshots under your scratch folder SCRATCH_DIR (create it); never inside the repo.
When done: node --check your JS, run the lab (all checks passing), theme-int and the e2e suite, then COMMIT in the worktree (git add src/themes src/index.html && git commit -m "<message>"), message ending with the two lines:
Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_018RScpwBfnJ1ygzy7EaEFCA
Do not put any AI model name in code or commit messages. Keep "LUMEN by Alok Shukla" branding in the header comment.`

const THEMES = [
  {
    id: 'sakura', name: 'Sakura Bloom',
    brief: `Spring night under cherry trees. Scene: sakura petals (proper five-petal-blossom petals: a single notched petal shape, pre-rendered as sprites in 3-4 tints from pale white-pink to a pink blended with the user's primary color) drift diagonally on a soft breeze and tumble in 3D (fake the flip with a per-petal phase that squashes one axis and rotates), in 2-3 depth layers (near petals larger, slightly softer and faster, far ones tiny and dim). Bass swells the breeze into a gentle gust. A new line sends a light flurry from the top; the sung word occasionally releases 1-3 petals from its position (anchors) that float away. A few petals may come to rest along the bottom edge and fade. Optional: a very faint branch silhouette with blossoms in a top corner (pre-rendered once per resize; omit in Everywhere). Typography: graceful and soft (e.g. an elegant serif or a soft rounded font), the sung word "blooms" (gentle scale-up with a blush-pink glow), sung words warm white-pink, unsung words a muted lilac; line entrance like petals settling. Signature palette: blush #ffc4d6, petal white, plum night.`,
  },
  {
    id: 'aurora', name: 'Aurora Veil',
    brief: `Arctic night sky with the northern lights. Scene: 3-4 aurora curtains: each a ribbon along a slowly undulating curve made of many thin vertical light strips (one pre-rendered vertical gradient sprite, drawn stretched per strip with varying height and alpha, "lighter" compositing), folding and rippling slowly; colors flow between a signature teal/green and the user's primary/secondary; treble adds a fine shimmer travelling along the ribbons; bass makes them breathe brighter. A faint dusting of stars and, in desktop and ambient-lock only, a dark distant mountain ridge or horizon glow at the bottom (pre-rendered per resize). Light, airy, slow; never busy. Typography: airy, wide-tracked, light-weight sans; the sung word catches a flowing colour sheen (static gradient text plus a transform-animated highlight, not background-position on every word), words rise softly like breath on cold air. Signature palette: aurora green #7cf5c4, teal #35d0ba, violet #9b7bff.`,
  },
  {
    id: 'fireflies', name: 'Firefly Meadow',
    brief: `A warm summer night in a meadow. Scene: 40-90 fireflies (warm yellow-green glow sprites tinted toward the user's primary) wander organically (smooth noise steering, no straight lines, no connecting lines: this must not resemble Constellation), each blinking on its own slow rhythm (fade in, hold, fade out, rest), with depth (far ones small and dim, a few near ones large and soft). When a word is sung, a few fireflies drift toward it (anchors) and hover or circle it lazily, then wander off; a strong beat triggers a soft synchronized blink wave spreading outward from the lyrics. At the bottom, silhouetted grass blades and a few flower heads sway gently (pre-render 2-3 layers per resize and sway them cheaply; omit or reduce in Everywhere). Cozy, warm, magical. Typography: warm storybook feel (e.g. a soft italic serif), sung words glow like lantern light (warm halo), unsung words dim warm grey, the sung word gets a slightly brighter glow and lift. Signature palette: firefly #e8ff8a, lantern amber #ffc46b, night-meadow deep green-blue.`,
  },
  {
    id: 'bubbles', name: 'Bubble Pop',
    brief: `Kawaii pastel dreamland, the "cutest" theme. Scene: translucent soap bubbles (pre-rendered sprites: thin iridescent rim shifting through pastel hues, a bright highlight spot, an almost clear centre) rise slowly with a wobble (horizontal sway and slight breathing), in several sizes and depths. When the sung word changes, a bubble near the word (anchors) pops: a quick thin ring that expands and fades plus 6-8 tiny sparkle droplets (preallocated pool). Bass makes bubbles jiggle; a soft pastel bloom glows behind the lyrics in desktop and ambient-lock (none in Everywhere). Typography: a rounded, friendly font; the current line pops in with a playful jelly bounce staggered per word (--i), the sung word in a pastel gradient (pink -> lilac -> mint, nudged toward the user's colors), sung words soft white with a pastel shadow, unsung words lavender grey. Must stay readable and not childish-cheap: think premium kawaii. Signature palette: bubblegum #ffb3d9, lilac #c7b3ff, mint #a8f0dc, sky #9fd8ff.`,
  },
  {
    id: 'rain', name: 'Rainy Window',
    brief: `Lo-fi cozy: a night city seen through a rain-covered window. Scene: a few large soft bokeh city lights in the background (pre-rendered blurred discs in warm and cool tints from the user's colors, slowly breathing; bass makes them pulse softly); raindrops on the glass: many small static droplets (tiny lens highlights) plus drops that slide down in short bursts leaving thin fading trails, occasionally merging; faint diagonal rain streaks far behind. On a strong beat, with a long cooldown (8+ s), a very subtle distant lightning brightening (never in reduced motion or Everywhere). In Everywhere mode: only a light sprinkle of droplets, no bokeh wall. Typography: lyrics look written on a fogged window: soft white handwriting-like text (consider "Kalam", which also supports Devanagari, or another handwriting font with good fallbacks) with a misty glow; the sung word is "wiped clear" (crisp and bright), sung words stay clear and slowly fog back a little, unsung words are foggy and soft. Readability first. Signature palette: neon-sign warm #ffb36b, rain blue #7fb4ff, mist white.`,
  },
]

const BUILD_SCHEMA = {
  type: 'object',
  properties: {
    worktree: { type: 'string' }, branch: { type: 'string' }, commit: { type: 'string' },
    summary: { type: 'string' }, lab: { type: 'string', description: 'lab results incl. perf numbers' },
    tests: { type: 'string' }, host_requests: { type: 'string' }, untested: { type: 'string' },
  },
  required: ['worktree', 'branch', 'commit', 'summary', 'lab', 'tests', 'host_requests', 'untested'],
}
const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    beauty_score: { type: 'number', description: '1-10, honest' },
    distinct_from_constellation: { type: 'boolean' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
          kind: { type: 'string', enum: ['bug', 'performance', 'readability', 'design', 'scoping', 'accessibility'] },
          file: { type: 'string' }, title: { type: 'string' }, evidence: { type: 'string' }, fix: { type: 'string' },
        },
        required: ['id', 'severity', 'kind', 'file', 'title', 'evidence', 'fix'],
      },
    },
    clean_areas: { type: 'string' },
  },
  required: ['beauty_score', 'distinct_from_constellation', 'findings', 'clean_areas'],
}
const FIX_SCHEMA = {
  type: 'object',
  properties: {
    commit: { type: 'string' }, fixed: { type: 'array', items: { type: 'string' } },
    not_fixed: { type: 'array', items: { type: 'string' } }, lab: { type: 'string' }, tests: { type: 'string' },
  },
  required: ['commit', 'fixed', 'not_fixed', 'lab', 'tests'],
}

const themeFlow = () => pipeline(
  THEMES,
  (t) => agent(
    COMMON.replace('SCRATCH_DIR', `${SCRATCH}/v41-theme-${t.id}`) +
      `\n\nYOUR THEME: id "${t.id}", name "${t.name}", wordClass "${t.id}-word", anchors true.\nDesign brief:\n${t.brief}\nWrite a one-sentence tagline for the picker card (max ~110 characters).\n\nReturn worktree (absolute path), branch, commit (full SHA), a summary of the design, the lab results (all checks, perf avg/p95 on high and battery, heap growth vs baseline), the other tests you ran, any host changes you would want (or "none"), and what could not be verified here.`,
    { label: `build:${t.id}`, phase: 'Build', isolation: 'worktree', schema: BUILD_SCHEMA }
  ),
  (b, t) => agent(
    `You are an independent, demanding reviewer: half art director, half performance engineer. A builder made the LUMEN 4.1 lyric theme "${t.name}" (id ${t.id}) in the git worktree ${b.worktree} (commit ${b.commit}). Do NOT edit anything in that worktree or in /home/user/lumen. Work only in your own scratch folder ${SCRATCH}/v41-theme-review-${t.id}/ (create it).\n\nContext and the full contract the builder had to follow:\n${COMMON.replace('SCRATCH_DIR', `${SCRATCH}/v41-theme-review-${t.id}`)}\n\nThe design brief was:\n${t.brief}\n\nBuilder's summary: ${b.summary}\nBuilder's lab results: ${b.lab}\n\nSee the change with \`git -C ${b.worktree} diff ${BASE} ${b.commit}\`. Run the theme lab yourself (node ${LAB}/theme-lab.js ${b.worktree} ${t.id} <your out dir> --real-fonts) and LOOK at every screenshot; also capture a short frame sequence (e.g. 6 screenshots 250 ms apart) to judge the motion. Judge honestly: is it genuinely lovely ("pyara"), calm and premium, and clearly different from Constellation? Is the current line readable in desktop, ambient-lock AND over the bright busy desktop in Everywhere? Does the Hindi line render well? Long lines and one-word lines? The blue/violet palette (does it follow the user's colors)? The picker card? Then the engineering: perf numbers (avg/p95 on high and battery; heap growth vs the printed app baseline), per-frame allocations in frame() (read the code), shadowBlur/filter use, dt scaling, resize handling (width 0 at start, DPR 2), reduced motion (CSS and scene), setColors rebuild cost, Everywhere lightness, CSS scoping leaks (every selector must be scoped; check that the other styles look exactly the same as before: e.g. compare screenshots of Constellation and Reel 3D in ${BASE} vs ${b.commit} using the e2e harness at ${LAB}/run.js which writes PNGs), index.html wiring exactly as specified, no edits outside src/themes and the two index.html lines, timers/listeners that leak, and that the full e2e suite (node ${LAB}/run.js ${b.worktree} <out>) still passes 120/120.\nReport only REAL problems with evidence (a screenshot you looked at and what is wrong in it, measured numbers, or quoted code with precise reasoning), each with a concrete fix. Design findings are welcome when specific and actionable ("the sung word's pink glow is too weak on the Everywhere screenshot: contrast ~2:1 against the white document; add a dark 0 2px 12px shadow under the glow"). Give an honest beauty score 1-10 and say whether it is distinct from Constellation. List what you checked and found clean.`,
    { label: `review:${t.id}`, phase: 'Review', schema: REVIEW_SCHEMA }
  ).then((r) => ({ build: b, review: r })),
  (br, t) => {
    const findings = (br.review && br.review.findings) || []
    const needsFix = findings.length > 0 || (br.review && br.review.beauty_score < 8)
    if (!needsFix) return { id: t.id, build: br.build, review: br.review, fix: null }
    return agent(
      COMMON.replace('SCRATCH_DIR', `${SCRATCH}/v41-theme-fix-${t.id}`).replace(
        `You work in your own git worktree (your current directory; check with \`git rev-parse --show-toplevel\` and \`git log --oneline -3\`). It is a checkout of branch claude/lumen-v4.1-themes at commit ${BASE}.`,
        `You work in the git worktree ${br.build.worktree} (cd into it first; it already contains the builder's commit ${br.build.commit} of this theme).`
      ) +
        `\n\nYOUR THEME: id "${t.id}", name "${t.name}". Design brief:\n${t.brief}\n\nAn independent reviewer gave it a beauty score of ${br.review.beauty_score}/10 (distinct from Constellation: ${br.review.distinct_from_constellation}) and reported:\n${JSON.stringify(findings, null, 1)}\n\nFor each finding: reproduce or confirm it first (run the lab, look at the screenshots); if it is real, fix it with the best change (design findings: make it more beautiful, not just different); if it is not real, explain why and leave it. Aim to raise the beauty to at least 8/10 while keeping every performance and scoping rule. Then re-run the lab (look at the screenshots again), theme-int and the full e2e suite, and commit in ${br.build.worktree}. Return the new commit SHA, ids fixed, ids not fixed with reasons, the lab results and test results.`,
      { label: `fix:${t.id}`, phase: 'Fix', schema: FIX_SCHEMA }
    ).then((f) => ({ id: t.id, build: br.build, review: br.review, fix: f }))
  }
)

const ICON_SCHEMA = {
  type: 'object',
  properties: {
    folder: { type: 'string' }, changes: { type: 'string' }, preview: { type: 'string' }, weakest_size: { type: 'string' },
  },
  required: ['folder', 'changes', 'preview', 'weakest_size'],
}
const ICON_VERDICT = {
  type: 'object',
  properties: {
    ship: { type: 'boolean' }, score: { type: 'number' }, better_than_original: { type: 'boolean' },
    must_fix: { type: 'array', items: { type: 'string' } }, notes: { type: 'string' },
  },
  required: ['ship', 'score', 'better_than_original', 'must_fix', 'notes'],
}
const ICON_BRIEF = `LUMEN (by Alok Shukla) is an Electron desktop synced-lyrics music companion: warm amber light in the dark, cosmic, calm, premium. The user is changing the app icon for LUMEN 4.1 and the chosen direction is "Sound Sun" in ${SCRATCH}/icons/soundsun/ (read its gen.js, render.js and the SVGs; preview.png shows it): a warm amber half-sun rising over a glowing horizon on a deep violet-black tile; below the horizon the sun's reflection is drawn as a five-bar audio waveform; small sizes (icon-small.svg) use 3 bars; tray-template.svg is the macOS menu-bar template glyph (black on transparent, 36x36 grid, shown at 18 pt); tray-win.svg is the Windows tray icon (32x32 grid).
Files LUMEN ships from it (pack.js at ${SCRATCH}/icon-pack/pack.js renders them; read it): icon-mac.svg (1024 canvas, macOS Big Sur tile: 824 px squircle at 100,100 with continuous corners and a soft shadow), icon-win.svg (full-bleed-ish Windows art, 256 and below), icon-small.svg (16-32 px slots in .ico and .icns), tray-template.svg, tray-win.svg.`

const iconFlow = async () => {
  const polishPrompt = (round, prev, verdict) => `${ICON_BRIEF}

A judge panel ranked Sound Sun first but asked for these fixes:
1. Upgrade the full-size art from flat shapes to lit material: make the bars an actual reflection of the sun (same hue ramp as the disc, fading in brightness and opacity downward into the dark water, with the horizon glow bleeding into their tops and a slight horizontal shimmer), so they read as "sun on water that is also a waveform", not an equaliser glued under a sunset. Keep it calm and premium.
2. Redraw the 18 pt template (tray-template.svg) so it does not read as a lamp or a jellyfish (e.g. join the bars to the horizon as one reflection shape, or another clean idea); pixel-snap it on the 36 grid; more solid than antialiased pixels at 1x; reads at a glance in light and dark menu bars.
3. All small renders (icon-small.svg) are full-bleed with 0 px margin: give the macOS 16/32 slots a ~1 px Big Sur-style inset (you may add a separate icon-small-mac.svg if the Windows small icon should stay full-bleed; say so).
4. The near-black tile disappears in a dark Dock and on a dark Windows taskbar: give the tile edge a subtle lit rim / edge highlight (e.g. a faint warm top-edge light and a hairline inner border) without looking cheap.
${round > 1 ? `\nThis is polish round ${round}. The previous round is in ${prev.folder} (${prev.changes}). An adversarial judge did NOT approve it yet (score ${verdict.score}/10) and requires:\n- ${verdict.must_fix.join('\n- ')}\nJudge notes: ${verdict.notes}\nStart from the previous round's files.` : ''}
Work ONLY in a new folder ${SCRATCH}/icons/soundsun-r${round}/ (copy what you need; never edit the original folders, never touch /home/user/lumen). Keep the same five SVG file names (plus icon-small-mac.svg if you add one) and keep a generator script (gen.js) so the art is reproducible. Render PNGs at every real size with Playwright (require("playwright"); chromium.launch() needs no options): mac 1024/256/128/64/32/16, win 256/48/32/24/16 (from icon-small where pack.js would), tray template 18 and 36 on light (#ececec) and dark (#2a2826) menu-bar strips (invert for dark the way macOS does), tray-win 16/32 on light and dark taskbar strips, and the mac 128 icon in a light and a dark Dock strip next to two generic icons for scale. Compose a single preview.png contact sheet (compare: original Sound Sun vs your version side by side at the same sizes) and LOOK at it and at the enlarged small sizes (Read the PNGs). Iterate until it is clearly better than the original at every size. Return the folder, what you changed, the preview path and the weakest size now.`

  const judgePrompt = (cand) => `${ICON_BRIEF}

You are an adversarial icon judge. A designer produced a polished version in ${cand.folder} (changes: ${cand.changes}; preview: ${cand.preview}). Do NOT edit their files; work in ${SCRATCH}/icons/judge-final/ (create it). Render and compare the ORIGINAL (${SCRATCH}/icons/soundsun) and the NEW version yourself at every real size: mac 1024/128/64/32/16 in light and dark Docks and Finder-like lists, Windows taskbar 24/32/48 on light and dark, the 18 pt menu-bar template (count solid vs antialiased pixels at 1x; check that it does not read as a lamp, jellyfish or anything awkward), and tray-win 16. Also run ${SCRATCH}/icon-pack/pack.js <newFolder> <a temp repo dir you create> to be sure every file builds (it needs icon-mac.svg, icon-win.svg, icon-small.svg, tray-template.svg, tray-win.svg; it writes build/ and src/assets/ under the temp dir). Look at everything enlarged with nearest-neighbour scaling. Decide: is the new version clearly better than the original and ready to ship as LUMEN's app icon (premium, calm, warm, reads at every size)? ship=true only if you would put it on the Dock of a paying user today. If not, list precise must_fix items.`

  let prev = null
  let verdict = null
  const rounds = []
  for (let round = 1; round <= 2; round++) {
    const cand = await agent(polishPrompt(round, prev, verdict), { label: `icon:polish-r${round}`, phase: 'Icon', schema: ICON_SCHEMA })
    if (!cand) break
    verdict = await agent(judgePrompt(cand), { label: `icon:judge-r${round}`, phase: 'Icon', schema: ICON_VERDICT })
    rounds.push({ round, cand, verdict })
    prev = cand
    if (!verdict || verdict.ship) break
  }
  return rounds
}

const [themes, icon] = await parallel([themeFlow, iconFlow])
return { themes, icon }
