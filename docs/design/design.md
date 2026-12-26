# DESIGN.md — "SOFT PRECISION" UNIVERSAL DESIGN LANGUAGE
### v3.0 · Deep-spec edition · Extracted from 7 reference plates (5 product dashboards + elevation study + micro-detail composite) · Project-agnostic · Next.js-first
> Lives at repo root or `docs/DESIGN.md`. Governs portrayal only — never features, never data. Notation used throughout: `Pad t/b` = vertical padding; `R{n}` = border-radius px; `e-{x}` = elevation token §3.7; `hair` = `rgba(16,24,40,.07)`; `hairS` = `rgba(16,24,40,.12)`; sizes as `font/weight`; colors as token names defined §3.

---

## §0 · MANDATORY PROTOCOL — PROJECT READING BEFORE PIXEL WORK

**0.1 Existing-project audit (blocking).** Before ANY edit, produce a written audit (comment block or `docs/audit.md`): (1) stack: framework+version, CSS system (Tailwind config / CSS vars / styled), icon lib, chart lib, state libs; (2) token inventory: list existing color/radius/shadow/font tokens and map each to §3 equivalents — reuse local names, never create parallel tokens; (3) route inventory: every page → purpose → live components → catalog IDs (§5); (4) data truth table: every displayed number → source (backend field / computed / hardcoded) — hardcoded values must be wired or tagged `sample` (mono 10.5 ink-4 suffix); (5) defect log per component using §11.2 taxonomy. Only then begin restyle-in-place: same components, same routes, same features; new geometry/tone/type/motion/hierarchy.
**0.2 Greenfield rule.** Scaffold §4 shell + §3 tokens first; build ONLY from §5 catalog using project data; reference content (wallets, tickers, revenue heroes) is forbidden — borrow anatomy, never subject matter.
**0.3 Invariants (build-breaking if violated).** No feature deletion for layout convenience · no ghost/empty placeholder shapes in settled UI · no metric without derivation or `sample` tag · no wrapped string in chrome at ≥1280 · no icon outside a centering tile · no hairline on canvas tone · no >2 clay cards or >4 chart hues per viewport · no body-level scroll · no ad-hoc hex/radius/shadow in components (lint-enforced).
**0.4 Execution order.** tokens → shell/scroll → chrome → card anatomy → components → charts → motion → responsive → a11y/QA; one commit + screenshot diff per stage.

---

## §1 · REFERENCE FORENSICS — EXHAUSTIVE PLATE ANATOMIES

### P1 · ACRU / finex — flat view (fused-sidebar soft-UI; the in-product benchmark)
**Frame:** canvas `#D9D9D7`; slab R24 bg `#F6F6F4` e-slab; inset ~40px; interior tone steps: slab `#F6F6F4` → cards `#FFFFFF` → insets `#F4F4F1`/tiles `#ECECEA`.
**Sidebar 248px fused (bg = slab, zero border):** wordmark "ACRÙ" 18/800 ink, diacritic as identity mark, pad 24/16; nav rows h44 px12 R12 gap4: icon 20 stroke1.75 ink-2 + label 14/500 ink-2; hover bg `rgba(255,255,255,.6)`; **active = white pill R12 + e-pill + 3px ink bar inset left edge of pill (h16 R-full) + ink 14/600 + ink icon**; group gaps 24; tree: parent "Transactions" + chevron 14 ink-4 rotates 90 open; children indent 24 behind 1px hair vertical connector with 12px stubs per child; child count = **black circle 20, white 11/600 numeral**; divider hair 16-inset 24 margin; bottom stack: "Upgrade to Pro!" card white R16 hair pad16: 32 black circle lightning white + close circle 24 top-right + title 16/700 + body 13 ink-3 + **black pill h40 R-full w-full "Upgrade now" 13/600 white**; "Collapse sidebar" row 40: « 16 + 13/500 ink-2.
**Top bar h72 fused no border:** search pill h48 R12 white e-card w360 px16: icon 16 ink-4 + placeholder 14 ink-4; right gap8: square-btn 40 R12 white hair bell / gear glyph 18 ink-2; profile chip h48 R12 white hair px8: avatar 40 R-full + col(name 14/600 ink, email 12 ink-3) + none-chevron (static); "Add widget" pill h40 R12 white hair px14: icon 16 + 13/600 ink.
**Hero chart card R20 e-card pad24:** head: "$12,450" 40/700 tabular ink + "Balance overview" 13 ink-3 below; right: select-pill "7d" h32 R10 + **icon-toggle pair 36 R10** (bar active: white+hair+e-pill glyph ink; line inactive: transparent glyph ink-4) + legend 8px squares (yellow `#E8E337`, green `#8DC63F`, orange `#F5A054`) + 13 ink-2 labels; plot h260: y ticks 12 ink-4 mono-ish right-align + hair gridlines; **stacked slot bars w56 R10**: idle days solid `#ECECEA`; active Wed = yellow cap R-top10 + **green mid with 45° hatch 4px** + orange base R-bot10, 2px inter-segment gaps; **tooltip white R12 e-float pad12**: date 12 ink-4 header, rows gap6: 6px dot + 13 ink-2 label + 13/600 ink value right tabular; x labels 13 ink-3 gap-aligned.
**Sliced stat column (same card, right 240px, border-l hair, pl24, divide-y hair):** ×3 slices pad16/14: label 13 ink-3 → value 26/700 tabular ink → trend 12: glyph↗ ok-ink or ↘ warn-ink + " from last month" ink-4.
**My card cluster card R20 pad24:** head title 16/600 + sub 13 ink-3 + "+ Add card" pill h32 R10 white hair; **debit card R16 h180 bg green `#8CC63F` wave-pattern 6% white**: "Debit card" 11 white/80 TL, VISA 16/800 white TR, chip 28×22 R6 gold gradient, number mono 14 white/90, name+expiry 12 white/80; **peek card behind: offset x+24 rotate 0 bg `#EDEDEB` R16 same h, z−1**; quick actions row gap12: 5×(56 R14 white hair grid-center glyph 20 ink-2) + label 12 ink-3 below OUTSIDE; "Quick payment" 13/600 + kebab 32; avatar tiles 6×48 R12 photo + name 12 ink-2 below.
**Spending limit card R20 pad24:** head title + pencil circle 32; sub 13 ink-3; **bar h10 R-full track `#ECECEA` fill green hatch 45°** w86%; ends: "$8,600" 13/600 ink left / "$10,000" 13 ink-4 right.
**Tips card R20 pad24:** title 16/600; body 13 ink-2 2 lines; "Read more ›" 13/600 ink + chevron; right graphic: pixel-step triangle 5-col squares 16 R4 green/peach ramp.
**Cost analysis card R20 pad24:** head title + select-pill "January"; value 28/700; **segmented ratio bar h24: 7 chunks R6 gap4 ramp orange→yellow→green** widths ∝ shares; legend rows gap10: 10px square dot + 14 ink-2 + right 13/600 ink %.
**Financial health card R20 pad24:** head title + select-pill "30d"; value 28/700 + trend 12 ok; **half-donut Ø160: 5 segments 24 thick gap4 R-cap: 3 filled green ramp (`#B5D564→#7CB342`), 2 `#ECECEA`; center "75%" 28/700 + "Of monthly income saved" 12 ink-3**; footnote 12 ink-4 2 lines.
**Goal tracker card R20 pad24:** head title + "+ Add goals" pill; group label 12 ink-4 "This year"; rows gap14: tile 40 R10 illustration photo + label 14/600 + right "$7,000 / $10,000" (14/700 ink + 13 ink-4) + **bar h8 R-full fill green hatch** + "Left to save 4 months" 12 ink-4; long-term rows fill orange hatch.
**Transaction history card R20 pad24:** head title + select-pill "7d"; header row 12 ink-4 "⇅ Name | Amount"; rows h56 divide-y hair: logo tile 40 R12 (brand bg or photo) + name 14/600 + date 12 ink-4; right: amount 14/700 tabular (ok-ink "+", ink "−", warn-ink "Declined") + status 12 ink-4 ("Completed"/"Declined").

