/** @type {import('tailwindcss').Config} */
// ─────────────────────────────────────────────────────────────────────────────
// ACADYNEX DESIGN SYSTEM — token mapping
// ─────────────────────────────────────────────────────────────────────────────
// Every colour here resolves to a CSS custom property defined in
// `src/index.css`, so one token flip re-themes the whole product (including
// the dark theme) and nothing is hard-coded in a component.
//
// Brand (from `Brand_design/Acadynex brand design.pdf`):
//   Acadynex Navy   #2B4162   primary actions, headings, active states
//   Acadynex Light  #F5F0F6   page backgrounds and light surfaces
//
// Dark mode: every token has a dark equivalent via CSS vars in index.css.
// The accent becomes the navy ramp lightened, because navy on a dark field
// cannot carry a fill (it would disappear against the surface).
// ─────────────────────────────────────────────────────────────────────────────
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: "class",
  theme: {
    extend: {
      colors: {
        // ── Surfaces ────────────────────────────────────────────────────────
        canvas: "var(--canvas)",
        slab: "var(--slab)",
        card: "var(--card)",
        claycard: "var(--claycard)",
        inset: "var(--inset)",
        tile: "var(--tile)",
        tiledeep: "var(--tiledeep)",
        hair: "var(--hair)",
        hairS: "var(--hairS)",
        "blur-band": "var(--blur-band)",
        scrim: "var(--scrim)",

        // ── Ink ─────────────────────────────────────────────────────────────
        ink: "var(--ink)",
        "ink-2": "var(--ink-2)",
        "ink-3": "var(--ink-3)",
        "ink-4": "var(--ink-4)",
        watermark: "#2B4162",
        ghost: "#C8C2D2",

        // ── Brand ───────────────────────────────────────────────────────────
        brand: {
          DEFAULT: "var(--brand)",
          light: "var(--brand-light)",
        },

        // ── Accent — Acadynex Navy ──────────────────────────────────────────
        acc: {
          DEFAULT: "var(--acc)",
          ink: "var(--acc-ink)",
          tint: "var(--acc-tint)",
          hair: "var(--acc-hair)",
          100: "#E4E7EE",
          300: "#8FA3C0",
          500: "#2B4162",
          700: "#1D2E48",
        },

        // The text colour ON an accent fill. Navy needs white; the dark
        // theme's lightened navy needs near-black. Without this token every
        // primary button hard-codes `text-white` and fails contrast in dark
        // mode. Named `on-acc` so it reads `text-on-acc` / `bg-on-acc`.
        "on-acc": "var(--on-acc)",

        // ── Accent alias: `primary` ─────────────────────────────────────────
        // ~17 call sites across the app use `bg-primary` / `text-primary` /
        // `border-primary`. Aliased to the accent CSS vars (not a hex) so it
        // tracks the brand in both light and dark themes.
        primary: {
          DEFAULT: "var(--acc)",
          ink: "var(--acc-ink)",
          tint: "var(--acc-tint)",
          hair: "var(--acc-hair)",
        },

        // ── Semantic ────────────────────────────────────────────────────────
        // Status colours are kept for usability and deliberately held OUT of
        // the navy ramp so they never compete with the brand for attention.
        // Every one of these resolves through a CSS var (src/index.css §3.4) —
        // they used to be flat hex literals, so a `bg-ok-tint` chip was the
        // same pale mint sheet on white and on dark, and the dark theme's
        // status row read as a pastel sticker. `on-*` is the text colour that
        // sits ON the solid fill; white on #12B76A is 2.6:1, which is not a
        // passing button label and never was.
        ok: { DEFAULT: "var(--ok)", tint: "var(--ok-tint)", ink: "var(--ok-ink)", hair: "var(--ok-hair)", on: "var(--on-ok)" },
        warn: { DEFAULT: "var(--warn)", tint: "var(--warn-tint)", ink: "var(--warn-ink)", hair: "var(--warn-hair)", on: "var(--on-warn)" },
        bad: { DEFAULT: "var(--bad)", tint: "var(--bad-tint)", ink: "var(--bad-ink)", hair: "var(--bad-hair)", on: "var(--on-bad)" },
        info: { DEFAULT: "var(--info)", tint: "var(--info-tint)", ink: "var(--info-ink)", hair: "var(--info-hair)", on: "var(--on-info)" },
        // A fourth metric tone, so attendance / money / credits / assessments
        // can each carry a colour without borrowing a status meaning.
        lilac: { DEFAULT: "var(--lilac)", tint: "var(--lilac-tint)", ink: "var(--lilac-ink)", hair: "var(--lilac-hair)", on: "var(--on-lilac)" },

        // ── Deep navy surface, for brand plates and the meeting chrome ─────
        clay: "#2B4162",
        "clay-2": "#1D2E48",

        // ── Stage — the dark bookends of the marketing page ────────────────
        // A navy field that sits BELOW the canvas, so the hero and the footer
        // read as a stage the light content plays out on. One ramp, both
        // themes (see src/index.css).
        stage: {
          DEFAULT: "var(--stage)",
          2: "var(--stage-2)",
          3: "var(--stage-3)",
          ink: "var(--stage-ink)",
          "ink-2": "var(--stage-ink-2)",
          "ink-3": "var(--stage-ink-3)",
          hair: "var(--stage-hair)",
          "hair-2": "var(--stage-hair-2)",
        },
        frame: "var(--frame)",
      },

      // ── Widths ──────────────────────────────────────────────────────────
      maxWidth: {
        shell: "var(--shell-max)",
      },

      // ── Radius ────────────────────────────────────────────────────────────
      borderRadius: {
        slab: "28px",
        modal: "24px",
        card: "20px",
        inner: "14px",
        ctrl: "10px",
        bar: "10px",
        seg: "6px",
        chip: "8px",
        tile: "10px",
        frame: "28px",
        // §3.6 lists `pill`, and ErrorBoundary was already asking for
        // `rounded-pill` — a key that did not exist, so its buttons were
        // square-cornered with no build error to say so.
        pill: "9999px",
      },

      // ── Elevation ─────────────────────────────────────────────────────────
      boxShadow: {
        "e-card": "0 1px 2px rgba(23,32,47,.04), 0 12px 32px -16px rgba(23,32,47,.10)",
        "e-pill": "0 8px 20px -8px rgba(23,32,47,.16)",
        "e-float": "0 32px 64px -24px rgba(23,32,47,.18)",
        "e-slab": "0 48px 96px -24px rgba(23,32,47,.20)",
        "e-clay": "0 24px 48px -24px rgba(29,46,72,.45)",
        "clay-inner": "inset 0 1px 0 rgba(255,255,255,.10)",
        "card-inner-hl": "inset 0 1px 0 rgba(255,255,255,.6)",
      },

      // ── Typography ────────────────────────────────────────────────────────
        // One family for the whole product. The brand guide sets a single
        // typeface (Neulis Sans Medium, licensed and not supplied); the stack
        // asks for it first and falls through to the self-hosted Inter.
        // `display` and `headline` are aliases of `sans` — the hierarchy comes
        // from size, weight and colour.
      //
      // The TYPE SCALE is not here. Tailwind v4 ignores `theme.extend.fontSize`
      // from a JS config, so the scale is declared in `src/index.css` under
      // `@theme`, which is the v4 mechanism that actually works.
      fontFamily: {
        sans: ["'Neulis Sans'", "'Inter'", "-apple-system", "BlinkMacSystemFont", "'Segoe UI'", "Roboto", "'Helvetica Neue'", "Arial", "sans-serif"],
        display: ["'Neulis Sans'", "'Inter'", "-apple-system", "BlinkMacSystemFont", "'Segoe UI'", "Roboto", "sans-serif"],
        headline: ["'Neulis Sans'", "'Inter'", "-apple-system", "BlinkMacSystemFont", "'Segoe UI'", "Roboto", "sans-serif"],
        body: ["'Neulis Sans'", "'Inter'", "-apple-system", "BlinkMacSystemFont", "'Segoe UI'", "Roboto", "sans-serif"],
        label: ["'Neulis Sans'", "'Inter'", "-apple-system", "BlinkMacSystemFont", "'Segoe UI'", "Roboto", "sans-serif"],
        mono: ["ui-monospace", "SFMono-Regular", "'SF Mono'", "Menlo", "Consolas", "'Liberation Mono'", "monospace"],
      },

      // ── Type scale ────────────────────────────────────────────────────────
      // The sizes and line-heights the brand guide specifies, expressed once
      // here so a page title, a card heading and a table cell all agree.
      //
      // Declared in the JS config rather than with a CSS `@theme` block: this
      // project loads its theme through `@config`, and when a JS config is
      // present Tailwind v4 does not read a CSS `@theme` block at all — the
      // variables are silently dropped and every `text-page-title` in the app
      // is a no-op that reads as "the style just isn't applying".
      //
      // IN rem, deliberately. These used to be px literals, which meant the
      // one scale that must follow the user's own text-size preference was the
      // one that ignored it; at the 16px default they are pixel-identical to
      // the old values.
      //
      // `micro` is the single small-label voice (§11.5 "one micro voice").
      // Before it existed the app inlined eleven different sizes below 16px —
      // 9, 9.5, 10, 10.5, 11, 11.5, 12, 12.5, 13, 14, 15 — which is why no two
      // panels read as the same density.
      fontSize: {
        // Display — marketing only, and responsive below.
        "display-lg": ["3.5rem", { lineHeight: "1.1", letterSpacing: "-0.03em" }],   // 56
        "display-md": ["3rem", { lineHeight: "1.15", letterSpacing: "-0.025em" }],    // 48
        "display-sm": ["2.5rem", { lineHeight: "1.2", letterSpacing: "-0.02em" }],    // 40
        // Application headings.
        "page-title": ["2rem", { lineHeight: "1.25", letterSpacing: "-0.02em" }],     // 32
        stat: ["1.75rem", { lineHeight: "1.15", letterSpacing: "-0.02em" }],          // 28
        h2: ["1.5rem", { lineHeight: "1.3", letterSpacing: "-0.018em" }],             // 24
        h3: ["1.25rem", { lineHeight: "1.35", letterSpacing: "-0.015em" }],           // 20
        h4: ["1.125rem", { lineHeight: "1.4", letterSpacing: "-0.012em" }],           // 18
        h5: ["1rem", { lineHeight: "1.4", letterSpacing: "-0.01em" }],                // 16
        h6: ["1rem", { lineHeight: "1.4", letterSpacing: "-0.01em" }],                // 16
        // Body.
        body: ["1rem", { lineHeight: "1.55" }],                                       // 16
        "body-lg": ["0.9375rem", { lineHeight: "1.5" }],                              // 15
        "body-sm": ["0.875rem", { lineHeight: "1.5" }],                               // 14
        "label-sm": ["0.8125rem", { lineHeight: "1.45" }],                            // 13
        fine: ["0.75rem", { lineHeight: "1.45" }],                                    // 12
        micro: ["0.6875rem", { lineHeight: "1.35" }],                                 // 11
      },

      // ── Texture ───────────────────────────────────────────────────────────
      backgroundImage: {
        "dot-grid": "radial-gradient(#E4E1EA 1px, transparent 1px)",
        "hatched-gray": "repeating-linear-gradient(45deg, #EEEBF1 0 4px, #F6F4F8 4px 8px)",
        wave: "repeating-linear-gradient(0deg, rgba(255,255,255,.06) 0 1px, transparent 1px 3px)",
      },
      backgroundSize: {
        "dot-grid": "24px 24px",
      },

      // ── Motion ────────────────────────────────────────────────────────────
      transitionTimingFunction: {
        soft: "cubic-bezier(.2,0,0,1)",
      },
      transitionDuration: {
        120: "120ms",
        160: "160ms",
        200: "200ms",
        240: "240ms",
        280: "280ms",
        400: "400ms",
      },
      backdropBlur: {
        xs: "2px",
      },
      zIndex: {
        content: "0",
        "card-inner": "10",
        sticky: "30",
        drawer: "40",
        popover: "50",
        modal: "60",
        toast: "70",
      },
    },
  },
  plugins: [],
}