### P2 · ACRU tilted stack — elevation & materiality study
Proves: resting card = e-card; lifted/hover/drag = e-float; slab = e-slab; menus/tooltips/drawers = e-float; shadows ambient downward (blur ≈ 2–3× distance, y-spread negative), never hard/double/ring; cards opaque (translucency ONLY header blur 85%+8px); depth via shadow+overlap, never border thickening; radius constant while floating (16–20); stacked marketing view = demo frame only (§4.1).

### P3 · "Welcome Back, Alice" — claymorphism + condensed display + black clay
**Frame:** canvas `#ECECEC` + faint vertical seams; slab R28 bg `#F4F4F2`; **cards borderless clay `#F8F8F6` R24 shadow `0 24px 48px -24px rgba(0,0,0,.10)` + inset top highlight**; gap 20–24.
**Top bar h80:** logo 48 black circle white monogram; **center segmented nav: active black pill h44 R-full white 14/600 px24 e-pill; inactive white pill h44 hair+e-card 14/500 ink-2**; right: circle-btn 44 white e-card bell/? glyph 18; avatar 40 + col(name 15/600, role 12 ink-4).
**Display:** condensed grotesque (Archivo/Oswald class) uppercase: page title 44/800 −0.01em; hero numerals condensed 48–88; UI face neutral grotesque 13–15.
**Header row:** title left; right two white pills h44 R-full e-card: icon 18 + 14/600.
**Sales card clay pad28:** head: title 18/600 ink-2 + right select-pill "Week" h40 R-full white hair + square-btn 40 R12 sliders; value "$ 256,342" condensed 48; **slot-bar chart h220: slots w64 full-h R14 `#EDEDEB`; bars bottom-anchored w52 R12 orange `#FF5A1F`; "+36%" 12/600 ink in slot head above bar**; x labels in light pills h24 R-full 12 ink-3.
**Source card clay pad28:** head title + Week pill + square-btn; "Net Profit" 13 ink-4 + "$ 84,300" condensed 32; rows gap14: ⓘ16 ink-4 + label 13 ink-3 → **pill-bar pair h28 R-full gap6: yellow `#F2C94C` w60% + green `#6FCF97` w25%; purple `#9B51E0` w45% + orange w20%**; footnote 13 ink-4 2 lines.
**Metrics card clay pad28:** head title + Week + square; **tabs: black circle 20 count white 11 + label 14/600; active 2px ink underline spanning half; hair under both**; inner white cards R16 pad16 gap12: (a) avatar pair 28 −6 overlap + square-btn 28 R8 hair icon; "$24.6" condensed 32 + label 13 ink-3 right-wrap; (b) "Gross Revenue" 13 ink-3 + circle-icon 24 hair; "$248,900" 22/700; row "Goal … 150 days left" 12 ink-4; **progress h10 R-full: green fill on BLACK track**; below **black clay cards R20 pad16 gap12**: (i) tile 32 R10 `#262624` bell white + circle 32 white "+" ink; "Today" 15/600 white; "7 Notifications" 12 `#8A8A86`; **date chips 32 R10 `#262624` white 12 gap6, active = white chip ink text**; caption BELOW card outside 13 ink-4 "Reminders"; (ii) tiles %/dots; "Plugins: Active" 12 gray; "150/256" condensed 24 white + "Tasks" 12 gray; white pill h36 "View All" 13/600 ink; caption "Automatizations".
**KPI cards clay pad24 (diagonal composition):** value condensed 48 TL ("8.6%", "$62,4"); **green pill `#3ECF8E` white 12/600 TR ("+6%")**; label 14 ink-4 BL; circle-btn 36 white e-card BR glyph 16.
**Transactions card clay pad24:** head title + "Settings" pill; "15,842" condensed 52 + green pill; "This month" 13 ink-4; **dot-stack chart: columns of 10px orange dots gap6, height = count**; footnote 13 ink-4.
**Bounce clay-black card R24 pad24:** **ghost numeral "84" 200/800 `#1D1D1B` bleed TR**; "Bounce rate" 15/600 white TC; "84" 88 condensed white + "%" 24 sup; vertical 3-dot menu white/40 right; white pill h40 "View All" BC.

### P4 · SwiftPay — floating slab, edge-bar nav, slice anatomy masterclass
**Frame:** canvas `#E8E9EB`; slab R28 bg `#FBFBFB` e-slab; content field `#F7F8F8`; cards white R18 hair `#EDEFF0` + `0 1px 2px rgba(16,24,40,.03)`.
**Sidebar 280:** lockup pad24/16: **black R14 square 44 white glyph** + col("Swiftpay" 17/700, "Pro Account" 12 ink-4) + collapse 32 R10 hair; labels 12/500 `#B4BAC1` pad16; rows h44 R12 px12 gap4: icon 20 stroke2 + 15/500 `#3E4550`; **active = white pill R12 e-pill + orange icon + 4px orange bar on EXTREME sidebar edge (outside pill, h24 R-full)**; count badge 22 R8 `#F1F2F3` 12/600; "New Update" 12 orange text no-bg; logout row tint `#FFF6F2` R12 orange icon+14/600.
**Header h72 white hair-b:** left col("Good Morning," 13 ink-4, name 20/700) + orange "Pro" chip R8 tint+crown; right gap8: **avatar stack 3×32 ring-2 white −8 overlap + "+4" 32 `#F1F2F3`**; Invite pill h36 R10 tint orange icon+13/600; circle-btn 36 `#F4F5F6` ×2; Customize pill h36 R10 white hair icon+13/600; profile chip h40 R12 white hair: avatar 32 + name 14/600 + chevron.
**Your Cards card pad20:** head title 18/600 + square-btn 32; **stacked illusion: 2 offset rects R16 `#F4F5F6` behind**; VISA card white R16 hair pad20: row(VISA 16/800 orange | select-pill "Direct Debits" h32 R10 hair); "Linked to main account" 13 ink-4; "**** 2419" 16/700 ls2; **button pair h40 R10 w½ gap8: orange fill white 14/600 | `#F4F5F6` ink 14/600**; **footer strip full-bleed `#F7F8F8` R-bot16 pad14: "Monthly regular fee" 13 ink-4 + "$ 24.19" 15/700 orange | right pencil 14 + "Edits cards limitation" 12 orange 2-line**.
**Total Balance card pad20:** head title 18/600 | **segmented container white hair R10 h36 px4: Day active = white R8 hair+e-pill 13/600 ink; Week/Month 13 ink-4** + square 32 "…"; value row: "$" 40/700 orange + "24,142.00" 48/700 tabular ink + **delta chip R8 tint ok: ↗ + "22.41%" 12/600 ok-ink**; legend right dots 8 orange/ink + 13; **area chart h180: line 2 orange + gradient fill rgba(255,90,31,.18→0); comparison 1.5 ink dashed; hover black R10 tooltip "$ 245.00" 13 white + 6px dot marker on line**; x 13 ink-4 months.
**Quick Links card pad20:** head title + select "Customize"; **tiles 7× h84 R14 `#F5F6F7` gap12 grid-center: glyph 20 ink + label 12/500 ink-2 inside bottom; active = tint `#FFF1EA` + 1px orange border + orange glyph**.
**Expenses card pad20:** title 18/600; "$ 3,143.00" 28/700 orange-$; **half-donut Ø150: 4 segments ramp `#FCD9C4→#FF5A1F` gap3 R-cap 20 thick; center "29%" 24/700 + "Spend - Jan" 12 ink-4**; legend dots 4 + 12 labels, active ink.
**Save Boxes card pad20:** head title + "+ New Box" pill h32 white hair + square "…"; value 22/700 orange-$ + delta chip; **inner cards 2× R14 hair pad16: row(tile 36 R10 tint icon | title 15/600 | kebab 24) → amount 22/700 → bar h8 R-full orange fill → "Target 36% achieved" 12 ink-4**.
**Currency card pad20:** rows 3× h56 R12 hair gap10 px12: **solid orange circle 32 white glyph** + col(amount 15/700, code 12 ink-4).
**Quick Transaction card pad20:** head + kebab; 5×(photo 48 circle + name 12 ink-2 center) gap16.

### P5 · Nº Financial — circular controls, hero ask-band, exotic viz set
**Frame:** canvas `#D8D8D8`; slab R32 bg `#F2F2F2`; cards white/`#FAFAF9` R20–24 hair-less soft shadow.
**Top bar h96 pad32:** circle 48 white hamburger 2-line; logo 48 black circle "Nº"; col("Financial" 17/700, "Dashboard" 15 ink-4); right: circle 44 "+"; avatar 48 + col(name 15/600, role 13 ink-4); circle 44 search + placeholder 15 ink-4 beside (borderless).
**Hero band R24 bg `#EFEFEF` pad32:** left: **circle 72 white hair "19" 28/600** + col("Tue," "December" 15/600) + divider 1×32 hair + **terracotta pill h52 R-full px28 white 15/600 "Show my Tasks →"** + circle 44 calendar + orange dot 6 TR; right: **"Hey, Need help? 👋" 40/600 ink + line2 40 `#C4C4C4` placeholder w/ caret + circle 56 white mic**.
**Mini-rail left:** vertical pill container R-full hair h160 w40 + circle 40 "+" bottom; circle 40 share below.
**VISA card R20 pad24:** row(VISA 16/800 | select "Direct Debits"); meta 13 ink-4; "**** 2719" 16/700; **pills h44: black R-full "Receive" white | `#EFEFEF` "Send" ink**; footer tint strip: fee 13 ink-4 + "$ 25.00" 15/700 terracotta | circle 24 terracotta pencil + "Edit cards limitation" 12 terracotta.
**Income card R20: 2 hair-sliced halves pad24:** each: circle 36 white hair glyph + select "Weekly" right; label 13 ink-4; value 22/700 terracotta-$; footer link: circle 28 terracotta glyph + "View on chart mode" 13 terracotta.
**Lock circle:** circle 96 white e-card: glyph 20 + "System Lock" 13/600.
**Black gauge:** **circle 120 `#111110`: donut arcs 8 R-cap terracotta 60% + white 15%; center "36%" 20/700 white + "Growth rate" 11 ink-4**.
**Days card R20 pad20:** "13 Days" 20/700 + "109 hours, 23 minutes" 13 ink-4; **dot-matrix 7×3 dots 8 gap6: filled terracotta vs `#E3E3E1`**.
**Timeline card R20 pad20: dot-grid bg + pin chips R-full (gray "2022", terracotta "2023") on 1.5 stems**.
**Stocks card R20 pad20:** tile 32 white squiggle glyph; value 20/700 terracotta right; **line 1.5 terracotta squiggle h48**; "Extended & Limited" 13 ink-4 + outline pill "+ 9.3%" 12 terracotta.
**Onion card R20 pad24:** head "Annual profits" + select "2023"; **concentric circles Ø220/170/120/70 opacity .12/.25/.45/1 terracotta; labels "$14K/$9.3K/$6.8K" ink-2 centered per ring; core "$ 4K" white**.
**Activity manager R20 pad24:** head title + kebab circle + expand circle + **"Filters" pill white e-card funnel**; **search pill h44 R-full `#EFEFEF` icon+14 placeholder**; **chips R-full white hair 13/500: "Team"+6 dot terracotta, "Insights ×", "Today ×"**; inner white R20 pad16 ×3: (a) "$ 43.20" 24/700 terracotta-$ + "USD" 12 ink-4 + **v-bar sparkline 4px bars terracotta/gray h40** + carousel dots (active 12 pill terracotta); (b) "Business plans" 14/600 + kebab + **v-stepper: circles 24 terracotta white glyph + 1.5 connector** beside rows (select-pill "Bank loans", 14 rows); (c) sunburst 40 terracotta + "Wallet Verification" 15/600 + 13 ink-4 + **terracotta pill h44 "Enable"**.
**Review card R20 pad24:** **window dots 6/6/12-pill gray/gray/ink** + close circle 32; "Review rating" 12 ink-4; question 20/600 2 lines; **5 circle 48 hair emoticon arcs ink (sad→happy)**.

### P6 · Codename.com — dual rail, social rows, logo-capped viz, pink accent
**Frame:** canvas warm gray; slab R24 bg `#F3F1F0`; cards white R16–20 hair-less soft.
**Dual rail:** icon rail 72: circle 48 white e-card glyphs; **active = solid pink `#D6336C` circle white glyph**; text rail 200: workspace 15/700 + chevron; "Starred/Recent" 14 ink-4 w/ glyphs; bold heads 14/700 + circle 24 "+"; **folder tree connectors 1px hair + stubs; count chip pink rect R6 white 11; active leaf pink 14/600**; "Manage folders" 14 ink-4.
**Top search pill h56 R-full white e-card w560: icon 18 + placeholder 15 ink-4 "Try searching 'insights'"**.
**Social row:** circle 40 "+" hair + **avatar pills h40 R-full white e-card: photo 28 + name 13/600** ×3 + logo circle 40 black.
**Ghost title:** "New report" 40/700 `#C9C4C2` (creation state) + right toggle pill black/white "Timeframe".
**Revenue hero:** "$528,976" 44/800 ink + **".82" 44/800 `#C9C4C2` suffix** + **pink pills R-full white text 13/600 ("^ 7.9%", "$27,335.09")**; compare row 13 ink-4 w/ range chevron; **person-share rows h48 R-full white e-card px8: avatar 32 + "$209,633" 15/600 + right "39.63%" 14 ink-4** ×4 horizontal scroll.
**Card row:** "Top sales" white R16 pad16: label 13 ink-4 + 28/800 + avatar 24 + chevron circle 28; **black clay R16: star 16 white/60 + "$42,300" 24/800 white + "Rolf Inc." 13 white/60 + white circle 28 arrow ink**; "Deals": 28/800 + gray count pill + "⌄ 5" 13.
**Platform list card R20 pad20:** rows h48: logo tile 32 R8 brand + name 14/600 + value 15/700 + **% pill 24 R8 `#F1F1F1` 13 ink-3**.
**Bar chart card R20 pad20:** head icon + chevron + "Filters" pill; **columns w40 R10 white e-card capped with brand logos 20; idle columns hatched gray; value chips pink R6 white 12 above peaks**; caption 14/600 + chevron.
**Platform value card R20:** head logo 32 + col("Platform value" 13 ink-4, "Dribbble" 16/700 + chevron) + **segmented black-active: Revenue black pill white | Leads/W/L white pills**; **solid pink block R12 left w180: white stats stack (Revenue $18,552 / Leads 373 97/276 / Win-lose)**; plot: hatched gray columns + pink value chips R6 + y ticks 13 ink-4 right.
**Sales table:** header 13 ink-4 (Sales/Revenue/Leads); rows h56: avatar 32 + name 14/600 + revenue 15/700 + **black circle 24 count white 12 + gray pill 24 count 13**; hover row tint + **achievement chips white e-pill R-full 13/500 ("Top sales 💪")**.
**Sales dynamic:** multi-line 1.5 pink chart h80 + week micro-labels 11 ink-4 + **gradient underline bar h6 R-full rainbow ramp** with logo markers.

### P7 · Composite micro-detail plate (synthesis rules)
Tooltip duality: black R10 mono single-value (P4) vs white R12 e-float multi-row (P1). Chip families: delta tint+sat+trend; nav count black-circle (P3/P6) vs gray-tile (P1/P4) — one voice per project; filter chips white hair w/ dot or ×; code chips mono tile. Viz mapping: ratio-of-whole → half-donut; single KPI → black circle gauge; nested magnitude → onion; countable units → dot matrix/stacks; capacity-vs-load → slot/stacked-slot + notch; entity comparison → logo-capped columns; person shares → avatar pill rows. Hatch ONLY on progress fills & overload/idle segments. Ghost numerals ONLY on clay or creation-state ghost titles. Micro-graphics (window dots, emoticons, pins, carousel dots, pixel-steps, sunburst) ≤1 each per page.

---

## §2 · THE SIXTEEN LAWS (with application notes)
1 **Frame once:** slab-on-canvas = demo/marketing only; product = full-bleed shell, canvas tone under `<main>` only. Note: expose slab via `?frame=slab`.
2 **Tone-step depth:** canvas→shell→card→inset = 4 matte steps; adjacent differ by exactly one; borders optional, shadows ambient.
3 **Fused chrome:** sidebar/header share shell tone; separate by tone or ONE shared-y hairline; never heavy rules.
4 **Pill & circle dominance:** controls pill/R10-12; icon buttons circles; sharp rects only chart bars/table rules.
5 **Double-signal active nav:** (white-or-tint pill + shadow) AND (inset/edge bar OR accent icon+text); lone bar = dated.
6 **Card = slices:** header row / body / optional tint footer / optional hairline stat slices; headerless card = bug.
7 **Controls in card headers:** select-pill, square-btn, kebab, toggle-pair top-right; never in body.
8 **Slots & units viz:** bars in slots; counts as dots; shares as chunky segments/half-donuts; comparisons hatched/dashed; entities cap own columns.
9 **One accent + black clay ≤2/viewport:** accent = CTA, active glyph, links, primary series, focus; clay = hero events w/ ghost numerals.
10 **Three type voices:** display (hero/titles), UI grotesque, mono (codes/units/axis/logs/formulas).
11 **Tooltip duality:** black single-value; white multi-row; menus/drawers white e-float.
12 **Independent scroll zones:** shell h-dvh overflow-hidden; aside & main own scroll; header sticky blur-on-scroll; body never scrolls.
13 **People graphics everywhere:** stacks/pills/tiles + skill rings; names outside circles.
14 **Micro-graphics budget:** each decorative motif ≤1/page.
15 **Designed states:** hover/active/focus/disabled/loading/empty/error token-defined; skeletons mirror final geometry.
16 **No invented data:** derive or tag `sample`; impossible values break build.

---

## §3 · TOKENS (exhaustive)
**3.1 Surfaces:** canvas `#E7E7E4`; slab `#F5F5F2`; card `#FFFFFF`; clay-card `#F8F8F6`; inset `#F4F4F1`; tile `#EFEFEC`; tile-deep `#ECECEA`; hair `rgba(16,24,40,.07)`; hairS `rgba(16,24,40,.12)`; blur-band `rgba(255,255,255,.85)` or canvas-tone `.8`.
**3.2 Ink:** ink `#101828`; ink-2 `#475467`; ink-3 `#7E8794`; ink-4 `#A0A8B3`; on-clay: `#FFFFFF`, `white/70`, `white/50`, `#8A8A86`; watermark `#1D1D1B`; ghost-title `#C9C4C2`.
**3.3 Accent (one per product):** acc (cobalt `#0047FF` | terracotta `#E2725B` | green `#7CB342` | pink `#D6336C`); acc-ink −12%L; acc-tint 8%; acc-hair 30%; ramp acc-100/300/500/700 for donuts/segments.
**3.4 Semantic:** ok `#12B76A`/tint `#E8F8EF`/ink `#067647`; warn `#F79009`/tint `#FFF6E8`/ink `#B54708`; bad `#F04438`/tint `#FEECEA`/ink `#B42318`; info `#0BA5EC`/tint `#F0F9FF`.
**3.5 Clay:** clay `#111110`; clay-2 `#262624`; clay-card shadow `0 24px 48px -24px rgba(0,0,0,.35)`.
**3.6 Radius:** slab 24–32; card 20 (clay 24); inner 14–16; ctrl 10–12; pill 999; bar 10; seg 6; chip 6–8; tile 8–12; avatar-tile 12.
**3.7 Elevation:** e0 none; e-card `0 1px 2px rgba(16,24,40,.04),0 12px 32px -16px rgba(16,24,40,.08)`; e-pill `0 8px 20px -8px rgba(16,24,40,.14)`; e-float `0 32px 64px -24px rgba(16,24,40,.16)`; e-slab `0 48px 96px -24px rgba(16,24,40,.18)`; clay-inner `inset 0 1px 0 rgba(255,255,255,.06)`; card-inner-hl `inset 0 1px 0 rgba(255,255,255,.6)`.
**3.8 Spacing 4-grid:** 4/8/12/16/20/24/32/40/48/64/96; card pad 20–24(28 clay); card gap 16–24; band gap 32–40; page pad 24–32/40–48; nav row h40–44; list row h48–56; control h32/36/40/44/48/52/56.
**3.9 Type:** sans Inter 400–600; display InterTight/Archivo 600–800 (or condensed class for hero); mono JetBrains Mono 400–500; scale 10.5/11/12/12.5/13/14/15/16/18/20/24/28/32/40/44/48/56/88; tracking: display −.02em, title −.01em, micro +.10…+.14em; tabular-nums on ALL numerals; ls2 on masked numbers.
**3.10 Texture:** hatch `repeating-linear-gradient(45deg,C 0 4px,C@55% 4px 8px)`; dot-grid `radial-gradient(#EDF0F3 1px,transparent 1px) 0 0/24px`; wave `3×1px sine @6% white`; hatched-gray idle columns `repeating-linear-gradient(45deg,#ECECEA 0 4px,#F4F4F1 4px 8px)`.
**3.11 Motion:** ease `cubic-bezier(.2,0,0,1)`; 120 hover/tint/tooltip; 160 state swap/dots; 200 expand/count-up; 240 chart grow stagger20; 280 drawer/sheet; 400 line draw; 150 header shadow; press scale .98; lift −1/−2px; shimmer 1.2s; pulse 2s; reduced-motion → all 0ms.
**3.12 Z:** content 0; card-inner 10; sticky 30; drawer 40; popover 50; modal 60; toast 70.

---

## §4 · SHELL, CHROME, CARD ANATOMY
**4.1 Frame:** product default full-bleed; demo `?frame=slab` wraps shell in `p-6 canvas + R-slab + e-slab`.
**4.2 Scroll skeleton (canonical):**
```tsx
<div className="grid h-dvh grid-cols-[264px_minmax(0,1fr)] overflow-hidden bg-canvas-tone">
  <aside className="h-full min-h-0 overflow-y-auto overscroll-contain px-3 py-6 [mask-image:linear-gradient(to_bottom,transparent_0,#000_10px,#000_calc(100%-10px),transparent_100%)]">…</aside>
  <div className="flex h-full min-h-0 flex-col">
    <header data-scrolled className="sticky top-0 z-30 … data-[scrolled=true]:backdrop-blur-md data-[scrolled=true]:shadow-[0_8px_24px_-12px_rgba(16,24,40,.08)]">…</header>
    <main className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-8 pb-12 pt-6">…</main>
  </div>
</div>
```
`min-h-0` mandatory on all flex children; scrollbars 8px thumb `rgba(16,24,40,.18)` transparent track.
**4.3 Sidebar variants:** (A) fused rail: group label mono 10.5 up +.14em ink-4 `px-3 pt-6 pb-2 first:pt-2`; row h40 R10 px2.5 gap2.5 14/500 ink-2 icon18; active = white pill e-pill + inset bar 3×16 R-full acc + icon acc + 600 ink (OR tint variant: bg acc-tint + acc icon + acc-ink 600, no bar/shadow — pick per project age: tint = modern); count chip h5 min-w5 R6 tile mono10.5 (active: white/acc); tree ml-[21px] pl3 border-l hair child h36 13px; pinned zone sibling (NOT mt-auto inside scroller): border-t hair p3: clay status card h48 R12 (pulse dot ok + mono11 white/70) + helper/upgrade card white R12 hair p3 w/ black pill h32; collapse → 76px: 40×40 R10 center icons, counts = 6px acc dot TR, tooltips white R10 e-pill 12/500 delay120. (B) dual rail (P6): 72 icon rail circles 48 (active solid acc) + 200 tree rail w/ folder connectors + rect count chips acc. (C) menu-card: canvas column + white R20 e-card p2 nav, tint-active rows.
**4.4 Header variants:** (A) band h64 white/85 blur hair-b (brand zone shares y-hairline if inside band); (B) floating cluster: sticky transparent → canvas-blur after scroll; left locator = logo tile 40 R12 gradient acc + breadcrumb bare on canvas `Plant 1 / Page` (bold ink / ink-4 slash / 500 ink-2); right floating pills e-pill no-border: context pill h40 (dot ok + 12.5/500 + 1×16 hair + mono11.5), stepper h40 (24 rounds ±, mono12.5), circle-btn 40 hair bg-white, primary pill h40 acc bg white 13/600 e-pill(acc), account chip h44 R14 hair bg-white (avatar28 acc mono11 white + col name12.5/600 truncate120 + role10.5 ink-3 + chevron14 ink-4). **Never page-view tabs in header.** Kill-order: context text → stepper → breadcrumb → bell → search.
**4.5 Control anatomy recap:** select-pill h32/36 R-full|10 white hair px12 13/500 + chevron14 ink-4 hover inset; square-btn 32–40 R10 white hair glyph16 ink-2 hover inset, active white+e-pill or acc-tint+acc; kebab 32 circle/square → menu white R12 e-float rows h36 px12 13/500 + danger bad-tint; search page h44–56 R-full white e-card ⌘K chip; in-comp h40 R-full inset no-border.
**4.6 Card anatomy:** `<section R-card e-card bg-card>` header `px-6 pt-5 pb-4 flex start-between`: [icon-tile 28 R8 acc-tint glyph16 acc] + col(title 16/600 ink, sub 13 ink-3) | controls gap2; body `px-6 pb-5`; optional footer `bg-inset R-b-card px-6 py-3 flex between` (meta 13 ink-4 + value 15/700 | micro-link 12 acc + glyph); optional slices `divide-y|divide-x hair` stat cells pad16 (label13 ink-3 → value26/700 tabular → trend12 sat+gray); inner tiles white R14 hair pad16; stacked-depth = offset rects behind; peek card offset x+24 z−1.
**4.7 Rhythm:** page title display24–28 + sub13 ink-3 → 24–32 → 12-col grid gap16–24 → 32–40 bands; eyebrow tick 12px hair before micro-labels optional; hairlines on white only.

---

## §5 · COMPONENT CATALOG (anatomy · states · usage · anti-patterns)
**C01 Metric tile:** micro-label (11 mono up ink-3 | 13 ink-3) + `ƒx`/ⓘ 24 hair circle right → value display28–40 tabular ink + mono unit12–14 ink-3 → delta chip | context12 ink-4 → optional sparkline h24 1px acc@40. Hover bg-inset 120; click w/ `ƒx` → trace popover. Variants: boxed / sliced-band cell / diagonal (P3). Anti: gradient bg, icon-in-circle-left, centered stack.
**C02 Clay hero card:** R-card clay pad24 e-clay; eyebrow mono11 up white/50; value display48–88 white tabular + mono unit white/60; ghost numeral 150–200 `#1D1D1B` bleed TR; unit-dot row 10px acc vs white/15 gap6 OR dot-matrix; footer mono12 white/50 + white pill h36–40 ink text. ≤2/viewport. Anti: clay as list container.
**C03 Segmented control:** container white R-full|10 hair e-pill p3 h36–40; opt px12–24 13/500 ink-3 R-full; active = black pill white (voice A) | white+hair+e-pill (voice B); hover ink; keys ←/→. Anti: bordered box per option.
**C04 Buttons:** primary h36–44 R-full acc bg white 13–14/600 e-pill(acc) hover acc-ink press .98; secondary white hair R-full|12 hover inset; ghost transparent acc-ink hover acc-tint; destructive white hair-bad bad-ink hover bad-tint; black pill (clay contexts) h32–44 R-full clay white hover black; icon-only circles per C06.
**C05 Circle/Square icon btn:** 32/36/40/44 circle R-full OR square R10–12; white hair e0 glyph16–18 ink-2; hover inset+ink; active acc-tint+acc; focus ring2 acc; disabled 40%.
**C06 Kebab menu:** trigger C05; menu white R12 e-float p2 min-w180: rows h36 R8 px12 13/500 ink-2 + glyph16; hover inset; danger bad-tint bad-ink; divider hair my2; Esc/outside close; focus-trap.
**C07 Search (page & in-comp):** per §4.5; results popover white R14 e-float mt8: groups mono10.5 up ink-4 + rows h40 (tile28 + 14/500 + mono code right); ⌘K opens; Esc closes.
**C08 Filter drawer:** trigger square-btn sliders + acc dot when active; overlay `rgba(16,24,40,.32)` blur2 fade200; sheet right w360–420 R-l-24 bg-card e-float slide280: head title16/600 + close C05; body p6 sections gap6: micro-label + control stacks (select-pills, chip groups wrap gap8, sliders h8 hatched acc + thumb16 white e-pill); footer sticky hair-t p4 flex-end: Reset ghost + Apply primary. Active chips inline under card header: R-full white hair 12.5/500 px10 h28 with 6 acc dot | ×12; × removes with 160 collapse.
**C09 Tabs:** underline (14/500 ink-3, active ink600 + 2px acc underline −1, hover ink); count-chip (black circle20 white11 + label, active 2px ink underline half-span); pill = C03. Keys ←/→; content swap 160 fade.
**C10 List row:** h48–56 px4–6 R10–12 hover inset selected acc-tint+2px acc left: lead tile 36–48 R10–12 (logo brand | avatar | icon-tile) + col(title 14/600 truncate, meta 12 ink-4 | mono ts) + right col(value 14/700 tabular sign-colored, status 12 ink-4 | pill); kebab on hover right. Anti: zebra stripes, vertical rules.
**C11 Table:** header h40 inset 12/600 ink-3 (numeric right); rows h52 hair-b; cells 14 ink-2 px16; numeric tabular right mono-opt; sticky head in scroll; hover inset; empty = C48.
**C12 People graphics:** stack 32 ring2 card −8 overlap +N tile; pill h40 R-full white e-card photo28+13/600; tile 44–48 R12 + name12 below; skill ring 2px ok|acc|warn; crew row + mono factor right; absent = grayscale + warn dot.
**C13 Progress:** track h8–10 R-full tile-deep; fill R-full acc|ok|warn solid OR hatch; goal row = tile40 illustration + label14/600 + right `done / target` (700 ink | ink-4) + bar + remaining12 ink-4; ends-labels variant (limit bars) 13/600 ink | 13 ink-4.
**C14 Slot bar (P3):** slot w56–64 full-h R14 tile-deep; fill bottom-anchored w−12 R12 acc|warn|bad by band; % chip 12/600 ink in slot head; x labels pill h24 R-full 12 ink-3; hover slot border hairS + tooltip C40.
**C15 Stacked slot (P1):** column w56 R10: segments gap2, caps R-top/bot10, middle hatch ok; idle column solid tile-deep OR hatched-gray; takt/target notch 1px ink dashed vertical + mono11 label right; overload segment hatch bad only above notch.
**C16 Half-donut gauge:** Ø150–170 thick22–24 segments5 gap4 R-cap; fill ramp acc|ok 100→300; rest tile-deep; center display28 + caption12 ink-3; legend dots+12 labels below OR right; enter 400 sweep.
**C17 Circle gauge (clay):** disc120 clay; arcs8 R-cap acc + white; center 20/700 white + 11 ink-4.
**C18 Onion:** circles Ø220→70 opacity .12/.25/.45/1 acc; ring labels centered 13/600 ink-2; core label white; use nested magnitude only.
**C19 Dot matrix / stacks:** dots8–10 gap6 grid 7–10 cols filled acc vs tile-deep (attendance/units); stacks columnar counts gap6; tooltip C40 black.
**C20 Area line:** line2 acc + fill gradient acc@18→0; comparison 1.5 ink dashed; grid hair horizontal only; ticks mono11 ink-4; hover crosshair 1px hairS + black tooltip C40 + dot marker6; enter draw400.
**C21 Bar spark / logo-capped columns:** spark 4px bars R2 acc|tile h40; columns w40 R10 white e-card capped logo20 OR value chip acc R6 white12; idle hatched-gray.
**C22 V-stepper:** circles24 acc white glyph14 + connector1.5 acc@40 vertical; rows 14/500 gap14; done = ok fill, pending = hair bg-white.
**C23 Carousel dots:** 6px tile-deep gap6; active 12-wide acc pill; click slide160.
**C24 Tooltips/popovers:** black R10 px10 py6 mono12 white + marker6 (single); white R12 e-float px12 py10: head12 ink-4 + rows gap6 dot6+13 ink-2+13/600 tabular right; offset8 flip-aware; 120 fade+rise4.
**C25 Chips/badges:** delta R-full|8 tint+sat-ink 11–12/600 + trend glyph; status pill h6 R-full tint+sat 11/600; count nav black-circle20 white11 | tile mono10.5 (one voice); code chip mono11 tile R6 px6; achievement white e-pill 13/500 hover-only.
**C26 Micro-graphics budget items:** window dots 6/6/12; emoticon circles48 hair arcs; pin chips R-full on stems over dot-grid; pixel-step squares16 R4; sunburst40; ghost title display40 `#C9C4C2`; each ≤1/page.
**C27 Upgrade/helper card:** white R12–16 hair p3–4: tile32 clay|acc glyph white + close24 + title13–16/600–700 + body12–13 ink-3 + black|acc pill h32–40 w-full.
**C28 Clay status strip:** h48 R12 clay px3: pulse dot ok + mono11 white/70 text; hover clay-2.
**C48 Empty:** glyph40 stroke1.25 ink-4 + acc-tint shape + title16/600 + helper13 ink-3 + secondary pill; center pad48.
**C49 Skeleton:** tile-deep blocks mirroring final geometry R-match shimmer1.2; never in settled UI.
**C50 Error/toast:** inline bad-tint R12 px12 h40 13 bad-ink + retry ghost; toast white R12 e-float px16 h48: ok dot + 13/500 + undo ghost; in 240 out 200 BC.

---

## §6 · ICONOGRAPHY
Lucide/Phosphor stroke1.75 round caps/joins; sizes 16(ctrl)/18(btn)/20(nav)/24(empty-sm)/40(empty); colors ink-2 default, acc active, ink-4 placeholder, white/70 clay; tiles fixed 28/32/36/40/48/56 `grid place-items-center overflow-hidden` R8–12 (acc-tint+acc | tile+ink-2 | solid acc+white | clay+white); brand logos true-color tiles 32–40 R8–12; duotone empties stroke1.25; optical +0.5px vertical nudge for asymmetric glyphs; never absolute-positioned icons; never size by parent.

## §7 · TYPE ROLES (mapping table)
Page title display24–28/700–800 −.02em ink (+status pill); ghost creation display40 `#C9C4C2`; card title 16/600; card sub 13 ink-3; eyebrow mono10.5–11 up +.12–.14em ink-4 (single voice/project); body 14/1.55 ink-2; helper 13/1.5 ink-3; micro 12 ink-3/4; value display28–56 tabular −.02em (white on clay; gray decimal suffix optional); unit mono12–14 ink-3; code/ts mono11–13 ink-2; axis mono11–12 ink-3; button 13–14/500–600; placeholder 13–14 ink-4; masked number ls2; line-height 1.2 display / 1.5–1.55 body; measure ≤68ch.

## §8 · COLOR DISCIPLINE
60/30/10 neutrals/secondary/accent+semantic; accent allowed: CTA, active nav, links, primary series, focus, selection, icon-tiles; semantic only state-bearing; chart ≤4 hues (acc ramp + one semantic + tile-deep idle); hatch replaces extra hues; clay ≤2/viewport; gradients only logo/CTA/area-fill/underline-ramp; contrast: ink 12.6:1, ink-2 7.5:1, ink-3 4.6:1 (≥12px only), ink-4 non-essential ≥10.5px only, acc-on-white ≥4.5 else acc-ink text, white-on-clay 16:1.

## §9 · MOTION MATRIX
hover bg/lift 120 · press .98 · focus ring instant · nav swap 160 · tooltip/pop 120 fade+4 · menu 120 · drawer 280 slide+overlay-blur · modal 240 scale.98→1 · tab swap 160 fade · chart bars 240 grow stagger20 · lines 400 draw · gauge 400 sweep · count-up 200 tabular · dots slide 160 · header shadow 150 @scroll>4 · skeleton shimmer 1.2 · pulse 2s infinite (reduced→static) · toast 240/200 · collapse 200 width+fade; ALL `cubic-bezier(.2,0,0,1)`; reduced-motion zeroes everything.

## §10 · RESPONSIVE MATRIX
≥1536 pad40–48 rail264 12-col dual-rail optional · 1280–1535 pad24–32 rail240–264 KPI 5→4 wrap · 1024–1279 rail→icon76|menu-card, KPI 2×2, stat slice stacks under chart, drawer 90vw≤420 · 768–1023 nav sheet via hamburger circle, tables→C10 cards, slot charts h-scroll fade+snap, hero 40 · 480–767 1-col cards R16 full-bleed, gauge160, drawer=bottom-sheet R-t-24, targets≥44, sticky primary bottom-safe · <480 micro10, stacks cap3; charts: drop dashed comparison <768, tooltips→tap popovers, slot min-w48.

## §11 · EXISTING-PROJECT PLAYBOOK
**11.1** Audit per §0.1 → mapping table `Component→C-ID→defects→fix`. **11.2 Defect→fix:** sidebar scrolls w/ page → §4.2 · header tall/wrap → §4.4 heights+nowrap+kill-order · invisible CTA → C04 accent · floating borderless circles → C05 hair · lone-bar nav → §4.3 double-signal · boxed KPI grid → C01 sliced band · chart w/o card → §4.6 · icons escaping → §6 · ghosts settled → delete/bind loading · dup tabs header+page → in-page only · impossible KPIs → backend invariants+tests · hardcoded telemetry → wire or `sample` · clipped bottom cards → pinned sibling+fade · mixed radii/shadows → token lint · bland pages → §5 viz upgrade set (C14–C21) + icon-tiles in headers + sparklines in C01 + hatched C13 + black tooltips C24. **11.3 Relocate:** controls→card headers; people rows→hero right/bottom; filters→drawer+chips; legends→header right; footnotes→footer strips; secondary actions→kebab. **11.4 Resize:** values→display scale; micros→mono10.5; tiles→fixed set; rows→48/56; pads→20–24. **11.5 Retype:** values tabular display; codes/units/axis mono; one micro voice; placeholders ink-4. **11.6 Motion:** apply §9 per component; count-up every KPI; stagger every chart; hover lift every card. **11.7 Order & commits:** tokens → shell → chrome → anatomy → components → charts → motion → responsive → QA; screenshot-diff each.

## §12 · NEXT.JS CONTRACT
App Router; `next/font` Inter(400–600)+InterTight|Archivo(600–800)+JetBrains_Mono(400–500) → `--font-sans|-display|-mono`; Tailwind extend maps §3 verbatim (colors canvas/slab/card/claycard/inset/tile/tiledeep/hair/hairS/ink…/acc…/ok…/warn…/bad…/clay…; radius slab/card/inner/ctrl/pill/bar/seg/chip; shadow e-card/e-pill/e-float/e-slab/e-clay; backgroundImage hatch/dotgrid/hatchedgray/wave); ESLint ban raw hex/radius/shadow in `components/**`; dirs `components/ui/*` primitives, `components/domain/*` composed; charts `"use client"` (Recharts|visx) rest RSC; hooks `useScrolledSentinel`, `useCountUp`, `useDrawer`, `useMediaQuery`, `useToasts`; `cn()` mandatory; globals.css = tokens+scrollbars+masks+focus-ring; `/ui-kit` route renders every C-ID for QA; `?frame=slab` isolated layout flag.

## §13 · A11Y + ACCEPTANCE
Focus ring2 acc offset2 (white on clay); keys: tabs←/→, menu/drawer Esc+trap, stepper↑/↓, carousel←/→, ⌘K search; charts paired w/ table|trace; `aria-live` async; color never sole channel; touch≥44 ≤768; reduced-motion full; **acceptance:** scroll zones independent · zero chrome wraps 1280/1440/1680 · every card header-row controls · double-signal nav · no icon outside tile · no settled ghosts · no underived metric · ≤2 clay ≤4 hues/viewport · hairlines white-only · elevation ladder · §9 motions present · §10 five widths pass · Lighthouse a11y≥95 · audit table committed.

## §14 · ACTIVATION PROMPT (paste to activate this MD)
> Read `DESIGN.md` fully. Existing repo: run §0 audit (stack, tokens, routes→C-IDs, real-vs-demo data, defect log) and commit the mapping table BEFORE editing; then restyle existing components IN PLACE per §3–§11 — same features/routes, no reference-subject components, no invented data — fixing shell/scroll §4.2, chrome §4.3–4.5, anatomy §4.6, catalog §5, icons §6, type §7, color §8, motion §9, responsive §10. Greenfield: scaffold §4+§3 then build only from §5 with project data. Finish: run §13 checklist, fix all failures, commit screenshot diffs.


Activate DESIGN.md (repo root or docs/DESIGN.md) as the binding design system for this project.

STEP 0 — READ & AUDIT (before any edit):
1. Read DESIGN.md completely (§0–§14). Its rules override any styling habit, template default, or component-library look.
2. Detect project state:
   - EXISTING APP → run the §0.1 audit and write it to docs/design-audit.md: stack & versions; existing token inventory mapped to DESIGN.md §3 names (reuse local names, never create parallel tokens); route-by-route inventory of every rendered component mapped to catalog IDs (C01–C50); a data-truth table listing every displayed number as backend-derived / computed / hardcoded (hardcoded must be wired to real data or tagged `sample` per Law 16); and a defect log using the §11.2 taxonomy.
   - GREENFIELD → skip audit; scaffold §4 shell + §3 tokens first, then build exclusively from the §5 catalog using this project's own domain data.
3. Output the audit/mapping table in chat and wait for my confirmation before editing files.

STEP 1 — RESTYLE IN PLACE (existing app) or BUILD (greenfield):
- Preserve 100% of existing features, routes, handlers, and data flow. This is a portrayal pass: geometry, tone, typography, elevation, motion, information hierarchy — never behavior, never new reference-subject components (no wallets/tickers/revenue heroes), never invented data.
- Execute strictly in §11.7 order, one commit per stage with a before/after screenshot diff: tokens (§3) → shell & scroll zones (§4.2) → chrome sidebar+header (§4.3–4.5) → card anatomy & section rhythm (§4.6–4.7) → component-by-component fixes via the audit mapping (§5) → charts & data-viz (§5 C14–C24) → motion & micro-interactions (§9) → responsive matrix (§10) → a11y & QA (§13).
- Apply the §2 Laws as hard constraints; any violation is a bug, not a taste call. Apply §11.3–11.6 relocation/resize/retype/motion patterns to every audited component. Use only token names from §3 in code (no raw hex/radius/shadow literals).

STEP 2 — VERIFY & CLOSE:
- Run the full §13 acceptance checklist item-by-item and report pass/fail per item; fix every failure before finishing.
- Confirm invariants (§0.3): no feature deleted, no ghost placeholders in settled UI, no wrapped chrome strings at 1280/1440/1680, no icon outside a centering tile, no hairline on canvas tone, ≤2 clay cards and ≤4 chart hues per viewport, no body-level scroll, independent scroll zones, all metrics derived or tagged `sample`.
- Deliver: updated docs/design-audit.md with final mapping, the commit list, and screenshot diffs per stage.

If any DESIGN.md rule conflicts with an existing functional requirement, keep the function and adapt the visual pattern minimally; document the deviation in the audit file. Begin with STEP 0 now.